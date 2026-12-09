#include "link_client.h"
#include "local_voice.h"
#include "link_identity.h"
#include "link_protocol.h"
#include "link_cmd.h"
#include "link_audio.h"
#include "link_pair.h"
#include "link_ask.h"
#include "link_e2e.h"
#include "self_update.h"
#include "molty_board.h"
#include "mole_creature.h"
#include "rhythm.h"
#include "wave.h"
#include "esp_system.h"
void atlas_clear(void);
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/idf_additions.h"
#include "esp_websocket_client.h"
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "esp_timer.h"
#include "esp_log.h"
#include "mole_diag.h"
#include "mole_fluid.h"
#include "log_upload.h"
#include "nvs.h"
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <stdatomic.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <fcntl.h>
#include <errno.h>
#include <sys/select.h>
#include <unistd.h>

#include "sdkconfig.h"
#include "power.h"
#define LINK_DEFAULT_URL CONFIG_MOLTY_DEFAULT_RELAY   /* main/Kconfig.projbuild */
#define LINK_USB_PROXY_HOST "10.13.37.2"
#ifndef LINK_USB_PROXY_PORT   /* host tests point it at a closed port: a voice-box proxy running on the test machine */
#define LINK_USB_PROXY_PORT 8788
#endif
static const char *TAG = "agent_link";
static char s_url[LINK_URL_MAX] = LINK_DEFAULT_URL;
static SemaphoreHandle_t s_config, s_send;
static esp_websocket_client_handle_t s_ws;
static QueueHandle_t s_rxq;
/* Protected by s_config. A late welcome belongs only to its session's relay. */
static bool s_confirmed;
static unsigned s_relay_generation;
static unsigned s_session_generation;
static atomic_bool s_reconnect, s_forget, s_forget_force, s_lost, s_auth, s_connected, s_via_usb, s_invite_req, s_enter_priv_req;
static atomic_uint s_close_code;
static bool s_ready;
static TaskHandle_t s_link_task;
/* Owned exclusively by the websocket callback; freed only after stop joins it. */
static uint8_t *s_rx;                            /* the message coming in: as big as it is (never the 64 KB limit) */
static size_t s_rx_cap;
static size_t s_rx_len, s_frame_offset;
static uint8_t s_opcode;
typedef struct { uint8_t *data; size_t len; uint8_t opcode; bool open; bool wake; bool local; } rx_msg_t;
/* what arrives while the link task runs one slow command: a skill's first scene reads and parses its package for 2-3 s
 * while the relay streams the line's audio (~18 messages a second). 8 overflowed, and an overflow drops the link */
#define LINK_RXQ_N 96
static atomic_uint s_rx_n, s_rx_drop, s_rx_most, s_turn_us;   /* link_rx_stats */

bool link_client_connected(void) { return atomic_load(&s_connected); }

void link_client_post_local(const void *data, size_t len, bool binary)
{
    if (!s_rxq) return;
    rx_msg_t m = {.len = len, .opcode = binary ? 2 : 1, .local = true};
    if (data && !(m.data = heap_caps_malloc(len + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT))) return;   /* like the relay's (s_rx) */
    if (data) memcpy(m.data, data, len);
    /* it waits out a busy link task (a relay reconnect with no internet can hold it a few seconds): the phone's
     * TCP backs up meanwhile, and a say is late rather than cut by a missing frame */
    if (xQueueSend(s_rxq, &m, pdMS_TO_TICKS(binary ? 5000 : 2000)) != pdTRUE) free(m.data);
}

/* Link task: the command running now came by the direct link; its answer goes back there. */
static bool s_cmd_local;
bool link_client_cmd_local(void) { return s_cmd_local; }

esp_err_t link_send_reply(bool local, const cJSON *j) { return local ? local_voice_send_json(j) : link_send_json(j); }

void link_rx_stats(link_rx_stats_t *out)
{
    out->msgs = atomic_exchange(&s_rx_n, 0); out->drops = atomic_exchange(&s_rx_drop, 0);
    out->most = atomic_exchange(&s_rx_most, 0); out->turn_ms = atomic_exchange(&s_turn_us, 0) / 1000;
}

static void at_most(atomic_uint *v, unsigned x)
{
    unsigned was = atomic_load(v);
    while (x > was && !atomic_compare_exchange_weak(v, &was, x)) {}
}

/* ── activity log uploads (docs/AGENT-LINK.md "Activity log"; link task only) ──
 * The relay's welcome says whether it takes {"t":"log"} frames (log.max_lines; an older
 * relay sends no `log`: nothing is uploaded) and its wall clock (`now`: the time sync for
 * the lines' uptime stamps). After each welcome: the previous boot's lines once per boot,
 * then this boot's backlog since the last frame sent (at most 2 frames, newest); then new
 * lines whenever a job ends. One frame per LOG_UPLOAD_GAP_MS at most. The relay dedupes by
 * (boot, seq), so a frame lost with the socket is simply sent again. */
static int s_log_max;                 /* welcome.log.max_lines; 0 = this relay takes no uploads */
static uint32_t s_log_cur, s_prev_cur;
static bool s_log_due, s_log_first, s_prev_done, s_prev_first = true;
static int64_t s_log_last;

static void log_welcome(const cJSON *j, int64_t now_us)
{
    const cJSON *wall = cJSON_GetObjectItemCaseSensitive(j, "now");
    if (cJSON_IsNumber(wall) && wall->valuedouble > 0) mole_diag_link_sync((uint32_t)(now_us / 1000), (int64_t)wall->valuedouble);
    if (link_e2e_is_private()) { s_log_max = 0; s_log_due = false; return; }
    const cJSON *max = cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(j, "log"), "max_lines");
    s_log_max = !cJSON_IsNumber(max) || max->valuedouble < 1 ? 0
              : max->valuedouble > LOG_UPLOAD_LINES_MAX ? LOG_UPLOAD_LINES_MAX : (int)max->valuedouble;
    s_log_due = s_log_first = s_log_max > 0;
}

static void log_upload(int64_t now_us)
{
    if (link_e2e_is_private()) return;
    if (mole_diag_log_take_request()) s_log_due = true;   /* a job ended */
    if (!link_client_connected() || s_log_max <= 0 || now_us - s_log_last < LOG_UPLOAD_GAP_MS * 1000LL) return;
    cJSON *f = NULL;
    uint32_t *cur = NULL, save = 0;
    bool *first = NULL;
    if (!s_prev_done) {
        cur = &s_prev_cur; save = *cur; first = &s_prev_first;
        f = mole_diag_log_prev_frame(cur, s_log_max, s_prev_first ? 2 * s_log_max : 0);
        s_prev_first = false;
        if (!f) s_prev_done = true;
    }
    if (!f && s_log_due) {
        cur = &s_log_cur; save = *cur; first = &s_log_first;
        f = mole_diag_log_frame(cur, s_log_max, s_log_first ? 2 * s_log_max : 0);
        s_log_first = false;
        if (!f) s_log_due = false;
    }
    if (!f) return;
    s_log_last = now_us;
    esp_err_t se = link_send_json(f);
    if (se != ESP_OK) {
        if (se == ESP_ERR_INVALID_STATE && link_e2e_is_private()) {
            s_log_max = 0; s_log_due = false;
        } else {
            *cur = save; *first = true; atomic_store(&s_lost, true);   /* again after the reconnect */
        }
    }
    cJSON_Delete(f);
}

