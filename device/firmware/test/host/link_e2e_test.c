/* SPDX-License-Identifier: MIT
 * link_e2e_test.c - comprehensive C host acceptance suite for Phase 2 board E2E:
 * local image validation, mode migration + fail-closed NVS, uncertain-write rule,
 * one blob writer ordering, NNpsk0 responder + confirm + receipt separation,
 * private dispatcher allowlist, fixed-list status, diagnostics at source,
 * invite reveal/burn, dual-session replay, slot isolation, restart, revoke, forget. */
#include "link_e2e.h"
#include "link_noise.h"
#include "link_protocol.h"
#include "link_rand.h"
#include "link_seal.h"
#include "update_core.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "mbedtls/ecdh.h"
#include "mbedtls/ecp.h"
#include "mbedtls/gcm.h"
#include "mbedtls/sha256.h"
#include "nvs.h"

/* ---- Fault-injectable in-memory NVS with staged vs durable storage ---- */
static uint8_t g_nvs_blob[2048];
static size_t  g_nvs_blob_len = 0;
static bool    g_nvs_has_blob = false;
static uint8_t g_nvs_staged_blob[2048];
static size_t  g_nvs_staged_blob_len = 0;
static bool    g_nvs_has_staged_blob = false;
static char    g_nvs_migrated[8];
static bool    g_nvs_has_migrated = false;
static char    g_nvs_staged_migrated[8];
static bool    g_nvs_has_staged_migrated = false;
static esp_err_t g_nvs_next_open_err = ESP_OK;
static const char *g_nvs_open_err_ns = NULL;
static esp_err_t g_nvs_next_set_err = ESP_OK;
static esp_err_t g_nvs_next_set_str_err = ESP_OK;
static esp_err_t g_nvs_next_commit_err = ESP_OK;
static int     g_nvs_commit_err_handle = 0; /* 0 = any handle, 1 = e2e, 2 = agent_link */
static bool    g_nvs_commit_persist_on_err = true;
static int     g_nvs_commits = 0;

static void nvs_reset_all(void)
{
    memset(g_nvs_blob, 0, sizeof(g_nvs_blob));
    g_nvs_blob_len = 0;
    g_nvs_has_blob = false;
    memset(g_nvs_staged_blob, 0, sizeof(g_nvs_staged_blob));
    g_nvs_staged_blob_len = 0;
    g_nvs_has_staged_blob = false;
    g_nvs_migrated[0] = 0;
    g_nvs_has_migrated = false;
    g_nvs_staged_migrated[0] = 0;
    g_nvs_has_staged_migrated = false;
    g_nvs_next_open_err = ESP_OK;
    g_nvs_open_err_ns = NULL;
    g_nvs_next_set_err = ESP_OK;
    g_nvs_next_set_str_err = ESP_OK;
    g_nvs_next_commit_err = ESP_OK;
    g_nvs_commit_err_handle = 0;
    g_nvs_commit_persist_on_err = true;
    g_nvs_commits = 0;
}

esp_err_t nvs_open(const char *ns, int mode, nvs_handle_t *out)
{
    (void)mode;
    assert(ns && (!strcmp(ns, LINK_E2E_NVS_NS) || !strcmp(ns, "agent_link")));
    if (g_nvs_next_open_err != ESP_OK && (!g_nvs_open_err_ns || !strcmp(ns, g_nvs_open_err_ns))) {
        esp_err_t e = g_nvs_next_open_err;
        g_nvs_next_open_err = ESP_OK;
        g_nvs_open_err_ns = NULL;
        return e;
    }
    *out = !strcmp(ns, LINK_E2E_NVS_NS) ? 1 : 2;
    return ESP_OK;
}
void nvs_close(nvs_handle_t h) { (void)h; }
esp_err_t nvs_get_blob(nvs_handle_t h, const char *key, void *out, size_t *len)
{
    assert(h == 1 && key && !strcmp(key, LINK_E2E_NVS_KEY));
    if (!g_nvs_has_blob) return ESP_ERR_NVS_NOT_FOUND;
    if (!out) { *len = g_nvs_blob_len; return ESP_OK; }
    if (*len < g_nvs_blob_len) return ESP_ERR_INVALID_SIZE;
    memcpy(out, g_nvs_blob, g_nvs_blob_len);
    *len = g_nvs_blob_len;
    return ESP_OK;
}
esp_err_t nvs_set_blob(nvs_handle_t h, const char *key, const void *data, size_t len)
{
    assert(h == 1 && key && !strcmp(key, LINK_E2E_NVS_KEY));
    if (g_nvs_next_set_err != ESP_OK) {
        esp_err_t e = g_nvs_next_set_err;
        g_nvs_next_set_err = ESP_OK;
        return e;
    }
    assert(len <= sizeof(g_nvs_staged_blob));
    memcpy(g_nvs_staged_blob, data, len);
    g_nvs_staged_blob_len = len;
    g_nvs_has_staged_blob = true;
    return ESP_OK;
}
esp_err_t nvs_get_str(nvs_handle_t h, const char *key, char *out, size_t *len)
{
    assert(h == 2 && key && !strcmp(key, LINK_E2E_MIGRATED_KEY));
    if (!g_nvs_has_migrated) return ESP_ERR_NVS_NOT_FOUND;
    size_t need = strlen(g_nvs_migrated) + 1;
    if (*len < need) return ESP_ERR_INVALID_SIZE;
    memcpy(out, g_nvs_migrated, need);
    *len = need;
    return ESP_OK;
}
esp_err_t nvs_set_str(nvs_handle_t h, const char *key, const char *v)
{
    assert(h == 2 && key && !strcmp(key, LINK_E2E_MIGRATED_KEY));
    if (g_nvs_next_set_str_err != ESP_OK) {
        esp_err_t e = g_nvs_next_set_str_err;
        g_nvs_next_set_str_err = ESP_OK;
        return e;
    }
    snprintf(g_nvs_staged_migrated, sizeof(g_nvs_staged_migrated), "%s", v ? v : "");
    g_nvs_has_staged_migrated = true;
    return ESP_OK;
}
esp_err_t nvs_commit(nvs_handle_t h)
{
    bool fail = (g_nvs_next_commit_err != ESP_OK) &&
                (g_nvs_commit_err_handle == 0 || g_nvs_commit_err_handle == h);
    if (!fail || g_nvs_commit_persist_on_err) {
        if (h == 1 && g_nvs_has_staged_blob) {
            memcpy(g_nvs_blob, g_nvs_staged_blob, g_nvs_staged_blob_len);
            g_nvs_blob_len = g_nvs_staged_blob_len;
            g_nvs_has_blob = true;
            g_nvs_has_staged_blob = false;
        } else if (h == 2 && g_nvs_has_staged_migrated) {
            snprintf(g_nvs_migrated, sizeof(g_nvs_migrated), "%s", g_nvs_staged_migrated);
            g_nvs_has_migrated = true;
            g_nvs_has_staged_migrated = false;
        }
    } else {
        if (h == 1) g_nvs_has_staged_blob = false;
        if (h == 2) g_nvs_has_staged_migrated = false;
    }
    if (fail) {
        esp_err_t e = g_nvs_next_commit_err;
        g_nvs_next_commit_err = ESP_OK;
        g_nvs_commit_err_handle = 0;
        return e;
    }
    g_nvs_commits++;
    return ESP_OK;
}

/* ---- Deterministic host RNG + test board harness ---- */
static uint64_t g_rng_state = 0x9e3779b97f4a7c15ULL;
static void test_rng_fill(uint8_t *dst, size_t n)
{
    for (size_t i = 0; i < n; i++) {
        g_rng_state ^= g_rng_state << 13;
        g_rng_state ^= g_rng_state >> 7;
        g_rng_state ^= g_rng_state << 17;
        dst[i] = (uint8_t)(g_rng_state & 0xFFu);
    }
}

static bool test_rng_hook(uint8_t *dst, size_t n, void *ctx)
{
    (void)ctx;
    test_rng_fill(dst, n);
    return true;
}
static const char *g_dev_id = "molty-cboard0001";
static int64_t g_now_us = 1000000LL;
static bool    g_connected = true;
static bool    g_image_valid = true;
static int     g_enter_private_calls = 0;
static int     g_uncertain_restarts = 0;
static int     g_pair_prompts = 0;
static bool    g_last_pair_switching = false;
static char    g_last_pair_name[128];
static int     g_show_calls = 0;
static char    g_last_show_text[512];
static link_mark_t g_last_show_marks[LINK_MARKS_MAX];
static int     g_last_show_nmarks = 0;
static int     g_ask_calls = 0;
static link_e2e_ask_req_t g_last_ask;
static int     g_cancel_ask_kid_calls = 0;
static char    g_diag_log[8192];
static cJSON  *g_sent_frames[64];
static int     g_sent_count = 0;

