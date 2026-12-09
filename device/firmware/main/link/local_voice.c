/* SPDX-License-Identifier: MIT
 * local_voice.c - the direct voice link (local_voice.h): finds the phone, proves the voice key both
 * ways, sends it the mic frames and Molty's answers, and hands what it sends to the link task. */
#include "local_voice.h"
#include "local_voice_proto.h"
#include "link_client.h"
#include "link_e2e.h"
#include "link_identity.h"
#include "link_protocol.h"
#include "link_noise.h"
#include "molty_board.h"
#include "mole_diag.h"
#include "network.h"
#include "mdns.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "lwip/sockets.h"
#include "lwip/netdb.h"
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>

#define SLOTS        48                /* 4.8 s of mic chunks waiting for the phone (a phone's turn has no relay copy) */
#define SLOT_SAMPLES 1600              /* one 100 ms chunk (link_audio.c rec_direct) */
#define PING_MS      5000
#define DEAD_MS      15000             /* nothing heard from the phone this long: the link is gone */
#define DIAL_MS      800

typedef struct {
    char job[LINK_STREAM_MAX];
    uint32_t seq, off;
    uint16_t n;
    bool end;
} slot_t;

static EXT_RAM_BSS_ATTR slot_t s_slot[SLOTS];   /* (PSRAM, as the rest of this link: internal RAM is the radio's) */
static int16_t *s_pcm;                 /* SLOTS * SLOT_SAMPLES, PSRAM */
static int s_head, s_count;
static SemaphoreHandle_t s_lock;
static SemaphoreHandle_t s_tx;         /* one writer at a time: the session's send counter, s_out, the socket */
static atomic_bool s_up, s_turns;
static int s_fd = -1;                  /* while up (under s_tx) */
static EXT_RAM_BSS_ATTR lv_session_t s_sess;
static char s_peer[16];                /* the phone's address while up (diagnostics) */
static uint8_t *s_out;                 /* one sealed record being written */
static uint8_t *s_rx;                  /* one record being read (a say's audio frame; a longer one: its own buffer) */
static TaskHandle_t s_task;
/* the frame offsets of the running listen (audio task only) */
static char s_job[LINK_STREAM_MAX];
static uint32_t s_seq, s_off;

bool local_voice_connected(void) { return atomic_load(&s_up); }
bool local_voice_takes_turns(void) { return atomic_load(&s_up) && atomic_load(&s_turns) && !link_e2e_is_private(); }

void local_voice_status(cJSON *j)
{
    cJSON *d = cJSON_AddObjectToObject(j, "direct");
    if (!d) return;
    const bool up = atomic_load(&s_up);
    cJSON_AddBoolToObject(d, "connected", up);
    cJSON_AddBoolToObject(d, "turns", local_voice_takes_turns());
    if (up) cJSON_AddStringToObject(d, "peer", s_peer);
    /* the task's stack never used so far, in bytes (flash safety: keep it above 1 KB) */
    if (s_task) cJSON_AddNumberToObject(d, "stack_free", uxTaskGetStackHighWaterMark(s_task));
}

void local_voice_frame(const char *job, const int16_t *pcm, size_t n, bool end)
{
    if (!s_lock || !job || n > SLOT_SAMPLES) return;
    if (strcmp(job, s_job)) { snprintf(s_job, sizeof(s_job), "%s", job); s_seq = 0; s_off = 0; }
    const uint32_t seq = s_seq++, off = s_off;
    s_off += (uint32_t)n * 2;
    if (!atomic_load(&s_up) || link_e2e_is_private()) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_count < SLOTS) {
        const int i = (s_head + s_count++) % SLOTS;
        slot_t *s = &s_slot[i];
        snprintf(s->job, sizeof(s->job), "%s", job);
        s->seq = seq; s->off = off; s->n = (uint16_t)n; s->end = end;
        if (n) memcpy(s_pcm + (size_t)i * SLOT_SAMPLES, pcm, n * 2);
    }   /* full: this frame goes by the relay only; its offset keeps the phone's copy in place */
    xSemaphoreGive(s_lock);
}

/* ── sockets ─────────────────────────────────────────────────────────────────────── */

static bool send_all(int fd, const uint8_t *p, size_t n)
{
    while (n) {
        const int w = send(fd, p, n, 0);
        if (w <= 0) return false;
        p += w; n -= (size_t)w;
    }
    return true;
}