/* A write or mid-frame read that times out ends the session (the component aborts: a frame half
 * sent cannot be resumed), so these outlast a radio stall and let TCP retransmit through it. At
 * 2 s / 5 s a dip to -90 dBm killed the socket and the speech with it. Dead links still die: a
 * lost peer fails the next write, and pongs time out at 40 s. */
#define LINK_SEND_TIMEOUT_MS    10000
#define LINK_NETWORK_TIMEOUT_MS 15000

/* Classify outgoing JSON frames: fail-closed default marks unknown types as legacy-only. */
static bool link_frame_legacy_only(const cJSON *j)
{
    const cJSON *t = cJSON_GetObjectItemCaseSensitive(j, "t");
    if (!cJSON_IsString(t) || !t->valuestring[0]) return true;
    const char *ts = t->valuestring;
    if (!strcmp(ts, "ping") || !strcmp(ts, "pong") || !strcmp(ts, "forget") ||
        !strcmp(ts, "invite_id") || !strcmp(ts, "pair.offer") ||
        !strcmp(ts, "slot.revoke") || !strcmp(ts, "res")) {
        return false;
    }
    if (!strcmp(ts, "hello")) {
        return cJSON_GetObjectItemCaseSensitive(j, "link_code") != NULL ||
               cJSON_GetObjectItemCaseSensitive(j, "resume") != NULL;
    }
    if (!strcmp(ts, "pair.result")) {
        if (cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(j, "ok"))) {
            const cJSON *rcpt = cJSON_GetObjectItemCaseSensitive(j, "receipt");
            return !cJSON_IsString(rcpt) || !rcpt->valuestring[0];
        }
        return false;
    }
    if (!strcmp(ts, "evt")) {
        const cJSON *sealed = cJSON_GetObjectItemCaseSensitive(j, "sealed");
        if (cJSON_IsString(sealed) && sealed->valuestring[0]) return false;
        const cJSON *name = cJSON_GetObjectItemCaseSensitive(j, "name");
        if (!cJSON_IsString(name) || !name->valuestring[0]) return true;
        const char *ns = name->valuestring;
        if (!strcmp(ns, "tap") || !strcmp(ns, "button") || !strcmp(ns, "dnd") ||
            !strcmp(ns, "creature") || !strcmp(ns, "update")) {
            return false;
        }
        if (!strcmp(ns, "shake")) {
            const cJSON *data = cJSON_GetObjectItemCaseSensitive(j, "data");
            return cJSON_IsObject(data) &&
                   (cJSON_GetObjectItemCaseSensitive(data, "listen") != NULL ||
                    cJSON_GetObjectItemCaseSensitive(data, "job") != NULL);
        }
        return true;
    }
    return true;
}

static esp_err_t send_data(const void *data, size_t len, bool binary, bool legacy_only)
{
    if (!s_send || !data) return ESP_ERR_INVALID_STATE;
    xSemaphoreTake(s_send, portMAX_DELAY);
    if (legacy_only && link_e2e_is_private()) {
        xSemaphoreGive(s_send);
        return ESP_ERR_INVALID_STATE;
    }
    int n = -1;
    if (s_ws && esp_websocket_client_is_connected(s_ws)) {
        n = binary ? esp_websocket_client_send_bin(s_ws, data, (int)len, pdMS_TO_TICKS(LINK_SEND_TIMEOUT_MS))
                   : esp_websocket_client_send_text(s_ws, data, (int)len, pdMS_TO_TICKS(LINK_SEND_TIMEOUT_MS));
    }
    xSemaphoreGive(s_send);
    if (n != (int)len) mole_diag_event(true, "link.send_fail %s len=%u n=%d", binary ? "bin" : "text", (unsigned)len, n);
    return n == (int)len ? ESP_OK : ESP_FAIL;
}

esp_err_t link_send_binary(const void *data, size_t len) { return send_data(data, len, true, true); }
esp_err_t link_send_json(const cJSON *j)
{
    if (!j) return ESP_ERR_INVALID_ARG;
    const bool legacy_only = link_frame_legacy_only(j);
    char *body = cJSON_PrintUnformatted(j);
    if (!body) return ESP_ERR_NO_MEM;
    esp_err_t e = send_data(body, strlen(body), false, legacy_only);
    free(body);
    return e;
}