static void clear_sent(void)
{
    for (int i = 0; i < g_sent_count; i++) cJSON_Delete(g_sent_frames[i]);
    g_sent_count = 0;
}
static cJSON *last_sent(const char *type)
{
    for (int i = g_sent_count - 1; i >= 0; i--) {
        const cJSON *t = cJSON_GetObjectItemCaseSensitive(g_sent_frames[i], "t");
        if (cJSON_IsString(t) && !strcmp(t->valuestring, type)) return g_sent_frames[i];
    }
    return NULL;
}

static esp_err_t cb_send_json(const cJSON *j)
{
    assert(g_sent_count < 64);
    g_sent_frames[g_sent_count++] = cJSON_Duplicate(j, true);
    return ESP_OK;
}
static bool cb_is_connected(void) { return g_connected; }
static bool cb_image_valid(void) { return g_image_valid; }
static const char *cb_device_id(void) { return g_dev_id; }
static int64_t cb_now_us(void) { return g_now_us; }
static bool cb_can_accept_pair(void) { return true; }
static bool cb_has_touch(void) { return true; }
static void cb_on_enter_private(void) { g_enter_private_calls++; }
static esp_err_t cb_show_pair_prompt(const char *name, bool switching)
{
    g_pair_prompts++;
    g_last_pair_switching = switching;
    snprintf(g_last_pair_name, sizeof(g_last_pair_name), "%s", name ? name : "");
    return ESP_OK;
}
static void cb_close_pair_prompt(int pick) { (void)pick; }
static void cb_uncertain_restart(void) { g_uncertain_restarts++; }
static esp_err_t cb_show_cmd(const char *text, size_t len, int wpm,
                             const link_mark_t *marks, int nmarks)
{
    (void)wpm;
    g_show_calls++;
    size_t c = len < sizeof(g_last_show_text) - 1 ? len : sizeof(g_last_show_text) - 1;
    memcpy(g_last_show_text, text, c);
    g_last_show_text[c] = 0;
    g_last_show_nmarks = (nmarks > 0) ? (nmarks < LINK_MARKS_MAX ? nmarks : LINK_MARKS_MAX) : 0;
    if (marks && g_last_show_nmarks > 0) {
        memcpy(g_last_show_marks, marks, (size_t)g_last_show_nmarks * sizeof(g_last_show_marks[0]));
    }
    return ESP_OK;
}
static esp_err_t cb_open_ask(const link_e2e_ask_req_t *req)
{
    g_ask_calls++;
    g_last_ask = *req;
    return ESP_OK;
}
static void cb_cancel_ask_kid(const uint8_t kid[8]) { (void)kid; g_cancel_ask_kid_calls++; }
static esp_err_t cb_private_status(cJSON **out)
{
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "fw", "0.2.0");
    cJSON_AddNumberToObject(j, "uptime", 42);
    cJSON_AddStringToObject(j, "mood", "idle");
    cJSON_AddStringToObject(j, "creature", "fluid");
    cJSON_AddNumberToObject(j, "fps", 30);
    cJSON_AddNumberToObject(j, "rssi", -50);
    cJSON_AddStringToObject(j, "mode", "private");
    *out = j;
    return ESP_OK;
}
static esp_err_t cb_dispatch_cmd(const char *name, const cJSON *args, cJSON **res)
{
    (void)name; (void)args; (void)res;
    return ESP_OK;
}
static void cb_diag(bool imp, const char *msg)
{
    (void)imp;
    if (strlen(g_diag_log) + strlen(msg) + 2 < sizeof(g_diag_log)) {
        strcat(g_diag_log, msg);
        strcat(g_diag_log, "\n");
    }
}