static bool recv_all(int fd, uint8_t *p, size_t n)
{
    while (n) {
        const int r = recv(fd, p, n, 0);
        if (r <= 0) return false;
        p += r; n -= (size_t)r;
    }
    return true;
}

static bool put_record(int fd, const uint8_t *p, size_t n)
{
    const uint8_t len[2] = {(uint8_t)(n >> 8), (uint8_t)n};
    return n <= 0xFFFF && send_all(fd, len, 2) && send_all(fd, p, n);
}

/* A record of at most cap bytes; -1: the link failed or the phone broke the protocol. */
static int get_record(int fd, uint8_t *p, size_t cap)
{
    uint8_t len[2];
    if (!recv_all(fd, len, 2)) return -1;
    const size_t n = (size_t)len[0] << 8 | len[1];
    return n <= cap && recv_all(fd, p, n) ? (int)n : -1;
}

static int dial(uint32_t addr, uint16_t port)
{
    const int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0) return -1;
    struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = addr};
    const int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    int r = connect(fd, (struct sockaddr *)&to, sizeof(to));
    if (r < 0 && errno == EINPROGRESS) {
        fd_set w; FD_ZERO(&w); FD_SET(fd, &w);
        struct timeval tv = {.tv_sec = 0, .tv_usec = DIAL_MS * 1000};
        int err = 0; socklen_t el = sizeof(err);
        r = select(fd + 1, NULL, &w, NULL, &tv) == 1 && getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &el) == 0 && !err ? 0 : -1;
    }
    if (r < 0) { close(fd); return -1; }
    fcntl(fd, F_SETFL, flags);
    const int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    struct timeval tv = {.tv_sec = 2, .tv_usec = 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    return fd;
}

/* Both sides prove the key; then the session is open. */
static bool handshake(int fd, const uint8_t key[LV_KEY_BYTES], lv_session_t *s)
{
    uint8_t nm[LV_NONCE_BYTES], hello[LV_HELLO_BYTES], reply[LV_REPLY_BYTES], confirm[LV_TAG_BYTES];
    esp_fill_random(nm, sizeof(nm));
    lv_hello(nm, hello);
    const bool ok = put_record(fd, hello, sizeof(hello)) && get_record(fd, reply, sizeof(reply)) == (int)sizeof(reply) &&
                    lv_client_accept(key, nm, reply, sizeof(reply), confirm, s) && put_record(fd, confirm, sizeof(confirm));
    link_zeroize(confirm, sizeof(confirm));
    return ok;
}

/* Caller holds s_tx. A failed send shuts the socket: serve() sees it and ends the link. */
static bool send_sealed(uint8_t type, const uint8_t *body, size_t n)
{
    if (s_fd < 0) return false;
    const size_t m = lv_seal(&s_sess, type, body, n, s_out, LV_RECORD_MAX);
    if (m && put_record(s_fd, s_out, m)) return true;
    shutdown(s_fd, SHUT_RDWR);
    return false;
}

static bool send_text(const char *json)
{
    xSemaphoreTake(s_tx, portMAX_DELAY);
    const bool ok = send_sealed(LV_TEXT, (const uint8_t *)json, strlen(json));
    xSemaphoreGive(s_tx);
    return ok;
}

esp_err_t local_voice_send_json(const cJSON *j)
{
    if (!j || !s_tx || !atomic_load(&s_up)) return ESP_ERR_INVALID_STATE;
    char *text = cJSON_PrintUnformatted(j);
    if (!text) return ESP_ERR_NO_MEM;
    const bool ok = strlen(text) + 1 + LV_TAG_BYTES <= LV_RECORD_MAX && send_text(text);
    cJSON_free(text);
    return ok ? ESP_OK : ESP_FAIL;
}