static void websocket_event(void *arg, esp_event_base_t base, int32_t id, void *event)
{
    (void)arg; (void)base;
    esp_websocket_event_data_t *d = event;
    if (d && d->close_status_code >= LINK_CLOSE_MALFORMED && d->close_status_code <= LINK_CLOSE_FORGOTTEN) {
        atomic_store(&s_close_code, d->close_status_code);
        if (d->close_status_code == LINK_CLOSE_AUTH_FAILED) atomic_store(&s_auth, true);
    }
    if (id == WEBSOCKET_EVENT_DISCONNECTED || id == WEBSOCKET_EVENT_CLOSED || id == WEBSOCKET_EVENT_ERROR) {
        if (!atomic_load(&s_lost)) {
            /* transport/TLS detail is in the ring already: esp-tls + websocket_client ESP_LOGE lines */
            if (id == WEBSOCKET_EVENT_ERROR && d)
                mole_diag_event(true, "link.ws_cause type=%d sock_errno=%d tls=0x%x", (int)d->error_handle.error_type,
                                d->error_handle.esp_transport_sock_errno, (unsigned)d->error_handle.esp_tls_stack_err);
            mole_diag_event(true, "link.ws_%s close=%u",
                            id == WEBSOCKET_EVENT_ERROR ? "error" : id == WEBSOCKET_EVENT_CLOSED ? "closed" : "disconnected",
                            atomic_load(&s_close_code));
        }
        atomic_store(&s_lost, true); atomic_store(&s_connected, false); return;
    }
    if (id == WEBSOCKET_EVENT_CONNECTED) {
        mole_diag_event(false, "link.ws_open");
        rx_msg_t m = {.open = true};
        if (xQueueSend(s_rxq, &m, 0) != pdTRUE) atomic_store(&s_lost, true);
        return;
    }
    if (id != WEBSOCKET_EVENT_DATA) return;
    if (d->op_code == 8) {
        if (d->data_len >= 2) {
            unsigned code = ((uint8_t)d->data_ptr[0] << 8) | (uint8_t)d->data_ptr[1];
            atomic_store(&s_close_code, code);
            if (code == LINK_CLOSE_AUTH_FAILED) atomic_store(&s_auth, true);
        }
        mole_diag_event(true, "link.close_frame code=%u", atomic_load(&s_close_code));
        atomic_store(&s_connected, false); atomic_store(&s_lost, true); return;
    }
    if (d->op_code > 2) return; /* native WebSocket ping/pong handled by component */
    if (d->payload_offset == 0) {
        s_frame_offset = 0;
        if (d->op_code == 1 || d->op_code == 2) {
            if (s_opcode) { atomic_store(&s_lost, true); return; }
            s_opcode = d->op_code; s_rx_len = 0;
        } else if (!s_opcode) { atomic_store(&s_lost, true); return; }
    }
    size_t limit = s_opcode == 1 ? LINK_TEXT_MAX : LINK_MESSAGE_MAX;
    if (d->data_len < 0 || d->payload_len < 0 || d->payload_offset < 0 ||
        (size_t)d->payload_offset != s_frame_offset ||
        (size_t)d->data_len + s_frame_offset > (size_t)d->payload_len ||
        (size_t)d->payload_len > limit - s_rx_len + s_frame_offset ||
        (size_t)d->data_len > limit - s_rx_len) {
        atomic_store(&s_lost, true); return;
    }
    const size_t need = s_rx_len - s_frame_offset + (size_t)d->payload_len + 1;   /* before this frame, it whole, a nul */
    if (need > s_rx_cap) {
        uint8_t *p = heap_caps_realloc(s_rx, need, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!p) { atomic_store(&s_lost, true); return; }
        s_rx = p; s_rx_cap = need;
    }
    memcpy(s_rx + s_rx_len, d->data_ptr, d->data_len);
    s_rx_len += d->data_len; s_frame_offset += d->data_len;
    if (d->fin && s_frame_offset == (size_t)d->payload_len) {
        s_rx[s_rx_len] = 0;
        rx_msg_t m = {.data = s_rx, .len = s_rx_len, .opcode = s_opcode};
        if (xQueueSend(s_rxq, &m, pdMS_TO_TICKS(750)) != pdTRUE) { free(s_rx); atomic_store(&s_lost, true); atomic_fetch_add(&s_rx_drop, 1); }
        else { atomic_fetch_add(&s_rx_n, 1); at_most(&s_rx_most, (unsigned)uxQueueMessagesWaiting(s_rxq)); }
        s_rx = NULL; s_rx_cap = s_rx_len = 0; s_opcode = 0;
    }
}

static bool wifi_ready(void)
{
    esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    esp_netif_ip_info_t ip;
    wifi_ap_record_t ap;
    return sta && esp_netif_is_netif_up(sta) && esp_netif_get_ip_info(sta, &ip) == ESP_OK
        && ip.ip.addr && esp_wifi_sta_get_ap_info(&ap) == ESP_OK;
}

void link_client_health(bool *wifi, bool *relay, bool *auth_failed)
{
    *wifi = wifi_ready();
    *relay = link_client_connected();
    *auth_failed = atomic_load(&s_auth);
}

static bool usb_proxy_probe(void)
{
    int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_IP);
    if (fd < 0) return false;
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    struct sockaddr_in dst = {
        .sin_family = AF_INET,
        .sin_port = htons(LINK_USB_PROXY_PORT),
    };
    dst.sin_addr.s_addr = inet_addr(LINK_USB_PROXY_HOST);
    int r = connect(fd, (struct sockaddr *)&dst, sizeof(dst));
    bool ok = (r == 0);
    if (!ok && errno == EINPROGRESS) {
        fd_set wfds;
        FD_ZERO(&wfds);
        FD_SET(fd, &wfds);
        struct timeval tv = {.tv_sec = 0, .tv_usec = 150000};
        if (select(fd + 1, NULL, &wfds, NULL, &tv) > 0) {
            int err = 0;
            socklen_t len = sizeof(err);
            if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 && err == 0) ok = true;
        }
    }
    close(fd);
    return ok;
}