static const link_e2e_ops_t g_ops = {
    .send_json = cb_send_json,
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

/* ---- Minimal Noise NNpsk0 initiator helper in C (using link_noise primitives) ---- */
typedef struct {
    uint8_t ck[32];
    uint8_t h[32];
    uint8_t k[32];
    uint64_t n;
    bool has_key;
    uint8_t e_priv[32];
    uint8_t e_pub[32];
} test_noise_init_t;

static void noise_mix_hash(test_noise_init_t *hs, const uint8_t *data, size_t len)
{
    const uint8_t *parts[2] = { hs->h, data };
    const size_t lens[2] = { 32, len };
    assert(link_sha256_parts(parts, lens, 2, hs->h));
}

static void noise_hkdf2(const uint8_t ck[32], const uint8_t *ikm, size_t ikm_len,
                        uint8_t out1[32], uint8_t out2[32])
{
    uint8_t prk[32];
    const uint8_t *p0[1] = { ikm };
    const size_t l0[1] = { ikm_len };
    assert(link_hmac_sha256_parts(ck, 32, p0, l0, 1, prk));
    const uint8_t c1 = 1, c2 = 2;
    const uint8_t *p1[1] = { &c1 }; const size_t l1[1] = { 1 };
    assert(link_hmac_sha256_parts(prk, 32, p1, l1, 1, out1));
    const uint8_t *p2[2] = { out1, &c2 }; const size_t l2[2] = { 32, 1 };
    assert(link_hmac_sha256_parts(prk, 32, p2, l2, 2, out2));
}

static void noise_hkdf3(const uint8_t ck[32], const uint8_t *ikm, size_t ikm_len,
                        uint8_t out1[32], uint8_t out2[32], uint8_t out3[32])
{
    uint8_t prk[32];
    const uint8_t *p0[1] = { ikm };
    const size_t l0[1] = { ikm_len };
    assert(link_hmac_sha256_parts(ck, 32, p0, l0, 1, prk));
    const uint8_t c1 = 1, c2 = 2, c3 = 3;
    const uint8_t *p1[1] = { &c1 }; const size_t l1[1] = { 1 };
    assert(link_hmac_sha256_parts(prk, 32, p1, l1, 1, out1));
    const uint8_t *p2[2] = { out1, &c2 }; const size_t l2[2] = { 32, 1 };
    assert(link_hmac_sha256_parts(prk, 32, p2, l2, 2, out2));
    const uint8_t *p3[2] = { out2, &c3 }; const size_t l3[2] = { 32, 1 };
    assert(link_hmac_sha256_parts(prk, 32, p3, l3, 2, out3));
}

static void noise_mix_key(test_noise_init_t *hs, const uint8_t *ikm, size_t ikm_len)
{
    uint8_t new_ck[32], temp_k[32];
    noise_hkdf2(hs->ck, ikm, ikm_len, new_ck, temp_k);
    memcpy(hs->ck, new_ck, 32);
    memcpy(hs->k, temp_k, 32);
    hs->n = 0;
    hs->has_key = true;
}

static void noise_mix_key_and_hash(test_noise_init_t *hs, const uint8_t *ikm, size_t ikm_len)
{
    uint8_t new_ck[32], temp_h[32], temp_k[32];
    noise_hkdf3(hs->ck, ikm, ikm_len, new_ck, temp_h, temp_k);
    memcpy(hs->ck, new_ck, 32);
    noise_mix_hash(hs, temp_h, 32);
    memcpy(hs->k, temp_k, 32);
    hs->n = 0;
    hs->has_key = true;
}

static void noise_nonce12(uint64_t n, uint8_t out[12])
{
    memset(out, 0, 4);
    for (int i = 0; i < 8; i++) out[11 - i] = (uint8_t)((n >> (i * 8)) & 0xFFu);
}

static void initiator_build_m1(const char *invite_str, const char *dev_id, const char *agent_name,
                               test_noise_init_t *hs_out, char *m1_b64, size_t m1_cap)
{
    uint8_t s[32], inv_id[8], prologue[256], ephem_priv[32], ephem_pub[32];
    size_t pro_len = 0;
    assert(link_invite_parse(invite_str, strlen(invite_str), s) == LINK_SEAL_OK);
    assert(link_invite_derive_id(s, inv_id) == LINK_SEAL_OK);
    assert(link_noise_build_prologue(dev_id, strlen(dev_id), inv_id, prologue, sizeof(prologue), &pro_len) == LINK_SEAL_OK);

    memset(hs_out, 0, sizeof(*hs_out));
    const char *proto = LINK_NOISE_PROTOCOL_NAME;
    assert(strlen(proto) == 32);
    memcpy(hs_out->h, proto, 32);
    memcpy(hs_out->ck, hs_out->h, 32);
    noise_mix_hash(hs_out, prologue, pro_len);

    test_rng_fill(ephem_priv, 32);
    assert(link_x25519_public_key(ephem_priv, ephem_pub) == LINK_SEAL_OK);
    memcpy(hs_out->e_priv, ephem_priv, 32);
    memcpy(hs_out->e_pub, ephem_pub, 32);

    /* Noise NNpsk0 initiator writes m1: -> psk, e */
    noise_mix_key_and_hash(hs_out, s, 32);
    noise_mix_hash(hs_out, ephem_pub, 32);
    noise_mix_key(hs_out, ephem_pub, 32);

    char payload[160];
    snprintf(payload, sizeof(payload), "{\"name\":\"%s\"}", agent_name);
    size_t pt_len = strlen(payload);
    uint8_t m1[256];
    memcpy(m1, ephem_pub, 32);
    assert(link_noise_aead_encrypt(hs_out->k, hs_out->n++, hs_out->h, 32,
                                   (const uint8_t *)payload, pt_len, m1 + 32) == LINK_SEAL_OK);
    noise_mix_hash(hs_out, m1 + 32, pt_len + 16);
    assert(link_b64url_encode(m1, 32 + pt_len + 16, m1_b64, m1_cap, NULL));
}

typedef struct {
    uint8_t root[32];
    uint8_t kid[8];
    char    kid_hex[17];
    uint8_t sc[16];
    char    sc_b64[24];
    uint8_t h[32];
    uint8_t k_conf[32];
    uint8_t k_rcpt[32];
    uint8_t crid[16];
} agent_link_t;

static void initiator_read_m2_and_confirm(test_noise_init_t *hs, const char *m2_b64,
                                          agent_link_t *out, char *confirm_b64, size_t confirm_cap)
{
    uint8_t m2[512];
    size_t m2_len = 0;
    assert(link_b64url_decode(m2_b64, strlen(m2_b64), m2, sizeof(m2), &m2_len));
    assert(m2_len > 32 + 16);
    const uint8_t *re = m2;
    noise_mix_hash(hs, re, 32);
    noise_mix_key(hs, re, 32);
    uint8_t dh[32];
    assert(link_x25519_dh(hs->e_priv, re, dh) == LINK_SEAL_OK);
    noise_mix_key(hs, dh, 32);
    uint8_t pt[256];
    size_t ct_len = m2_len - 32 - 16;
    uint8_t nonce[12];
    noise_nonce12(hs->n++, nonce);
    assert(link_aes_gcm_decrypt(hs->k, nonce, hs->h, 32, m2 + 32, ct_len, m2 + 32 + ct_len, pt) == LINK_SEAL_OK);
    noise_mix_hash(hs, m2 + 32, ct_len + 16);
    pt[ct_len] = 0;
    cJSON *p2 = cJSON_Parse((const char *)pt);
    assert(p2);
    const cJSON *scj = cJSON_GetObjectItemCaseSensitive(p2, "sc");
    assert(cJSON_IsString(scj));
    size_t scl = 0;
    assert(link_b64url_decode(scj->valuestring, strlen(scj->valuestring), out->sc, 16, &scl) && scl == 16);
    snprintf(out->sc_b64, sizeof(out->sc_b64), "%s", scj->valuestring);
    cJSON_Delete(p2);

    uint8_t k1[32], k2[32];
    noise_hkdf2(hs->ck, (const uint8_t *)"", 0, k1, k2);
    memcpy(out->h, hs->h, 32);
    link_derived_keys_t keys;
    assert(link_seal_derive_root(out->h, k1, k2, &keys) == LINK_SEAL_OK);
    memcpy(out->root, keys.root, 32);
    memcpy(out->kid, keys.kid, 8);
    memcpy(out->kid_hex, keys.kid_hex, 17);
    memcpy(out->k_conf, keys.k_conf, 32);
    memcpy(out->k_rcpt, keys.k_rcpt, 32);

    test_rng_fill(out->crid, 16);
    uint8_t conf[48];
    memcpy(conf, out->crid, 16);
    static const uint8_t lbl_conf[] = "molty/1 confirm";
    const uint8_t *cp[3] = { lbl_conf, out->h, out->crid };
    const size_t cl[3] = { sizeof(lbl_conf) - 1, 32, 16 };
    assert(link_hmac_sha256_parts(out->k_conf, 32, cp, cl, 3, conf + 16));
    assert(link_b64url_encode(conf, 48, confirm_b64, confirm_cap, NULL));
}

static bool initiator_verify_receipt(const agent_link_t *a, const char *rcpt_b64, uint8_t expected_dec)
{
    uint8_t raw[33], want[32];
    size_t n = 0;
    if (!link_b64url_decode(rcpt_b64, strlen(rcpt_b64), raw, sizeof(raw), &n) || n != 33) return false;
    if (raw[0] != expected_dec) return false;
    static const uint8_t lbl_rcpt[] = "molty/1 receipt";
    const uint8_t *rp[5] = { lbl_rcpt, a->h, a->crid, &expected_dec, a->kid };
    const size_t rl[5] = { sizeof(lbl_rcpt) - 1, 32, 16, 1, 8 };
    assert(link_hmac_sha256_parts(a->k_rcpt, 32, rp, rl, 5, want));
    return memcmp(raw + 1, want, 32) == 0;
}

/* Seal an agent->device request blob for testing link_e2e_handle_cmd. */
static void agent_seal_req(const agent_link_t *a, const uint8_t sc[16], const char *name,
                           const char *args_json, uint8_t out_rid[16], char *out_b64, size_t out_cap)
{
    test_rng_fill(out_rid, 16);
    char rid_b64[24];
    assert(link_b64url_encode(out_rid, 16, rid_b64, sizeof(rid_b64), NULL));
    char pt_json[2048];
    int pt_n = snprintf(pt_json, sizeof(pt_json), "{\"args\":%s,\"rid\":\"%s\"}", args_json, rid_b64);
    assert(pt_n > 0 && (size_t)pt_n < sizeof(pt_json));
    size_t padded_len = (((size_t)pt_n + LINK_SEAL_PAD_BLOCK - 1u) / LINK_SEAL_PAD_BLOCK) * LINK_SEAL_PAD_BLOCK;
    uint8_t padded[2048];
    memset(padded, 0, padded_len);
    memcpy(padded, pt_json, (size_t)pt_n);

    uint8_t n_bytes[16];
    test_rng_fill(n_bytes, 16);
    uint8_t hdr[LINK_SEAL_HEADER_BYTES];
    link_seal_build_header(LINK_SEAL_KIND_REQUEST, a->kid, sc, n_bytes, hdr);
    uint8_t zero_bind[16] = {0};
    uint8_t ad[256];
    size_t ad_len = 0;
    assert(link_seal_build_ad(LINK_SEAL_DIR_A2D, (const uint8_t *)g_dev_id, strlen(g_dev_id),
                              (const uint8_t *)name, strlen(name), zero_bind, hdr, ad, sizeof(ad), &ad_len));

    uint8_t k_a2d[32], k_d2a[32], k_msg[32];
    assert(link_seal_derive_session_keys(a->root, sc, k_a2d, k_d2a) == LINK_SEAL_OK);
    assert(link_seal_derive_msg_key(k_a2d, n_bytes, k_msg) == LINK_SEAL_OK);

    uint8_t raw[2200];
    memcpy(raw, hdr, LINK_SEAL_HEADER_BYTES);
    uint8_t nonce[12] = {0};
    assert(link_aes_gcm_encrypt(k_msg, nonce, ad, ad_len, padded, padded_len,
                                raw + LINK_SEAL_HEADER_BYTES, raw + LINK_SEAL_HEADER_BYTES + padded_len) == LINK_SEAL_OK);
    assert(link_b64url_encode(raw, LINK_SEAL_HEADER_BYTES + padded_len + 16, out_b64, out_cap, NULL));
}

/* Open a device->agent sealed reply blob and verify AEAD + kind + rid. */
static cJSON *agent_open_reply(const agent_link_t *a, const char *name, const char *blob_b64,
                               const uint8_t rid[16], uint8_t *out_kind)
{
    uint8_t raw[4096];
    size_t raw_len = 0;
    assert(link_b64url_decode(blob_b64, strlen(blob_b64), raw, sizeof(raw), &raw_len));
    assert(raw_len >= LINK_SEAL_BLOB_OVERHEAD + LINK_SEAL_PAD_BLOCK);
    const uint8_t *hdr = raw;
    assert(hdr[0] == LINK_SEAL_BLOB_VERSION);
    assert(memcmp(hdr + 2, a->kid, 8) == 0);
    *out_kind = hdr[1];
    const uint8_t *sc = hdr + 10;
    const uint8_t *n_bytes = hdr + 26;
    size_t ct_len = raw_len - LINK_SEAL_BLOB_OVERHEAD;
    uint8_t ad[256];
    size_t ad_len = 0;
    assert(link_seal_build_ad(LINK_SEAL_DIR_D2A, (const uint8_t *)g_dev_id, strlen(g_dev_id),
                              (const uint8_t *)name, strlen(name), rid, hdr, ad, sizeof(ad), &ad_len));
    uint8_t k_a2d[32], k_d2a[32], k_msg[32];
    assert(link_seal_derive_session_keys(a->root, sc, k_a2d, k_d2a) == LINK_SEAL_OK);
    assert(link_seal_derive_msg_key(k_d2a, n_bytes, k_msg) == LINK_SEAL_OK);
    uint8_t pt[4096];
    uint8_t nonce[12] = {0};
    assert(link_aes_gcm_decrypt(k_msg, nonce, ad, ad_len,
                                raw + LINK_SEAL_HEADER_BYTES, ct_len,
                                raw + LINK_SEAL_HEADER_BYTES + ct_len, pt) == LINK_SEAL_OK);
    size_t end = ct_len;
    while (end > 0 && pt[end - 1] == 0) end--;
    pt[end] = 0;
    cJSON *j = cJSON_Parse((const char *)pt);
    assert(j);
    return j;
}

static void pair_agent_full(const char *agent_name, bool approve, agent_link_t *out)
{
    char inv[LINK_NOISE_INVITE_STR_LEN + 1], inv_id[17];
    int exp_s = 0;
    link_e2e_invite_reveal_grant();
    assert(link_e2e_invite_get(inv, inv_id, &exp_s) == ESP_OK);

    test_noise_init_t hs;
    char m1_b64[512];
    initiator_build_m1(inv, g_dev_id, agent_name, &hs, m1_b64, sizeof(m1_b64));

    clear_sent();
    cJSON *req = cJSON_CreateObject();
    cJSON_AddStringToObject(req, "t", "pair.request");
    cJSON_AddStringToObject(req, "req", "rq-1");
    cJSON_AddStringToObject(req, "invite_id", inv_id);
    cJSON_AddStringToObject(req, "m1", m1_b64);
    link_e2e_pair_request(req);
    cJSON_Delete(req);

    cJSON *offer = last_sent("pair.offer");
    assert(offer && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(offer, "ok")));
    const char *m2_b64 = cJSON_GetObjectItemCaseSensitive(offer, "m2")->valuestring;
    char confirm_b64[128];
    initiator_read_m2_and_confirm(&hs, m2_b64, out, confirm_b64, sizeof(confirm_b64));

    cJSON *cf = cJSON_CreateObject();
    cJSON_AddStringToObject(cf, "t", "pair.confirm");
    cJSON_AddStringToObject(cf, "req", "rq-1");
    cJSON_AddStringToObject(cf, "confirm", confirm_b64);
    link_e2e_pair_confirm(cf);
    cJSON_Delete(cf);
    assert(link_e2e_pair_prompt_shown());

    clear_sent();
    link_e2e_pair_decide(approve, approve ? NULL : "rejected");
    link_e2e_drain_writer();
}

