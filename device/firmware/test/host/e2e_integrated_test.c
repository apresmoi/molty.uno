/* SPDX-License-Identifier: MIT
 * e2e_integrated_test.c - Integrated C host test compiling REAL link_e2e.c, link_ask.c,
 * fluid_ask.c, link_cmd.c, link_uplink.c, link_protocol.c, link_seal.c, and link_noise.c.
 *
 * Proves:
 *  - Finding 3: competing revoke (pthread) and tap on real link_ask.c never leak a legacy
 *    answer frame, retain immutable ownership, and suppress all legacy answers in private mode.
 *  - Finding 5: exact relay JSON frames (with job and without job) pass through link_e2e_handle_cmd
 *    into real link_ask_open_private and emit authentic sealed answer events on tap.
 *  - Finding 7: legacy -> private migration discards queued text, active legacy ask, and queued
 *    mic PCM frames in real uplink_t and gates outgoing binary writes BEFORE approval receipt.
 *  - Finding 12: real link_cmd_show_text_marks + link_cmd_marks_tick schedules mood tints,
 *    "working" mood, and gestures as mole_fluid_text_shown advances word by word. */
#include "link_ask.h"
#include "link_cmd.h"
#include "link_e2e.h"
#include "link_noise.h"
#include "link_protocol.h"
#include "link_rand.h"
#include "link_seal.h"
#include "link_uplink.h"
#include "fluid_ask.h"
#include "mole_creature.h"
#include "mole_fluid.h"
#include "molty_board.h"
#include "mole_diag.h"
#include "haptic.h"
#include "link_client.h"
#include "link_audio.h"
#include "link_pair.h"
#include "self_update.h"
#include "pkg_cmd.h"
#include "rhythm_dev.h"
#include "esp_timer.h"
#include "esp_app_desc.h"
#include "nvs.h"

#include <assert.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---- In-memory NVS stub ---- */
static pthread_mutex_t g_nvs_mux = PTHREAD_MUTEX_INITIALIZER;
static uint8_t g_nvs_blob[2048];
static size_t  g_nvs_blob_len = 0;
static bool    g_nvs_has_blob = false;
static char    g_nvs_migrated[8];
static bool    g_nvs_has_migrated = false;

static void nvs_reset(void)
{
    pthread_mutex_lock(&g_nvs_mux);
    memset(g_nvs_blob, 0, sizeof(g_nvs_blob));
    g_nvs_blob_len = 0;
    g_nvs_has_blob = false;
    g_nvs_migrated[0] = 0;
    g_nvs_has_migrated = false;
    pthread_mutex_unlock(&g_nvs_mux);
}

esp_err_t nvs_open(const char *ns, int mode, nvs_handle_t *out)
{
    (void)mode;
    *out = !strcmp(ns, LINK_E2E_NVS_NS) ? 1 : 2;
    return ESP_OK;
}
void nvs_close(nvs_handle_t h) { (void)h; }
esp_err_t nvs_get_blob(nvs_handle_t h, const char *key, void *out, size_t *len)
{
    (void)h; (void)key;
    pthread_mutex_lock(&g_nvs_mux);
    if (!g_nvs_has_blob) { pthread_mutex_unlock(&g_nvs_mux); return ESP_ERR_NVS_NOT_FOUND; }
    if (!out) { *len = g_nvs_blob_len; pthread_mutex_unlock(&g_nvs_mux); return ESP_OK; }
    if (*len < g_nvs_blob_len) { pthread_mutex_unlock(&g_nvs_mux); return ESP_ERR_INVALID_SIZE; }
    memcpy(out, g_nvs_blob, g_nvs_blob_len);
    *len = g_nvs_blob_len;
    pthread_mutex_unlock(&g_nvs_mux);
    return ESP_OK;
}
esp_err_t nvs_set_blob(nvs_handle_t h, const char *key, const void *data, size_t len)
{
    (void)h; (void)key;
    assert(len <= sizeof(g_nvs_blob));
    pthread_mutex_lock(&g_nvs_mux);
    memcpy(g_nvs_blob, data, len);
    g_nvs_blob_len = len;
    g_nvs_has_blob = true;
    pthread_mutex_unlock(&g_nvs_mux);
    return ESP_OK;
}
esp_err_t nvs_get_str(nvs_handle_t h, const char *key, char *out, size_t *len)
{
    (void)h; (void)key;
    pthread_mutex_lock(&g_nvs_mux);
    if (!g_nvs_has_migrated) { pthread_mutex_unlock(&g_nvs_mux); return ESP_ERR_NVS_NOT_FOUND; }
    size_t need = strlen(g_nvs_migrated) + 1;
    if (*len < need) { pthread_mutex_unlock(&g_nvs_mux); return ESP_ERR_INVALID_SIZE; }
    memcpy(out, g_nvs_migrated, need);
    *len = need;
    pthread_mutex_unlock(&g_nvs_mux);
    return ESP_OK;
}
esp_err_t nvs_set_str(nvs_handle_t h, const char *key, const char *v)
{
    (void)h; (void)key;
    pthread_mutex_lock(&g_nvs_mux);
    snprintf(g_nvs_migrated, sizeof(g_nvs_migrated), "%s", v ? v : "");
    g_nvs_has_migrated = true;
    pthread_mutex_unlock(&g_nvs_mux);
    return ESP_OK;
}
esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_OK; }

/* ---- Deterministic RNG ---- */
static uint64_t g_rng = 0x123456789abcdef0ULL;
static void test_rng_fill(uint8_t *dst, size_t n)
{
    for (size_t i = 0; i < n; i++) {
        g_rng ^= g_rng << 13;
        g_rng ^= g_rng >> 7;
        g_rng ^= g_rng << 17;
        dst[i] = (uint8_t)(g_rng & 0xffu);
    }
}
static bool test_rng_hook(uint8_t *dst, size_t n, void *ctx)
{
    (void)ctx;
    test_rng_fill(dst, n);
    return true;
}

/* ---- Platform / display / audio / transport stubs ---- */
static atomic_llong g_now_us = 1000000LL;
int64_t esp_timer_get_time(void) { return atomic_load(&g_now_us); }

static const esp_app_desc_t g_app_desc = { .version = "0.2.0" };
const esp_app_desc_t *esp_app_get_description(void) { return &g_app_desc; }