/* The oldest queued frame, sealed and sent. 0 none queued, 1 sent, -1 the link failed. */
static int send_frame(void)
{
    xSemaphoreTake(s_tx, portMAX_DELAY);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (!s_count) { xSemaphoreGive(s_lock); xSemaphoreGive(s_tx); return 0; }
    const slot_t *f = &s_slot[s_head];
    /* the body goes after the type byte, where lv_seal leaves it in place */
    char *head = (char *)s_out + 1;
    const int h = snprintf(head, 200, "{\"s\":\"%s\",\"seq\":%u,\"kind\":\"pcm16\",\"rate\":16000,\"end\":%s,\"o\":%u}\n",
                           f->job, (unsigned)f->seq, f->end ? "true" : "false", (unsigned)f->off);
    const size_t n = f->n;
    if (h > 0 && h < 200) memcpy(head + h, s_pcm + (size_t)s_head * SLOT_SAMPLES, n * 2);
    s_head = (s_head + 1) % SLOTS; s_count--;
    xSemaphoreGive(s_lock);
    const int r = h <= 0 || h >= 200 ? 1 : send_sealed(LV_AUDIO, (const uint8_t *)head, (size_t)h + n * 2) ? 1 : -1;
    xSemaphoreGive(s_tx);
    return r;
}

/* A JSON message from the phone: its hello is the link's own; the rest (commands, hints, an end of
 * turn) goes to the link task, which owns the audio jobs. */
static void take_text(const uint8_t *body, int n)
{
    cJSON *j = cJSON_ParseWithLength((const char *)body, (size_t)n);
    const cJSON *t = cJSON_GetObjectItemCaseSensitive(j, "t");
    if (cJSON_IsString(t) && !strcmp(t->valuestring, "hello")) {
        const bool turns = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(j, "turns"));
        if (turns != atomic_exchange(&s_turns, turns)) mole_diag_event(false, "voice.direct turns=%d", turns);
    } else if (cJSON_IsString(t) && strcmp(t->valuestring, "pong")) link_client_post_local(body, (size_t)n, false);
    cJSON_Delete(j);
}

/* The link, until it fails: frames out, the phone's messages and audio in, a ping now and then. */
static void serve(int fd)
{
    int64_t heard = esp_timer_get_time(), pinged = heard;
    for (;;) {
        if (link_e2e_is_private()) return;
        int r;
        while ((r = send_frame()) > 0) {}
        if (r < 0) return;
        const int64_t now = esp_timer_get_time();
        if (now - heard > (int64_t)DEAD_MS * 1000) return;
        if (now - pinged > (int64_t)PING_MS * 1000) {
            if (!send_text("{\"t\":\"ping\"}")) return;
            pinged = now;
        }
        fd_set rd; FD_ZERO(&rd); FD_SET(fd, &rd);
        struct timeval tv = {.tv_sec = 0, .tv_usec = 20000};
        if (select(fd + 1, &rd, NULL, NULL, &tv) != 1) continue;
        uint8_t len[2];
        if (!recv_all(fd, len, 2)) return;
        const size_t n = (size_t)len[0] << 8 | len[1];
        uint8_t *rx = n <= LV_RECORD_MAX ? s_rx : heap_caps_malloc(n, MALLOC_CAP_SPIRAM);   /* (a long command: for it alone) */
        if (!rx) { mole_diag_event(true, "voice.direct record of %u bytes: no memory", (unsigned)n); return; }
        uint8_t type; const uint8_t *body;
        const int m = recv_all(fd, rx, n) ? lv_open(&s_sess, rx, n, &type, &body) : -1;
        if (m >= 0) {
            heard = esp_timer_get_time();
            if (type == LV_TEXT) take_text(body, m);
            else if (type == LV_AUDIO) link_client_post_local(body, (size_t)m, true);   /* a say's frame: the link task plays it */
        }
        if (rx != s_rx) free(rx);
        if (m < 0) return;
    }
}

/* ── finding the phone ──────────────────────────────────────────────────────────── */

typedef struct { uint32_t addr; uint16_t port; } peer_t;

/* Where the phone may be: the last one that answered, the Wi-Fi gateway (Molty on the phone's own
 * hotspot) and whoever advertises _molty-voice._tcp. A wrong one fails the key check. */