static void test_local_image_validation(void)
{
    /* First boot after legacy update: armed=true, welcome withheld forever -> valid at UPD_SETTLE_US. */
    upd_boot_t rule = upd_boot_rule(true, true);
    assert(rule == UPD_BOOT_AWAIT_SETTLE);
    assert(!upd_should_arm(true));
    assert(upd_guard_step_local(&rule, true, UPD_SETTLE_US - 1) == UPD_GUARD_WAIT);
    assert(upd_guard_step_local(&rule, true, UPD_SETTLE_US) == UPD_GUARD_MARK_VALID);
    /* Failed local check rolls back at settle deadline. */
    rule = upd_boot_rule(true, true);
    assert(upd_guard_step_local(&rule, false, UPD_SETTLE_US) == UPD_GUARD_ROLLBACK);

    /* Unverified image suppresses invite_id and refuses private pairing and sc.get with busy! */
    nvs_reset_all();
    g_image_valid = false;
    assert(link_e2e_init(false, &g_ops) == ESP_OK);
    assert(link_e2e_invite_id()[0] == '\0');
    clear_sent();
    cJSON *req = cJSON_CreateObject();
    cJSON_AddStringToObject(req, "t", "pair.request");
    cJSON_AddStringToObject(req, "req", "rq-unv");
    cJSON_AddStringToObject(req, "invite_id", "0123456789abcdef");
    cJSON_AddStringToObject(req, "m1", "AAAA");
    link_e2e_pair_request(req);
    cJSON_Delete(req);
    cJSON *off = last_sent("pair.offer");
    assert(off && !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(off, "ok")));
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(off, "error")->valuestring, "busy"));

    clear_sent();
    cJSON *sc_cmd = cJSON_Parse("{\"t\":\"cmd\",\"id\":\"c1\",\"name\":\"sc.get\",\"args\":{\"kid\":\"0123456789abcdef\",\"q\":\"AAAAAAAAAAAAAAAAAAAAAA\"}}");
    assert(link_e2e_handle_cmd(sc_cmd));
    cJSON_Delete(sc_cmd);
    cJSON *res = last_sent("res");
    assert(res && !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(res, "ok")));
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(res, "error")->valuestring, "busy"));

    link_e2e_deinit();
    g_image_valid = true;
}

static void test_migration_failclosed_and_uncertain_write(void)
{
    /* Fresh board boots private; legacy board boots legacy. */
    nvs_reset_all();
    assert(link_e2e_init(false, &g_ops) == ESP_OK);
    assert(link_e2e_is_private() && link_e2e_storage_ok());
    link_e2e_deinit();

    nvs_reset_all();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    assert(!link_e2e_is_private() && link_e2e_storage_ok());

    /* Corrupt NVS blob fails closed to private mode and storage_ok = false. */
    g_nvs_blob[0] ^= 0xff;
    link_e2e_deinit();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    assert(link_e2e_is_private() && !link_e2e_storage_ok());
    link_e2e_deinit();

    /* Uncertain-write rule on first private approval from legacy mode! */
    nvs_reset_all();
    g_uncertain_restarts = 0;
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    assert(!link_e2e_is_private());

    g_nvs_next_commit_err = ESP_ERR_NVS_REMOVE_FAILED;
    agent_link_t a;
    pair_agent_full("agent-uncertain", true, &a);
    assert(g_last_pair_switching == true);
    /* Must send NO receipt (neither 0x00 nor 0x01) on uncertain write! */
    assert(last_sent("pair.result") == NULL);
    /* Must immediately switch RAM to private, mark uncertain, and call restart! */
    assert(link_e2e_is_private());
    assert(link_e2e_uncertain());
    assert(g_uncertain_restarts == 1);
    /* Must refuse legacy say AND new kid's sealed show while uncertain! */
    clear_sent();
    cJSON *say_cmd = cJSON_Parse("{\"t\":\"cmd\",\"id\":\"s1\",\"name\":\"say\",\"args\":{\"text\":\"hi\"}}");
    assert(link_e2e_handle_cmd(say_cmd));
    cJSON_Delete(say_cmd);
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(last_sent("res"), "error")->valuestring, "private_mode"));

    uint8_t rid[16], sc[16];
    link_e2e_current_sc(sc);
    char blob[1024];
    agent_seal_req(&a, sc, "show", "{\"text\":\"x\"}", rid, blob, sizeof(blob));
    clear_sent();
    cJSON *sh = cJSON_CreateObject();
    cJSON_AddStringToObject(sh, "t", "cmd");
    cJSON_AddStringToObject(sh, "id", "s2");
    cJSON_AddStringToObject(sh, "name", "show");
    cJSON_AddStringToObject(sh, "sealed", blob);
    assert(link_e2e_handle_cmd(sh));
    cJSON_Delete(sh);
    assert(!cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(last_sent("res"), "ok")));

    link_e2e_deinit();
}