static void disconnect(const char *why)
{
    mole_diag_event(true, "link.disconnect why=%s close=%u int_free=%u", why, atomic_load(&s_close_code),
                    (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    link_audio_link_down();   /* before it reads as down: a flushing listen must not take it for the end */
    atomic_store(&s_connected, false);
    atomic_store(&s_via_usb, false);
    xSemaphoreTake(s_send, portMAX_DELAY);
    esp_websocket_client_handle_t ws = s_ws; s_ws = NULL;
    xSemaphoreGive(s_send);
    if (ws) { esp_websocket_client_stop(ws); esp_websocket_client_destroy(ws); }
    free(s_rx); s_rx = NULL; s_rx_cap = s_rx_len = 0; s_opcode = 0;
    rx_msg_t m;
    for (unsigned n = uxQueueMessagesWaiting(s_rxq); n && xQueueReceive(s_rxq, &m, 0) == pdTRUE; n--) {
        if (m.local && xQueueSend(s_rxq, &m, 0) == pdTRUE) continue;   /* the phone's (direct link): still due */
        free(m.data);
    }
    link_audio_relay_adopts(false);
    link_pair_cancel(); link_ask_cancel();   /* link down: no event */
}

static esp_err_t connect_session(bool via_usb)
{
    char uri[LINK_URL_MAX + 64];
    xSemaphoreTake(s_config, portMAX_DELAY);
    s_session_generation = s_relay_generation;
    if (via_usb)
        snprintf(uri, sizeof(uri), "ws://%s:%d/v1/device?id=%s", LINK_USB_PROXY_HOST, LINK_USB_PROXY_PORT, link_identity_id());
    else
        snprintf(uri, sizeof(uri), "%s/v1/device?id=%s", s_url, link_identity_id());
    xSemaphoreGive(s_config);
    esp_websocket_client_config_t cfg = {
        .uri = uri, .disable_auto_reconnect = true,
        .crt_bundle_attach = via_usb ? NULL : esp_crt_bundle_attach,
        .task_stack = 6144, .buffer_size = 4096,
        /* below the fluid (2): a TLS handshake is ~1 s of pure CPU, and at the
         * component's default prio 5 it froze sim + panel for 1050 ms on every
         * (re)connect (/api/diag stall.sim gap=1050ms, websocket_task 100%). */
        .task_prio = 1,
        .network_timeout_ms = LINK_NETWORK_TIMEOUT_MS, .ping_interval_sec = 20, .pingpong_timeout_sec = 40,
    };
    esp_websocket_client_handle_t ws = esp_websocket_client_init(&cfg);
    if (!ws) return ESP_ERR_NO_MEM;
    esp_err_t e = esp_websocket_register_events(ws, WEBSOCKET_EVENT_ANY, websocket_event, NULL);
    if (e != ESP_OK) { esp_websocket_client_destroy(ws); return e; }
    xSemaphoreTake(s_send, portMAX_DELAY); s_ws = ws; xSemaphoreGive(s_send);
    atomic_store(&s_lost, false);
    atomic_store(&s_close_code, 0);
    mole_diag_event(false, "link.connect via=%s int_free=%u", via_usb ? "usb" : "wifi",
                    (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    return esp_websocket_client_start(ws);
}

static const char *error_code(esp_err_t e)
{
    switch (e) {
    case ESP_ERR_INVALID_ARG: return "invalid_args";
    case ESP_ERR_INVALID_STATE: return "busy";
    case ESP_ERR_NOT_FOUND: return "unknown_command";
    case ESP_ERR_NOT_SUPPORTED: return "unsupported";   /* this board lacks the hardware */
    case ESP_ERR_NO_MEM: return "oom";
    case LINK_CMD_REFUSED: return link_cmd_refusal();   /* the handler's own code */
    default: return "device_error";
    }
}

static void command(const cJSON *j)
{
    cJSON *id = cJSON_GetObjectItemCaseSensitive(j, "id");
    cJSON *name = cJSON_GetObjectItemCaseSensitive(j, "name");
    cJSON *args = cJSON_GetObjectItemCaseSensitive(j, "args");
    if (!cJSON_IsString(id) || strlen(id->valuestring) > 128) return;
    cJSON *empty = NULL, *result = NULL;
    if (!args) { empty = cJSON_CreateObject(); args = empty; }
    int64_t t0 = esp_timer_get_time();
    esp_err_t e = cJSON_IsString(name) ? link_cmd_run(name->valuestring, args, &result) : ESP_ERR_INVALID_ARG;
    mole_diag_event(e != ESP_OK, "link.cmd %s -> %s %ums", cJSON_IsString(name) ? name->valuestring : "?",
                    e == ESP_OK ? "ok" : error_code(e), (unsigned)((esp_timer_get_time() - t0) / 1000));
    cJSON_Delete(empty);
    cJSON *res = cJSON_CreateObject();
    if (!res) { cJSON_Delete(result); return; }
    cJSON_AddStringToObject(res, "t", "res"); cJSON_AddStringToObject(res, "id", id->valuestring);
    cJSON_AddBoolToObject(res, "ok", e == ESP_OK);
    if (e == ESP_OK) cJSON_AddItemToObject(res, "result", result ? result : cJSON_CreateObject());
    else { cJSON_Delete(result); cJSON_AddStringToObject(res, "error", error_code(e)); }
    link_send_reply(s_cmd_local, res); cJSON_Delete(res);
}

/* Link task: a message from the phone by the direct link (local_voice.h); NULL data: that link is down. */
static void take_local(const rx_msg_t *m)
{
    if (!m->data) { link_audio_direct_down(); return; }
    if (link_e2e_is_private()) return;
    if (m->opcode == 2) { link_audio_receive(m->data, m->len, true); return; }
    cJSON *j = cJSON_ParseWithLength((const char *)m->data, m->len);
    const cJSON *t = cJSON_GetObjectItemCaseSensitive(j, "t"), *name = cJSON_GetObjectItemCaseSensitive(j, "name");
    if (!cJSON_IsString(t)) { cJSON_Delete(j); return; }
    if (!strcmp(t->valuestring, "cmd")) {
        /* the phone runs turns and scenes, never the device's packages, identity or pairing */
        const bool allowed = cJSON_IsString(name) && strncmp(name->valuestring, "pkg.", 4) && !cJSON_GetObjectItemCaseSensitive(j, "sealed");
        const cJSON *id = cJSON_GetObjectItemCaseSensitive(j, "id");
        if (allowed) { s_cmd_local = true; command(j); s_cmd_local = false; }
        else if (cJSON_IsString(id) && strlen(id->valuestring) <= 128) {
            cJSON *res = cJSON_CreateObject();
            cJSON_AddStringToObject(res, "t", "res"); cJSON_AddStringToObject(res, "id", id->valuestring);
            cJSON_AddBoolToObject(res, "ok", false); cJSON_AddStringToObject(res, "error", "forbidden");
            link_send_reply(true, res); cJSON_Delete(res);
        }
    } else if (!strcmp(t->valuestring, "hint")) {
        const cJSON *hj = cJSON_GetObjectItemCaseSensitive(j, "job"), *hk = cJSON_GetObjectItemCaseSensitive(j, "k");
        if (cJSON_IsString(hj) && cJSON_IsString(hk)) link_audio_hint(hj->valuestring, hk->valuestring);
    } else if (!strcmp(t->valuestring, "stt.turn_end")) link_audio_direct_turn_end(j);
    cJSON_Delete(j);
}

static bool send_hello(char announced[9], char announced_inv[17], const char *proxy_relay)
{
    xSemaphoreTake(s_config, portMAX_DELAY);
    const bool current = s_session_generation == s_relay_generation &&
                         (!proxy_relay || !strcmp(proxy_relay, s_url));
    cJSON *hello = current ? link_identity_hello() : NULL;
    if (hello) {
        if (!link_e2e_is_private()) {
            link_audio_resume_hello(hello);
            strcpy(announced, link_identity_code());
        } else {
            announced[0] = 0;
        }
        snprintf(announced_inv, 17, "%s", link_e2e_invite_id());
    }
    xSemaphoreGive(s_config);
    const bool sent = hello && link_send_json(hello) == ESP_OK;
    cJSON_Delete(hello);
    return sent;
}

static void e2e_invite_reveal_done(int index, const char *reason)
{
    (void)reason;
    if (index == 0) link_e2e_invite_reveal_grant();
}

static bool e2e_can_accept_pair(void)
{
    return molty_board_has(MOLTY_CAP_TOUCH) || molty_board_has(MOLTY_CAP_BTN_ACCEPT);
}

static bool e2e_has_touch(void)
{
    return molty_board_has(MOLTY_CAP_TOUCH);
}

static void wake_link_task(void)
{
    if (!s_rxq) return;
    rx_msg_t m = { .wake = true };
    (void)xQueueSend(s_rxq, &m, 0);
}

static void e2e_enter_private_link_task(void)
{
    s_log_max = 0;
    s_log_due = false;
    link_cmd_marks_clear();
    link_ask_cancel();
    mole_fluid_set_text("", 0);
    mole_fluid_scene(MOLE_SCENE_CLEAR, NULL);
    atlas_clear();
    rhythm_clear_library();
    wave_clear_library();
}

static void e2e_on_enter_private(void)
{
    /* Discard queued mic PCM and stop audio immediately from any task. */
    link_audio_enter_private();
    /* Synchronize with outgoing binary writes: any in-flight send_bin finishes before
     * this returns, and any later send_bin sees link_e2e_is_private() under s_send. */
    if (s_send) {
        xSemaphoreTake(s_send, portMAX_DELAY);
        xSemaphoreGive(s_send);
    }
    if (!s_link_task || xTaskGetCurrentTaskHandle() == s_link_task) {
        e2e_enter_private_link_task();
    } else {
        /* Serialize link_task-owned state (ask/marks/log) onto link_task. */
        atomic_store(&s_enter_priv_req, true);
        wake_link_task();
    }
}

static void e2e_on_cancel_ask_for_kid(const uint8_t kid[LINK_SEAL_KID_BYTES])
{
    link_ask_cancel_for_kid(kid);
    wake_link_task();
}

static void e2e_on_uncertain_restart(void)
{
    mole_fluid_set_text("save failed, restarting", 23);
    mole_creature_state_set("{\"state\":\"text\"}");
    vTaskDelay(pdMS_TO_TICKS(250));
    esp_restart();
}

static esp_err_t e2e_on_open_private_ask(const link_e2e_ask_req_t *req)
{
    const char *labels[5];
    for (int i = 0; i < req->n_options && i < 5; i++) labels[i] = req->labels[i];
    return link_ask_open_private(req->kid, req->rid, req->job, req->title,
                                 labels, req->colors, req->n_options, req->timeout_ms);
}

static void e2e_on_diag(bool important, const char *msg)
{
    mole_diag_event(important, "%s", msg ? msg : "");
}

static const link_e2e_ops_t s_e2e_ops = {
    .send_json = link_send_json,
    .is_connected = link_client_connected,
    .image_valid = self_update_image_valid,
    .device_id = link_identity_id,
    .now_us = esp_timer_get_time,
    .can_accept_pair = e2e_can_accept_pair,
    .has_touch = e2e_has_touch,
    .on_enter_private = e2e_on_enter_private,
    .on_show_pair_prompt = link_ui_show_pair_private,
    .on_close_pair_prompt = link_pair_ui_close,
    .on_uncertain_restart = e2e_on_uncertain_restart,
    .on_show_cmd = link_cmd_show_text_marks,
    .on_open_private_ask = e2e_on_open_private_ask,
    .on_cancel_ask_for_kid = e2e_on_cancel_ask_for_kid,
    .on_private_status = link_cmd_private_status,
    .on_dispatch_cmd = link_cmd_run,
    .on_diag = e2e_on_diag,
};

static void link_task(void *arg)
{
    (void)arg;
    bool session = false, via_usb = false, hello_sent = false;
    unsigned backoff = 1;
    int64_t next = 0, started = 0, last_ping = 0, last_pong = 0, forget_deadline = 0;
    int64_t usb_retry_after = 0;
    char announced[9] = "";
    char announced_inv[17] = "";
    unsigned creature_sent = 0;   /* the creature's generation the relay has (link_cmd_creature_frame) */
    unsigned dnd_sent = 0;        /* the do-not-disturb generation the relay has (power_dnd_gen) */
    for (;;) {
        int64_t now = esp_timer_get_time();
        bool reset = atomic_exchange(&s_reconnect, false);
        const bool forgetting = atomic_load(&s_forget);
        if (forgetting && (atomic_load(&s_forget_force) || (hello_sent && atomic_load(&s_close_code) == LINK_CLOSE_FORGOTTEN))) {
            if (session) disconnect("forget");
            session = false; via_usb = false;
            xSemaphoreTake(s_config, portMAX_DELAY);
            esp_err_t e = link_identity_forget();
            if (e == ESP_OK) {
                strcpy(s_url, LINK_DEFAULT_URL);
                link_identity_select_relay(s_url);
                s_confirmed = false;
                s_relay_generation++;
                atomic_store(&s_forget_force, false);
                atomic_store(&s_forget, false);
            }
            xSemaphoreGive(s_config);
            if (e != ESP_OK) ESP_LOGE(TAG, "forget failed: %s", esp_err_to_name(e));
            reset = true;
        }
        if (forgetting && !reset && link_client_connected() && !forget_deadline) {
            cJSON *j = link_forget_frame();
            if (!j || link_send_json(j) != ESP_OK) atomic_store(&s_lost, true);
            cJSON_Delete(j);
            forget_deadline = esp_timer_get_time() + 3000000;
        }
        if (forget_deadline && now >= forget_deadline) atomic_store(&s_lost, true);
        if (reset) {
            if (session) disconnect("reset");
            session = false; via_usb = false; hello_sent = false; usb_retry_after = 0;
            forget_deadline = 0; next = now; backoff = 1; atomic_store(&s_auth, false);
            atomic_store(&s_close_code, 0);
        }
        xSemaphoreTake(s_config, portMAX_DELAY);
        if (!forgetting) link_pair_tick();
        xSemaphoreGive(s_config);
        if (atomic_exchange(&s_enter_priv_req, false)) {
            e2e_enter_private_link_task();
        }
        link_e2e_tick();
        if (atomic_exchange(&s_invite_req, false)) {
            static const char *const k_labels[2] = { "accept", "reject" };
            link_ask_open("invite-reveal", "SHOW INVITE?", "tap accept to show secret",
                          k_labels, NULL, 2, 30000, e2e_invite_reveal_done);
        }
        link_audio_tick();
        link_ask_tick();
        link_cmd_marks_tick();
        if (!link_e2e_is_private()) {
            xSemaphoreTake(s_config, portMAX_DELAY);
            link_identity_tick();
            bool rotated = strcmp(announced, link_identity_code()) != 0;
            cJSON *code = link_client_connected() && !forgetting && rotated ? link_code_frame(link_identity_code()) : NULL;
            char current_code[9]; strcpy(current_code, link_identity_code());
            xSemaphoreGive(s_config);
            if (code) {
                if (link_send_json(code) == ESP_OK) strcpy(announced, current_code);
                else atomic_store(&s_lost, true);
                cJSON_Delete(code);
            }
        }
        if (link_client_connected() && !forgetting) {
            const char *cur_inv = link_e2e_invite_id();
            if (cur_inv && cur_inv[0] && strcmp(announced_inv, cur_inv) != 0) {
                cJSON *invf = cJSON_CreateObject();
                if (invf) {
                    cJSON_AddStringToObject(invf, "t", "invite_id");
                    cJSON_AddStringToObject(invf, "invite_id", cur_inv);
                    if (link_send_json(invf) == ESP_OK) snprintf(announced_inv, sizeof(announced_inv), "%s", cur_inv);
                    else atomic_store(&s_lost, true);
                    cJSON_Delete(invf);
                }
            }
        }
        if (link_client_connected() && !forgetting) {   /* the creature on screen, after each welcome and each change */
            unsigned gen = creature_sent;
            cJSON *cf = link_cmd_creature_frame(&gen);
            if (cf && link_send_json(cf) == ESP_OK) creature_sent = gen;
            else if (cf) atomic_store(&s_lost, true);
            cJSON_Delete(cf);
            const unsigned dg = power_dnd_gen();
            if (dg != dnd_sent) {             /* do not disturb, likewise */
                cJSON *df = link_evt_dnd_frame(power_dnd());
                if (df && link_send_json(df) == ESP_OK) dnd_sent = dg;
                else if (df) atomic_store(&s_lost, true);
                cJSON_Delete(df);
            }
        }
        bool online = via_usb || wifi_ready();
        if (session && (!online || atomic_load(&s_lost) ||
            (!link_client_connected() && now - started > 15000000) ||
            (link_client_connected() && now - last_pong > 45000000))) {
            disconnect(!online ? "wifi" : atomic_load(&s_lost) ? "lost" :
                       !link_client_connected() ? "no_welcome_15s" : "pong_timeout_45s");
            if (via_usb && !hello_sent) usb_retry_after = now + 60000000;
            session = false; via_usb = false; forget_deadline = 0;
            if (hello_sent && atomic_load(&s_close_code) == LINK_CLOSE_BOUND_ID_REQUIRED) {
                xSemaphoreTake(s_config, portMAX_DELAY);
                if (s_session_generation == s_relay_generation && !s_confirmed && link_identity_bind_id(s_url) == ESP_OK) {
                    s_relay_generation++;
                }
                xSemaphoreGive(s_config);
            }
            next = esp_timer_get_time() + (int64_t)link_retry_seconds(
                atomic_load(&s_auth) ? LINK_CLOSE_AUTH_FAILED : atomic_load(&s_close_code), backoff) * 1000000;
            backoff = backoff < 32 ? backoff * 2 : 60;
        }
        if (!session && now >= next) {
            const bool wifi = wifi_ready();
            const bool use_usb = (now >= usb_retry_after || !wifi) && usb_proxy_probe();
            if (use_usb || wifi) {
                session = true; via_usb = use_usb; hello_sent = false; started = now;
                atomic_store(&s_via_usb, use_usb);
                if (connect_session(use_usb) != ESP_OK) atomic_store(&s_lost, true);
            }
        }
        rx_msg_t m;
        const int64_t w0 = esp_timer_get_time();
        const bool got = xQueueReceive(s_rxq, &m, pdMS_TO_TICKS(50)) == pdTRUE;
        const int64_t w1 = esp_timer_get_time();
        if (got) {
            if (m.wake) {
                /* Control wakeup (revoke/forget/private switch): drained at top of next loop. */
            } else if (m.local) {
                take_local(&m);   /* the phone by the direct voice link (local_voice.h) */
            } else if (m.open) {
                if (!via_usb) {
                    hello_sent = send_hello(announced, announced_inv, NULL);
                    if (!hello_sent) atomic_store(&s_lost, true);
                }
            } else if (m.opcode == 2) {
                if (link_client_connected() && !link_e2e_is_private()) link_audio_receive(m.data, m.len, false);
            } else if (m.opcode == 1 && !memchr(m.data, 0, m.len)) {
                if (!link_json_nesting_ok((const char *)m.data, m.len, LINK_JSON_PARSE_MAX_DEPTH)) {
                    mole_diag_event(true, "link.rx_nest len=%u", (unsigned)m.len);
                } else {
                    cJSON *j = cJSON_ParseWithOpts((char *)m.data, NULL, true);
                    cJSON *t = cJSON_GetObjectItemCaseSensitive(j, "t");
                    if (cJSON_IsString(t)) {
                        if (via_usb && !hello_sent && !strcmp(t->valuestring, "proxy.ready")) {
                            const cJSON *relay = cJSON_GetObjectItemCaseSensitive(j, "relay_url");
                            hello_sent = cJSON_IsString(relay) && send_hello(announced, announced_inv, relay->valuestring);
                            if (!hello_sent) atomic_store(&s_lost, true);
                        } else if (hello_sent && !strcmp(t->valuestring, "welcome")) {
                            xSemaphoreTake(s_config, portMAX_DELAY);
                            const bool current = s_session_generation == s_relay_generation;
                            if (current) {
                                s_confirmed = true;
                                atomic_store(&s_connected, true); atomic_store(&s_auth, false);
                            }
                            xSemaphoreGive(s_config);
                            if (!current) { cJSON_Delete(j); free(m.data); continue; }
                            mole_diag_event(false, "link.welcome after %ums", (unsigned)((now - started) / 1000));
                            self_update_welcomed();   /* no-op: local validation marks valid without relay */
                            mole_fluid_allow_internal();   /* the network holds its RAM now: the fluid may take what is left */
                            if (!link_e2e_is_private()) {
                                link_audio_relay_adopts(link_welcome_has(j, LINK_FEATURE_ADOPT));   /* shake to talk */
                                link_audio_resume_welcome(j);
                            } else {
                                link_audio_relay_adopts(false);
                            }
                            log_welcome(j, now);
                            creature_sent = 0; dnd_sent = 0;
                            backoff = 1; last_pong = now; last_ping = now;
                        } else if (!strcmp(t->valuestring, "pong")) { last_pong = now; link_audio_pong(); }
                        else if (!strcmp(t->valuestring, "ping")) {
                            cJSON *pong = cJSON_CreateObject();
                            cJSON_AddStringToObject(pong, "t", "pong"); link_send_json(pong); cJSON_Delete(pong);
                        } else if (link_client_connected() && !forgetting && !strcmp(t->valuestring, "cmd")) {
                            if (!link_e2e_handle_cmd(j)) command(j);
                        }
                        else if (link_client_connected() && !link_e2e_is_private() && !strcmp(t->valuestring, "hint")) {
                            /* the voice box heard a pause / a question in the running listen (cap hints) */
                            const cJSON *hj = cJSON_GetObjectItemCaseSensitive(j, "job"), *hk = cJSON_GetObjectItemCaseSensitive(j, "k");
                            if (cJSON_IsString(hj) && cJSON_IsString(hk)) link_audio_hint(hj->valuestring, hk->valuestring);
                        }
                        else if (link_client_connected() && !forgetting && !strcmp(t->valuestring, "pair.request")) {
                            xSemaphoreTake(s_config, portMAX_DELAY);
                            link_pair_request(j);
                            xSemaphoreGive(s_config);
                        }
                        else if (link_client_connected() && !forgetting && !strcmp(t->valuestring, "pair.confirm")) {
                            link_e2e_pair_confirm(j);
                        }
                        else if (link_client_connected() && !forgetting && !strcmp(t->valuestring, "pair.burn")) {
                            const cJSON *inv = cJSON_GetObjectItemCaseSensitive(j, "invite_id");
                            if (cJSON_IsString(inv)) link_e2e_invite_burn(inv->valuestring);
                        }
                    }
                    cJSON_Delete(j);
                }
            }
            free(m.data);
        }
        log_upload(esp_timer_get_time());
        if (link_client_connected() && (now - last_ping >= 20000000 || link_audio_probe())) {   /* (a dry say's question too) */
            cJSON *ping = cJSON_CreateObject();
            cJSON_AddStringToObject(ping, "t", "ping");
            if (link_send_json(ping) != ESP_OK) atomic_store(&s_lost, true);
            cJSON_Delete(ping); last_ping = now;
        }
        at_most(&s_turn_us, (unsigned)(esp_timer_get_time() - now - (w1 - w0)));   /* (this turn, its wait left out) */
    }
}

/* Local configuration never exposes device_key. Link state is owned by link_task. */
static esp_err_t reply(httpd_req_t *r, cJSON *j)
{
    char *body = cJSON_PrintUnformatted(j); cJSON_Delete(j);
    if (!body) return ESP_ERR_NO_MEM;
    httpd_resp_set_type(r, "application/json");
    esp_err_t e = httpd_resp_sendstr(r, body); free(body); return e;
}

static esp_err_t http_get(httpd_req_t *r)
{
    if (!s_ready) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "link unavailable");
    cJSON *j = cJSON_CreateObject();
    xSemaphoreTake(s_config, portMAX_DELAY);
    const bool pending = atomic_load(&s_forget);
    const bool share = s_confirmed && !pending;
    const bool priv = link_e2e_is_private();
    cJSON_AddStringToObject(j, "device_id", share ? link_identity_id() : "");
    cJSON_AddStringToObject(j, "link_code", (share && !priv) ? link_identity_code() : "");
    if (share) cJSON_AddStringToObject(j, "owner_key", link_identity_owner_key());
    if (share && !priv) cJSON_AddStringToObject(j, "voice_key", link_identity_voice_key());   /* the direct voice link's (local_voice.h) */
    local_voice_status(j);
    cJSON_AddBoolToObject(j, "forget_pending", pending);
    cJSON_AddStringToObject(j, "relay_url", s_url);
    if (share) link_pair_status(j);
    link_e2e_status_json(j);
    const bool connected = share && link_client_connected();
    cJSON_AddBoolToObject(j, "connected", connected);
    if (connected) cJSON_AddStringToObject(j, "via", atomic_load(&s_via_usb) ? "usb" : "wifi");
    cJSON_AddBoolToObject(j, "auth_failed", atomic_load(&s_auth));
    cJSON_AddNumberToObject(j, "close_code", atomic_load(&s_close_code));
    xSemaphoreGive(s_config);
    httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    return reply(r, j);
}

static esp_err_t http_set(httpd_req_t *r)
{
    if (!s_ready) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "link unavailable");
    if (r->content_len <= 0 || r->content_len >= LINK_URL_MAX + 64) return httpd_resp_send_err(r, HTTPD_400_BAD_REQUEST, "invalid body");
    char body[LINK_URL_MAX + 64]; int got = 0;
    while (got < r->content_len) {
        int n = httpd_req_recv(r, body + got, r->content_len - got);
        if (n <= 0) return ESP_FAIL;
        got += n;
    }
    body[got] = 0;
    cJSON *j = cJSON_ParseWithOpts(body, NULL, true);
    cJSON *url = cJSON_GetObjectItemCaseSensitive(j, "relay_url");
    if (!cJSON_IsString(url) || !link_url_valid(url->valuestring)) {
        cJSON_Delete(j); return httpd_resp_send_err(r, HTTPD_400_BAD_REQUEST, "expected ws or wss relay origin");
    }
    xSemaphoreTake(s_config, portMAX_DELAY);
    if (atomic_load(&s_forget)) {
        xSemaphoreGive(s_config); cJSON_Delete(j);
        httpd_resp_set_status(r, "409 Conflict");
        return httpd_resp_sendstr(r, "waiting for the relay to confirm revocation");
    }
    nvs_handle_t n;
    esp_err_t e = nvs_open("agent_link", NVS_READWRITE, &n);
    if (e == ESP_OK) {
        e = nvs_set_str(n, "link_url", url->valuestring);
        if (e == ESP_OK) e = nvs_commit(n);
        nvs_close(n);
    }
    if (e == ESP_OK) {
        if (strcmp(s_url, url->valuestring)) {
            strcpy(s_url, url->valuestring);
            link_identity_select_relay(s_url);
            s_confirmed = false;
        }
        s_relay_generation++;
        atomic_store(&s_connected, false);
        atomic_store(&s_reconnect, true);
    }
    xSemaphoreGive(s_config); cJSON_Delete(j);
    if (e != ESP_OK) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "NVS write failed");
    return http_get(r);
}

static esp_err_t http_forget(httpd_req_t *r)
{
    if (!s_ready) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "link unavailable");
    bool force = false;
    if (r->content_len > 0 && r->content_len < 64) {
        char body[64]; int got = 0;
        while (got < r->content_len) {
            int n = httpd_req_recv(r, body + got, r->content_len - got);
            if (n <= 0) return ESP_FAIL;
            got += n;
        }
        body[got] = 0;
        cJSON *j = cJSON_ParseWithOpts(body, NULL, true);
        force = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(j, "force"));
        cJSON_Delete(j);
    }
    /* Local forget erases all paired roots and cancels pairing immediately, even offline. */
    esp_err_t le = link_e2e_forget_local();
    if (le != ESP_OK) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "E2E forget failed");
    xSemaphoreTake(s_config, portMAX_DELAY);
    nvs_handle_t n;
    esp_err_t e = nvs_open("agent_link", NVS_READWRITE, &n);
    if (e == ESP_OK) {
        e = nvs_set_str(n, "link_forget", "1");
        if (e == ESP_OK) e = nvs_commit(n);
        nvs_close(n);
    }
    if (e == ESP_OK) {
        if (force) atomic_store(&s_forget_force, true);
        atomic_store(&s_forget, true);
        if (force) atomic_store(&s_reconnect, true);
    }
    xSemaphoreGive(s_config);
    if (e != ESP_OK) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "NVS write failed");
    httpd_resp_set_type(r, "application/json");
    httpd_resp_set_status(r, "202 Accepted");
    return httpd_resp_sendstr(r, "{\"ok\":true,\"pending\":true}");
}