static int candidates(peer_t *out, int max, const peer_t *last)
{
    int n = 0;
    if (last->addr) out[n++] = *last;
    esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    esp_netif_ip_info_t ip;
    if (!sta || !esp_netif_is_netif_up(sta) || esp_netif_get_ip_info(sta, &ip) != ESP_OK || !ip.ip.addr) return 0;
    if (ip.gw.addr && ip.gw.addr != last->addr) out[n++] = (peer_t){ip.gw.addr, LV_PORT};
    mdns_result_t *res = NULL;
    if (mdns_query_ptr("_molty-voice", "_tcp", 1500, 4, &res) == ESP_OK) {
        for (mdns_result_t *r = res; r && n < max; r = r->next)
            for (mdns_ip_addr_t *a = r->addr; a && n < max; a = a->next)
                if (a->addr.type == ESP_IPADDR_TYPE_V4 && r->port && a->addr.u_addr.ip4.addr != last->addr)
                    out[n++] = (peer_t){a->addr.u_addr.ip4.addr, r->port};
        mdns_query_results_free(res);
    }
    return n;
}

/* addr is the Wi-Fi gateway: Molty is on the phone's own hotspot (a link over a shared home network is not) */
static bool is_gateway(uint32_t addr)
{
    esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    esp_netif_ip_info_t ip;
    return sta && esp_netif_get_ip_info(sta, &ip) == ESP_OK && ip.gw.addr && ip.gw.addr == addr;
}

static void lv_task(void *arg)
{
    (void)arg;
    peer_t last = {0};
    uint32_t wait_ms = 2000;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(wait_ms));
        uint8_t key[LV_KEY_BYTES];
        if (link_e2e_is_private() || !lv_key_parse(link_identity_voice_key(), key)) { wait_ms = 5000; continue; }
        peer_t c[6];
        const int n = candidates(c, 6, &last);
        bool served = false;
        for (int i = 0; i < n && !served; i++) {
            const int fd = dial(c[i].addr, c[i].port);
            if (fd < 0) continue;
            lv_session_t s;
            if (handshake(fd, key, &s)) {
                last = c[i];
                inet_ntoa_r(*(struct in_addr *)&c[i].addr, s_peer, sizeof(s_peer));
                mole_diag_event(false, "voice.direct up %s", s_peer);
                if (is_gateway(c[i].addr)) net_wifi_phone_here();   /* the phone is the access point: its hotspot, Molty's first */
                xSemaphoreTake(s_tx, portMAX_DELAY); s_sess = s; s_fd = fd; xSemaphoreGive(s_tx);
                atomic_store(&s_up, true);
                serve(fd);
                atomic_store(&s_up, false); atomic_store(&s_turns, false);
                xSemaphoreTake(s_tx, portMAX_DELAY); s_fd = -1; link_zeroize(&s_sess, sizeof(s_sess)); xSemaphoreGive(s_tx);
                xSemaphoreTake(s_lock, portMAX_DELAY); s_count = 0; xSemaphoreGive(s_lock);
                link_client_post_local(NULL, 0, false);   /* the phone's job, if one runs, ends; the relay takes the next turn */
                mole_diag_event(false, "voice.direct down stack_free=%u", (unsigned)uxTaskGetStackHighWaterMark(NULL));
                served = true;
            }
            link_zeroize(&s, sizeof(s));
            close(fd);
        }
        link_zeroize(key, sizeof(key));
        /* back soon after a link that worked; slower while nobody answers */
        wait_ms = served ? 1000 : wait_ms < 4000 ? 4000 : wait_ms < 30000 ? wait_ms * 2 : 30000;
        if (!served) last.addr = 0;
    }
}

esp_err_t local_voice_init(void)
{
    if (!molty_board_has(MOLTY_CAP_MIC)) return ESP_OK;
    s_lock = xSemaphoreCreateMutex();
    s_tx = xSemaphoreCreateMutex();
    s_pcm = heap_caps_malloc((size_t)SLOTS * SLOT_SAMPLES * 2, MALLOC_CAP_SPIRAM);
    s_out = heap_caps_malloc(LV_RECORD_MAX, MALLOC_CAP_SPIRAM);
    s_rx = heap_caps_malloc(LV_RECORD_MAX, MALLOC_CAP_SPIRAM);
    if (!s_lock || !s_tx || !s_pcm || !s_out || !s_rx) return ESP_ERR_NO_MEM;
    /* its stack in PSRAM: mDNS, sockets and cJSON need room, internal RAM is the fluid's (the console's
     * direct.stack_free shows what is left) */
    return xTaskCreatePinnedToCoreWithCaps(lv_task, "voice_direct", 6144, NULL, 3, &s_task, tskNO_AFFINITY, MALLOC_CAP_SPIRAM) == pdPASS
        ? ESP_OK : ESP_ERR_NO_MEM;
}