static void test_invite_reveal_burn_and_pairing_rules(void)
{
    nvs_reset_all();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    /* GET /api/link never leaks invite or root! */
    cJSON *st = cJSON_CreateObject();
    link_e2e_status_json(st);
    char *st_txt = cJSON_PrintUnformatted(st);
    assert(!strstr(st_txt, "mi1.") && !strstr(st_txt, "\"invite\"") && !strstr(st_txt, "\"root\""));
    free(st_txt);
    cJSON_Delete(st);

    /* Invite reveal denied before tap, allowed within 60 s, denied after 60 s! */
    char inv[LINK_NOISE_INVITE_STR_LEN + 1], inv_id[17];
    int exp_s = 0;
    assert(link_e2e_invite_get(inv, inv_id, &exp_s) == ESP_ERR_INVALID_STATE);
    link_e2e_invite_reveal_grant();
    assert(link_e2e_invite_get(inv, inv_id, &exp_s) == ESP_OK && !strncmp(inv, "mi1.", 4) && exp_s > 0);
    g_now_us += LINK_E2E_REVEAL_TTL_US + 1;
    assert(link_e2e_invite_get(inv, inv_id, &exp_s) == ESP_ERR_INVALID_STATE);

    /* Burn rotates invite_id immediately. */
    char before_id[17];
    snprintf(before_id, sizeof(before_id), "%s", link_e2e_invite_id());
    link_e2e_invite_burn(before_id);
    assert(strcmp(before_id, link_e2e_invite_id()) != 0);

    /* Pairing: two m1s -> one m2; bad confirm ignored; rejected tap writes nothing & sends 0x00 receipt! */
    int commits_before = g_nvs_commits;
    link_e2e_invite_reveal_grant();
    assert(link_e2e_invite_get(inv, inv_id, &exp_s) == ESP_OK);
    test_noise_init_t hs;
    char m1[512];
    initiator_build_m1(inv, g_dev_id, "agent-rej", &hs, m1, sizeof(m1));
    clear_sent();
    cJSON *r1 = cJSON_CreateObject();
    cJSON_AddStringToObject(r1, "t", "pair.request");
    cJSON_AddStringToObject(r1, "req", "rq-a");
    cJSON_AddStringToObject(r1, "invite_id", inv_id);
    cJSON_AddStringToObject(r1, "m1", m1);
    link_e2e_pair_request(r1);
    assert(cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(last_sent("pair.offer"), "ok")));

    /* Second m1 while pending -> pair_busy */
    clear_sent();
    cJSON_ReplaceItemInObjectCaseSensitive(r1, "req", cJSON_CreateString("rq-b"));
    link_e2e_pair_request(r1);
    cJSON_Delete(r1);
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(last_sent("pair.offer"), "error")->valuestring, "pair_busy"));

    /* Abandoned m2 expires at 110 s */
    g_now_us += LINK_E2E_PAIR_TIMEOUT_US + 1;
    clear_sent();
    link_e2e_tick();
    assert(!link_e2e_pair_active());
    cJSON *to = last_sent("pair.result");
    assert(to && !strcmp(cJSON_GetObjectItemCaseSensitive(to, "reason")->valuestring, "timeout"));

    /* Now rejected tap writes 0 NVS blobs and sends 0x00 receipt */
    agent_link_t rej;
    pair_agent_full("agent-rej", false, &rej);
    assert(g_nvs_commits == commits_before);
    cJSON *pr = last_sent("pair.result");
    assert(pr && !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(pr, "ok")));
    assert(initiator_verify_receipt(&rej, cJSON_GetObjectItemCaseSensitive(pr, "receipt")->valuestring, 0x00));
    assert(link_e2e_slot_count() == 0);
    link_e2e_deinit();
}