static esp_err_t http_invite_request(httpd_req_t *r)
{
    if (!s_ready) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "link unavailable");
    if (!self_update_image_valid() || link_e2e_uncertain()) {
        httpd_resp_set_type(r, "application/json");
        httpd_resp_set_status(r, "409 Conflict");
        return httpd_resp_sendstr(r, !self_update_image_valid()
            ? "{\"ok\":false,\"error\":\"image_unverified\"}"
            : "{\"ok\":false,\"error\":\"busy\"}");
    }
    atomic_store(&s_invite_req, true);
    httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    httpd_resp_set_type(r, "application/json");
    httpd_resp_set_status(r, "202 Accepted");
    return httpd_resp_sendstr(r, "{\"ok\":true,\"prompt\":true}");
}

static esp_err_t http_invite_get(httpd_req_t *r)
{
    if (!s_ready) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "link unavailable");
    char inv[LINK_NOISE_INVITE_STR_LEN + 1];
    char inv_id[17];
    int exp_s = 0;
    esp_err_t e = link_e2e_invite_get(inv, inv_id, &exp_s);
    httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    if (e != ESP_OK) {
        httpd_resp_set_type(r, "application/json");
        httpd_resp_set_status(r, "403 Forbidden");
        return httpd_resp_sendstr(r, "{\"ok\":false,\"error\":\"not_revealed\"}");
    }
    cJSON *j = cJSON_CreateObject();
    if (!j) { memset(inv, 0, sizeof(inv)); return ESP_ERR_NO_MEM; }
    cJSON_AddBoolToObject(j, "ok", true);
    xSemaphoreTake(s_config, portMAX_DELAY);
    cJSON_AddStringToObject(j, "device_id", link_identity_id());
    cJSON_AddStringToObject(j, "relay_url", s_url);
    xSemaphoreGive(s_config);
    cJSON_AddStringToObject(j, "invite", inv);
    cJSON_AddStringToObject(j, "invite_id", inv_id);
    cJSON_AddNumberToObject(j, "expires_in_s", exp_s);
    memset(inv, 0, sizeof(inv));
    return reply(r, j);
}

