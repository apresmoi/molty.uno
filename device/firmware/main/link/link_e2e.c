/* SPDX-License-Identifier: MIT
 * link_e2e.c - board-side E2E state, one blob writer, private pairing,
 * per-boot sessions, private dispatcher allowlist, and sealed event router. */
#include "link_e2e.h"

#include <ctype.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "link_cjson.h"
#include "link_protocol.h"
#include "link_rand.h"
#include "link_schema.h"
#include "cute_act.h"
#include "nvs.h"

#ifdef ESP_PLATFORM
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#else
#include <pthread.h>
#define EXT_RAM_BSS_ATTR
#endif

/* ---- Constants & workspace (PSRAM on device, zero heap on hot path) ---- */

static const uint8_t BLOB_MAGIC[4] = { 'M', 'E', '2', 'E' };
#define BLOB_VERSION   1u
#define BLOB_HDR_BYTES 8u
#define BLOB_REC_BYTES 84u
#define BLOB_CRC_BYTES 4u

typedef struct {
    link_seal_scratch_t    scratch;
    link_replay_window_t   replay[LINK_SEAL_MAX_SLOTS];
    char                   reply_b64[LINK_SEAL_MAX_BLOB_B64 + 1];
    uint8_t                reply_json[4096];
    link_seal_opened_req_t opened;
    link_noise_resp_t      pair_resp;
    uint8_t                blob_buf[LINK_E2E_BLOB_MAX];
    link_e2e_state_t       wr_next; /* owned solely by apply_write_msg (keeps ~760 B off link_state stack) */
} link_e2e_ws_t;

typedef enum {
    WR_ADD_SLOT = 1,
    WR_REVOKE_SLOT = 2,
    WR_FORGET = 3,
    WR_SET_LEGACY = 4,
} wr_op_t;

typedef struct {
    wr_op_t op;
    link_e2e_slot_t slot;
    uint8_t kid[LINK_SEAL_KID_BYTES];
    esp_err_t result;
    bool had_slot;
    size_t slot_idx;
#ifdef ESP_PLATFORM
    SemaphoreHandle_t done;
#endif
} wr_msg_t;

static link_e2e_ws_t     *s_ws = NULL;
static void              *s_json_ws = NULL;
static size_t             s_json_ws_cap = 0;
static link_e2e_ops_t     s_ops;
static EXT_RAM_BSS_ATTR link_e2e_state_t   s_state;     /* (PSRAM, with s_ws: internal RAM is the radio's) */
static EXT_RAM_BSS_ATTR link_seal_session_t s_sess;
static int64_t            s_sess_at_us = 0;

static atomic_bool        s_ready = false;
static atomic_bool        s_private = false;
static atomic_bool        s_storage_ok = true;
static atomic_bool        s_uncertain = false;
static atomic_uint        s_display_gen = 0;

/* Invite secret S lives ONLY in RAM, never sent to the relay or GET /api/link. */
static uint8_t  s_invite_psk[32];
static uint8_t  s_invite_id[LINK_NOISE_INVITE_ID_BYTES];
static char     s_invite_id_hex[17];
static uint8_t  s_burned_id[LINK_NOISE_INVITE_ID_BYTES];
static bool     s_has_burned = false;
static bool     s_invite_active = false;
static int64_t  s_invite_created_us = 0;
static int64_t  s_reveal_until_us = 0;

/* Active private pairing state (one pending pairing per board). */
static struct {
    bool    active;
    bool    prompt_shown;
    char    req[96];
    int64_t deadline_us;
} s_pair;

#ifdef ESP_PLATFORM
static SemaphoreHandle_t s_lock = NULL;
static QueueHandle_t     s_wr_q = NULL;
static TaskHandle_t      s_wr_task = NULL;
#else
#define HOST_WR_Q_CAP 16
static pthread_mutex_t s_host_lock = PTHREAD_MUTEX_INITIALIZER;
static wr_msg_t s_host_q[HOST_WR_Q_CAP];
static size_t   s_host_q_head = 0, s_host_q_count = 0;
static bool     s_host_wr_busy = false;
#endif

static void state_lock(void)
{
#ifdef ESP_PLATFORM
    if (s_lock) xSemaphoreTake(s_lock, portMAX_DELAY);
#else
    pthread_mutex_lock(&s_host_lock);
#endif
}

static void state_unlock(void)
{
#ifdef ESP_PLATFORM
    if (s_lock) xSemaphoreGive(s_lock);
#else
    pthread_mutex_unlock(&s_host_lock);
#endif
}

static int64_t now_us(void)
{
    return s_ops.now_us ? s_ops.now_us() : 0;
}

static const char *dev_id(void)
{
    return s_ops.device_id ? s_ops.device_id() : "";
}

static void diag_msg(bool important, const char *msg)
{
    if (s_ops.on_diag) s_ops.on_diag(important, msg);
}

/* ---- CRC-32 (IEEE 802.3) & little-endian helpers ---- */

static uint32_t crc32_ieee(const uint8_t *data, size_t len)
{
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int b = 0; b < 8; b++) {
            crc = (crc >> 1) ^ (0xEDB88320u & (uint32_t)(-(int32_t)(crc & 1u)));
        }
    }
    return ~crc;
}