static void test_dispatcher_replay_roll_writer_revoke_forget(void)
{
    nvs_reset_all();
    g_diag_log[0] = 0;
    g_show_calls = 0;
    g_ask_calls = 0;
    assert(link_e2e_init(true, &g_ops) == ESP_OK);

    /* Pair Slot A (flips board to private!) and Slot B. */
    agent_link_t a, b;
    pair_agent_full("agent-A", true, &a);
    assert(link_e2e_is_private() && link_e2e_slot_count() == 1);
    cJSON *prA = last_sent("pair.result");
    assert(prA && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(prA, "ok")));
    assert(initiator_verify_receipt(&a, cJSON_GetObjectItemCaseSensitive(prA, "receipt")->valuestring, 0x01));

    /* Back-to-legacy refused while any slot exists! */
    assert(link_e2e_set_legacy() == ESP_ERR_INVALID_STATE);

    pair_agent_full("agent-B", true, &b);
    assert(link_e2e_slot_count() == 2);

    /* Private dispatcher allowlist: every non-allowlisted unsealed command refused private_mode! */
    static const char *const k_refused[] = {
        "state", "diag", "log", "say", "listen", "show", "ask", "talk", "quick",
        "keep", "draft", "react", "hint", "front", "atlas.load", "atlas.show", "future.cmd"
    };
    for (size_t i = 0; i < sizeof(k_refused) / sizeof(k_refused[0]); i++) {
        clear_sent();
        cJSON *c = cJSON_CreateObject();
        cJSON_AddStringToObject(c, "t", "cmd");
        cJSON_AddStringToObject(c, "id", "u1");
        cJSON_AddStringToObject(c, "name", k_refused[i]);
        cJSON_AddItemToObject(c, "args", cJSON_CreateObject());
        assert(link_e2e_handle_cmd(c));
        cJSON_Delete(c);
        cJSON *res = last_sent("res");
        assert(res && !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(res, "ok")));
        assert(!strcmp(cJSON_GetObjectItemCaseSensitive(res, "error")->valuestring, "private_mode"));
    }

    /* Unsealed status {} allowed (fixed-list), unknown field refused invalid_args! */
    clear_sent();
    cJSON *st_bad = cJSON_Parse("{\"t\":\"cmd\",\"id\":\"st1\",\"name\":\"status\",\"args\":{\"extra\":1}}");
    assert(link_e2e_handle_cmd(st_bad));
    cJSON_Delete(st_bad);
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(last_sent("res"), "error")->valuestring, "invalid_args"));

    clear_sent();
    cJSON *st_ok = cJSON_Parse("{\"t\":\"cmd\",\"id\":\"st2\",\"name\":\"status\",\"args\":{}}");
    assert(link_e2e_handle_cmd(st_ok));
    cJSON_Delete(st_ok);
    cJSON *st_res = last_sent("res");
    assert(cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(st_res, "ok")));
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(st_res, "result"), "mode")->valuestring, "private"));

    /* Sealed show with canary: runs once, returns sealed ok, zero canary in diagnostics! */
    uint8_t sc1[16];
    link_e2e_current_sc(sc1);
    uint8_t rid_show[16];
    char show_blob[2048];
    const char *canary = "CANARY_SECRET_7F3A9C";
    char show_args[256];
    snprintf(show_args, sizeof(show_args), "{\"text\":\"hello %s\",\"wpm\":300}", canary);
    agent_seal_req(&a, sc1, "show", show_args, rid_show, show_blob, sizeof(show_blob));

    clear_sent();
    cJSON *sh_cmd = cJSON_CreateObject();
    cJSON_AddStringToObject(sh_cmd, "t", "cmd");
    cJSON_AddStringToObject(sh_cmd, "id", "sh1");
    cJSON_AddStringToObject(sh_cmd, "name", "show");
    cJSON_AddStringToObject(sh_cmd, "sealed", show_blob);
    assert(link_e2e_handle_cmd(sh_cmd));
    assert(g_show_calls == 1 && strstr(g_last_show_text, canary));
    uint8_t kind = 0;
    cJSON *opened = agent_open_reply(&a, "show", cJSON_GetObjectItemCaseSensitive(last_sent("res"), "sealed")->valuestring, rid_show, &kind);
    assert(kind == LINK_SEAL_KIND_RESULT && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(opened, "ok")));
    cJSON_Delete(opened);
    assert(!strstr(g_diag_log, canary));

    /* Session roll (sc1 -> sc2): replay of show_blob caught across roll; action count stays 1! */
    uint8_t sc2[16];
    test_rng_fill(sc2, 16);
    assert(link_e2e_force_session_roll(sc2) == ESP_OK);
    clear_sent();
    assert(link_e2e_handle_cmd(sh_cmd));
    assert(g_show_calls == 1);
    opened = agent_open_reply(&a, "show", cJSON_GetObjectItemCaseSensitive(last_sent("res"), "sealed")->valuestring, rid_show, &kind);
    assert(kind == LINK_SEAL_KIND_RESULT && !strcmp(cJSON_GetObjectItemCaseSensitive(opened, "error")->valuestring, "replay"));
    cJSON_Delete(opened);

    /* Slot B flood (128 requests) fills B's set -> 129th gets busy; A's replay STILL caught! */
    for (int i = 0; i < 129; i++) {
        uint8_t rb[16];
        char bb[1024];
        agent_seal_req(&b, sc2, "show", "{\"text\":\"flood\"}", rb, bb, sizeof(bb));
        clear_sent();
        cJSON *bc = cJSON_CreateObject();
        cJSON_AddStringToObject(bc, "t", "cmd");
        cJSON_AddStringToObject(bc, "id", "bf");
        cJSON_AddStringToObject(bc, "name", "show");
        cJSON_AddStringToObject(bc, "sealed", bb);
        assert(link_e2e_handle_cmd(bc));
        cJSON_Delete(bc);
        if (i == 128) {
            cJSON *br = last_sent("res");
            const cJSON *bs = cJSON_GetObjectItemCaseSensitive(br, "sealed");
            assert(cJSON_IsString(bs));
            uint8_t bk = 0;
            cJSON *bo = agent_open_reply(&b, "show", bs->valuestring, rb, &bk);
            assert(bk == LINK_SEAL_KIND_RESULT && !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(bo, "ok")));
            assert(!strcmp(cJSON_GetObjectItemCaseSensitive(bo, "error")->valuestring, "busy"));
            cJSON_Delete(bo);
        }
    }
    int shows_before = g_show_calls;
    clear_sent();
    assert(link_e2e_handle_cmd(sh_cmd));
    assert(g_show_calls == shows_before);
    cJSON_Delete(sh_cmd);

    /* Sealed ask + sealed answer emission bound to (kid, rid) */
    uint8_t rid_ask[16];
    char ask_blob[2048];
    agent_seal_req(&a, sc2, "ask", "{\"options\":[\"yes\",\"no\"],\"timeout_ms\":10000,\"title\":\"Ship?\"}", rid_ask, ask_blob, sizeof(ask_blob));
    clear_sent();
    cJSON *ac = cJSON_CreateObject();
    cJSON_AddStringToObject(ac, "t", "cmd");
    cJSON_AddStringToObject(ac, "id", "a1");
    cJSON_AddStringToObject(ac, "name", "ask");
    cJSON_AddStringToObject(ac, "job", "job-ask-1");
    cJSON_AddStringToObject(ac, "sealed", ask_blob);
    assert(link_e2e_handle_cmd(ac));
    cJSON_Delete(ac);
    assert(g_ask_calls == 1);
    cJSON *ack_res = last_sent("res");
    assert(cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(ack_res, "pending")));
    opened = agent_open_reply(&a, "ask", cJSON_GetObjectItemCaseSensitive(ack_res, "sealed")->valuestring, rid_ask, &kind);
    assert(kind == LINK_SEAL_KIND_ACK);
    cJSON_Delete(opened);

    clear_sent();
    link_e2e_emit_ask_answer(a.kid, rid_ask, "job-ask-1", 0, "yes", NULL);
    cJSON *ans_evt = last_sent("evt");
    assert(ans_evt && !strcmp(cJSON_GetObjectItemCaseSensitive(ans_evt, "kid")->valuestring, a.kid_hex));
    opened = agent_open_reply(&a, "answer", cJSON_GetObjectItemCaseSensitive(ans_evt, "sealed")->valuestring, rid_ask, &kind);
    assert(kind == LINK_SEAL_KIND_FINAL && cJSON_GetObjectItemCaseSensitive(opened, "index")->valueint == 0);
    cJSON_Delete(opened);

    /* One blob writer ordering: enqueue revoke of A while pairing C, drain, reboot -> A absent, B & C present! */
    agent_link_t c_link;
    assert(link_e2e_enqueue_revoke_async(a.kid_hex) == ESP_OK);
    pair_agent_full("agent-C", true, &c_link);
    link_e2e_drain_writer();

    /* Simulated board restart: new boot sc3, pre-restart blob returns stale_session, A is gone, B & C survive! */
    link_e2e_deinit();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    assert(link_e2e_is_private() && link_e2e_slot_count() == 2);

    /* Revoked A gets unknown_key and emits no sealed ask answer */
    clear_sent();
    link_e2e_emit_ask_answer(a.kid, rid_ask, "job-ask-1", 0, "yes", NULL);
    assert(last_sent("evt") == NULL);

    /* Pre-restart blob for B under old sc2 gets stale_session */
    uint8_t rb_old[16];
    char bb_old[1024];
    agent_seal_req(&b, sc2, "show", "{\"text\":\"pre-boot\"}", rb_old, bb_old, sizeof(bb_old));
    clear_sent();
    cJSON *old_c = cJSON_CreateObject();
    cJSON_AddStringToObject(old_c, "t", "cmd");
    cJSON_AddStringToObject(old_c, "id", "old1");
    cJSON_AddStringToObject(old_c, "name", "show");
    cJSON_AddStringToObject(old_c, "sealed", bb_old);
    assert(link_e2e_handle_cmd(old_c));
    cJSON_Delete(old_c);
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(last_sent("res"), "error")->valuestring, "stale_session"));

    /* Local forget erases ALL slot roots from NVS blob and cancels active pairing prompt! */
    assert(link_e2e_forget_local() == ESP_OK);
    link_e2e_drain_writer();
    assert(link_e2e_is_private() && link_e2e_slot_count() == 0);
    /* Raw NVS blob must contain ZERO bytes of B's or C's root! */
    for (size_t off = 0; off + 32 <= g_nvs_blob_len; off++) {
        assert(memcmp(g_nvs_blob + off, b.root, 32) != 0);
        assert(memcmp(g_nvs_blob + off, c_link.root, 32) != 0);
    }
    /* Now that 0 slots remain, back-to-legacy succeeds! */
    assert(link_e2e_set_legacy() == ESP_OK);
    assert(!link_e2e_is_private());

    /* Verify PSRAM workspace size is within budget. */
    assert(link_e2e_workspace_bytes() > 0 && link_seal_json_ws_bytes() <= 106u * 1024u);

    link_e2e_deinit();
    clear_sent();
}

/* Finding 4: failed HKDF during compaction after revoke must NEVER keep revoked slot's
 * keys under the surviving slot's identity; moving already-derived keys works without HKDF. */
static void test_compaction_with_failed_hkdf(void)
{
    nvs_reset_all();
    g_show_calls = 0;
    assert(link_e2e_init(true, &g_ops) == ESP_OK);

    agent_link_t a, b;
    pair_agent_full("agent-A", true, &a);
    pair_agent_full("agent-B", true, &b);
    assert(link_e2e_slot_count() == 2);

    uint8_t sc[16];
    link_e2e_current_sc(sc);

    /* Revoke slot 0 (A) while HKDF is failing: slot 1 (B) compacts to index 0 using moved keys. */
    link_noise_set_fail_hkdf(true);
    assert(link_e2e_enqueue_revoke_async(a.kid_hex) == ESP_OK);
    link_e2e_drain_writer();
    link_noise_set_fail_hkdf(false);
    assert(link_e2e_slot_count() == 1);

    /* B still opens cleanly at its compacted slot 0. */
    uint8_t rid_b[16];
    char blob_b[1024];
    agent_seal_req(&b, sc, "show", "{\"text\":\"from B\"}", rid_b, blob_b, sizeof(blob_b));
    clear_sent();
    cJSON *cb = cJSON_CreateObject();
    cJSON_AddStringToObject(cb, "t", "cmd");
    cJSON_AddStringToObject(cb, "id", "cmp-b");
    cJSON_AddStringToObject(cb, "name", "show");
    cJSON_AddStringToObject(cb, "sealed", blob_b);
    assert(link_e2e_handle_cmd(cb));
    cJSON_Delete(cb);
    assert(g_show_calls == 1 && !strcmp(g_last_show_text, "from B"));
    uint8_t kind = 0;
    cJSON *opened = agent_open_reply(&b, "show", cJSON_GetObjectItemCaseSensitive(last_sent("res"), "sealed")->valuestring, rid_b, &kind);
    assert(kind == LINK_SEAL_KIND_RESULT && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(opened, "ok")));
    cJSON_Delete(opened);

    /* Forged request carrying B's kid sealed with revoked A's root MUST fail with bad_seal! */
    agent_link_t forged = a;
    memcpy(forged.kid, b.kid, 8);
    memcpy(forged.kid_hex, b.kid_hex, sizeof(forged.kid_hex));
    uint8_t rid_f[16];
    char blob_f[1024];
    agent_seal_req(&forged, sc, "show", "{\"text\":\"evil\"}", rid_f, blob_f, sizeof(blob_f));
    clear_sent();
    cJSON *cf = cJSON_CreateObject();
    cJSON_AddStringToObject(cf, "t", "cmd");
    cJSON_AddStringToObject(cf, "id", "cmp-f");
    cJSON_AddStringToObject(cf, "name", "show");
    cJSON_AddStringToObject(cf, "sealed", blob_f);
    assert(link_e2e_handle_cmd(cf));
    cJSON_Delete(cf);
    assert(g_show_calls == 1);
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(last_sent("res"), "error")->valuestring, "bad_seal"));

    link_e2e_deinit();
    clear_sent();
}