static esp_err_t http_agent_revoke(httpd_req_t *r)
{
    if (!s_ready) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "link unavailable");
    if (r->content_len <= 0 || r->content_len >= 128)
        return httpd_resp_send_err(r, HTTPD_400_BAD_REQUEST, "invalid body");
    char body[128]; int got = 0;
    while (got < r->content_len) {
        int n = httpd_req_recv(r, body + got, r->content_len - got);
        if (n <= 0) return ESP_FAIL;
        got += n;
    }
    body[got] = 0;
    cJSON *j = cJSON_ParseWithOpts(body, NULL, true);
    const cJSON *kid = cJSON_GetObjectItemCaseSensitive(j, "kid");
    if (!cJSON_IsString(kid)) {
        cJSON_Delete(j);
        return httpd_resp_send_err(r, HTTPD_400_BAD_REQUEST, "expected kid");
    }
    esp_err_t e = link_e2e_revoke_kid(kid->valuestring);
    cJSON_Delete(j);
    httpd_resp_set_type(r, "application/json");
    if (e == ESP_OK) return httpd_resp_sendstr(r, "{\"ok\":true}");
    if (e == ESP_ERR_NOT_FOUND) {
        httpd_resp_set_status(r, "404 Not Found");
        return httpd_resp_sendstr(r, "{\"ok\":false,\"error\":\"unknown_key\"}");
    }
    if (e == ESP_ERR_INVALID_ARG) return httpd_resp_send_err(r, HTTPD_400_BAD_REQUEST, "invalid kid");
    return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "revoke failed");
}