bool molty_board_has(unsigned cap) { (void)cap; return true; }
bool molty_board_has_touch(void) { return true; }
bool molty_board_has_mic(void) { return true; }
bool molty_board_has_speaker(void) { return true; }
const char *molty_board_id(void) { return "test-board"; }
int molty_display_width(void) { return 412; }
int molty_display_height(void) { return 412; }
esp_err_t molty_speaker_set_volume(uint8_t v) { (void)v; return ESP_OK; }
bool molty_imu_get(molty_imu_sample_t *s) { memset(s, 0, sizeof(*s)); return true; }

static char g_last_state_json[512];
static char g_last_text[512];
static unsigned g_text_ver = 0;
static int g_shown_word = -1;
static unsigned g_ask_seq = 0;
static atomic_uint g_ask_shown_seq = 0;
static fluid_ask_layout_t g_last_ask_layout;
static void (*g_on_creature_select_hook)(void) = NULL;
static void (*g_on_ask_show_hook)(void) = NULL;

static int g_act_calls = 0;
static int g_last_act_id = -1;
static int g_cue_mood_calls = 0;
static int g_last_cue_mood = -1;

esp_err_t mole_creature_select(const char *id)
{
    (void)id;
    if (g_on_creature_select_hook) {
        void (*fn)(void) = g_on_creature_select_hook;
        g_on_creature_select_hook = NULL;
        fn();
    }
    return ESP_OK;
}
esp_err_t mole_creature_state_set(const char *json)
{
    snprintf(g_last_state_json, sizeof(g_last_state_json), "%s", json ? json : "");
    return ESP_OK;
}
const char *mole_creature_current(void) { return "fluid"; }
esp_err_t mole_creature_state_get(char **out)
{
    *out = strdup(g_last_state_json[0] ? g_last_state_json : "{\"mood\":\"idle\"}");
    return *out ? ESP_OK : ESP_ERR_NO_MEM;
}

esp_err_t mole_fluid_ask_show(const fluid_ask_q_t *q, unsigned *seq)
{
    fluid_ask_lay(q, &g_last_ask_layout);
    g_ask_seq++;
    atomic_store(&g_ask_shown_seq, g_ask_seq);
    if (seq) *seq = g_ask_seq;
    if (g_on_ask_show_hook) {
        void (*fn)(void) = g_on_ask_show_hook;
        g_on_ask_show_hook = NULL;
        fn();
    }
    return ESP_OK;
}
void mole_fluid_ask_end(void) { atomic_store(&g_ask_shown_seq, 0); }
void mole_fluid_ask_pick(int pick) { (void)pick; atomic_store(&g_ask_shown_seq, 0); }
unsigned mole_fluid_ask_shown(void) { return atomic_load(&g_ask_shown_seq); }

esp_err_t mole_fluid_set_text(const char *text, int len)
{
    size_t c = (len > 0 && (size_t)len < sizeof(g_last_text) - 1) ? (size_t)len : 0;
    if (c > 0) memcpy(g_last_text, text, c);
    g_last_text[c] = 0;
    g_text_ver++;
    g_shown_word = -1;
    return ESP_OK;
}

static void opt_tap_xy(int opt, float *dx, float *dy)
{
    for (int i = 0; i < g_last_ask_layout.ntargets; i++) {
        if (g_last_ask_layout.tg[i].opt == opt) {
            *dx = g_last_ask_layout.tg[i].cx * 206.0f;
            *dy = g_last_ask_layout.tg[i].cy * 206.0f;
            return;
        }
    }
    assert(0 && "option target not found in fluid_ask_layout_t");
}
unsigned mole_fluid_text_ver(void) { return g_text_ver; }
bool mole_fluid_text_shown(unsigned ver, int word) { return ver == g_text_ver && g_shown_word >= word; }
bool mole_fluid_screen_on(void) { return true; }
void mole_fluid_act(int act) { g_act_calls++; g_last_act_id = act; }
void mole_fluid_cue_mood(int mood, unsigned ver) { (void)ver; g_cue_mood_calls++; g_last_cue_mood = mood; }
void mole_fluid_progress(float pct, bool done) { (void)pct; (void)done; }
int mole_fluid_gesture(const char *name, float *dur) { (void)name; if (dur) *dur = 0.5f; return 0; }
char *mole_fluid_creature_info(unsigned *gen) { if (gen) *gen = 1; return strdup("{}"); }
float mole_fluid_fps(void) { return 30.0f; }
esp_err_t mole_fluid_gestures_apply(const cJSON *b) { (void)b; return ESP_OK; }
cJSON *mole_fluid_gestures_json(void) { return cJSON_CreateObject(); }
void mole_fluid_mood_hold(double s) { (void)s; }

void mole_diag_log(bool important, const char *fmt, ...) { (void)important; (void)fmt; }
void mole_diag_event(bool important, const char *fmt, ...) { (void)important; (void)fmt; }
void mole_diag_job_begin(const char *job) { (void)job; }
void mole_diag_job_end(const char *job) { (void)job; }
cJSON *mole_diag_json(int tl) { (void)tl; return cJSON_CreateObject(); }
char *mole_diag_log_text(uint32_t since, size_t max, uint32_t *next, bool raw)
{
    (void)since; (void)max; (void)raw;
    if (next) *next = 0;
    return strdup("");
}

void haptic_cue(const char *name) { (void)name; }
void haptic_touch(void) {}
esp_err_t haptic_cmd(const cJSON *args, cJSON **out) { (void)args; (void)out; return ESP_OK; }

void link_audio_external_react(uint32_t ms) { (void)ms; }
esp_err_t link_audio_say(const cJSON *args, cJSON **out) { (void)args; (void)out; return ESP_OK; }
esp_err_t link_audio_listen(const cJSON *args, cJSON **out) { (void)args; (void)out; return ESP_OK; }
esp_err_t link_audio_listen_stop(const cJSON *args, cJSON **out) { (void)args; (void)out; return ESP_OK; }
esp_err_t link_audio_say_cancel(const cJSON *args, cJSON **out) { (void)args; (void)out; return ESP_OK; }
esp_err_t link_audio_say_text(const cJSON *args, cJSON **out) { (void)args; (void)out; return ESP_OK; }