/* Finding 8: malformed JSON shapes (array/primitive args, duplicate keys, non-string sealed)
 * must be rejected cleanly before dispatch without dereferencing NULL child->string. */
static void test_malformed_json_shapes(void)
{
    nvs_reset_all();
    assert(link_e2e_init(false, &g_ops) == ESP_OK);
    assert(link_e2e_is_private());

    static const char *const k_bad_args[] = {
        "{\"t\":\"cmd\",\"id\":\"m1\",\"name\":\"progress\",\"args\":[1,2,3]}",
        "{\"t\":\"cmd\",\"id\":\"m2\",\"name\":\"progress\",\"args\":\"bad\"}",
        "{\"t\":\"cmd\",\"id\":\"m3\",\"name\":\"progress\",\"args\":null}",
        "{\"t\":\"cmd\",\"id\":\"m4\",\"name\":\"progress\",\"args\":{\"pct\":0.5,\"pct\":0.6}}",
        "{\"t\":\"cmd\",\"id\":\"m5\",\"name\":\"progress\",\"args\":{\"done\":true,\"done\":false}}",
        "{\"t\":\"cmd\",\"id\":\"m6\",\"name\":\"progress\",\"args\":{\"pct\":101}}",
        "{\"t\":\"cmd\",\"id\":\"m6b\",\"name\":\"progress\",\"args\":{\"pct\":-1}}",
        "{\"t\":\"cmd\",\"id\":\"m7\",\"name\":\"status\",\"args\":[]}",
        "{\"t\":\"cmd\",\"id\":\"m8\",\"name\":\"scene.clear\",\"args\":[1]}",
        "{\"t\":\"cmd\",\"id\":\"m9\",\"name\":\"sc.get\",\"args\":[\"kid\",\"q\"]}",
    };
    for (size_t i = 0; i < sizeof(k_bad_args) / sizeof(k_bad_args[0]); i++) {
        clear_sent();
        cJSON *c = cJSON_Parse(k_bad_args[i]);
        assert(c);
        assert(link_e2e_handle_cmd(c));
        cJSON_Delete(c);
        cJSON *res = last_sent("res");
        assert(res && !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(res, "ok")));
        assert(!strcmp(cJSON_GetObjectItemCaseSensitive(res, "error")->valuestring, "invalid_args"));
    }

    /* Non-string sealed field must be rejected as bad_seal, never falling through. */
    static const char *const k_bad_sealed[] = {
        "{\"t\":\"cmd\",\"id\":\"s1\",\"name\":\"status\",\"sealed\":123}",
        "{\"t\":\"cmd\",\"id\":\"s2\",\"name\":\"show\",\"sealed\":[\"abc\"]}",
        "{\"t\":\"cmd\",\"id\":\"s3\",\"name\":\"show\",\"sealed\":{}}",
    };
    for (size_t i = 0; i < sizeof(k_bad_sealed) / sizeof(k_bad_sealed[0]); i++) {
        clear_sent();
        cJSON *c = cJSON_Parse(k_bad_sealed[i]);
        assert(c);
        assert(link_e2e_handle_cmd(c));
        cJSON_Delete(c);
        cJSON *res = last_sent("res");
        assert(res && !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(res, "ok")));
        assert(!strcmp(cJSON_GetObjectItemCaseSensitive(res, "error")->valuestring, "bad_seal"));
    }

    /* Non-object top-level command frame returns false cleanly. */
    cJSON *arr = cJSON_Parse("[1,2,3]");
    assert(!link_e2e_handle_cmd(arr));
    cJSON_Delete(arr);

    link_e2e_deinit();
    clear_sent();
}

/* Finding 11: initial migration NVS write failure must apply the uncertain-write lockout,
 * trigger restart, keep invite disabled, and refuse all pairing / mutations. */
static void test_initial_migration_write_failures(void)
{
    for (int mode = 0; mode < 4; mode++) {
        nvs_reset_all();
        g_uncertain_restarts = 0;
        g_enter_private_calls = 0;
        g_image_valid = true;

        if (mode == 0) {
            g_nvs_next_set_err = ESP_FAIL;
        } else if (mode == 1) {
            g_nvs_next_commit_err = ESP_FAIL;
            g_nvs_commit_err_handle = 1;
            g_nvs_commit_persist_on_err = false;
        } else if (mode == 2) {
            g_nvs_next_set_str_err = ESP_FAIL;
        } else {
            g_nvs_next_commit_err = ESP_FAIL;
            g_nvs_commit_err_handle = 2;
            g_nvs_commit_persist_on_err = false;
        }

        assert(link_e2e_init(false, &g_ops) == ESP_OK);
        assert(link_e2e_is_private());
        assert(!link_e2e_storage_ok());
        assert(link_e2e_uncertain());
        assert(g_uncertain_restarts == 1);
        assert(g_enter_private_calls == 1);
        assert(link_e2e_invite_id()[0] == '\0');

        /* Invite reveal / rotate / pairing / sc.get / mutations all locked out! */
        link_e2e_invite_reveal_grant();
        char inv[LINK_NOISE_INVITE_STR_LEN + 1], inv_id[17];
        int exp_s = 0;
        assert(link_e2e_invite_get(inv, inv_id, &exp_s) == ESP_ERR_INVALID_STATE);
        assert(link_e2e_set_legacy() == ESP_ERR_INVALID_STATE);
        assert(link_e2e_forget_local() == ESP_ERR_INVALID_STATE);

        clear_sent();
        cJSON *req = cJSON_Parse("{\"t\":\"pair.request\",\"req\":\"rq-m\",\"invite_id\":\"0123456789abcdef\",\"m1\":\"AAAA\"}");
        link_e2e_pair_request(req);
        cJSON_Delete(req);
        assert(!strcmp(cJSON_GetObjectItemCaseSensitive(last_sent("pair.offer"), "error")->valuestring, "busy"));

        clear_sent();
        cJSON *sc_cmd = cJSON_Parse("{\"t\":\"cmd\",\"id\":\"c1\",\"name\":\"sc.get\",\"args\":{\"kid\":\"0123456789abcdef\",\"q\":\"AAAAAAAAAAAAAAAAAAAAAA\"}}");
        assert(link_e2e_handle_cmd(sc_cmd));
        cJSON_Delete(sc_cmd);
        assert(!strcmp(cJSON_GetObjectItemCaseSensitive(last_sent("res"), "error")->valuestring, "busy"));

        link_e2e_deinit();
    }
    clear_sent();
}

/* Finding 12: private show delivers validated marks (moods, "working", actions) to renderer
 * and rejects unsupported or malformed marks before display. */