static esp_err_t http_mode_set(httpd_req_t *r)
{
    if (!s_ready) return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "link unavailable");
    if (r->content_len <= 0 || r->content_len >= 64)
        return httpd_resp_send_err(r, HTTPD_400_BAD_REQUEST, "invalid body");
    char body[64]; int got = 0;
    while (got < r->content_len) {
        int n = httpd_req_recv(r, body + got, r->content_len - got);
        if (n <= 0) return ESP_FAIL;
        got += n;
    }
    body[got] = 0;
    cJSON *j = cJSON_ParseWithOpts(body, NULL, true);
    const cJSON *m = cJSON_GetObjectItemCaseSensitive(j, "mode");
    bool want_legacy = cJSON_IsString(m) && !strcmp(m->valuestring, "legacy");
    cJSON_Delete(j);
    if (!want_legacy) return httpd_resp_send_err(r, HTTPD_400_BAD_REQUEST, "expected mode=legacy");
    esp_err_t e = link_e2e_set_legacy();
    httpd_resp_set_type(r, "application/json");
    if (e == ESP_OK) return httpd_resp_sendstr(r, "{\"ok\":true,\"mode\":\"legacy\"}");
    if (e == ESP_ERR_INVALID_STATE) {
        httpd_resp_set_status(r, "409 Conflict");
        return httpd_resp_sendstr(r, "{\"ok\":false,\"error\":\"slots_present\"}");
    }
    return httpd_resp_send_err(r, HTTPD_500_INTERNAL_SERVER_ERROR, "mode change failed");
}