static void put_u32_le(uint8_t out[4], uint32_t v)
{
    out[0] = (uint8_t)(v & 0xFFu);
    out[1] = (uint8_t)((v >> 8) & 0xFFu);
    out[2] = (uint8_t)((v >> 16) & 0xFFu);
    out[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static uint32_t get_u32_le(const uint8_t in[4])
{
    return (uint32_t)in[0] | ((uint32_t)in[1] << 8) | ((uint32_t)in[2] << 16) | ((uint32_t)in[3] << 24);
}

static void put_i64_le(uint8_t out[8], int64_t v)
{
    uint64_t u = (uint64_t)v;
    for (int i = 0; i < 8; i++) out[i] = (uint8_t)((u >> (8 * i)) & 0xFFu);
}

static int64_t get_i64_le(const uint8_t in[8])
{
    uint64_t u = 0;
    for (int i = 0; i < 8; i++) u |= ((uint64_t)in[i]) << (8 * i);
    return (int64_t)u;
}

/* ---- Blob encode / decode ---- */

bool link_e2e_blob_encode(const link_e2e_state_t *st, uint8_t *out, size_t cap, size_t *out_len)
{
    if (out_len) *out_len = 0;
    if (!st || !out || st->count > LINK_SEAL_MAX_SLOTS) return false;
    size_t need = BLOB_HDR_BYTES + st->count * BLOB_REC_BYTES + BLOB_CRC_BYTES;
    if (cap < need) return false;

    uint8_t mode_byte = (st->count > 0 || st->mode == LINK_E2E_MODE_PRIVATE) ? 1u : 0u;
    memcpy(out, BLOB_MAGIC, 4);
    out[4] = BLOB_VERSION;
    out[5] = mode_byte;
    out[6] = (uint8_t)st->count;
    out[7] = 0u;

    size_t p = BLOB_HDR_BYTES;
    for (size_t i = 0; i < st->count; i++) {
        const link_e2e_slot_t *s = &st->slots[i];
        size_t nlen = strnlen(s->name, LINK_NOISE_AGENT_NAME_MAX + 1);
        if (!link_validate_agent_name(s->name, nlen)) return false;
        memcpy(out + p, s->kid, LINK_SEAL_KID_BYTES); p += 8;
        memcpy(out + p, s->root, LINK_SEAL_KEY_BYTES); p += 32;
        out[p++] = (uint8_t)nlen;
        out[p++] = s->relay_revoked ? 1u : 0u;
        out[p++] = 0u;
        out[p++] = 0u;
        put_i64_le(out + p, s->paired_at); p += 8;
        memset(out + p, 0, LINK_NOISE_AGENT_NAME_MAX);
        memcpy(out + p, s->name, nlen); p += 32;
    }

    uint32_t crc = crc32_ieee(out, p);
    put_u32_le(out + p, crc);
    p += BLOB_CRC_BYTES;
    if (out_len) *out_len = p;
    return true;
}

bool link_e2e_blob_decode(const uint8_t *in, size_t len, link_e2e_state_t *out)
{
    if (!in || !out) return false;
    memset(out, 0, sizeof(*out));
    if (len < BLOB_HDR_BYTES + BLOB_CRC_BYTES) return false;
    if (memcmp(in, BLOB_MAGIC, 4) != 0) return false;
    if (in[4] != BLOB_VERSION) return false;
    if (in[5] > 1u || in[6] > LINK_SEAL_MAX_SLOTS || in[7] != 0u) return false;

    size_t count = in[6];
    size_t expect = BLOB_HDR_BYTES + count * BLOB_REC_BYTES + BLOB_CRC_BYTES;
    if (len != expect) return false;

    uint32_t want_crc = get_u32_le(in + len - BLOB_CRC_BYTES);
    if (crc32_ieee(in, len - BLOB_CRC_BYTES) != want_crc) return false;

    out->count = count;
    /* Design section 4: any slot means private, whatever the stored mode byte says. */
    out->mode = (count > 0 || in[5] == 1u) ? LINK_E2E_MODE_PRIVATE : LINK_E2E_MODE_LEGACY;

    size_t p = BLOB_HDR_BYTES;
    for (size_t i = 0; i < count; i++) {
        link_e2e_slot_t *s = &out->slots[i];
        memcpy(s->kid, in + p, 8); p += 8;
        memcpy(s->root, in + p, 32); p += 32;
        uint8_t nlen = in[p++];
        uint8_t flags = in[p++];
        p += 2;
        s->paired_at = get_i64_le(in + p); p += 8;
        if (nlen < 1u || nlen > LINK_NOISE_AGENT_NAME_MAX) {
            link_zeroize(out, sizeof(*out));
            return false;
        }
        memcpy(s->name, in + p, nlen);
        s->name[nlen] = '\0';
        p += 32;
        if (!link_validate_agent_name(s->name, nlen)) {
            link_zeroize(out, sizeof(*out));
            return false;
        }
        s->relay_revoked = (flags & 1u) != 0u;
        for (size_t j = 0; j < i; j++) {
            if (link_ct_equal(out->slots[j].kid, s->kid, LINK_SEAL_KID_BYTES)) {
                link_zeroize(out, sizeof(*out));
                return false;
            }
        }
    }
    return true;
}

/* ---- Internal slot lookup ---- */

static int find_slot_unlocked(const link_e2e_state_t *st, const uint8_t kid[LINK_SEAL_KID_BYTES])
{
    for (size_t i = 0; i < st->count; i++) {
        if (link_ct_equal(st->slots[i].kid, kid, LINK_SEAL_KID_BYTES)) return (int)i;
    }
    return -1;
}

static void rebind_all_sessions_unlocked(void)
{
    for (size_t i = 0; i < LINK_SEAL_MAX_SLOTS; i++) {
        if (i < s_state.count) {
            (void)link_seal_session_bind_slot(&s_sess, i, s_state.slots[i].root);
            link_replay_init(&s_ws->replay[i], s_sess.cur.sc);
        } else {
            link_seal_session_drop_slot(&s_sess, i);
            memset(&s_ws->replay[i], 0, sizeof(s_ws->replay[i]));
        }
    }
}

/* ---- One blob writer + uncertain-write rule ---- */

static esp_err_t persist_blob_once(const link_e2e_state_t *candidate)
{
    size_t blen = 0;
    if (!link_e2e_blob_encode(candidate, s_ws->blob_buf, sizeof(s_ws->blob_buf), &blen)) {
        return ESP_ERR_INVALID_ARG;
    }
    nvs_handle_t h;
    esp_err_t e = nvs_open(LINK_E2E_NVS_NS, NVS_READWRITE, &h);
    if (e != ESP_OK) {
        link_zeroize(s_ws->blob_buf, blen);
        return e;
    }
    e = nvs_set_blob(h, LINK_E2E_NVS_KEY, s_ws->blob_buf, blen);
    link_zeroize(s_ws->blob_buf, blen);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static void handle_uncertain_write(void)
{
    atomic_store(&s_uncertain, true);
    /* If the blob could now hold a slot, legacy tokens must never act before restart. */
    atomic_store(&s_private, true);
    if (s_ws) link_noise_resp_abort(&s_ws->pair_resp);
    s_pair.active = false;
    s_pair.prompt_shown = false;
    diag_msg(true, "link_e2e.uncertain_write");
    if (s_ops.on_uncertain_restart) s_ops.on_uncertain_restart();
}

static void apply_write_msg(wr_msg_t *m)
{
    m->had_slot = false;
    m->slot_idx = 0;
    if (atomic_load(&s_uncertain)) {
        m->result = ESP_ERR_INVALID_STATE;
        return;
    }

    state_lock();
    link_e2e_state_t *next = &s_ws->wr_next;
    *next = s_state;
    esp_err_t pre = ESP_OK;

    switch (m->op) {
    case WR_ADD_SLOT:
        if (next->count >= LINK_SEAL_MAX_SLOTS) {
            pre = ESP_ERR_NO_MEM;
        } else if (find_slot_unlocked(next, m->slot.kid) >= 0) {
            pre = ESP_ERR_INVALID_STATE;
        } else {
            m->slot_idx = next->count;
            next->slots[next->count++] = m->slot;
            next->mode = LINK_E2E_MODE_PRIVATE;
        }
        break;
    case WR_REVOKE_SLOT: {
        int idx = find_slot_unlocked(next, m->kid);
        if (idx < 0) {
            pre = ESP_ERR_NOT_FOUND;
        } else {
            m->had_slot = true;
            m->slot_idx = (size_t)idx;
            link_zeroize(&next->slots[idx], sizeof(next->slots[idx]));
            for (size_t i = (size_t)idx; i + 1 < next->count; i++) {
                next->slots[i] = next->slots[i + 1];
            }
            next->count--;
            link_zeroize(&next->slots[next->count], sizeof(next->slots[next->count]));
        }
        break;
    }
    case WR_FORGET:
        link_zeroize(next, sizeof(*next));
        next->mode = LINK_E2E_MODE_PRIVATE;
        next->count = 0;
        break;
    case WR_SET_LEGACY:
        if (next->count > 0) {
            pre = ESP_ERR_INVALID_STATE;
        } else {
            next->mode = LINK_E2E_MODE_LEGACY;
        }
        break;
    default:
        pre = ESP_ERR_INVALID_ARG;
        break;
    }
    state_unlock();

    if (pre != ESP_OK) {
        link_zeroize(next, sizeof(*next));
        m->result = pre;
        return;
    }

    /* Persist outside state_lock so NVS I/O never holds the fast read lock;
     * this single writer task is the ONLY producer of state mutations, so s_state
     * cannot change concurrently while persist_blob_once runs. */
    esp_err_t e = persist_blob_once(next);
    if (e != ESP_OK) {
        link_zeroize(next, sizeof(*next));
        handle_uncertain_write();
        m->result = e;
        return;
    }

    state_lock();
    link_zeroize(&s_state, sizeof(s_state));
    s_state = *next;
    link_zeroize(next, sizeof(*next));
    atomic_store(&s_private, s_state.mode == LINK_E2E_MODE_PRIVATE || s_state.count > 0);
    if (m->op == WR_ADD_SLOT) {
        (void)link_seal_session_bind_slot(&s_sess, m->slot_idx, s_state.slots[m->slot_idx].root);
        link_replay_init(&s_ws->replay[m->slot_idx], s_sess.cur.sc);
    } else if (m->op == WR_REVOKE_SLOT || m->op == WR_FORGET) {
        /* Compacted slots: move already-derived session entries with their owners (never re-derive). */
        if (m->op == WR_FORGET) {
            link_seal_session_zeroize(&s_sess);
            memset(s_ws->replay, 0, sizeof(s_ws->replay));
            (void)link_seal_session_init(&s_sess);
            s_sess_at_us = now_us();
        } else {
            link_seal_session_drop_slot(&s_sess, m->slot_idx);
            memset(&s_ws->replay[m->slot_idx], 0, sizeof(s_ws->replay[m->slot_idx]));
            for (size_t i = m->slot_idx; i < s_state.count; i++) {
                s_ws->replay[i] = s_ws->replay[i + 1];
                link_seal_session_move_slot(&s_sess, i, i + 1);
            }
            link_seal_session_drop_slot(&s_sess, s_state.count);
            memset(&s_ws->replay[s_state.count], 0, sizeof(s_ws->replay[s_state.count]));
        }
    }
    state_unlock();
    m->result = ESP_OK;
}

#ifdef ESP_PLATFORM
static void link_state_task(void *arg)
{
    (void)arg;
    wr_msg_t *m = NULL;
    for (;;) {
        if (xQueueReceive(s_wr_q, &m, portMAX_DELAY) == pdTRUE && m) {
            apply_write_msg(m);
            if (m->done) xSemaphoreGive(m->done);
        }
    }
}
#endif

static esp_err_t submit_write(wr_msg_t *m)
{
    if (!atomic_load(&s_ready) || atomic_load(&s_uncertain)) return ESP_ERR_INVALID_STATE;
#ifdef ESP_PLATFORM
    m->done = xSemaphoreCreateBinary();
    if (!m->done) return ESP_ERR_NO_MEM;
    wr_msg_t *ptr = m;
    if (xQueueSend(s_wr_q, &ptr, portMAX_DELAY) != pdTRUE) {
        vSemaphoreDelete(m->done);
        return ESP_ERR_INVALID_STATE;
    }
    xSemaphoreTake(m->done, portMAX_DELAY);
    vSemaphoreDelete(m->done);
    m->done = NULL;
    return m->result;
#else
    if (s_host_wr_busy) {
        /* Nested enqueue while a write is running (e.g. from a fault-injection NVS hook). */
        if (s_host_q_count >= HOST_WR_Q_CAP) return ESP_ERR_NO_MEM;
        size_t tail = (s_host_q_head + s_host_q_count) % HOST_WR_Q_CAP;
        s_host_q[tail] = *m;
        s_host_q_count++;
        return ESP_OK;
    }
    s_host_wr_busy = true;
    apply_write_msg(m);
    esp_err_t ret = m->result;
    while (s_host_q_count > 0) {
        wr_msg_t next = s_host_q[s_host_q_head];
        s_host_q_head = (s_host_q_head + 1) % HOST_WR_Q_CAP;
        s_host_q_count--;
        apply_write_msg(&next);
    }
    s_host_wr_busy = false;
    return ret;
#endif
}

/* ---- Lifecycle ---- */

size_t link_e2e_workspace_bytes(void)
{
    return sizeof(link_e2e_ws_t) + link_seal_json_ws_bytes();
}

static bool fill_rand_safe(uint8_t *out, size_t len)
{
    if (link_rand_ready()) return link_rand_fill(out, len);
    link_rand_bootloader_enable();
    bool ok = link_rand_fill(out, len);
    link_rand_bootloader_disable();
    return ok;
}

esp_err_t link_e2e_init(bool had_existing_link, const link_e2e_ops_t *ops)
{
    if (!ops) return ESP_ERR_INVALID_ARG;
    s_ops = *ops;
    memset(&s_state, 0, sizeof(s_state));
    memset(&s_sess, 0, sizeof(s_sess));
    memset(&s_pair, 0, sizeof(s_pair));
    link_zeroize(s_invite_psk, sizeof(s_invite_psk));
    memset(s_invite_id, 0, sizeof(s_invite_id));
    memset(s_invite_id_hex, 0, sizeof(s_invite_id_hex));
    memset(s_burned_id, 0, sizeof(s_burned_id));
    s_has_burned = false;
    s_invite_active = false;
    s_reveal_until_us = 0;
    atomic_store(&s_uncertain, false);
    atomic_store(&s_storage_ok, true);
    atomic_store(&s_display_gen, 0);

    s_json_ws_cap = link_seal_json_ws_bytes();
#ifdef ESP_PLATFORM
    if (!s_ws) s_ws = heap_caps_calloc(1, sizeof(*s_ws), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_json_ws) s_json_ws = heap_caps_calloc(1, s_json_ws_cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    if (!s_wr_q) s_wr_q = xQueueCreate(8, sizeof(wr_msg_t *));
    if (!s_ws || !s_json_ws || !s_lock || !s_wr_q) return ESP_ERR_NO_MEM;
#else
    if (!s_ws) s_ws = calloc(1, sizeof(*s_ws));
    if (!s_json_ws) s_json_ws = calloc(1, s_json_ws_cap);
    s_host_q_head = 0;
    s_host_q_count = 0;
    s_host_wr_busy = false;
    if (!s_ws || !s_json_ws) return ESP_ERR_NO_MEM;
#endif
    memset(s_ws, 0, sizeof(*s_ws));
    s_ws->scratch.json_ws = s_json_ws;
    s_ws->scratch.json_ws_cap = s_json_ws_cap;

    /* Boot read rules (design section 4):
     * 1. Valid blob with any slot -> PRIVATE.
     * 2. Unreadable / corrupt blob -> PRIVATE (0 slots).
     * 3. No blob + migration marker set -> PRIVATE (0 slots).
     * 4. No blob + no marker -> one-time migration (LEGACY if board had a relay link, else PRIVATE),
     *    write blob then write marker in agent_link namespace.
     */
    bool migration_uncertain = false;
    nvs_handle_t h;
    esp_err_t e = nvs_open(LINK_E2E_NVS_NS, NVS_READWRITE, &h);
    if (e != ESP_OK) {
        s_state.mode = LINK_E2E_MODE_PRIVATE;
        s_state.count = 0;
        atomic_store(&s_storage_ok, false);
    } else {
        size_t blen = sizeof(s_ws->blob_buf);
        esp_err_t ge = nvs_get_blob(h, LINK_E2E_NVS_KEY, s_ws->blob_buf, &blen);
        if (ge == ESP_OK) {
            if (!link_e2e_blob_decode(s_ws->blob_buf, blen, &s_state)) {
                s_state.mode = LINK_E2E_MODE_PRIVATE;
                s_state.count = 0;
                atomic_store(&s_storage_ok, false);
            }
            link_zeroize(s_ws->blob_buf, blen);
        } else if (ge == ESP_ERR_NVS_NOT_FOUND) {
            /* Check migration marker in device config namespace ("agent_link"). */
            bool migrated = false;
            nvs_handle_t ah;
            if (nvs_open("agent_link", NVS_READWRITE, &ah) == ESP_OK) {
                char mark[4] = "";
                size_t mlen = sizeof(mark);
                esp_err_t me = nvs_get_str(ah, LINK_E2E_MIGRATED_KEY, mark, &mlen);
                if (me == ESP_OK && mark[0] == '1') {
                    migrated = true;
                } else if (me != ESP_ERR_NVS_NOT_FOUND && me != ESP_OK) {
                    atomic_store(&s_storage_ok, false);
                    migrated = true; /* fail closed to private */
                }
                if (migrated) {
                    s_state.mode = LINK_E2E_MODE_PRIVATE;
                    s_state.count = 0;
                } else {
                    s_state.mode = had_existing_link ? LINK_E2E_MODE_LEGACY : LINK_E2E_MODE_PRIVATE;
                    s_state.count = 0;
                    size_t wlen = 0;
                    esp_err_t we = ESP_FAIL;
                    if (link_e2e_blob_encode(&s_state, s_ws->blob_buf, sizeof(s_ws->blob_buf), &wlen)) {
                        we = nvs_set_blob(h, LINK_E2E_NVS_KEY, s_ws->blob_buf, wlen);
                        link_zeroize(s_ws->blob_buf, wlen);
                        if (we == ESP_OK) we = nvs_commit(h);
                        if (we == ESP_OK) {
                            we = nvs_set_str(ah, LINK_E2E_MIGRATED_KEY, "1");
                            if (we == ESP_OK) we = nvs_commit(ah);
                        }
                    }
                    if (we != ESP_OK) {
                        s_state.mode = LINK_E2E_MODE_PRIVATE;
                        s_state.count = 0;
                        atomic_store(&s_storage_ok, false);
                        migration_uncertain = true;
                    }
                }
                nvs_close(ah);
            } else {
                s_state.mode = LINK_E2E_MODE_PRIVATE;
                atomic_store(&s_storage_ok, false);
                migration_uncertain = true;
            }
        } else {
            s_state.mode = LINK_E2E_MODE_PRIVATE;
            s_state.count = 0;
            atomic_store(&s_storage_ok, false);
        }
        nvs_close(h);
    }

    if (s_state.count > 0) s_state.mode = LINK_E2E_MODE_PRIVATE;
    atomic_store(&s_private, s_state.mode == LINK_E2E_MODE_PRIVATE);

    /* Initialize per-boot session challenge (using bootloader entropy if Wi-Fi not yet started). */
    bool need_boot = !link_rand_ready();
    if (need_boot) link_rand_bootloader_enable();
    link_seal_err_t se = link_seal_session_init(&s_sess);
    if (need_boot) link_rand_bootloader_disable();
    if (se != LINK_SEAL_OK) return ESP_FAIL;

    s_sess_at_us = now_us();
    rebind_all_sessions_unlocked();

#ifdef ESP_PLATFORM
    if (!s_wr_task) {
        if (xTaskCreate(link_state_task, "link_state", 3072, NULL, 3, &s_wr_task) != pdPASS) {
            return ESP_ERR_NO_MEM;
        }
    }
#endif

    atomic_store(&s_ready, true);

    if (atomic_load(&s_private) && s_ops.on_enter_private) {
        atomic_fetch_add(&s_display_gen, 1);
        s_ops.on_enter_private();
    }

    if (migration_uncertain) {
        /* Apply the same uncertain-write lockout and restart rule used by the normal writer. */
        handle_uncertain_write();
        return ESP_OK;
    }

    (void)link_e2e_invite_rotate();
    return ESP_OK;
}

void link_e2e_deinit(void)
{
    atomic_store(&s_ready, false);
    if (s_ws) {
        link_noise_resp_abort(&s_ws->pair_resp);
        link_zeroize(s_ws, sizeof(*s_ws));
    }
    link_seal_session_zeroize(&s_sess);
    link_zeroize(&s_state, sizeof(s_state));
    link_zeroize(s_invite_psk, sizeof(s_invite_psk));
    s_invite_active = false;
    s_pair.active = false;
    s_pair.prompt_shown = false;
#ifndef ESP_PLATFORM
    free(s_ws); s_ws = NULL;
    free(s_json_ws); s_json_ws = NULL;
#endif
}

/* ---- Queries ---- */

bool link_cue_resolve(const char *name, size_t len, bool *out_act, int8_t *out_id)
{
    if (!name || !out_act || !out_id || len == 0 || len > LINK_GESTURE_MAX) return false;
    char buf[LINK_GESTURE_MAX + 1];
    memcpy(buf, name, len);
    buf[len] = '\0';
    for (int i = 0; i < LINK_MOOD_WORKING; i++) {
        const char *m = link_mood_name(i);
        if (m && m[0] && strcmp(buf, m) == 0) {
            *out_act = false;
            *out_id = (int8_t)i;
            return true;
        }
    }
    if (strcmp(buf, "working") == 0) {
        *out_act = false;
        *out_id = LINK_MOOD_WORKING;
        return true;
    }
    int act = cute_act_lookup(buf);
    if (act >= 0) {
        *out_act = true;
        *out_id = (int8_t)act;
        return true;
    }
    return false;
}

bool link_e2e_is_private(void) { return atomic_load(&s_private); }
link_e2e_mode_t link_e2e_mode(void) { return atomic_load(&s_private) ? LINK_E2E_MODE_PRIVATE : LINK_E2E_MODE_LEGACY; }
bool link_e2e_storage_ok(void) { return atomic_load(&s_storage_ok); }
bool link_e2e_uncertain(void) { return atomic_load(&s_uncertain); }
uint32_t link_e2e_display_gen(void) { return atomic_load(&s_display_gen); }

size_t link_e2e_slot_count(void)
{
    state_lock();
    size_t n = s_state.count;
    state_unlock();
    return n;
}

bool link_e2e_slot_exists(const uint8_t kid[LINK_SEAL_KID_BYTES])
{
    if (!kid || !atomic_load(&s_ready)) return false;
    state_lock();
    bool ok = find_slot_unlocked(&s_state, kid) >= 0;
    state_unlock();
    return ok;
}

const char *link_e2e_invite_id(void)
{
    if (!s_invite_active || atomic_load(&s_uncertain)) return "";
    if (s_ops.image_valid && !s_ops.image_valid()) return "";
    return s_invite_id_hex;
}

/* ---- Invite management & 60 s reveal ---- */

esp_err_t link_e2e_invite_rotate(void)
{
    if (atomic_load(&s_uncertain)) return ESP_ERR_INVALID_STATE;
    uint8_t psk[32];
    if (!fill_rand_safe(psk, sizeof(psk))) return ESP_FAIL;
    uint8_t id[LINK_NOISE_INVITE_ID_BYTES];
    if (link_invite_derive_id(psk, id) != LINK_SEAL_OK) {
        link_zeroize(psk, sizeof(psk));
        return ESP_FAIL;
    }
    state_lock();
    memcpy(s_invite_psk, psk, sizeof(psk));
    memcpy(s_invite_id, id, sizeof(id));
    link_hex_encode(id, sizeof(id), s_invite_id_hex, sizeof(s_invite_id_hex));
    s_invite_active = true;
    s_invite_created_us = now_us();
    s_reveal_until_us = 0;
    state_unlock();
    link_zeroize(psk, sizeof(psk));
    return ESP_OK;
}

void link_e2e_invite_reveal_grant(void)
{
    if (atomic_load(&s_uncertain)) return;
    if (s_ops.image_valid && !s_ops.image_valid()) return;
    state_lock();
    int64_t now = now_us();
    if (!s_invite_active || now - s_invite_created_us >= LINK_E2E_INVITE_TTL_US) {
        state_unlock();
        if (link_e2e_invite_rotate() != ESP_OK) return;
        state_lock();
    }
    s_reveal_until_us = now_us() + LINK_E2E_REVEAL_TTL_US;
    state_unlock();
}

esp_err_t link_e2e_invite_get(char out_invite[LINK_NOISE_INVITE_STR_LEN + 1],
                              char out_id[17], int *out_expires_in_s)
{
    if (!out_invite) return ESP_ERR_INVALID_ARG;
    out_invite[0] = '\0';
    if (out_id) out_id[0] = '\0';
    if (out_expires_in_s) *out_expires_in_s = 0;
    if (s_ops.image_valid && !s_ops.image_valid()) return ESP_ERR_INVALID_STATE;
    if (atomic_load(&s_uncertain)) return ESP_ERR_INVALID_STATE;

    state_lock();
    int64_t now = now_us();
    if (!s_invite_active || now >= s_reveal_until_us || now - s_invite_created_us >= LINK_E2E_INVITE_TTL_US) {
        state_unlock();
        return ESP_ERR_INVALID_STATE;
    }
    link_seal_err_t e = link_invite_format(s_invite_psk, out_invite);
    if (e == LINK_SEAL_OK) {
        if (out_id) memcpy(out_id, s_invite_id_hex, 17);
        int64_t left_reveal = s_reveal_until_us - now;
        int64_t left_ttl = (s_invite_created_us + LINK_E2E_INVITE_TTL_US) - now;
        int64_t left = left_reveal < left_ttl ? left_reveal : left_ttl;
        if (out_expires_in_s) *out_expires_in_s = left > 0 ? (int)((left + 999999LL) / 1000000LL) : 0;
    }
    state_unlock();
    return e == LINK_SEAL_OK ? ESP_OK : ESP_FAIL;
}

void link_e2e_invite_burn(const char *invite_id_hex)
{
    if (!invite_id_hex || strlen(invite_id_hex) != 16) return;
    uint8_t id[LINK_NOISE_INVITE_ID_BYTES];
    size_t n = 0;
    if (!link_hex_decode_lower(invite_id_hex, 16, id, sizeof(id), &n) || n != 8) return;
    bool burned = false;
    state_lock();
    if (s_invite_active && link_ct_equal(s_invite_id, id, 8)) {
        link_zeroize(s_invite_psk, sizeof(s_invite_psk));
        memcpy(s_burned_id, s_invite_id, 8);
        s_has_burned = true;
        s_invite_active = false;
        s_reveal_until_us = 0;
        burned = true;
    }
    state_unlock();
    if (burned) (void)link_e2e_invite_rotate();
}

/* ---- Private pairing responder ---- */

bool link_e2e_pair_active(void) { return s_pair.active; }
bool link_e2e_pair_prompt_shown(void) { return s_pair.active && s_pair.prompt_shown; }

static void send_pair_offer_err(const char *req, const char *err)
{
    if (!s_ops.send_json) return;
    cJSON *j = cJSON_CreateObject();
    if (!j) return;
    cJSON_AddStringToObject(j, "t", "pair.offer");
    cJSON_AddStringToObject(j, "req", req);
    cJSON_AddBoolToObject(j, "ok", false);
    cJSON_AddStringToObject(j, "error", err);
    s_ops.send_json(j);
    cJSON_Delete(j);
}

static void send_pair_result(const char *req, bool ok, const char *reason,
                             const char *kid_hex, const char *receipt,
                             const char *new_invite_id)
{
    if (!s_ops.send_json) return;
    cJSON *j = cJSON_CreateObject();
    if (!j) return;
    cJSON_AddStringToObject(j, "t", "pair.result");
    cJSON_AddStringToObject(j, "req", req);
    cJSON_AddBoolToObject(j, "ok", ok);
    if (!ok && reason) cJSON_AddStringToObject(j, "reason", reason);
    if (ok && kid_hex) cJSON_AddStringToObject(j, "kid", kid_hex);
    if (receipt && receipt[0]) cJSON_AddStringToObject(j, "receipt", receipt);
    if (ok) cJSON_AddStringToObject(j, "mode", "private");
    if (new_invite_id && new_invite_id[0]) cJSON_AddStringToObject(j, "invite_id", new_invite_id);
    s_ops.send_json(j);
    cJSON_Delete(j);
}

void link_e2e_pair_cancel(void)
{
    if (!s_pair.active) return;
    bool had_prompt = s_pair.prompt_shown;
    s_pair.active = false;
    s_pair.prompt_shown = false;
    if (s_ws) link_noise_resp_abort(&s_ws->pair_resp);
    if (had_prompt && s_ops.on_close_pair_prompt) s_ops.on_close_pair_prompt(-1);
}

void link_e2e_pair_request(const cJSON *frame)
{
    if (!s_ws || !frame) return;
    const cJSON *req = cJSON_GetObjectItemCaseSensitive(frame, "req");
    const cJSON *inv_id = cJSON_GetObjectItemCaseSensitive(frame, "invite_id");
    const cJSON *m1 = cJSON_GetObjectItemCaseSensitive(frame, "m1");
    if (!cJSON_IsString(req) || !req->valuestring[0] || strlen(req->valuestring) >= sizeof(s_pair.req)) return;
    if (!cJSON_IsString(inv_id) || !cJSON_IsString(m1)) {
        send_pair_offer_err(req->valuestring, "bad_invite");
        return;
    }
    if (atomic_load(&s_uncertain) || (s_ops.image_valid && !s_ops.image_valid())) {
        send_pair_offer_err(req->valuestring, "busy");
        return;
    }
    if (s_pair.active) {
        send_pair_offer_err(req->valuestring, "pair_busy");
        return;
    }
    if (s_ops.can_accept_pair && !s_ops.can_accept_pair()) {
        send_pair_offer_err(req->valuestring, "unsupported");
        return;
    }

    uint8_t req_inv[LINK_NOISE_INVITE_ID_BYTES];
    size_t inv_n = 0;
    if (!link_hex_decode_lower(inv_id->valuestring, strlen(inv_id->valuestring), req_inv, sizeof(req_inv), &inv_n) || inv_n != 8) {
        send_pair_offer_err(req->valuestring, "bad_invite");
        return;
    }

    state_lock();
    int64_t now = now_us();
    if (s_state.count >= LINK_SEAL_MAX_SLOTS) {
        state_unlock();
        send_pair_offer_err(req->valuestring, "slots_full");
        return;
    }
    if (s_has_burned && link_ct_equal(s_burned_id, req_inv, 8)) {
        state_unlock();
        send_pair_offer_err(req->valuestring, "invite_used");
        return;
    }
    if (!s_invite_active || !link_ct_equal(s_invite_id, req_inv, 8)) {
        state_unlock();
        send_pair_offer_err(req->valuestring, "bad_invite");
        return;
    }
    if (now - s_invite_created_us >= LINK_E2E_INVITE_TTL_US) {
        state_unlock();
        send_pair_offer_err(req->valuestring, "invite_expired");
        return;
    }
    char invite_str[LINK_NOISE_INVITE_STR_LEN + 1];
    link_seal_err_t fe = link_invite_format(s_invite_psk, invite_str);
    uint8_t cur_sc[LINK_SEAL_SC_BYTES];
    memcpy(cur_sc, s_sess.cur.sc, sizeof(cur_sc));
    state_unlock();

    if (fe != LINK_SEAL_OK) {
        link_zeroize(invite_str, sizeof(invite_str));
        send_pair_offer_err(req->valuestring, "bad_invite");
        return;
    }

    char m2_b64[LINK_NOISE_M2_B64_LEN + 16];
    size_t m2_len = 0;
    const char *did = dev_id();
    link_seal_err_t ae = link_noise_resp_accept(&s_ws->pair_resp,
                                                invite_str, LINK_NOISE_INVITE_STR_LEN,
                                                did, strlen(did),
                                                m1->valuestring, strlen(m1->valuestring),
                                                cur_sc, &s_ws->scratch,
                                                m2_b64, sizeof(m2_b64), &m2_len);
    link_zeroize(invite_str, sizeof(invite_str));
    if (ae != LINK_SEAL_OK) {
        /* m1 did not open: invite S is kept intact! */
        send_pair_offer_err(req->valuestring, "bad_invite");
        return;
    }

    /* Check kid collision before burning S / accepting. */
    state_lock();
    bool dup = find_slot_unlocked(&s_state, s_ws->pair_resp.kid) >= 0;
    if (!dup) {
        /* m1 opened: BURN S IN RAM FIRST before sending m2! */
        link_zeroize(s_invite_psk, sizeof(s_invite_psk));
        memcpy(s_burned_id, s_invite_id, 8);
        s_has_burned = true;
        s_invite_active = false;
        s_reveal_until_us = 0;
    }
    state_unlock();

    if (dup) {
        link_noise_resp_abort(&s_ws->pair_resp);
        send_pair_offer_err(req->valuestring, "bad_invite");
        return;
    }

    s_pair.active = true;
    s_pair.prompt_shown = false;
    strcpy(s_pair.req, req->valuestring);
    s_pair.deadline_us = now_us() + LINK_E2E_PAIR_TIMEOUT_US;

    if (s_ops.send_json) {
        cJSON *out = cJSON_CreateObject();
        if (out) {
            cJSON_AddStringToObject(out, "t", "pair.offer");
            cJSON_AddStringToObject(out, "req", s_pair.req);
            cJSON_AddBoolToObject(out, "ok", true);
            cJSON_AddStringToObject(out, "m2", m2_b64);
            s_ops.send_json(out);
            cJSON_Delete(out);
        }
    }
}

void link_e2e_pair_confirm(const cJSON *frame)
{
    if (!s_ws || !frame || !s_pair.active) return;
    if (s_ws->pair_resp.stage != LINK_RESP_OFFERED) return;
    const cJSON *req = cJSON_GetObjectItemCaseSensitive(frame, "req");
    const cJSON *confirm = cJSON_GetObjectItemCaseSensitive(frame, "confirm");
    if (!cJSON_IsString(req) || strcmp(req->valuestring, s_pair.req) != 0) return;
    if (!cJSON_IsString(confirm)) return;

    /* Design section 1: bad tag changes nothing; pairing still expires at 110 s. */
    link_seal_err_t e = link_noise_resp_verify_confirm(&s_ws->pair_resp,
                                                       confirm->valuestring,
                                                       strlen(confirm->valuestring));
    if (e != LINK_SEAL_OK) return;

    /* Verified! Only now show PAIR WITH <name>? using the authenticated name from m1. */
    bool switching = !atomic_load(&s_private);
    s_pair.prompt_shown = true;
    if (s_ops.on_show_pair_prompt) {
        if (s_ops.on_show_pair_prompt(s_ws->pair_resp.name, switching) != ESP_OK) {
            link_e2e_pair_decide(false, "rejected");
        }
    }
}

void link_e2e_pair_decide(bool accept, const char *reason)
{
    if (!s_ws || !s_pair.active) return;
    char req_copy[sizeof(s_pair.req)];
    strcpy(req_copy, s_pair.req);
    bool was_prompt = s_pair.prompt_shown;

    if (!accept) {
        char rcpt[LINK_NOISE_RECEIPT_B64_LEN + 1] = "";
        if (s_ws->pair_resp.stage == LINK_RESP_CONFIRMED) {
            (void)link_noise_resp_receipt(&s_ws->pair_resp, false, rcpt);
        } else {
            link_noise_resp_abort(&s_ws->pair_resp);
        }
        s_pair.active = false;
        s_pair.prompt_shown = false;
        if (was_prompt && s_ops.on_close_pair_prompt) s_ops.on_close_pair_prompt(reason && !strcmp(reason, "rejected") ? 1 : -1);
        (void)link_e2e_invite_rotate();
        send_pair_result(req_copy, false, reason ? reason : "rejected", NULL, rcpt[0] ? rcpt : NULL, link_e2e_invite_id());
        return;
    }

    if (s_ws->pair_resp.stage != LINK_RESP_CONFIRMED) {
        link_e2e_pair_cancel();
        return;
    }

    bool was_legacy = !atomic_load(&s_private);

    wr_msg_t msg;
    memset(&msg, 0, sizeof(msg));
    msg.op = WR_ADD_SLOT;
    memcpy(msg.slot.kid, s_ws->pair_resp.kid, LINK_SEAL_KID_BYTES);
    memcpy(msg.slot.root, s_ws->pair_resp.root, LINK_SEAL_KEY_BYTES);
    snprintf(msg.slot.name, sizeof(msg.slot.name), "%s", s_ws->pair_resp.name);
    msg.slot.paired_at = now_us() / 1000000LL;
    msg.slot.relay_revoked = false;

    esp_err_t we = submit_write(&msg);
    link_zeroize(&msg.slot, sizeof(msg.slot));
    if (we != ESP_OK) {
        /* Uncertain-write rule: NO receipt at all! */
        s_pair.active = false;
        s_pair.prompt_shown = false;
        link_noise_resp_abort(&s_ws->pair_resp);
        return;
    }

    /* Order on first private approval (section 4):
     * 1. Dispatcher is already private (s_private set in submit_write).
     * 2. Stop legacy display/audio/scene/atlas/rhythm/wave work BEFORE receipt leaves.
     * 3. Close prompt onto idle face.
     * 4. Sign and send receipt. */
    if (was_legacy) {
        atomic_fetch_add(&s_display_gen, 1);
        if (s_ops.on_enter_private) s_ops.on_enter_private();
    }
    if (was_prompt && s_ops.on_close_pair_prompt) s_ops.on_close_pair_prompt(0);

    char kid_hex[17];
    memcpy(kid_hex, s_ws->pair_resp.kid_hex, sizeof(kid_hex));
    char rcpt[LINK_NOISE_RECEIPT_B64_LEN + 1] = "";
    link_seal_err_t re = link_noise_resp_receipt(&s_ws->pair_resp, true, rcpt);
    s_pair.active = false;
    s_pair.prompt_shown = false;

    (void)link_e2e_invite_rotate();
    if (re == LINK_SEAL_OK) {
        send_pair_result(req_copy, true, NULL, kid_hex, rcpt, link_e2e_invite_id());
    }
}

/* ---- Session roll & periodic tick ---- */

static esp_err_t roll_session_internal(const uint8_t *new_sc_opt)
{
    uint8_t roots[LINK_SEAL_MAX_SLOTS][LINK_SEAL_KEY_BYTES];
    bool active[LINK_SEAL_MAX_SLOTS];
    memset(roots, 0, sizeof(roots));
    memset(active, 0, sizeof(active));

    state_lock();
    for (size_t i = 0; i < s_state.count; i++) {
        memcpy(roots[i], s_state.slots[i].root, LINK_SEAL_KEY_BYTES);
        active[i] = true;
    }
    link_seal_err_t e;
#ifdef LINK_SEAL_HOST_TEST
    e = link_seal_session_roll_det(&s_sess, new_sc_opt, roots, active, LINK_SEAL_MAX_SLOTS);
#else
    (void)new_sc_opt;
    e = link_seal_session_roll(&s_sess, roots, active, LINK_SEAL_MAX_SLOTS);
#endif
    if (e == LINK_SEAL_OK) {
        for (size_t i = 0; i < s_state.count; i++) {
            (void)link_replay_roll(&s_ws->replay[i], s_sess.cur.sc);
        }
        s_sess_at_us = now_us();
    }
    state_unlock();
    link_zeroize(roots, sizeof(roots));
    return e == LINK_SEAL_OK ? ESP_OK : ESP_FAIL;
}

void link_e2e_tick(void)
{
    if (!atomic_load(&s_ready) || !s_ws) return;
    int64_t now = now_us();

    if (s_pair.active && now >= s_pair.deadline_us) {
        link_e2e_pair_decide(false, "timeout");
    }

    if (now - s_sess_at_us >= LINK_E2E_SESSION_ROLL_US) {
        (void)roll_session_internal(NULL);
    }

    if (!s_pair.active && s_invite_active && now - s_invite_created_us >= LINK_E2E_INVITE_TTL_US) {
        (void)link_e2e_invite_rotate();
    }
}

/* ---- Command reply helpers ---- */

static void send_res_err(const char *id, const char *err, const char *sc_hint)
{
    if (!s_ops.send_json) return;
    cJSON *res = cJSON_CreateObject();
    if (!res) return;
    cJSON_AddStringToObject(res, "t", "res");
    cJSON_AddStringToObject(res, "id", id);
    cJSON_AddBoolToObject(res, "ok", false);
    cJSON_AddStringToObject(res, "error", err);
    if (sc_hint && sc_hint[0]) cJSON_AddStringToObject(res, "sc", sc_hint);
    s_ops.send_json(res);
    cJSON_Delete(res);
}

static void send_res_ok(const char *id, cJSON *result)
{
    if (!s_ops.send_json) { cJSON_Delete(result); return; }
    cJSON *res = cJSON_CreateObject();
    if (!res) { cJSON_Delete(result); return; }
    cJSON_AddStringToObject(res, "t", "res");
    cJSON_AddStringToObject(res, "id", id);
    cJSON_AddBoolToObject(res, "ok", true);
    cJSON_AddItemToObject(res, "result", result ? result : cJSON_CreateObject());
    s_ops.send_json(res);
    cJSON_Delete(res);
}

static void send_sealed_res(const char *id,
                            const uint8_t kid[LINK_SEAL_KID_BYTES],
                            const uint8_t k_d2a[LINK_SEAL_KEY_BYTES],
                            const uint8_t sc[LINK_SEAL_SC_BYTES],
                            uint8_t kind_byte,
                            const char *name,
                            const uint8_t rid[LINK_SEAL_RID_BYTES],
                            const uint8_t *json_bytes, size_t json_len,
                            bool pending_ask)
{
    if (!s_ops.send_json || !s_ws) return;
    const char *did = dev_id();
    size_t out_len = 0;
    link_seal_err_t se = link_seal_reply_kdir(did, strlen(did), kid, k_d2a, sc,
                                              kind_byte, name, strlen(name), rid,
                                              json_bytes, json_len, &s_ws->scratch,
                                              s_ws->reply_b64, sizeof(s_ws->reply_b64), &out_len);
    if (se != LINK_SEAL_OK) {
        send_res_err(id, link_seal_err_str(se), NULL);
        return;
    }
    cJSON *res = cJSON_CreateObject();
    if (!res) return;
    cJSON_AddStringToObject(res, "t", "res");
    cJSON_AddStringToObject(res, "id", id);
    cJSON_AddBoolToObject(res, "ok", true);
    cJSON_AddStringToObject(res, "sealed", s_ws->reply_b64);
    if (pending_ask) cJSON_AddBoolToObject(res, "pending", true);
    s_ops.send_json(res);
    cJSON_Delete(res);
}

static void send_sealed_err_result(const char *id,
                                   const uint8_t kid[LINK_SEAL_KID_BYTES],
                                   const uint8_t k_d2a[LINK_SEAL_KEY_BYTES],
                                   const uint8_t sc[LINK_SEAL_SC_BYTES],
                                   const char *name,
                                   const uint8_t rid[LINK_SEAL_RID_BYTES],
                                   const char *err_code)
{
    int n = snprintf((char *)s_ws->reply_json, sizeof(s_ws->reply_json),
                     "{\"error\":\"%s\",\"ok\":false}", err_code);
    if (n <= 0 || (size_t)n >= sizeof(s_ws->reply_json)) return;
    send_sealed_res(id, kid, k_d2a, sc, LINK_SEAL_KIND_RESULT, name, rid,
                    s_ws->reply_json, (size_t)n, false);
}

/* ---- Helpers to read validated fields out of lj_doc_t ---- */

static uint32_t lj_obj_find(const lj_doc_t *doc, uint32_t obj_idx, const char *key)
{
    if (!doc || obj_idx >= doc->val_count || doc->vals[obj_idx].type != LJ_OBJECT) return LINK_JSON_NONE;
    size_t klen = strlen(key);
    uint32_t first = doc->vals[obj_idx].u.list.first;
    uint32_t count = doc->vals[obj_idx].u.list.count;
    for (uint32_t i = 0; i < count; i++) {
        uint32_t ci = doc->elems[first + i];
        if (doc->vals[ci].key_len == klen &&
            memcmp(doc->str_buf + doc->vals[ci].key_off, key, klen) == 0) {
            return ci;
        }
    }
    return LINK_JSON_NONE;
}

static int32_t resolve_named_color(const char *s, size_t len)
{
    /* Trim ASCII spaces and lowercase into small buffer. */
    while (len > 0 && (*s == ' ' || *s == '\t')) { s++; len--; }
    while (len > 0 && (s[len - 1] == ' ' || s[len - 1] == '\t')) len--;
    if (len == 0 || len > 15) return -1;
    char buf[16];
    for (size_t i = 0; i < len; i++) buf[i] = (char)tolower((unsigned char)s[i]);
    buf[len] = '\0';
    uint32_t rgb = 0;
    if (link_color_parse(buf, &rgb)) return (int32_t)rgb;
    static const struct { const char *name; int32_t rgb; } PAL[] = {
        { "green",  0x3ccf96 },
        { "red",    0xf06565 },
        { "amber",  0xf5b942 },
        { "blue",   0x5ca8ff },
        { "violet", 0xb88cff },
        { "pink",   0xff7eb6 },
        { "cyan",   0x5ce1e6 },
        { "white",  0xf1f3f5 },
    };
    for (size_t i = 0; i < sizeof(PAL) / sizeof(PAL[0]); i++) {
        if (strcmp(buf, PAL[i].name) == 0) return PAL[i].rgb;
    }
    return -1;
}

static void trim_ascii_copy(const char *src, size_t len, char *dst, size_t cap)
{
    while (len > 0 && (*src == ' ' || *src == '\t' || *src == '\r' || *src == '\n')) { src++; len--; }
    while (len > 0 && (src[len - 1] == ' ' || src[len - 1] == '\t' || src[len - 1] == '\r' || src[len - 1] == '\n')) len--;
    if (len >= cap) len = cap - 1;
    memcpy(dst, src, len);
    dst[len] = '\0';
}

/* ---- sc.get handler ---- */

static void handle_sc_get(const char *id, const cJSON *args)
{
    if (atomic_load(&s_uncertain) || (s_ops.image_valid && !s_ops.image_valid())) {
        send_res_err(id, "busy", NULL);
        return;
    }
    if (!cJSON_IsObject(args)) {
        send_res_err(id, "invalid_args", NULL);
        return;
    }
    char *raw = cJSON_PrintUnformatted(args);
    if (!raw) { send_res_err(id, "oom", NULL); return; }

    lj_doc_t doc;
    const uint8_t *kid_s = NULL, *q_s = NULL;
    size_t kid_len = 0, q_len = 0;
    link_seal_err_t de = link_seal_decode_sc_query((const uint8_t *)raw, strlen(raw),
                                                   s_ws->scratch.json_ws, s_ws->scratch.json_ws_cap,
                                                   &doc, &kid_s, &kid_len, &q_s, &q_len);
    free(raw);
    if (de != LINK_SEAL_OK) {
        lj_doc_release(&doc);
        send_res_err(id, link_seal_err_str(de), NULL);
        return;
    }

    uint8_t kid_bytes[LINK_SEAL_KID_BYTES];
    size_t kn = 0;
    if (!link_hex_decode_lower((const char *)kid_s, kid_len, kid_bytes, sizeof(kid_bytes), &kn) || kn != 8) {
        lj_doc_release(&doc);
        send_res_err(id, "bad_seal", NULL);
        return;
    }

    uint8_t root[LINK_SEAL_KEY_BYTES];
    uint8_t cur_sc[LINK_SEAL_SC_BYTES];
    state_lock();
    int idx = find_slot_unlocked(&s_state, kid_bytes);
    if (idx >= 0) {
        memcpy(root, s_state.slots[idx].root, sizeof(root));
        memcpy(cur_sc, s_sess.cur.sc, sizeof(cur_sc));
    }
    state_unlock();

    if (idx < 0) {
        lj_doc_release(&doc);
        send_res_err(id, "unknown_key", NULL);
        return;
    }

    char sc_b64[23], t_b64[23];
    const char *did = dev_id();
    link_seal_err_t ae = link_seal_sc_answer(did, strlen(did), kid_bytes, root,
                                             (const char *)q_s, q_len, cur_sc, sc_b64, t_b64);
    link_zeroize(root, sizeof(root));
    lj_doc_release(&doc);

    if (ae != LINK_SEAL_OK) {
        send_res_err(id, link_seal_err_str(ae), NULL);
        return;
    }
    cJSON *res = cJSON_CreateObject();
    if (!res) { send_res_err(id, "oom", NULL); return; }
    cJSON_AddStringToObject(res, "sc", sc_b64);
    cJSON_AddStringToObject(res, "t", t_b64);
    send_res_ok(id, res);
}

/* ---- Strict unsealed command handler in private mode ---- */

static bool cjson_key_count_is(const cJSON *obj, int expected)
{
    if (!cJSON_IsObject(obj)) return false;
    int n = 0;
    for (const cJSON *c = obj->child; c; c = c->next) n++;
    return n == expected;
}

static bool str_in_enum_id(const char *s, int enum_id)
{
    if (!s || enum_id < 0) return false;
    link_schema_enum_t en = LINK_SCHEMA_ENUMS[enum_id];
    for (uint16_t i = 0; i < en.count; i++) {
        if (strcmp(s, LINK_SCHEMA_ENUM_VALS[en.start + i]) == 0) return true;
    }
    return false;
}

static void handle_unsealed_private_cmd(const char *id, const char *name, const cJSON *args)
{
    bool is_update = strcmp(name, "update") == 0;
    if (!is_update && !link_seal_is_unsealed_allowed(name, strlen(name))) {
        diag_msg(false, "link.cmd refused private_mode");
        send_res_err(id, "private_mode", NULL);
        return;
    }

    if (!cJSON_IsObject(args)) {
        send_res_err(id, "invalid_args", NULL);
        return;
    }

    /* Relay-authored update offer (version check + owner tap handled in self_update). */
    if (is_update) {
        cJSON *res = NULL;
        esp_err_t e = s_ops.on_dispatch_cmd ? s_ops.on_dispatch_cmd("update", args, &res) : ESP_ERR_NOT_SUPPORTED;
        if (e == ESP_OK) send_res_ok(id, res);
        else { cJSON_Delete(res); send_res_err(id, e == ESP_ERR_INVALID_ARG ? "invalid_args" : "busy", NULL); }
        return;
    }

    if (strcmp(name, "status") == 0) {
        if (!cjson_key_count_is(args, 0)) { send_res_err(id, "invalid_args", NULL); return; }
        cJSON *res = NULL;
        esp_err_t e = s_ops.on_private_status ? s_ops.on_private_status(&res) : ESP_ERR_NOT_SUPPORTED;
        if (e == ESP_OK) send_res_ok(id, res);
        else { cJSON_Delete(res); send_res_err(id, "device_error", NULL); }
        return;
    }

    if (strcmp(name, "mood") == 0) {
        /* Strict unsealed schema: only {"mood":"<enum>"} (unknown fields refused). */
        const cJSON *m = cJSON_GetObjectItemCaseSensitive(args, "mood");
        if (!cjson_key_count_is(args, 1) || !cJSON_IsString(m) || !str_in_enum_id(m->valuestring, 0)) {
            send_res_err(id, "invalid_args", NULL);
            return;
        }
        cJSON *res = NULL;
        esp_err_t e = s_ops.on_dispatch_cmd ? s_ops.on_dispatch_cmd("mood", args, &res) : ESP_OK;
        if (e == ESP_OK) send_res_ok(id, res);
        else { cJSON_Delete(res); send_res_err(id, "invalid_args", NULL); }
        return;
    }

    if (strcmp(name, "act") == 0) {
        const cJSON *a = cJSON_GetObjectItemCaseSensitive(args, "action");
        if (!cjson_key_count_is(args, 1) || !cJSON_IsString(a) || !str_in_enum_id(a->valuestring, 1)) {
            send_res_err(id, "invalid_args", NULL);
            return;
        }
        cJSON *res = NULL;
        esp_err_t e = s_ops.on_dispatch_cmd ? s_ops.on_dispatch_cmd("act", args, &res) : ESP_OK;
        if (e == ESP_OK) send_res_ok(id, res);
        else { cJSON_Delete(res); send_res_err(id, "invalid_args", NULL); }
        return;
    }

    if (strcmp(name, "progress") == 0) {
        /* Strict unsealed schema: only pct (0..100) and/or done (bool), never step text. */
        bool seen_pct = false, seen_done = false;
        for (const cJSON *c = args->child; c; c = c->next) {
            if (!c->string) { send_res_err(id, "invalid_args", NULL); return; }
            if (strcmp(c->string, "pct") == 0) {
                if (seen_pct || !cJSON_IsNumber(c) || !isfinite(c->valuedouble) || c->valuedouble < 0 || c->valuedouble > 100) {
                    send_res_err(id, "invalid_args", NULL); return;
                }
                seen_pct = true;
            } else if (strcmp(c->string, "done") == 0) {
                if (seen_done || !cJSON_IsBool(c)) { send_res_err(id, "invalid_args", NULL); return; }
                seen_done = true;
            } else {
                send_res_err(id, "invalid_args", NULL); return;
            }
        }
        cJSON *res = NULL;
        esp_err_t e = s_ops.on_dispatch_cmd ? s_ops.on_dispatch_cmd("progress", args, &res) : ESP_OK;
        if (e == ESP_OK) send_res_ok(id, res);
        else { cJSON_Delete(res); send_res_err(id, "invalid_args", NULL); }
        return;
    }

    if (strcmp(name, "scene.clear") == 0) {
        if (!cjson_key_count_is(args, 0)) { send_res_err(id, "invalid_args", NULL); return; }
        cJSON *res = NULL;
        esp_err_t e = s_ops.on_dispatch_cmd ? s_ops.on_dispatch_cmd("scene.clear", args, &res) : ESP_OK;
        if (e == ESP_OK) send_res_ok(id, res);
        else { cJSON_Delete(res); send_res_err(id, "device_error", NULL); }
        return;
    }

    send_res_err(id, "private_mode", NULL);
}

/* ---- Sealed command handler ---- */

static void handle_sealed_cmd(const char *id, const char *name, const char *blob_b64, const char *relay_job)
{
    if (!s_ws) { send_res_err(id, "oom", NULL); return; }
    size_t name_len = strlen(name);
    size_t blob_len = strlen(blob_b64);

    if (!link_seal_is_private_allowed(name, name_len)) {
        send_res_err(id, "private_mode", NULL);
        return;
    }
    if (atomic_load(&s_uncertain)) {
        send_res_err(id, "busy", NULL);
        return;
    }

    uint8_t kind = 0;
    uint8_t kid[LINK_SEAL_KID_BYTES];
    uint8_t req_sc[LINK_SEAL_SC_BYTES];
    link_seal_err_t pe = link_seal_peek_header(blob_b64, blob_len, &kind, kid, req_sc);
    if (pe != LINK_SEAL_OK || kind != LINK_SEAL_KIND_REQUEST) {
        send_res_err(id, pe == LINK_SEAL_ERR_TOO_LARGE ? "too_large" : "bad_seal", NULL);
        return;
    }

    uint8_t k_a2d[LINK_SEAL_KEY_BYTES];
    uint8_t k_d2a[LINK_SEAL_KEY_BYTES];
    uint8_t cur_sc[LINK_SEAL_SC_BYTES];
    char cur_sc_b64[23] = "";
    int slot_idx = -1;
    bool sc_found = false;

    state_lock();
    slot_idx = find_slot_unlocked(&s_state, kid);
    memcpy(cur_sc, s_sess.cur.sc, sizeof(cur_sc));
    if (slot_idx >= 0) {
        const uint8_t *ka = link_seal_session_k_a2d(&s_sess, (size_t)slot_idx, req_sc);
        const uint8_t *kd = link_seal_session_k_d2a(&s_sess, (size_t)slot_idx);
        if (ka && kd) {
            memcpy(k_a2d, ka, sizeof(k_a2d));
            memcpy(k_d2a, kd, sizeof(k_d2a));
            sc_found = true;
        }
    }
    state_unlock();

    if (slot_idx < 0) {
        send_res_err(id, "unknown_key", NULL);
        return;
    }
    if (!sc_found) {
        size_t sl = 0;
        (void)link_b64url_encode(cur_sc, sizeof(cur_sc), cur_sc_b64, sizeof(cur_sc_b64), &sl);
        send_res_err(id, "stale_session", cur_sc_b64);
        return;
    }

    const char *did = dev_id();
    link_seal_err_t oe = link_seal_open_request_kdir(did, strlen(did), kid, k_a2d, req_sc,
                                                     name, name_len, blob_b64, blob_len,
                                                     &s_ws->scratch, &s_ws->opened);
    link_zeroize(k_a2d, sizeof(k_a2d));
    if (oe != LINK_SEAL_OK) {
        link_zeroize(k_d2a, sizeof(k_d2a));
        send_res_err(id, link_seal_err_str(oe), NULL);
        return;
    }

    /* Board order for each request (section 3):
     * open -> recheck slot exists -> check rid against BOTH live replay sets & reserve -> validate -> dispatch. */
    uint8_t rid[LINK_SEAL_RID_BYTES];
    memcpy(rid, s_ws->opened.rid, sizeof(rid));

    state_lock();
    int cur_idx = find_slot_unlocked(&s_state, kid);
    link_seal_err_t re = LINK_SEAL_ERR_BAD_SEAL;
    if (cur_idx >= 0) {
        re = link_replay_check_and_reserve(&s_ws->replay[cur_idx], s_ws->opened.sc, rid);
        const uint8_t *kd = link_seal_session_k_d2a(&s_sess, (size_t)cur_idx);
        if (kd) memcpy(k_d2a, kd, sizeof(k_d2a));
        memcpy(cur_sc, s_sess.cur.sc, sizeof(cur_sc));
    }
    state_unlock();

    if (cur_idx < 0) {
        link_seal_opened_req_release(&s_ws->opened);
        link_zeroize(k_d2a, sizeof(k_d2a));
        send_res_err(id, "unknown_key", NULL);
        return;
    }
    if (re != LINK_SEAL_OK) {
        link_seal_opened_req_release(&s_ws->opened);
        if (re == LINK_SEAL_ERR_STALE_SESSION) {
            size_t sl = 0;
            (void)link_b64url_encode(cur_sc, sizeof(cur_sc), cur_sc_b64, sizeof(cur_sc_b64), &sl);
            send_res_err(id, "stale_session", cur_sc_b64);
        } else {
            send_sealed_err_result(id, kid, k_d2a, cur_sc, name, rid, link_seal_err_str(re));
        }
        link_zeroize(k_d2a, sizeof(k_d2a));
        return;
    }

    link_seal_err_t ve = link_seal_validate_cmd(name, name_len, &s_ws->opened.doc, s_ws->opened.args_idx, NULL, 0);
    if (ve != LINK_SEAL_OK) {
        link_seal_opened_req_release(&s_ws->opened);
        send_sealed_err_result(id, kid, k_d2a, cur_sc, name, rid, link_seal_err_str(ve));
        link_zeroize(k_d2a, sizeof(k_d2a));
        return;
    }

    /* Dispatch Phase 2 commands (show, ask, status, unpair, mood, act, progress, scene.clear). */
    const lj_doc_t *doc = &s_ws->opened.doc;
    uint32_t aidx = s_ws->opened.args_idx;

    if (strcmp(name, "show") == 0) {
        uint32_t ti = lj_obj_find(doc, aidx, "text");
        uint32_t wi = lj_obj_find(doc, aidx, "wpm");
        uint32_t mi = lj_obj_find(doc, aidx, "marks");
        const char *text = (const char *)(doc->str_buf + doc->vals[ti].u.str.off);
        size_t tlen = doc->vals[ti].u.str.len;
        int wpm = (wi != LINK_JSON_NONE && doc->vals[wi].type == LJ_INT) ? (int)doc->vals[wi].u.ival : 0;
        link_mark_t marks[LINK_MARKS_MAX];
        int nmarks = 0;
        bool marks_ok = true;
        if (mi != LINK_JSON_NONE && doc->vals[mi].type == LJ_ARRAY) {
            uint32_t mf = doc->vals[mi].u.list.first;
            uint32_t mc = doc->vals[mi].u.list.count;
            if (mc > LINK_MARKS_MAX) {
                marks_ok = false;
            } else {
                for (uint32_t i = 0; i < mc; i++) {
                    uint32_t tup = doc->elems[mf + i];
                    if (doc->vals[tup].type != LJ_ARRAY || doc->vals[tup].u.list.count != 2) {
                        marks_ok = false; break;
                    }
                    uint32_t tf = doc->vals[tup].u.list.first;
                    uint32_t w_idx = doc->elems[tf];
                    uint32_t n_idx = doc->elems[tf + 1];
                    if (doc->vals[w_idx].type != LJ_INT || doc->vals[n_idx].type != LJ_STRING ||
                        doc->vals[w_idx].u.ival < 0 || doc->vals[w_idx].u.ival > LINK_MARK_WORD_MAX) {
                        marks_ok = false; break;
                    }
                    bool is_act = false;
                    int8_t cue_id = -1;
                    if (!link_cue_resolve((const char *)(doc->str_buf + doc->vals[n_idx].u.str.off),
                                          doc->vals[n_idx].u.str.len, &is_act, &cue_id)) {
                        marks_ok = false; break;
                    }
                    marks[nmarks++] = (link_mark_t){
                        .word = (uint16_t)doc->vals[w_idx].u.ival,
                        .act = is_act,
                        .id = cue_id,
                    };
                }
            }
        }
        if (!marks_ok) {
            link_seal_opened_req_release(&s_ws->opened);
            send_sealed_err_result(id, kid, k_d2a, cur_sc, "show", rid, "invalid_args");
            link_zeroize(k_d2a, sizeof(k_d2a));
            return;
        }
        esp_err_t e = s_ops.on_show_cmd ? s_ops.on_show_cmd(text, tlen, wpm, marks, nmarks) : ESP_OK;
        link_seal_opened_req_release(&s_ws->opened);
        /* Diagnostics at the source (section 2): command name + outcome only, never text. */
        diag_msg(e != ESP_OK, e == ESP_OK ? "link.cmd show -> ok" : "link.cmd show -> err");
        if (e == ESP_OK) {
            static const char OK_JSON[] = "{\"ok\":true,\"result\":{}}";
            send_sealed_res(id, kid, k_d2a, cur_sc, LINK_SEAL_KIND_RESULT, "show", rid,
                            (const uint8_t *)OK_JSON, sizeof(OK_JSON) - 1, false);
        } else {
            const char *ec = e == ESP_ERR_INVALID_ARG ? "invalid_args" :
                             e == ESP_ERR_INVALID_STATE ? "busy" : "device_error";
            send_sealed_err_result(id, kid, k_d2a, cur_sc, "show", rid, ec);
        }
        link_zeroize(k_d2a, sizeof(k_d2a));
        return;
    }

    if (strcmp(name, "ask") == 0) {
        if (s_ops.has_touch && !s_ops.has_touch()) {
            link_seal_opened_req_release(&s_ws->opened);
            send_sealed_err_result(id, kid, k_d2a, cur_sc, "ask", rid, "unsupported");
            link_zeroize(k_d2a, sizeof(k_d2a));
            return;
        }
        link_e2e_ask_req_t areq;
        memset(&areq, 0, sizeof(areq));
        memcpy(areq.kid, kid, LINK_SEAL_KID_BYTES);
        memcpy(areq.rid, rid, LINK_SEAL_RID_BYTES);
        if (relay_job && relay_job[0]) snprintf(areq.job, sizeof(areq.job), "%s", relay_job);
        for (int i = 0; i < 5; i++) areq.colors[i] = -1;

        uint32_t oi = lj_obj_find(doc, aidx, "options");
        uint32_t opt_first = doc->vals[oi].u.list.first;
        uint32_t opt_cnt = doc->vals[oi].u.list.count;
        areq.n_options = (int)opt_cnt;
        for (uint32_t i = 0; i < opt_cnt && i < 5; i++) {
            uint32_t elem = doc->elems[opt_first + i];
            if (doc->vals[elem].type == LJ_STRING) {
                trim_ascii_copy((const char *)(doc->str_buf + doc->vals[elem].u.str.off),
                                doc->vals[elem].u.str.len, areq.labels[i], sizeof(areq.labels[i]));
            } else if (doc->vals[elem].type == LJ_OBJECT) {
                uint32_t li = lj_obj_find(doc, elem, "label");
                uint32_t ci = lj_obj_find(doc, elem, "color");
                if (li != LINK_JSON_NONE && doc->vals[li].type == LJ_STRING) {
                    trim_ascii_copy((const char *)(doc->str_buf + doc->vals[li].u.str.off),
                                    doc->vals[li].u.str.len, areq.labels[i], sizeof(areq.labels[i]));
                }
                if (ci != LINK_JSON_NONE && doc->vals[ci].type == LJ_STRING) {
                    areq.colors[i] = resolve_named_color((const char *)(doc->str_buf + doc->vals[ci].u.str.off),
                                                         doc->vals[ci].u.str.len);
                }
            }
        }
        uint32_t col_i = lj_obj_find(doc, aidx, "colors");
        if (col_i != LINK_JSON_NONE && doc->vals[col_i].type == LJ_ARRAY) {
            uint32_t cf = doc->vals[col_i].u.list.first;
            uint32_t cc = doc->vals[col_i].u.list.count;
            for (uint32_t i = 0; i < cc && i < 5; i++) {
                uint32_t ce = doc->elems[cf + i];
                if (doc->vals[ce].type == LJ_STRING) {
                    areq.colors[i] = resolve_named_color((const char *)(doc->str_buf + doc->vals[ce].u.str.off),
                                                         doc->vals[ce].u.str.len);
                }
            }
        }
        uint32_t ti = lj_obj_find(doc, aidx, "title");
        if (ti != LINK_JSON_NONE && doc->vals[ti].type == LJ_STRING) {
            trim_ascii_copy((const char *)(doc->str_buf + doc->vals[ti].u.str.off),
                            doc->vals[ti].u.str.len, areq.title, sizeof(areq.title));
        }
        uint32_t ts_i = lj_obj_find(doc, aidx, "timeout_s");
        uint32_t tms_i = lj_obj_find(doc, aidx, "timeout_ms");
        areq.timeout_ms = 60000u;
        if (ts_i != LINK_JSON_NONE && doc->vals[ts_i].type == LJ_INT) areq.timeout_ms = (unsigned)(doc->vals[ts_i].u.ival * 1000LL);
        else if (tms_i != LINK_JSON_NONE && doc->vals[tms_i].type == LJ_INT) areq.timeout_ms = (unsigned)doc->vals[tms_i].u.ival;

        link_seal_opened_req_release(&s_ws->opened);

        esp_err_t e = s_ops.on_open_private_ask ? s_ops.on_open_private_ask(&areq) : ESP_ERR_NOT_SUPPORTED;
        diag_msg(e != ESP_OK, e == ESP_OK ? "link.cmd ask -> ok" : "link.cmd ask -> err");
        if (e == ESP_OK) {
            static const char ACK_JSON[] = "{\"ok\":true}";
            send_sealed_res(id, kid, k_d2a, cur_sc, LINK_SEAL_KIND_ACK, "ask", rid,
                            (const uint8_t *)ACK_JSON, sizeof(ACK_JSON) - 1, true);
        } else if (e == ESP_ERR_NOT_FOUND) {
            /* Owner slot was revoked during question admission: never seal with revoked key. */
            send_res_err(id, "unknown_key", NULL);
        } else {
            const char *ec = e == ESP_ERR_NOT_SUPPORTED ? "unsupported" :
                             e == ESP_ERR_INVALID_STATE ? "busy" : "invalid_args";
            send_sealed_err_result(id, kid, k_d2a, cur_sc, "ask", rid, ec);
        }
        link_zeroize(k_d2a, sizeof(k_d2a));
        return;
    }

    if (strcmp(name, "status") == 0) {
        link_seal_opened_req_release(&s_ws->opened);
        cJSON *st = NULL;
        esp_err_t e = s_ops.on_private_status ? s_ops.on_private_status(&st) : ESP_ERR_NOT_SUPPORTED;
        if (e == ESP_OK && st) {
            cJSON *wrap = cJSON_CreateObject();
            if (wrap) {
                cJSON_AddBoolToObject(wrap, "ok", true);
                cJSON_AddItemToObject(wrap, "result", st);
                char *txt = cJSON_PrintUnformatted(wrap);
                cJSON_Delete(wrap);
                if (txt) {
                    send_sealed_res(id, kid, k_d2a, cur_sc, LINK_SEAL_KIND_RESULT, "status", rid,
                                    (const uint8_t *)txt, strlen(txt), false);
                    free(txt);
                } else {
                    send_sealed_err_result(id, kid, k_d2a, cur_sc, "status", rid, "oom");
                }
            } else {
                cJSON_Delete(st);
            }
        } else {
            cJSON_Delete(st);
            send_sealed_err_result(id, kid, k_d2a, cur_sc, "status", rid, "device_error");
        }
        link_zeroize(k_d2a, sizeof(k_d2a));
        return;
    }

    if (strcmp(name, "unpair") == 0) {
        link_seal_opened_req_release(&s_ws->opened);
        char kid_hex[17];
        link_hex_encode(kid, LINK_SEAL_KID_BYTES, kid_hex, sizeof(kid_hex));
        esp_err_t re_unpair = link_e2e_revoke_kid(kid_hex);
        if (re_unpair == ESP_OK) {
            static const char OK_UNPAIR[] = "{\"ok\":true,\"result\":{\"unpaired\":true}}";
            send_sealed_res(id, kid, k_d2a, cur_sc, LINK_SEAL_KIND_RESULT, "unpair", rid,
                            (const uint8_t *)OK_UNPAIR, sizeof(OK_UNPAIR) - 1, false);
        } else if (!atomic_load(&s_uncertain)) {
            send_sealed_err_result(id, kid, k_d2a, cur_sc, "unpair", rid, "device_error");
        }
        link_zeroize(k_d2a, sizeof(k_d2a));
        return;
    }

    /* Other phase-2-safe commands in allowlist (mood, act, progress, scene.clear). */
    if (strcmp(name, "mood") == 0 || strcmp(name, "act") == 0 ||
        strcmp(name, "progress") == 0 || strcmp(name, "scene.clear") == 0) {
        size_t clen = 0;
        bool ok_c = lj_write_canonical(doc, aidx, s_ws->reply_json, sizeof(s_ws->reply_json) - 1, &clen);
        link_seal_opened_req_release(&s_ws->opened);
        if (!ok_c) {
            send_sealed_err_result(id, kid, k_d2a, cur_sc, name, rid, "too_large");
            link_zeroize(k_d2a, sizeof(k_d2a));
            return;
        }
        s_ws->reply_json[clen] = '\0';
        cJSON *parsed = cJSON_Parse((const char *)s_ws->reply_json);
        link_zeroize(s_ws->reply_json, clen);
        cJSON *res = NULL;
        esp_err_t e = (parsed && s_ops.on_dispatch_cmd) ? s_ops.on_dispatch_cmd(name, parsed, &res) : ESP_ERR_INVALID_ARG;
        cJSON_Delete(parsed);
        diag_msg(e != ESP_OK, e == ESP_OK ? "link.cmd sealed -> ok" : "link.cmd sealed -> err");
        if (e == ESP_OK) {
            cJSON *wrap = cJSON_CreateObject();
            if (wrap) {
                cJSON_AddBoolToObject(wrap, "ok", true);
                cJSON_AddItemToObject(wrap, "result", res ? res : cJSON_CreateObject());
                char *txt = cJSON_PrintUnformatted(wrap);
                cJSON_Delete(wrap);
                if (txt) {
                    send_sealed_res(id, kid, k_d2a, cur_sc, LINK_SEAL_KIND_RESULT, name, rid,
                                    (const uint8_t *)txt, strlen(txt), false);
                    free(txt);
                }
            } else {
                cJSON_Delete(res);
            }
        } else {
            cJSON_Delete(res);
            send_sealed_err_result(id, kid, k_d2a, cur_sc, name, rid,
                                   e == ESP_ERR_INVALID_ARG ? "invalid_args" :
                                   e == ESP_ERR_INVALID_STATE ? "busy" : "device_error");
        }
        link_zeroize(k_d2a, sizeof(k_d2a));
        return;
    }

    /* Commands deferred to Phase 3 (pkg.install, rhythm/wave/scene with view_owner_ok, etc.). */
    link_seal_opened_req_release(&s_ws->opened);
    send_sealed_err_result(id, kid, k_d2a, cur_sc, name, rid, "unsupported");
    link_zeroize(k_d2a, sizeof(k_d2a));
}

bool link_e2e_handle_cmd(const cJSON *frame)
{
    if (!cJSON_IsObject(frame) || !atomic_load(&s_ready)) return false;
    const cJSON *id = cJSON_GetObjectItemCaseSensitive(frame, "id");
    const cJSON *name = cJSON_GetObjectItemCaseSensitive(frame, "name");
    const cJSON *sealed = cJSON_GetObjectItemCaseSensitive(frame, "sealed");
    const cJSON *args = cJSON_GetObjectItemCaseSensitive(frame, "args");
    const cJSON *job = cJSON_GetObjectItemCaseSensitive(frame, "job");
    if (!cJSON_IsString(id) || strlen(id->valuestring) > 128) return atomic_load(&s_private);

    bool is_priv = atomic_load(&s_private);
    bool is_sc = cJSON_IsString(name) && strcmp(name->valuestring, "sc.get") == 0;
    bool has_sealed_field = sealed != NULL;
    bool has_sealed = cJSON_IsString(sealed);

    if (!is_priv && !is_sc && !has_sealed_field) return false;

    if (!cJSON_IsString(name) || !name->valuestring[0]) {
        send_res_err(id->valuestring, "invalid_args", NULL);
        return true;
    }
    if (has_sealed_field && !has_sealed) {
        send_res_err(id->valuestring, "bad_seal", NULL);
        return true;
    }

    if (is_sc) {
        cJSON *empty = NULL;
        const cJSON *a = args;
        if (!a) { empty = cJSON_CreateObject(); a = empty; }
        handle_sc_get(id->valuestring, a);
        cJSON_Delete(empty);
        return true;
    }

    if (has_sealed) {
        handle_sealed_cmd(id->valuestring, name->valuestring, sealed->valuestring,
                          cJSON_IsString(job) ? job->valuestring : NULL);
        return true;
    }

    cJSON *empty = NULL;
    const cJSON *a = args;
    if (!a) { empty = cJSON_CreateObject(); a = empty; }
    handle_unsealed_private_cmd(id->valuestring, name->valuestring, a);
    cJSON_Delete(empty);
    return true;
}

/* ---- Sealed ask answer & private event emission ---- */

void link_e2e_emit_ask_answer(const uint8_t kid[LINK_SEAL_KID_BYTES],
                              const uint8_t rid[LINK_SEAL_RID_BYTES],
                              const char *relay_job,
                              int index, const char *label, const char *reason)
{
    if (!s_ws || !s_ops.send_json) return;
    if (s_ops.is_connected && !s_ops.is_connected()) return;

    uint8_t k_d2a[LINK_SEAL_KEY_BYTES];
    uint8_t cur_sc[LINK_SEAL_SC_BYTES];
    bool ok_slot = false;

    /* Recheck slot still exists before sealing anything (design section 1). */
    state_lock();
    int idx = find_slot_unlocked(&s_state, kid);
    if (idx >= 0) {
        const uint8_t *kd = link_seal_session_k_d2a(&s_sess, (size_t)idx);
        if (kd) {
            memcpy(k_d2a, kd, sizeof(k_d2a));
            memcpy(cur_sc, s_sess.cur.sc, sizeof(cur_sc));
            ok_slot = true;
        }
    }
    state_unlock();
    if (!ok_slot) return;

    cJSON *payload = cJSON_CreateObject();
    if (!payload) { link_zeroize(k_d2a, sizeof(k_d2a)); return; }
    if (index >= 0) {
        cJSON_AddNumberToObject(payload, "index", index);
        if (label) cJSON_AddStringToObject(payload, "label", label);
    } else {
        cJSON_AddNullToObject(payload, "index");
        cJSON_AddStringToObject(payload, "reason", reason ? reason : "cancelled");
    }
    char *txt = cJSON_PrintUnformatted(payload);
    cJSON_Delete(payload);
    if (!txt) { link_zeroize(k_d2a, sizeof(k_d2a)); return; }

    const char *did = dev_id();
    size_t blen = 0;
    link_seal_err_t se = link_seal_reply_kdir(did, strlen(did), kid, k_d2a, cur_sc,
                                              LINK_SEAL_KIND_FINAL, "answer", 6, rid,
                                              (const uint8_t *)txt, strlen(txt), &s_ws->scratch,
                                              s_ws->reply_b64, sizeof(s_ws->reply_b64), &blen);
    link_zeroize(k_d2a, sizeof(k_d2a));
    link_zeroize(txt, strlen(txt));
    free(txt);
    if (se != LINK_SEAL_OK) return;

    char kid_hex[17];
    link_hex_encode(kid, LINK_SEAL_KID_BYTES, kid_hex, sizeof(kid_hex));

    cJSON *evt = cJSON_CreateObject();
    if (!evt) return;
    cJSON_AddStringToObject(evt, "t", "evt");
    cJSON_AddStringToObject(evt, "name", "answer");
    cJSON_AddStringToObject(evt, "kid", kid_hex);
    cJSON_AddStringToObject(evt, "sealed", s_ws->reply_b64);
    if (relay_job && relay_job[0]) cJSON_AddStringToObject(evt, "job", relay_job);
    s_ops.send_json(evt);
    cJSON_Delete(evt);
}

void link_e2e_emit_sealed_event(const uint8_t kid[LINK_SEAL_KID_BYTES],
                                const uint8_t rid[LINK_SEAL_RID_BYTES],
                                const char *event_name, const cJSON *data)
{
    if (!s_ws || !s_ops.send_json || !event_name || !event_name[0]) return;
    if (s_ops.is_connected && !s_ops.is_connected()) return;

    uint8_t k_d2a[LINK_SEAL_KEY_BYTES];
    uint8_t cur_sc[LINK_SEAL_SC_BYTES];
    int64_t seq = 0;
    bool ok_slot = false;

    state_lock();
    int idx = find_slot_unlocked(&s_state, kid);
    if (idx >= 0) {
        const uint8_t *kd = link_seal_session_k_d2a(&s_sess, (size_t)idx);
        if (kd && link_seal_session_next_seq(&s_sess, (size_t)idx, &seq) == LINK_SEAL_OK) {
            memcpy(k_d2a, kd, sizeof(k_d2a));
            memcpy(cur_sc, s_sess.cur.sc, sizeof(cur_sc));
            ok_slot = true;
        }
    }
    state_unlock();
    if (!ok_slot) return;

    cJSON *payload = data ? cJSON_Duplicate(data, true) : cJSON_CreateObject();
    if (!payload) { link_zeroize(k_d2a, sizeof(k_d2a)); return; }
    cJSON_DeleteItemFromObjectCaseSensitive(payload, "seq");
    cJSON_AddNumberToObject(payload, "seq", (double)seq);
    char *txt = cJSON_PrintUnformatted(payload);
    cJSON_Delete(payload);
    if (!txt) { link_zeroize(k_d2a, sizeof(k_d2a)); return; }

    const char *did = dev_id();
    size_t blen = 0;
    link_seal_err_t se = link_seal_reply_kdir(did, strlen(did), kid, k_d2a, cur_sc,
                                              LINK_SEAL_KIND_EVENT, event_name, strlen(event_name), rid,
                                              (const uint8_t *)txt, strlen(txt), &s_ws->scratch,
                                              s_ws->reply_b64, sizeof(s_ws->reply_b64), &blen);
    link_zeroize(k_d2a, sizeof(k_d2a));
    link_zeroize(txt, strlen(txt));
    free(txt);
    if (se != LINK_SEAL_OK) return;

    char kid_hex[17];
    link_hex_encode(kid, LINK_SEAL_KID_BYTES, kid_hex, sizeof(kid_hex));

    cJSON *evt = cJSON_CreateObject();
    if (!evt) return;
    cJSON_AddStringToObject(evt, "t", "evt");
    cJSON_AddStringToObject(evt, "name", event_name);
    cJSON_AddStringToObject(evt, "kid", kid_hex);
    cJSON_AddStringToObject(evt, "sealed", s_ws->reply_b64);
    s_ops.send_json(evt);
    cJSON_Delete(evt);
}

/* ---- Local owner actions ---- */

esp_err_t link_e2e_revoke_kid(const char *kid_hex)
{
    if (!kid_hex || strlen(kid_hex) != 16) return ESP_ERR_INVALID_ARG;
    uint8_t kid[LINK_SEAL_KID_BYTES];
    size_t n = 0;
    if (!link_hex_decode_lower(kid_hex, 16, kid, sizeof(kid), &n) || n != 8) return ESP_ERR_INVALID_ARG;

    wr_msg_t msg;
    memset(&msg, 0, sizeof(msg));
    msg.op = WR_REVOKE_SLOT;
    memcpy(msg.kid, kid, sizeof(kid));
    esp_err_t e = submit_write(&msg);
    if (e != ESP_OK) return e;

    /* Drop any pending ask owned by this revoked slot without sealing anything. */
    if (s_ops.on_cancel_ask_for_kid) s_ops.on_cancel_ask_for_kid(kid);

    /* Notify relay to revoke the token (best-effort; board is authoritative). */
    if (s_ops.send_json && (!s_ops.is_connected || s_ops.is_connected())) {
        cJSON *j = cJSON_CreateObject();
        if (j) {
            cJSON_AddStringToObject(j, "t", "slot.revoke");
            cJSON_AddStringToObject(j, "kid", kid_hex);
            s_ops.send_json(j);
            cJSON_Delete(j);
        }
    }
    return ESP_OK;
}

esp_err_t link_e2e_forget_local(void)
{
    /* Design section 1: cancel pending pairing & prompt, erase every slot & root,
     * set mode = private, in ONE write of the state blob. */
    link_e2e_pair_cancel();
    state_lock();
    link_zeroize(s_invite_psk, sizeof(s_invite_psk));
    s_invite_active = false;
    s_reveal_until_us = 0;
    state_unlock();

    wr_msg_t msg;
    memset(&msg, 0, sizeof(msg));
    msg.op = WR_FORGET;
    esp_err_t e = submit_write(&msg);
    if (e == ESP_OK) {
        if (s_ops.on_enter_private) s_ops.on_enter_private();
        (void)link_e2e_invite_rotate();
    }
    return e;
}

esp_err_t link_e2e_set_legacy(void)
{
    wr_msg_t msg;
    memset(&msg, 0, sizeof(msg));
    msg.op = WR_SET_LEGACY;
    return submit_write(&msg);
}

/* ---- Local GET /api/link JSON ---- */

void link_e2e_status_json(cJSON *j)
{
    if (!j) return;
    cJSON_AddStringToObject(j, "mode", link_e2e_is_private() ? "private" : "legacy");
    cJSON_AddBoolToObject(j, "image_valid", !s_ops.image_valid || s_ops.image_valid());

    cJSON *arr = cJSON_AddArrayToObject(j, "agents");
    if (!arr) return;
    state_lock();
    for (size_t i = 0; i < s_state.count; i++) {
        const link_e2e_slot_t *s = &s_state.slots[i];
        cJSON *it = cJSON_CreateObject();
        if (!it) continue;
        char khex[17];
        link_hex_encode(s->kid, LINK_SEAL_KID_BYTES, khex, sizeof(khex));
        cJSON_AddStringToObject(it, "kid", khex);
        cJSON_AddStringToObject(it, "name", s->name);
        cJSON_AddNumberToObject(it, "paired_at", (double)s->paired_at);
        cJSON_AddBoolToObject(it, "relay_revoked", s->relay_revoked);
        cJSON_AddItemToArray(arr, it);
    }
    state_unlock();
}

#ifdef LINK_SEAL_HOST_TEST
esp_err_t link_e2e_force_session_roll(const uint8_t *new_sc_opt)
{
    return roll_session_internal(new_sc_opt);
}

void link_e2e_current_sc(uint8_t out_sc[LINK_SEAL_SC_BYTES])
{
    state_lock();
    memcpy(out_sc, s_sess.cur.sc, LINK_SEAL_SC_BYTES);
    state_unlock();
}

esp_err_t link_e2e_enqueue_revoke_async(const char *kid_hex)
{
    if (!kid_hex || strlen(kid_hex) != 16) return ESP_ERR_INVALID_ARG;
    uint8_t kid[LINK_SEAL_KID_BYTES];
    size_t n = 0;
    if (!link_hex_decode_lower(kid_hex, 16, kid, sizeof(kid), &n) || n != 8) return ESP_ERR_INVALID_ARG;
    wr_msg_t m;
    memset(&m, 0, sizeof(m));
    m.op = WR_REVOKE_SLOT;
    memcpy(m.kid, kid, sizeof(kid));
    return submit_write(&m);
}

void link_e2e_drain_writer(void)
{
    while (s_host_q_count > 0) {
        wr_msg_t next = s_host_q[s_host_q_head];
        s_host_q_head = (s_host_q_head + 1) % HOST_WR_Q_CAP;
        s_host_q_count--;
        apply_write_msg(&next);
    }
}
#endif