static void test_private_show_marks(void)
{
    nvs_reset_all();
    g_show_calls = 0;
    g_last_show_nmarks = 0;
    assert(link_e2e_init(true, &g_ops) == ESP_OK);

    agent_link_t a;
    pair_agent_full("agent-marks", true, &a);
    uint8_t sc[16];
    link_e2e_current_sc(sc);

    /* Valid marks: mood + action + "working" */
    uint8_t rid[16];
    char blob[2048];
    agent_seal_req(&a, sc, "show",
                   "{\"marks\":[[0,\"happy\"],[1,\"nod\"],[2,\"working\"]],\"text\":\"one two three\",\"wpm\":280}",
                   rid, blob, sizeof(blob));
    clear_sent();
    cJSON *cmd = cJSON_CreateObject();
    cJSON_AddStringToObject(cmd, "t", "cmd");
    cJSON_AddStringToObject(cmd, "id", "mk1");
    cJSON_AddStringToObject(cmd, "name", "show");
    cJSON_AddStringToObject(cmd, "sealed", blob);
    assert(link_e2e_handle_cmd(cmd));
    cJSON_Delete(cmd);
    assert(g_show_calls == 1);
    assert(g_last_show_nmarks == 3);
    assert(g_last_show_marks[0].word == 0 && !g_last_show_marks[0].act);
    assert(g_last_show_marks[1].word == 1 && g_last_show_marks[1].act);
    assert(g_last_show_marks[2].word == 2 && !g_last_show_marks[2].act && g_last_show_marks[2].id == LINK_MOOD_WORKING);
    uint8_t kind = 0;
    cJSON *opened = agent_open_reply(&a, "show", cJSON_GetObjectItemCaseSensitive(last_sent("res"), "sealed")->valuestring, rid, &kind);
    assert(kind == LINK_SEAL_KIND_RESULT && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(opened, "ok")));
    cJSON_Delete(opened);

    /* Unsupported cue name is rejected BEFORE display. */
    agent_seal_req(&a, sc, "show",
                   "{\"marks\":[[0,\"bogus_cue\"]],\"text\":\"do not show\"}",
                   rid, blob, sizeof(blob));
    clear_sent();
    cmd = cJSON_CreateObject();
    cJSON_AddStringToObject(cmd, "t", "cmd");
    cJSON_AddStringToObject(cmd, "id", "mk2");
    cJSON_AddStringToObject(cmd, "name", "show");
    cJSON_AddStringToObject(cmd, "sealed", blob);
    assert(link_e2e_handle_cmd(cmd));
    cJSON_Delete(cmd);
    assert(g_show_calls == 1); /* renderer was NOT called */
    opened = agent_open_reply(&a, "show", cJSON_GetObjectItemCaseSensitive(last_sent("res"), "sealed")->valuestring, rid, &kind);
    assert(kind == LINK_SEAL_KIND_RESULT && !strcmp(cJSON_GetObjectItemCaseSensitive(opened, "error")->valuestring, "bad_seal"));
    cJSON_Delete(opened);

    link_e2e_deinit();
    clear_sent();
}

/* JSON nesting pre-check bounds recursive cJSON parsing on link_task. */
static void test_json_nesting_bound(void)
{
    char buf[1200];
    /* Depth 24 accepted */
    for (unsigned i = 0; i < LINK_JSON_PARSE_MAX_DEPTH; i++) buf[i] = '[';
    buf[LINK_JSON_PARSE_MAX_DEPTH] = '1';
    for (unsigned i = 0; i < LINK_JSON_PARSE_MAX_DEPTH; i++) buf[LINK_JSON_PARSE_MAX_DEPTH + 1 + i] = ']';
    assert(link_json_nesting_ok(buf, 2 * LINK_JSON_PARSE_MAX_DEPTH + 1, LINK_JSON_PARSE_MAX_DEPTH));

    /* Depth 25 rejected */
    unsigned d25 = LINK_JSON_PARSE_MAX_DEPTH + 1;
    for (unsigned i = 0; i < d25; i++) buf[i] = '[';
    buf[d25] = '1';
    for (unsigned i = 0; i < d25; i++) buf[d25 + 1 + i] = ']';
    assert(!link_json_nesting_ok(buf, 2 * d25 + 1, LINK_JSON_PARSE_MAX_DEPTH));

    /* Depth 500 rejected cleanly with O(1) stack */
    for (unsigned i = 0; i < 500; i++) buf[i] = '{';
    assert(!link_json_nesting_ok(buf, 500, LINK_JSON_PARSE_MAX_DEPTH));

    /* Deep brackets inside a string literal (including escaped quote) are ignored */
    const char *str_json = "{\"t\":\"cmd\",\"args\":{\"text\":\"\\\"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[\\\"\"}}";
    assert(link_json_nesting_ok(str_json, strlen(str_json), LINK_JSON_PARSE_MAX_DEPTH));
}

/* Acceptance gap: interrupt storage writes before and after durable flash commit,
 * verify zero receipt + uncertain lockout + restart, then reopen durable state and
 * check recovered slots and console agents list against agent having no link file. */
static void test_storage_write_interrupt_and_reopen(void)
{
    nvs_reset_all();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);

    /* Pair A cleanly first. */
    agent_link_t a;
    pair_agent_full("agent-A", true, &a);
    assert(link_e2e_slot_count() == 1);

    /* Case 1: interrupt pairing B BEFORE durable flash write (nvs_set_blob fails). */
    g_uncertain_restarts = 0;
    g_nvs_next_set_err = ESP_FAIL;
    agent_link_t b1;
    pair_agent_full("agent-B-pre", true, &b1);
    assert(last_sent("pair.result") == NULL); /* no receipt -> agent writes no link file */
    assert(link_e2e_uncertain() && g_uncertain_restarts == 1);

    /* Reopen durable state after restart: only A exists; B1 absent from slot table & console agents. */
    link_e2e_deinit();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    assert(link_e2e_is_private() && !link_e2e_uncertain() && link_e2e_slot_count() == 1);
    cJSON *st1 = cJSON_CreateObject();
    link_e2e_status_json(st1);
    const cJSON *ag1 = cJSON_GetObjectItemCaseSensitive(st1, "agents");
    assert(cJSON_IsArray(ag1) && cJSON_GetArraySize(ag1) == 1);
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(cJSON_GetArrayItem(ag1, 0), "kid")->valuestring, a.kid_hex));
    cJSON_Delete(st1);

    /* Case 2: interrupt pairing B AFTER durable flash write (nvs_commit persists blob, returns error). */
    g_uncertain_restarts = 0;
    g_nvs_next_commit_err = ESP_ERR_NVS_REMOVE_FAILED;
    g_nvs_commit_err_handle = 1;
    g_nvs_commit_persist_on_err = true;
    agent_link_t b2;
    pair_agent_full("agent-B-post", true, &b2);
    assert(last_sent("pair.result") == NULL); /* still no receipt -> agent has no link file */
    assert(link_e2e_uncertain() && g_uncertain_restarts == 1);

    /* Reopen durable state after restart: durable blob has A and B2; console agents lists B2 so owner can revoke. */
    link_e2e_deinit();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    assert(link_e2e_is_private() && !link_e2e_uncertain() && link_e2e_slot_count() == 2);
    cJSON *st2 = cJSON_CreateObject();
    link_e2e_status_json(st2);
    const cJSON *ag2 = cJSON_GetObjectItemCaseSensitive(st2, "agents");
    assert(cJSON_IsArray(ag2) && cJSON_GetArraySize(ag2) == 2);
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(cJSON_GetArrayItem(ag2, 1), "kid")->valuestring, b2.kid_hex));
    cJSON_Delete(st2);

    /* Owner revokes B2; interrupt revoke commit with durable write persisted -> reopen confirms B2 gone. */
    g_uncertain_restarts = 0;
    g_nvs_next_commit_err = ESP_ERR_NVS_REMOVE_FAILED;
    g_nvs_commit_err_handle = 1;
    g_nvs_commit_persist_on_err = true;
    assert(link_e2e_enqueue_revoke_async(b2.kid_hex) == ESP_ERR_NVS_REMOVE_FAILED);
    link_e2e_drain_writer();
    assert(link_e2e_uncertain() && g_uncertain_restarts == 1);

    link_e2e_deinit();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    assert(link_e2e_is_private() && link_e2e_slot_count() == 1);

    /* Interrupt forget before commit -> reopen keeps A; clean forget erases A. */
    g_uncertain_restarts = 0;
    g_nvs_next_set_err = ESP_FAIL;
    assert(link_e2e_forget_local() == ESP_FAIL);
    link_e2e_drain_writer();
    assert(link_e2e_uncertain() && g_uncertain_restarts == 1);
    link_e2e_deinit();
    assert(link_e2e_init(true, &g_ops) == ESP_OK);
    assert(link_e2e_is_private() && link_e2e_slot_count() == 1);

    link_e2e_deinit();
    clear_sent();
}

int main(void)
{
    link_rand_set_hook(test_rng_hook, NULL);
    link_rand_set_wifi_started(true);

    test_local_image_validation();
    test_migration_failclosed_and_uncertain_write();
    test_invite_reveal_burn_and_pairing_rules();
    test_dispatcher_replay_roll_writer_revoke_forget();
    test_compaction_with_failed_hkdf();
    test_malformed_json_shapes();
    test_initial_migration_write_failures();
    test_private_show_marks();
    test_json_nesting_bound();
    test_storage_write_interrupt_and_reopen();

    printf("LINK E2E BOARD ACCEPTANCE PASS: local validation (welcome withheld), migration/fail-closed/uncertain-write, "
           "one-writer ordering, NNpsk0/confirm/receipt, invite reveal/burn, private allowlist + fixed status, "
           "canary-free diag, dual-session replay, slot isolation, compaction w/ failed HKDF, malformed JSON shapes, "
           "migration write lockout, private show marks, JSON nesting bound, storage interrupt+reopen, revoke & forget (json_ws=%zu B)\n",
           link_seal_json_ws_bytes());
    return 0;
}