esp_err_t link_http_register(httpd_handle_t server)
{
    const httpd_uri_t routes[] = {
        {.uri = "/api/link", .method = HTTP_GET, .handler = http_get},
        {.uri = "/api/link", .method = HTTP_POST, .handler = http_set},
        {.uri = "/api/link/forget", .method = HTTP_POST, .handler = http_forget},
        {.uri = "/api/link/invite/request", .method = HTTP_POST, .handler = http_invite_request},
        {.uri = "/api/link/invite", .method = HTTP_GET, .handler = http_invite_get},
        {.uri = "/api/link/agents/revoke", .method = HTTP_POST, .handler = http_agent_revoke},
        {.uri = "/api/link/mode", .method = HTTP_POST, .handler = http_mode_set},
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(routes[0]); i++) {
        esp_err_t e = httpd_register_uri_handler(server, &routes[i]);
        if (e != ESP_OK) return e;
    }
    return ESP_OK;
}

esp_err_t link_client_init(void)
{
    s_config = xSemaphoreCreateMutex(); s_send = xSemaphoreCreateMutex();
    s_rxq = xQueueCreateWithCaps(LINK_RXQ_N, sizeof(rx_msg_t), MALLOC_CAP_SPIRAM);
    if (!s_config || !s_send || !s_rxq) return ESP_ERR_NO_MEM;
    const bool had_existing_link = link_identity_has_existing_nvs();
    esp_err_t e = link_identity_init();
    if (e != ESP_OK) return e;
    nvs_handle_t n;
    e = nvs_open("agent_link", NVS_READONLY, &n);
    if (e != ESP_OK) return e;
    size_t len = sizeof(s_url);
    e = nvs_get_str(n, "link_url", s_url, &len);
    char pending[2];
    len = sizeof(pending);
    esp_err_t forget = nvs_get_str(n, "link_forget", pending, &len);
    nvs_close(n);
    if (e != ESP_OK && e != ESP_ERR_NVS_NOT_FOUND) return e;
    if (forget != ESP_OK && forget != ESP_ERR_NVS_NOT_FOUND) return forget;
    atomic_store(&s_forget, forget == ESP_OK);
    atomic_store(&s_forget_force, false);
    if (!link_url_valid(s_url)) return ESP_ERR_INVALID_ARG;
    link_identity_select_relay(s_url);
    e = link_pair_init(); if (e != ESP_OK) return e;
    e = link_audio_init(); if (e != ESP_OK) return e;
    e = local_voice_init(); if (e != ESP_OK) return e;
    link_cmd_init();
    e = link_e2e_init(had_existing_link, &s_e2e_ops);
    if (e != ESP_OK) return e;
    /* The component's debug trace prints wire payloads, including hello. */
    esp_log_level_set("websocket_client", ESP_LOG_WARN);
    s_ready = true;
    if (xTaskCreate(link_task, "agent_link", 8192, NULL, 3, &s_link_task) != pdPASS) {
        s_ready = false; return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}