bool link_pair_active(void) { return false; }
bool self_update_busy(void) { return false; }
esp_err_t self_update_cmd(const cJSON *args, cJSON **out) { (void)args; (void)out; return ESP_OK; }
esp_err_t pkg_cmd_install(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t pkg_cmd_remove(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t pkg_cmd_list(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t pkg_cmd_scene_play(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t pkg_cmd_scene_queue(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t pkg_cmd_scene_clear(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t pkg_cmd_creature_select(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t pkg_cmd_creature_list(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t atlas_cmd_load(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t atlas_cmd_show(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t rhythm_cmd_play(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t rhythm_cmd_set(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t rhythm_cmd_stop(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t wave_cmd_play(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t wave_cmd_set(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }
esp_err_t wave_cmd_stop(const cJSON *a, cJSON **o) { (void)a; (void)o; return ESP_OK; }

/* ---- Captured wire frames + real uplink_t + send mutex barrier ---- */
static pthread_mutex_t g_send_mux = PTHREAD_MUTEX_INITIALIZER;
static cJSON *g_sent[128];
static int    g_sent_n = 0;
static int    g_binary_sent_after_private = 0;
static int    g_binary_sent_total = 0;

static int16_t g_pcm_storage[UPLINK_SLOTS * UPLINK_SLOT_SAMPLES];
static uplink_t g_uplink;
static pthread_mutex_t g_up_mux = PTHREAD_MUTEX_INITIALIZER;
static bool g_receipt_saw_empty_uplink = false;
static bool g_receipt_saw_no_ask = false;
static bool g_receipt_saw_cleared_text = false;

static void clear_sent(void)
{
    pthread_mutex_lock(&g_send_mux);
    for (int i = 0; i < g_sent_n; i++) cJSON_Delete(g_sent[i]);
    g_sent_n = 0;
    pthread_mutex_unlock(&g_send_mux);
}

static cJSON *last_sent(const char *type)
{
    pthread_mutex_lock(&g_send_mux);
    cJSON *ret = NULL;
    for (int i = g_sent_n - 1; i >= 0; i--) {
        const cJSON *t = cJSON_GetObjectItemCaseSensitive(g_sent[i], "t");
        if (cJSON_IsString(t) && !strcmp(t->valuestring, type)) { ret = g_sent[i]; break; }
    }
    pthread_mutex_unlock(&g_send_mux);
    return ret;
}

esp_err_t link_send_json(const cJSON *j)
{
    pthread_mutex_lock(&g_send_mux);
    assert(g_sent_n < 128);
    const cJSON *t = cJSON_GetObjectItemCaseSensitive(j, "t");
    if (cJSON_IsString(t) && !strcmp(t->valuestring, "pair.result")) {
        pthread_mutex_lock(&g_up_mux);
        g_receipt_saw_empty_uplink = (uplink_pending(&g_uplink) == 0);
        pthread_mutex_unlock(&g_up_mux);
        g_receipt_saw_no_ask = !link_ask_pending();
        g_receipt_saw_cleared_text = (g_last_text[0] == '\0');
    }
    g_sent[g_sent_n++] = cJSON_Duplicate(j, true);
    pthread_mutex_unlock(&g_send_mux);
    return ESP_OK;
}

/* Models link_client.c:send_data() binary mode check under s_send mutex. */
static esp_err_t gated_send_binary(const void *data, size_t len)
{
    (void)data; (void)len;
    pthread_mutex_lock(&g_send_mux);
    if (link_e2e_is_private()) {
        pthread_mutex_unlock(&g_send_mux);
        return ESP_ERR_INVALID_STATE;
    }
    g_binary_sent_total++;
    if (link_e2e_is_private()) g_binary_sent_after_private++;
    pthread_mutex_unlock(&g_send_mux);
    return ESP_OK;
}

bool link_client_connected(void) { return true; }
cJSON *link_identity_caps(void) { return cJSON_CreateArray(); }   /* link_identity.c: cmd status carries the hello caps */

/* ---- Real link_e2e_ops_t wired to real link_ask.c, link_cmd.c, link_uplink.c ---- */
static const char *g_dev_id = "molty-cboard0001";
static bool cb_is_connected(void) { return true; }
static bool cb_image_valid(void) { return true; }
static const char *cb_device_id(void) { return g_dev_id; }
static int64_t cb_now_us(void) { return esp_timer_get_time(); }
static bool cb_can_accept_pair(void) { return true; }
static bool cb_has_touch(void) { return true; }

static void cb_on_enter_private(void)
{
    /* Mirrors link_client.c:e2e_on_enter_private */
    link_ask_cancel();
    link_cmd_marks_clear();
    link_ui_set_text("", 0);
    pthread_mutex_lock(&g_up_mux);
    uplink_drop_all(&g_uplink, false);
    pthread_mutex_unlock(&g_up_mux);
    /* Synchronize with in-flight binary writes under s_send mutex barrier. */
    pthread_mutex_lock(&g_send_mux);
    pthread_mutex_unlock(&g_send_mux);
}

static esp_err_t cb_show_pair_prompt(const char *name, bool switching)
{
    (void)name; (void)switching;
    return ESP_OK;
}
static void cb_close_pair_prompt(int pick) { (void)pick; }
static void cb_uncertain_restart(void) {}
static esp_err_t cb_show_cmd(const char *text, size_t len, int wpm, const link_mark_t *marks, int nmarks)
{
    return link_cmd_show_text_marks(text, len, wpm, marks, nmarks);
}
static esp_err_t cb_open_ask(const link_e2e_ask_req_t *req)
{
    const char *labels[LINK_ASK_MAX];
    for (int i = 0; i < req->n_options; i++) labels[i] = req->labels[i];
    return link_ask_open_private(req->kid, req->rid, req->job, req->title,
                                 labels, req->colors, req->n_options, req->timeout_ms);
}
static void cb_cancel_ask_kid(const uint8_t kid[8]) { link_ask_cancel_for_kid(kid); }
static esp_err_t cb_private_status(cJSON **out) { *out = cJSON_CreateObject(); return ESP_OK; }
static esp_err_t cb_dispatch_cmd(const char *name, const cJSON *args, cJSON **res)
{
    (void)name; (void)args; (void)res;
    return ESP_OK;
}
static void cb_diag(bool imp, const char *msg) { (void)imp; (void)msg; }

static const link_e2e_ops_t g_ops = {
    .send_json = link_send_json,
    .is_connected = cb_is_connected,
    .image_valid = cb_image_valid,
    .device_id = cb_device_id,
    .now_us = cb_now_us,
    .can_accept_pair = cb_can_accept_pair,
    .has_touch = cb_has_touch,
    .on_enter_private = cb_on_enter_private,
    .on_show_pair_prompt = cb_show_pair_prompt,
    .on_close_pair_prompt = cb_close_pair_prompt,
    .on_uncertain_restart = cb_uncertain_restart,
    .on_show_cmd = cb_show_cmd,
    .on_open_private_ask = cb_open_ask,
    .on_cancel_ask_for_kid = cb_cancel_ask_kid,
    .on_private_status = cb_private_status,
    .on_dispatch_cmd = cb_dispatch_cmd,
    .on_diag = cb_diag,
};

/* ---- Minimal Noise NNpsk0 + traffic seal client helpers ---- */
typedef struct {
    uint8_t ck[32], h[32], k[32], e_priv[32], e_pub[32];
    uint64_t n;
} hs_t;

typedef struct {
    uint8_t root[32], kid[8], sc[16], h[32], k_conf[32], k_rcpt[32], crid[16];
    char kid_hex[17];
} agent_t;

static void mix_hash(hs_t *hs, const uint8_t *d, size_t l)
{
    const uint8_t *p[2] = { hs->h, d };
    const size_t ls[2] = { 32, l };
    assert(link_sha256_parts(p, ls, 2, hs->h));
}
static void hkdf2(const uint8_t ck[32], const uint8_t *ikm, size_t l, uint8_t o1[32], uint8_t o2[32])
{
    uint8_t prk[32]; const uint8_t *p0[1] = { ikm }; const size_t l0[1] = { l };
    assert(link_hmac_sha256_parts(ck, 32, p0, l0, 1, prk));
    const uint8_t c1 = 1, c2 = 2;
    const uint8_t *p1[1] = { &c1 }; const size_t l1[1] = { 1 };
    assert(link_hmac_sha256_parts(prk, 32, p1, l1, 1, o1));
    const uint8_t *p2[2] = { o1, &c2 }; const size_t l2[2] = { 32, 1 };
    assert(link_hmac_sha256_parts(prk, 32, p2, l2, 2, o2));
}
static void hkdf3(const uint8_t ck[32], const uint8_t *ikm, size_t l, uint8_t o1[32], uint8_t o2[32], uint8_t o3[32])
{
    uint8_t prk[32]; const uint8_t *p0[1] = { ikm }; const size_t l0[1] = { l };
    assert(link_hmac_sha256_parts(ck, 32, p0, l0, 1, prk));
    const uint8_t c1 = 1, c2 = 2, c3 = 3;
    const uint8_t *p1[1] = { &c1 }; const size_t l1[1] = { 1 };
    assert(link_hmac_sha256_parts(prk, 32, p1, l1, 1, o1));
    const uint8_t *p2[2] = { o1, &c2 }; const size_t l2[2] = { 32, 1 };
    assert(link_hmac_sha256_parts(prk, 32, p2, l2, 2, o2));
    const uint8_t *p3[2] = { o2, &c3 }; const size_t l3[2] = { 32, 1 };
    assert(link_hmac_sha256_parts(prk, 32, p3, l3, 2, o3));
}
static void mix_key(hs_t *hs, const uint8_t *ikm, size_t l)
{
    uint8_t ck[32], k[32]; hkdf2(hs->ck, ikm, l, ck, k);
    memcpy(hs->ck, ck, 32); memcpy(hs->k, k, 32); hs->n = 0;
}
static void mix_key_hash(hs_t *hs, const uint8_t *ikm, size_t l)
{
    uint8_t ck[32], th[32], k[32]; hkdf3(hs->ck, ikm, l, ck, th, k);
    memcpy(hs->ck, ck, 32); mix_hash(hs, th, 32); memcpy(hs->k, k, 32); hs->n = 0;
}

static void pair_agent(const char *name, agent_t *out)
{
    char inv[LINK_NOISE_INVITE_STR_LEN + 1], inv_id[17];
    int exp_s = 0;
    link_e2e_invite_reveal_grant();
    assert(link_e2e_invite_get(inv, inv_id, &exp_s) == ESP_OK);

    uint8_t s[32], id8[8], pro[256];
    size_t pl = 0;
    assert(link_invite_parse(inv, strlen(inv), s) == LINK_SEAL_OK);
    assert(link_invite_derive_id(s, id8) == LINK_SEAL_OK);
    assert(link_noise_build_prologue(g_dev_id, strlen(g_dev_id), id8, pro, sizeof(pro), &pl) == LINK_SEAL_OK);

    hs_t hs;
    memset(&hs, 0, sizeof(hs));
    memcpy(hs.h, LINK_NOISE_PROTOCOL_NAME, 32);
    memcpy(hs.ck, hs.h, 32);
    mix_hash(&hs, pro, pl);
    test_rng_fill(hs.e_priv, 32);
    assert(link_x25519_public_key(hs.e_priv, hs.e_pub) == LINK_SEAL_OK);
    mix_key_hash(&hs, s, 32);
    mix_hash(&hs, hs.e_pub, 32);
    mix_key(&hs, hs.e_pub, 32);

    char pt1[160];
    snprintf(pt1, sizeof(pt1), "{\"name\":\"%s\"}", name);
    size_t pt1_len = strlen(pt1);
    uint8_t m1[256];
    memcpy(m1, hs.e_pub, 32);
    assert(link_noise_aead_encrypt(hs.k, hs.n++, hs.h, 32, (const uint8_t *)pt1, pt1_len, m1 + 32) == LINK_SEAL_OK);
    mix_hash(&hs, m1 + 32, pt1_len + 16);
    char m1_b64[512];
    assert(link_b64url_encode(m1, 32 + pt1_len + 16, m1_b64, sizeof(m1_b64), NULL));

    clear_sent();
    cJSON *req = cJSON_CreateObject();
    cJSON_AddStringToObject(req, "t", "pair.request");
    cJSON_AddStringToObject(req, "req", "rq-int");
    cJSON_AddStringToObject(req, "invite_id", inv_id);
    cJSON_AddStringToObject(req, "m1", m1_b64);
    link_e2e_pair_request(req);
    cJSON_Delete(req);

    cJSON *off = last_sent("pair.offer");
    assert(off && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(off, "ok")));
    const char *m2_b64 = cJSON_GetObjectItemCaseSensitive(off, "m2")->valuestring;
    uint8_t m2[512]; size_t m2_len = 0;
    assert(link_b64url_decode(m2_b64, strlen(m2_b64), m2, sizeof(m2), &m2_len));
    mix_hash(&hs, m2, 32);
    mix_key(&hs, m2, 32);
    uint8_t dh[32];
    assert(link_x25519_dh(hs.e_priv, m2, dh) == LINK_SEAL_OK);
    mix_key(&hs, dh, 32);
    uint8_t pt2[256], nonce[12] = {0};
    size_t ct2 = m2_len - 48;
    uint64_t n2 = hs.n++;
    for (int i = 0; i < 8; i++) nonce[11 - i] = (uint8_t)((n2 >> (i * 8)) & 0xffu);
    assert(link_aes_gcm_decrypt(hs.k, nonce, hs.h, 32, m2 + 32, ct2, m2 + 32 + ct2, pt2) == LINK_SEAL_OK);
    mix_hash(&hs, m2 + 32, ct2 + 16);
    pt2[ct2] = 0;
    cJSON *p2 = cJSON_Parse((const char *)pt2);
    size_t scl = 0;
    assert(link_b64url_decode(cJSON_GetObjectItemCaseSensitive(p2, "sc")->valuestring, 22, out->sc, 16, &scl) && scl == 16);
    cJSON_Delete(p2);

    uint8_t k1[32], k2[32];
    hkdf2(hs.ck, (const uint8_t *)"", 0, k1, k2);
    memcpy(out->h, hs.h, 32);
    link_derived_keys_t dk;
    assert(link_seal_derive_root(out->h, k1, k2, &dk) == LINK_SEAL_OK);
    memcpy(out->root, dk.root, 32);
    memcpy(out->kid, dk.kid, 8);
    memcpy(out->kid_hex, dk.kid_hex, 17);
    memcpy(out->k_conf, dk.k_conf, 32);
    memcpy(out->k_rcpt, dk.k_rcpt, 32);

    test_rng_fill(out->crid, 16);
    uint8_t conf[48];
    memcpy(conf, out->crid, 16);
    static const uint8_t lbl[] = "molty/1 confirm";
    const uint8_t *cp[3] = { lbl, out->h, out->crid };
    const size_t cl[3] = { sizeof(lbl) - 1, 32, 16 };
    assert(link_hmac_sha256_parts(out->k_conf, 32, cp, cl, 3, conf + 16));
    char conf_b64[128];
    assert(link_b64url_encode(conf, 48, conf_b64, sizeof(conf_b64), NULL));

    cJSON *cf = cJSON_CreateObject();
    cJSON_AddStringToObject(cf, "t", "pair.confirm");
    cJSON_AddStringToObject(cf, "req", "rq-int");
    cJSON_AddStringToObject(cf, "confirm", conf_b64);
    link_e2e_pair_confirm(cf);
    cJSON_Delete(cf);
    assert(link_e2e_pair_prompt_shown());

    clear_sent();
    link_e2e_pair_decide(true, NULL);
    link_e2e_drain_writer();
    cJSON *pr = last_sent("pair.result");
    assert(pr && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(pr, "ok")));
}

static void seal_req(const agent_t *a, const uint8_t sc[16], const char *name, const char *args_json,
                     uint8_t out_rid[16], char *out_b64, size_t out_cap)
{
    test_rng_fill(out_rid, 16);
    char rid_b64[24];
    assert(link_b64url_encode(out_rid, 16, rid_b64, sizeof(rid_b64), NULL));
    char pt[1024];
    int pn = snprintf(pt, sizeof(pt), "{\"args\":%s,\"rid\":\"%s\"}", args_json, rid_b64);
    assert(pn > 0 && (size_t)pn < sizeof(pt));
    size_t pad = (((size_t)pn + LINK_SEAL_PAD_BLOCK - 1u) / LINK_SEAL_PAD_BLOCK) * LINK_SEAL_PAD_BLOCK;
    uint8_t pbuf[1024];
    memset(pbuf, 0, pad);
    memcpy(pbuf, pt, (size_t)pn);

    uint8_t n_b[16], hdr[LINK_SEAL_HEADER_BYTES], ad[256], z[16] = {0}, nonce[12] = {0};
    size_t ad_len = 0;
    test_rng_fill(n_b, 16);
    link_seal_build_header(LINK_SEAL_KIND_REQUEST, a->kid, sc, n_b, hdr);
    assert(link_seal_build_ad(LINK_SEAL_DIR_A2D, (const uint8_t *)g_dev_id, strlen(g_dev_id),
                              (const uint8_t *)name, strlen(name), z, hdr, ad, sizeof(ad), &ad_len));
    uint8_t ka[32], kd[32], km[32];
    assert(link_seal_derive_session_keys(a->root, sc, ka, kd) == LINK_SEAL_OK);
    assert(link_seal_derive_msg_key(ka, n_b, km) == LINK_SEAL_OK);

    uint8_t raw[1200];
    memcpy(raw, hdr, LINK_SEAL_HEADER_BYTES);
    assert(link_aes_gcm_encrypt(km, nonce, ad, ad_len, pbuf, pad,
                                raw + LINK_SEAL_HEADER_BYTES, raw + LINK_SEAL_HEADER_BYTES + pad) == LINK_SEAL_OK);
    assert(link_b64url_encode(raw, LINK_SEAL_HEADER_BYTES + pad + 16, out_b64, out_cap, NULL));
}

static cJSON *open_reply(const agent_t *a, const char *name, const char *blob_b64,
                         const uint8_t rid[16], uint8_t *out_kind)
{
    uint8_t raw[2048];
    size_t rl = 0;
    assert(link_b64url_decode(blob_b64, strlen(blob_b64), raw, sizeof(raw), &rl));
    assert(rl >= LINK_SEAL_BLOB_OVERHEAD + LINK_SEAL_PAD_BLOCK);
    *out_kind = raw[1];
    assert(memcmp(raw + 2, a->kid, 8) == 0);
    const uint8_t *sc = raw + 10, *n_b = raw + 26;
    size_t cl = rl - LINK_SEAL_BLOB_OVERHEAD;
    uint8_t ad[256], nonce[12] = {0}, pt[2048];
    size_t ad_len = 0;
    assert(link_seal_build_ad(LINK_SEAL_DIR_D2A, (const uint8_t *)g_dev_id, strlen(g_dev_id),
                              (const uint8_t *)name, strlen(name), rid, raw, ad, sizeof(ad), &ad_len));
    uint8_t ka[32], kd[32], km[32];
    assert(link_seal_derive_session_keys(a->root, sc, ka, kd) == LINK_SEAL_OK);
    assert(link_seal_derive_msg_key(kd, n_b, km) == LINK_SEAL_OK);
    assert(link_aes_gcm_decrypt(km, nonce, ad, ad_len, raw + LINK_SEAL_HEADER_BYTES, cl,
                                raw + LINK_SEAL_HEADER_BYTES + cl, pt) == LINK_SEAL_OK);
    while (cl > 0 && pt[cl - 1] == 0) cl--;
    pt[cl] = 0;
    cJSON *j = cJSON_Parse((const char *)pt);
    assert(j);
    return j;
}

/* ---- Test 1: Finding 7 - Migration discards queued text, legacy ask, and mic PCM before receipt ---- */
static void test_migration_discards_text_ask_and_pcm(void)
{
    nvs_reset();
    uplink_init(&g_uplink, g_pcm_storage);
    g_binary_sent_total = 0;
    g_binary_sent_after_private = 0;
    g_receipt_saw_empty_uplink = false;
    g_receipt_saw_no_ask = false;
    g_receipt_saw_cleared_text = false;

    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    assert(!link_e2e_is_private());

    /* Queue legacy text, open a legacy ask, and push 3 mic PCM frames into real uplink_t. */
    assert(link_cmd_show_text("legacy text on screen", 21, 250) == ESP_OK);
    assert(g_last_text[0] != '\0');

    cJSON *la = cJSON_Parse("{\"job\":\"leg-j1\",\"options\":[\"yes\",\"no\"],\"timeout_ms\":30000}");
    cJSON *la_out = NULL;
    assert(link_ask_cmd(la, &la_out) == ESP_OK);
    cJSON_Delete(la);
    cJSON_Delete(la_out);
    assert(link_ask_pending());

    int16_t samples[160];
    for (int i = 0; i < 160; i++) samples[i] = (int16_t)(i * 3);
    for (uint32_t seq = 0; seq < 3; seq++) {
        uplink_meta_t m = { .seq = seq, .n = 160 };
        assert(uplink_push(&g_uplink, &m, samples));
    }
    assert(uplink_pending(&g_uplink) == 3);

    /* Simulate sender having copied frame 0 before private flip; legacy send works before flip. */
    assert(gated_send_binary(samples, sizeof(samples)) == ESP_OK);
    assert(g_binary_sent_total == 1);

    /* Pair Slot A: flips legacy -> private, calling on_enter_private BEFORE approval receipt! */
    agent_t a;
    pair_agent("agent-mig", &a);
    assert(link_e2e_is_private());
    assert(g_receipt_saw_empty_uplink);
    assert(g_receipt_saw_no_ask);
    assert(g_receipt_saw_cleared_text);
    assert(uplink_pending(&g_uplink) == 0);
    assert(!link_ask_pending());

    /* Pre-copied PCM frame attempting binary write after private flip is refused! */
    assert(gated_send_binary(samples, sizeof(samples)) == ESP_ERR_INVALID_STATE);
    assert(g_binary_sent_after_private == 0);
    assert(g_binary_sent_total == 1);

    link_e2e_deinit();
    clear_sent();
}

/* ---- Test 2: Finding 5 - Exact relay JSON frames (with job AND jobless) into real link_ask.c ---- */
static void test_exact_relay_ask_frames_with_real_link_ask(void)
{
    nvs_reset();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    agent_t a;
    pair_agent("agent-ask", &a);
    uint8_t sc[16];
    link_e2e_current_sc(sc);

    for (int with_job = 1; with_job >= 0; with_job--) {
        uint8_t rid[16];
        char blob[1024];
        seal_req(&a, sc, "ask", "{\"options\":[\"yes\",\"no\"],\"timeout_ms\":15000,\"title\":\"Deploy?\"}",
                 rid, blob, sizeof(blob));

        clear_sent();
        cJSON *frame = cJSON_CreateObject();
        cJSON_AddStringToObject(frame, "t", "cmd");
        cJSON_AddStringToObject(frame, "id", with_job ? "c-ask-job" : "c-ask-nojob");
        cJSON_AddStringToObject(frame, "name", "ask");
        if (with_job) cJSON_AddStringToObject(frame, "job", "molty-cboard0001.j_deadbeef");
        cJSON_AddStringToObject(frame, "sealed", blob);
        assert(link_e2e_handle_cmd(frame));
        cJSON_Delete(frame);

        assert(link_ask_pending());
        cJSON *ack = last_sent("res");
        assert(ack && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(ack, "pending")));
        uint8_t kind = 0;
        cJSON *oa = open_reply(&a, "ask", cJSON_GetObjectItemCaseSensitive(ack, "sealed")->valuestring, rid, &kind);
        assert(kind == LINK_SEAL_KIND_ACK);
        cJSON_Delete(oa);

        /* Tap option at the center of its real fluid_ask_layout_t target. */
        int pick = with_job ? 1 : 0;
        float tx = 0, ty = 0;
        opt_tap_xy(pick, &tx, &ty);
        clear_sent();
        assert(link_ask_tap(tx, ty));
        link_ask_tick();
        assert(!link_ask_pending());

        cJSON *evt = last_sent("evt");
        assert(evt && !strcmp(cJSON_GetObjectItemCaseSensitive(evt, "name")->valuestring, "answer"));
        assert(cJSON_GetObjectItemCaseSensitive(evt, "data") == NULL); /* never unsealed! */
        assert(!strcmp(cJSON_GetObjectItemCaseSensitive(evt, "kid")->valuestring, a.kid_hex));
        if (with_job) {
            assert(!strcmp(cJSON_GetObjectItemCaseSensitive(evt, "job")->valuestring, "molty-cboard0001.j_deadbeef"));
        }
        cJSON *ans = open_reply(&a, "answer", cJSON_GetObjectItemCaseSensitive(evt, "sealed")->valuestring, rid, &kind);
        assert(kind == LINK_SEAL_KIND_FINAL);
        assert(cJSON_GetObjectItemCaseSensitive(ans, "index")->valueint == pick);
        assert(!strcmp(cJSON_GetObjectItemCaseSensitive(ans, "label")->valuestring, pick == 1 ? "no" : "yes"));
        cJSON_Delete(ans);
    }

    link_e2e_deinit();
    clear_sent();
}

/* ---- Test 3: P1 revoke during admission + Finding 3 competing revoke and tap before open ---- */
static char g_hook_revoke_kid_hex[17];
static void hook_revoke_owner_now(void)
{
    assert(link_e2e_revoke_kid(g_hook_revoke_kid_hex) == ESP_OK);
}

static void test_revoke_during_question_admission(void)
{
    nvs_reset();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);

    /* Case A: revoke completes during admission inside mole_creature_select (after link_e2e.c:1517
     * slot check and before link_ask.c publishes the owner/prompt). */
    agent_t a1;
    pair_agent("agent-adm1", &a1);
    uint8_t sc[16];
    link_e2e_current_sc(sc);
    uint8_t rid1[16];
    char blob1[1024];
    seal_req(&a1, sc, "ask", "{\"options\":[\"yes\",\"no\"],\"timeout_ms\":15000,\"title\":\"Adm1?\"}",
             rid1, blob1, sizeof(blob1));
    snprintf(g_hook_revoke_kid_hex, sizeof(g_hook_revoke_kid_hex), "%s", a1.kid_hex);
    g_on_creature_select_hook = hook_revoke_owner_now;

    clear_sent();
    cJSON *f1 = cJSON_CreateObject();
    cJSON_AddStringToObject(f1, "t", "cmd");
    cJSON_AddStringToObject(f1, "id", "c-adm1");
    cJSON_AddStringToObject(f1, "name", "ask");
    cJSON_AddStringToObject(f1, "job", "molty-cboard0001.j_adm1");
    cJSON_AddStringToObject(f1, "sealed", blob1);
    assert(link_e2e_handle_cmd(f1));
    cJSON_Delete(f1);

    /* Revoked owner's prompt MUST NOT remain open or shown on screen, and no ACK is sealed! */
    assert(!link_ask_pending());
    assert(mole_fluid_ask_shown() == 0);
    cJSON *r1 = last_sent("res");
    assert(r1 && cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(r1, "ok")));
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(r1, "error")->valuestring, "unknown_key"));

    /* Case B: revoke completes during admission inside mole_fluid_ask_show (after initial
     * drain_revokes, right before s_open_gen is published). */
    agent_t a2;
    pair_agent("agent-adm2", &a2);
    link_e2e_current_sc(sc);
    uint8_t rid2[16];
    char blob2[1024];
    seal_req(&a2, sc, "ask", "{\"options\":[\"yes\",\"no\"],\"timeout_ms\":15000,\"title\":\"Adm2?\"}",
             rid2, blob2, sizeof(blob2));
    snprintf(g_hook_revoke_kid_hex, sizeof(g_hook_revoke_kid_hex), "%s", a2.kid_hex);
    g_on_ask_show_hook = hook_revoke_owner_now;

    clear_sent();
    cJSON *f2 = cJSON_CreateObject();
    cJSON_AddStringToObject(f2, "t", "cmd");
    cJSON_AddStringToObject(f2, "id", "c-adm2");
    cJSON_AddStringToObject(f2, "name", "ask");
    cJSON_AddStringToObject(f2, "job", "molty-cboard0001.j_adm2");
    cJSON_AddStringToObject(f2, "sealed", blob2);
    assert(link_e2e_handle_cmd(f2));
    cJSON_Delete(f2);

    assert(!link_ask_pending());
    assert(mole_fluid_ask_shown() == 0);
    cJSON *r2 = last_sent("res");
    assert(r2 && cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(r2, "ok")));
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(r2, "error")->valuestring, "unknown_key"));

    /* Case C: revoke notification queued for kid BEFORE open_question runs (without touching s_state
     * yet) must NOT be discarded by an early drain_revokes before admission! */
    agent_t a3;
    pair_agent("agent-adm3", &a3);
    link_e2e_current_sc(sc);
    uint8_t rid3[16];
    char blob3[1024];
    seal_req(&a3, sc, "ask", "{\"options\":[\"yes\",\"no\"],\"timeout_ms\":15000,\"title\":\"Adm3?\"}",
             rid3, blob3, sizeof(blob3));
    link_ask_cancel_for_kid(a3.kid);

    clear_sent();
    cJSON *f3 = cJSON_CreateObject();
    cJSON_AddStringToObject(f3, "t", "cmd");
    cJSON_AddStringToObject(f3, "id", "c-adm3");
    cJSON_AddStringToObject(f3, "name", "ask");
    cJSON_AddStringToObject(f3, "job", "molty-cboard0001.j_adm3");
    cJSON_AddStringToObject(f3, "sealed", blob3);
    assert(link_e2e_handle_cmd(f3));
    cJSON_Delete(f3);

    assert(!link_ask_pending());
    assert(mole_fluid_ask_shown() == 0);
    cJSON *r3 = last_sent("res");
    assert(r3 && cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(r3, "ok")));
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(r3, "error")->valuestring, "unknown_key"));

    link_e2e_deinit();
    clear_sent();
}

typedef struct {
    uint8_t kid[8];
    float tx, ty;
    atomic_bool go;
    atomic_bool stop;
} race_arg_t;

static void *revoke_thread_fn(void *v)
{
    race_arg_t *ra = (race_arg_t *)v;
    while (!atomic_load(&ra->go)) {}
    link_ask_cancel_for_kid(ra->kid);
    return NULL;
}

static void *tap_thread_fn(void *v)
{
    race_arg_t *ra = (race_arg_t *)v;
    while (!atomic_load(&ra->go)) {}
    while (!atomic_load(&ra->stop)) {
        (void)link_ask_tap(ra->tx, ra->ty);
    }
    return NULL;
}

static void test_competing_revoke_and_tap_real_link_ask(void)
{
    nvs_reset();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    agent_t a;
    pair_agent("agent-race", &a);
    uint8_t sc[16];
    link_e2e_current_sc(sc);

    /* Pre-compute option 0 tap coordinates so the tapper can race BEFORE the question opens. */
    fluid_ask_q_t sample_q;
    memset(&sample_q, 0, sizeof(sample_q));
    snprintf(sample_q.title, sizeof(sample_q.title), "Race?");
    sample_q.n = 2;
    snprintf(sample_q.label[0], sizeof(sample_q.label[0]), "ok");
    snprintf(sample_q.label[1], sizeof(sample_q.label[1]), "no");
    fluid_ask_lay(&sample_q, &g_last_ask_layout);
    float tx = 0, ty = 0;
    opt_tap_xy(0, &tx, &ty);

    int sealed_answers = 0;
    int revoked_no_answers = 0;

    /* Both revoke and tap threads start BEFORE link_e2e_handle_cmd opens the question! */
    for (int iter = 0; iter < 100; iter++) {
        uint8_t rid[16];
        char blob[1024];
        seal_req(&a, sc, "ask", "{\"options\":[\"ok\",\"no\"],\"timeout_ms\":15000,\"title\":\"Race?\"}",
                 rid, blob, sizeof(blob));
        clear_sent();
        cJSON *frame = cJSON_CreateObject();
        cJSON_AddStringToObject(frame, "t", "cmd");
        cJSON_AddStringToObject(frame, "id", "c-race");
        cJSON_AddStringToObject(frame, "name", "ask");
        cJSON_AddStringToObject(frame, "job", "molty-cboard0001.j_race");
        cJSON_AddStringToObject(frame, "sealed", blob);

        race_arg_t ra;
        memcpy(ra.kid, a.kid, 8);
        ra.tx = tx;
        ra.ty = ty;
        atomic_init(&ra.go, false);
        atomic_init(&ra.stop, false);
        pthread_t rev_th, tap_th;
        assert(pthread_create(&rev_th, NULL, revoke_thread_fn, &ra) == 0);
        assert(pthread_create(&tap_th, NULL, tap_thread_fn, &ra) == 0);

        /* Release both competing threads BEFORE opening the question! */
        atomic_store(&ra.go, true);
        assert(link_e2e_handle_cmd(frame));
        cJSON_Delete(frame);
        link_ask_tick();

        pthread_join(rev_th, NULL);
        atomic_store(&ra.stop, true);
        pthread_join(tap_th, NULL);
        link_ask_tick();
        assert(!link_ask_pending());

        /* Inspect every emitted frame: NEVER an unsealed legacy answer! */
        pthread_mutex_lock(&g_send_mux);
        int found_evt = 0;
        for (int i = 0; i < g_sent_n; i++) {
            const cJSON *t = cJSON_GetObjectItemCaseSensitive(g_sent[i], "t");
            const cJSON *n = cJSON_GetObjectItemCaseSensitive(g_sent[i], "name");
            if (cJSON_IsString(t) && !strcmp(t->valuestring, "evt") &&
                cJSON_IsString(n) && !strcmp(n->valuestring, "answer")) {
                found_evt++;
                assert(cJSON_GetObjectItemCaseSensitive(g_sent[i], "data") == NULL);
                const cJSON *sb = cJSON_GetObjectItemCaseSensitive(g_sent[i], "sealed");
                assert(cJSON_IsString(sb));
                uint8_t kind = 0;
                cJSON *ans = open_reply(&a, "answer", sb->valuestring, rid, &kind);
                assert(kind == LINK_SEAL_KIND_FINAL);
                assert(cJSON_GetObjectItemCaseSensitive(ans, "index")->valueint == 0);
                cJSON_Delete(ans);
            }
        }
        pthread_mutex_unlock(&g_send_mux);
        assert(found_evt <= 1);
        if (found_evt == 1) sealed_answers++;
        else revoked_no_answers++;
    }
    assert(sealed_answers + revoked_no_answers == 100);

    /* Belt-and-suspenders: even if a legacy ask were opened in private mode and tapped,
     * emit_answer suppresses all legacy answer frames when link_e2e_is_private() is true! */
    clear_sent();
    cJSON *la = cJSON_Parse("{\"job\":\"leg-priv\",\"options\":[\"yes\",\"no\"],\"timeout_ms\":15000}");
    cJSON *la_out = NULL;
    assert(link_ask_cmd(la, &la_out) == ESP_OK);
    cJSON_Delete(la);
    cJSON_Delete(la_out);
    assert(link_ask_tap(tx, ty));
    link_ask_tick();
    assert(last_sent("evt") == NULL);

    link_e2e_deinit();
    clear_sent();
}

/* ---- Test 4: Finding 12 - Real link_cmd_show_text_marks + link_cmd_marks_tick ---- */
static void test_real_private_show_marks_scheduling(void)
{
    nvs_reset();
    g_act_calls = 0;
    g_last_act_id = -1;
    g_cue_mood_calls = 0;
    g_last_cue_mood = -1;
    g_last_state_json[0] = 0;

    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    agent_t a;
    pair_agent("agent-cue", &a);
    uint8_t sc[16];
    link_e2e_current_sc(sc);

    uint8_t rid[16];
    char blob[1024];
    seal_req(&a, sc, "show",
             "{\"marks\":[[0,\"happy\"],[2,\"nod\"],[4,\"working\"]],\"text\":\"zero one two three four\",\"wpm\":300}",
             rid, blob, sizeof(blob));
    clear_sent();
    cJSON *cmd = cJSON_CreateObject();
    cJSON_AddStringToObject(cmd, "t", "cmd");
    cJSON_AddStringToObject(cmd, "id", "sh-mk");
    cJSON_AddStringToObject(cmd, "name", "show");
    cJSON_AddStringToObject(cmd, "sealed", blob);
    assert(link_e2e_handle_cmd(cmd));
    cJSON_Delete(cmd);
    assert(!strcmp(g_last_text, "zero one two three four"));

    /* Before word 0 is displayed: nothing fired yet. */
    link_cmd_marks_tick();
    assert(g_cue_mood_calls == 0 && g_act_calls == 0);

    /* Word 0 shown -> "happy" mood tint fires. */
    g_shown_word = 0;
    link_cmd_marks_tick();
    assert(g_cue_mood_calls == 1 && g_act_calls == 0);

    /* Word 1 shown -> no new cue. */
    g_shown_word = 1;
    link_cmd_marks_tick();
    assert(g_cue_mood_calls == 1 && g_act_calls == 0);

    /* Word 2 shown -> "nod" action fires. */
    g_shown_word = 2;
    link_cmd_marks_tick();
    assert(g_cue_mood_calls == 1 && g_act_calls == 1);

    /* Word 4 shown -> "working" mood applied via link_cmd_mood. */
    g_shown_word = 4;
    link_cmd_marks_tick();
    assert(strstr(g_last_state_json, "\"working\"") != NULL);

    /* Subsequent ticks do not re-fire any cue. */
    link_cmd_marks_tick();
    assert(g_cue_mood_calls == 1 && g_act_calls == 1);

    link_e2e_deinit();
    clear_sent();
}

int main(void)
{
    link_rand_set_hook(test_rng_hook, NULL);
    link_rand_set_wifi_started(true);

    test_migration_discards_text_ask_and_pcm();
    test_exact_relay_ask_frames_with_real_link_ask();
    test_revoke_during_question_admission();
    test_competing_revoke_and_tap_real_link_ask();
    test_real_private_show_marks_scheduling();

    printf("E2E INTEGRATED HOST PASS: migration discards text/ask/PCM before receipt (Finding 7), "
           "exact relay ask frames w/ & w/o job into real link_ask.c (Finding 5), "
           "100x competing pthread revoke vs tap zero legacy leak (Finding 3), "
           "real link_cmd_show_text_marks word-by-word scheduling (Finding 12)\n");
    return 0;
}
