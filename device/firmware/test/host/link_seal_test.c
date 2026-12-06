/* SPDX-License-Identifier: MIT
 * link_seal_test.c - Host test suite for the board-side E2E C seal module.
 * Replays tools/e2e-fixture/noise-nnpsk0.json and vectors.json byte for byte
 * in the responder role, with negative controls, entropy rule, session/replay,
 * allowlist, security blocker regressions, and a deterministic fuzz pass. */
#include <assert.h>
#include <stdalign.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "link_cjson.h"
#include "link_noise.h"
#include "link_rand.h"
#include "link_schema.h"
#include "link_seal.h"

static int g_checks = 0;

#define CHECK(cond) do { \
    g_checks++; \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define CHECK_MEM(a, b, n) do { \
    g_checks++; \
    if (memcmp((a), (b), (n)) != 0) { \
        fprintf(stderr, "FAIL %s:%d: memcmp(%s, %s, %zu)\n", __FILE__, __LINE__, #a, #b, (size_t)(n)); \
        exit(1); \
    } \
} while (0)

#define CHECK_STR(a, b) do { \
    g_checks++; \
    if (strcmp((a), (b)) != 0) { \
        fprintf(stderr, "FAIL %s:%d: strcmp(%s=\"%s\", %s=\"%s\")\n", __FILE__, __LINE__, #a, (a), #b, (b)); \
        exit(1); \
    } \
} while (0)

static uint8_t s_json_ws[112 * 1024];
static link_seal_scratch_t s_scratch;

static void init_scratch(void)
{
    memset(&s_scratch, 0, sizeof(s_scratch));
    s_scratch.json_ws = s_json_ws;
    s_scratch.json_ws_cap = sizeof(s_json_ws);
}

static char *read_text_file(const char *path)
{
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
    long sz = ftell(f);
    if (sz < 0) { fclose(f); return NULL; }
    rewind(f);
    char *buf = (char *)malloc((size_t)sz + 1);
    if (!buf) { fclose(f); return NULL; }
    if (fread(buf, 1, (size_t)sz, f) != (size_t)sz) { free(buf); fclose(f); return NULL; }
    buf[sz] = '\0';
    fclose(f);
    return buf;
}

static cJSON *load_json_or_die(const char *path)
{
    char *txt = read_text_file(path);
    if (!txt) {
        fprintf(stderr, "FAIL: missing or unreadable fixture: %s\n", path);
        exit(1);
    }
    cJSON *j = cJSON_Parse(txt);
    free(txt);
    if (!j) {
        fprintf(stderr, "FAIL: invalid JSON in fixture: %s\n", path);
        exit(1);
    }
    return j;
}

static const char *jstr(const cJSON *obj, const char *key)
{
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    CHECK(cJSON_IsString(it) && it->valuestring != NULL);
    return it->valuestring;
}

static size_t hex_must(const char *hex, uint8_t *out, size_t cap)
{
    size_t n = 0;
    CHECK(link_hex_decode_lower(hex, strlen(hex), out, cap, &n));
    return n;
}

typedef struct {
    const uint8_t *bytes;
    size_t len;
    int calls;
} fixed_rand_ctx_t;

static bool fixed_rand_hook(uint8_t *out, size_t len, void *vctx)
{
    fixed_rand_ctx_t *ctx = (fixed_rand_ctx_t *)vctx;
    ctx->calls++;
    if (len != ctx->len) return false;
    memcpy(out, ctx->bytes, len);
    return true;
}

static bool buf_contains(const uint8_t *hay, size_t hlen, const char *needle)
{
    size_t nlen = strlen(needle);
    if (nlen == 0 || nlen > hlen) return false;
    for (size_t i = 0; i <= hlen - nlen; i++) {
        if (memcmp(hay + i, needle, nlen) == 0) return true;
    }
    return false;
}

static void test_entropy_rule(void)
{
    uint8_t buf[32];
    link_rand_reset();
    CHECK(!link_rand_ready());
    CHECK(!link_rand_fill(buf, sizeof(buf)));

    /* session_init and seal_reply must refuse when no entropy source is active. */
    link_seal_session_t sess;
    CHECK(link_seal_session_init(&sess) == LINK_SEAL_ERR_NO_ENTROPY);

    uint8_t kid[8] = {1}, k_d2a[32] = {2}, sc[16] = {3}, rid[16] = {4};
    char blob_out[256];
    size_t blob_len = 0;
    CHECK(link_seal_reply_kdir("molty-test", 10, kid, k_d2a, sc, LINK_SEAL_KIND_RESULT,
                               "status", 6, rid, (const uint8_t *)"{\"ok\":true}", 11,
                               &s_scratch, blob_out, sizeof(blob_out), &blob_len) == LINK_SEAL_ERR_NO_ENTROPY);

    /* Wi-Fi started enables RNG. */
    link_rand_set_wifi_started(true);
    CHECK(link_rand_ready());
    CHECK(link_rand_fill(buf, sizeof(buf)));
    link_rand_set_wifi_started(false);
    CHECK(!link_rand_ready());
    CHECK(!link_rand_fill(buf, sizeof(buf)));

    /* Bootloader RNG nested enable/disable. */
    link_rand_bootloader_enable();
    link_rand_bootloader_enable();
    CHECK(link_rand_ready());
    CHECK(link_rand_fill(buf, sizeof(buf)));
    link_rand_bootloader_disable();
    CHECK(link_rand_ready());
    link_rand_bootloader_disable();
    CHECK(!link_rand_ready());
    CHECK(!link_rand_fill(buf, sizeof(buf)));

    /* Host hook overrides source cleanly. */
    uint8_t pat[16];
    memset(pat, 0xA5, sizeof(pat));
    fixed_rand_ctx_t fc = { pat, sizeof(pat), 0 };
    link_rand_set_hook(fixed_rand_hook, &fc);
    CHECK(link_rand_fill(buf, 16));
    CHECK(fc.calls == 1);
    CHECK_MEM(buf, pat, 16);
    link_rand_reset();
}

static void test_noise_fixture_and_vectors(const char *fixture_dir)
{
    char fx_path[512], vec_path[512];
    snprintf(fx_path, sizeof(fx_path), "%s/noise-nnpsk0.json", fixture_dir);
    snprintf(vec_path, sizeof(vec_path), "%s/vectors.json", fixture_dir);

    /* Missing fixture check: read_text_file must return NULL on nonexistent path. */
    char missing_path[512];
    snprintf(missing_path, sizeof(missing_path), "%s/does-not-exist.json", fixture_dir);
    CHECK(read_text_file(missing_path) == NULL);

    cJSON *fx = load_json_or_die(fx_path);
    cJSON *vec = load_json_or_die(vec_path);

    const char *device_id = jstr(fx, "device_id");
    size_t dev_len = strlen(device_id);
    const char *invite = jstr(fx, "invite");
    size_t inv_len = strlen(invite);
    const char *m1_payload_str = jstr(fx, "m1_payload");
    const char *m2_payload_str = jstr(fx, "m2_payload");

    uint8_t psk[32], invite_id[8], prologue[256];
    uint8_t e_init_priv[32], e_init_pub[32], e_resp_priv[32], e_resp_pub[32];
    uint8_t sc[16], p_bytes[32], m1[256], m2[256], h_exp[32], c1_exp[48], c1_n1_exp[48], c2_exp[48];

    CHECK(hex_must(jstr(fx, "psk"), psk, sizeof(psk)) == 32);
    CHECK(hex_must(jstr(fx, "invite_id"), invite_id, sizeof(invite_id)) == 8);
    size_t prologue_len = hex_must(jstr(fx, "prologue"), prologue, sizeof(prologue));
    CHECK(hex_must(jstr(fx, "e_init_priv"), e_init_priv, sizeof(e_init_priv)) == 32);
    CHECK(hex_must(jstr(fx, "e_init_pub"), e_init_pub, sizeof(e_init_pub)) == 32);
    CHECK(hex_must(jstr(fx, "e_resp_priv"), e_resp_priv, sizeof(e_resp_priv)) == 32);
    CHECK(hex_must(jstr(fx, "e_resp_pub"), e_resp_pub, sizeof(e_resp_pub)) == 32);
    CHECK(hex_must(jstr(fx, "sc"), sc, sizeof(sc)) == 16);
    CHECK(hex_must(jstr(fx, "p"), p_bytes, sizeof(p_bytes)) == 32);
    size_t m1_len = hex_must(jstr(fx, "m1"), m1, sizeof(m1));
    size_t m2_len = hex_must(jstr(fx, "m2"), m2, sizeof(m2));
    CHECK(hex_must(jstr(fx, "h"), h_exp, sizeof(h_exp)) == 32);
    CHECK(hex_must(jstr(fx, "c1"), c1_exp, sizeof(c1_exp)) == 48);
    CHECK(hex_must(jstr(fx, "c1_n1"), c1_n1_exp, sizeof(c1_n1_exp)) == 48);
    CHECK(hex_must(jstr(fx, "c2"), c2_exp, sizeof(c2_exp)) == 48);

    /* Invite & prologue checks */
    uint8_t parsed_psk[32], derived_inv_id[8], built_prologue[277];
    char fmt_inv[LINK_NOISE_INVITE_STR_LEN + 1];
    CHECK(link_invite_parse(invite, inv_len, parsed_psk) == LINK_SEAL_OK);
    CHECK_MEM(parsed_psk, psk, 32);
    CHECK(link_invite_format(psk, fmt_inv) == LINK_SEAL_OK);
    CHECK_STR(fmt_inv, invite);
    CHECK(link_invite_derive_id(psk, derived_inv_id) == LINK_SEAL_OK);
    CHECK_MEM(derived_inv_id, invite_id, 8);
    size_t bp_len = 0;
    CHECK(link_noise_build_prologue(device_id, dev_len, invite_id,
                                    built_prologue, sizeof(built_prologue), &bp_len) == LINK_SEAL_OK);
    CHECK(bp_len == prologue_len);
    CHECK_MEM(built_prologue, prologue, prologue_len);

    /* X25519 public key checks & low-order rejections */
    uint8_t pub_got[32], dh_got[32];
    CHECK(link_x25519_public_key(e_init_priv, pub_got) == LINK_SEAL_OK);
    CHECK_MEM(pub_got, e_init_pub, 32);
    CHECK(link_x25519_public_key(e_resp_priv, pub_got) == LINK_SEAL_OK);
    CHECK_MEM(pub_got, e_resp_pub, 32);

    uint8_t low0[32] = {0};
    uint8_t low1[32] = {1};
    uint8_t low2[32];
    hex_must("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", low2, 32);
    CHECK(link_x25519_dh(e_resp_priv, low0, dh_got) == LINK_SEAL_ERR_BAD_INVITE);
    CHECK(link_x25519_dh(e_resp_priv, low1, dh_got) == LINK_SEAL_ERR_BAD_INVITE);
    CHECK(link_x25519_dh(e_resp_priv, low2, dh_got) == LINK_SEAL_ERR_BAD_INVITE);

    /* Responder Noise NNpsk0 replay via host link_rand hook */
    fixed_rand_ctx_t rc = { e_resp_priv, 32, 0 };
    link_rand_set_hook(fixed_rand_hook, &rc);

    uint8_t pt1[128], m2_got[256], h_got[32], k1_got[32], k2_got[32];
    size_t pt1_len = 0, m2_got_len = 0;
    CHECK(link_noise_resp_handshake_raw(psk, prologue, prologue_len,
                                        m1, m1_len, pt1, sizeof(pt1), &pt1_len,
                                        (const uint8_t *)m2_payload_str, strlen(m2_payload_str),
                                        NULL, /* drawn via link_rand hook */
                                        m2_got, sizeof(m2_got), &m2_got_len,
                                        h_got, k1_got, k2_got) == LINK_SEAL_OK);
    CHECK(rc.calls == 1);
    link_rand_reset();

    CHECK(pt1_len == strlen(m1_payload_str));
    CHECK_MEM(pt1, m1_payload_str, pt1_len);
    CHECK(m2_got_len == m2_len);
    CHECK_MEM(m2_got, m2, m2_len);
    CHECK_MEM(h_got, h_exp, 32);

    /* Verify c1, c1_n1, c2 under k1 and k2 (pins k1, k2 and Split order). */
    uint8_t ct_got[48];
    CHECK(link_noise_aead_encrypt(k1_got, 0, NULL, 0, p_bytes, 32, ct_got) == LINK_SEAL_OK);
    CHECK_MEM(ct_got, c1_exp, 48);
    CHECK(link_noise_aead_encrypt(k1_got, 1, NULL, 0, p_bytes, 32, ct_got) == LINK_SEAL_OK);
    CHECK_MEM(ct_got, c1_n1_exp, 48);
    CHECK(link_noise_aead_encrypt(k2_got, 0, NULL, 0, p_bytes, 32, ct_got) == LINK_SEAL_OK);
    CHECK_MEM(ct_got, c2_exp, 48);

    /* Negative control 1: k1 and k2 swapped MUST mismatch c1, c2, and root. */
    CHECK(link_noise_aead_encrypt(k2_got, 0, NULL, 0, p_bytes, 32, ct_got) == LINK_SEAL_OK);
    CHECK(memcmp(ct_got, c1_exp, 48) != 0);
    CHECK(link_noise_aead_encrypt(k1_got, 0, NULL, 0, p_bytes, 32, ct_got) == LINK_SEAL_OK);
    CHECK(memcmp(ct_got, c2_exp, 48) != 0);

    /* Negative control 2: 1 prologue byte flipped MUST fail handshake. */
    uint8_t bad_pro[256];
    memcpy(bad_pro, prologue, prologue_len);
    bad_pro[prologue_len - 1] ^= 0x01;
    CHECK(link_noise_resp_handshake_raw(psk, bad_pro, prologue_len,
                                        m1, m1_len, pt1, sizeof(pt1), &pt1_len,
                                        (const uint8_t *)m2_payload_str, strlen(m2_payload_str),
                                        e_resp_priv, m2_got, sizeof(m2_got), &m2_got_len,
                                        h_got, k1_got, k2_got) == LINK_SEAL_ERR_BAD_INVITE);

    /* Negative control 3: 1 PSK byte flipped MUST fail handshake. */
    uint8_t bad_psk[32];
    memcpy(bad_psk, psk, 32);
    bad_psk[0] ^= 0x80;
    CHECK(link_noise_resp_handshake_raw(bad_psk, prologue, prologue_len,
                                        m1, m1_len, pt1, sizeof(pt1), &pt1_len,
                                        (const uint8_t *)m2_payload_str, strlen(m2_payload_str),
                                        e_resp_priv, m2_got, sizeof(m2_got), &m2_got_len,
                                        h_got, k1_got, k2_got) == LINK_SEAL_ERR_BAD_INVITE);

    /* Re-run valid handshake to get h, k1, k2 for vectors.json checks. */
    CHECK(link_noise_resp_handshake_raw(psk, prologue, prologue_len,
                                        m1, m1_len, pt1, sizeof(pt1), &pt1_len,
                                        (const uint8_t *)m2_payload_str, strlen(m2_payload_str),
                                        e_resp_priv, m2_got, sizeof(m2_got), &m2_got_len,
                                        h_got, k1_got, k2_got) == LINK_SEAL_OK);

    /* ---- vectors.json replay ---- */
    uint8_t v_k1[32], v_k2[32], v_root[32], v_kid[8], v_kconf[32], v_krcpt[32], v_ksc[32], v_knotes[32];
    CHECK(hex_must(jstr(vec, "k1"), v_k1, 32) == 32);
    CHECK(hex_must(jstr(vec, "k2"), v_k2, 32) == 32);
    CHECK_MEM(k1_got, v_k1, 32);
    CHECK_MEM(k2_got, v_k2, 32);
    CHECK(hex_must(jstr(vec, "root"), v_root, 32) == 32);
    CHECK(hex_must(jstr(vec, "kid"), v_kid, 8) == 8);
    CHECK(hex_must(jstr(vec, "k_conf"), v_kconf, 32) == 32);
    CHECK(hex_must(jstr(vec, "k_rcpt"), v_krcpt, 32) == 32);
    CHECK(hex_must(jstr(vec, "k_sc"), v_ksc, 32) == 32);
    CHECK(hex_must(jstr(vec, "k_notes"), v_knotes, 32) == 32);

    link_derived_keys_t dk, dk_swapped;
    CHECK(link_seal_derive_root(h_got, k1_got, k2_got, &dk) == LINK_SEAL_OK);
    CHECK_MEM(dk.root, v_root, 32);
    CHECK_MEM(dk.kid, v_kid, 8);
    CHECK_STR(dk.kid_hex, jstr(vec, "kid"));
    CHECK_MEM(dk.k_conf, v_kconf, 32);
    CHECK_MEM(dk.k_rcpt, v_krcpt, 32);
    CHECK_MEM(dk.k_sc, v_ksc, 32);
    CHECK_MEM(dk.k_notes, v_knotes, 32);

    /* Swapped k1/k2 negative control on root derivation. */
    CHECK(link_seal_derive_root(h_got, k2_got, k1_got, &dk_swapped) == LINK_SEAL_OK);
    CHECK(memcmp(dk_swapped.root, v_root, 32) != 0);

    /* High-level responder accept -> confirm -> receipt (approve and reject). */
    char m1_b64[256], m2_exp_b64[256], m2_got_b64[256];
    size_t m1_b64_len = 0, m2_exp_b64_len = 0, m2_got_b64_len = 0;
    CHECK(link_b64url_encode(m1, m1_len, m1_b64, sizeof(m1_b64), &m1_b64_len));
    CHECK(link_b64url_encode(m2, m2_len, m2_exp_b64, sizeof(m2_exp_b64), &m2_exp_b64_len));

    const char *v_confirm = jstr(vec, "confirm");
    const char *v_rcpt_ok = jstr(vec, "receipt_ok");
    const char *v_rcpt_rej = jstr(vec, "receipt_reject");

    for (int approve = 0; approve <= 1; approve++) {
        link_noise_resp_t resp;
        CHECK(link_noise_resp_accept_det(&resp, invite, inv_len, device_id, dev_len,
                                         m1_b64, m1_b64_len, sc, e_resp_priv, &s_scratch,
                                         m2_got_b64, sizeof(m2_got_b64), &m2_got_b64_len) == LINK_SEAL_OK);
        CHECK(resp.stage == LINK_RESP_OFFERED);
        CHECK_STR(resp.name, "test-agent");
        CHECK_STR(resp.kid_hex, jstr(vec, "kid"));
        CHECK_MEM(resp.root, v_root, 32);
        CHECK(m2_got_b64_len == m2_exp_b64_len);
        CHECK_STR(m2_got_b64, m2_exp_b64);

        /* Bad confirm must fail and leave state untouched (still OFFERED). */
        char bad_conf[128];
        strcpy(bad_conf, v_confirm);
        bad_conf[strlen(bad_conf) - 1] = (bad_conf[strlen(bad_conf) - 1] == 'A') ? 'B' : 'A';
        CHECK(link_noise_resp_verify_confirm(&resp, bad_conf, strlen(bad_conf)) == LINK_SEAL_ERR_BAD_SEAL);
        CHECK(resp.stage == LINK_RESP_OFFERED);

        /* Injected HMAC failure during verify_confirm must fail without changing state. */
        link_noise_set_hmac_fail_after(0);
        CHECK(link_noise_resp_verify_confirm(&resp, v_confirm, strlen(v_confirm)) == LINK_SEAL_ERR_BAD_SEAL);
        link_noise_set_hmac_fail_after(-1);
        CHECK(resp.stage == LINK_RESP_OFFERED);
        CHECK(!link_is_all_zero(resp.k_conf, 32));

        /* Receipt before confirm must fail. */
        char rcpt[LINK_NOISE_RECEIPT_B64_LEN + 1];
        CHECK(link_noise_resp_receipt(&resp, true, rcpt) == LINK_SEAL_ERR_BAD_SEAL);

        /* Valid confirm transitions to CONFIRMED and zeroizes k_conf. */
        CHECK(link_noise_resp_verify_confirm(&resp, v_confirm, strlen(v_confirm)) == LINK_SEAL_OK);
        CHECK(resp.stage == LINK_RESP_CONFIRMED);
        CHECK(link_is_all_zero(resp.k_conf, 32));

        /* Injected HMAC failure during receipt must fail without advancing state or erasing k_rcpt. */
        link_noise_set_hmac_fail_after(0);
        CHECK(link_noise_resp_receipt(&resp, approve != 0, rcpt) == LINK_SEAL_ERR_BAD_SEAL);
        link_noise_set_hmac_fail_after(-1);
        CHECK(resp.stage == LINK_RESP_CONFIRMED);
        CHECK(!link_is_all_zero(resp.k_rcpt, 32));

        /* Receipt matches vectors.json byte for byte. */
        CHECK(link_noise_resp_receipt(&resp, approve != 0, rcpt) == LINK_SEAL_OK);
        CHECK_STR(rcpt, approve ? v_rcpt_ok : v_rcpt_rej);
        CHECK(resp.stage == LINK_RESP_DONE);
        CHECK(link_is_all_zero(resp.k_rcpt, 32));
        CHECK(link_is_all_zero(resp.h, 32));
        CHECK(link_is_all_zero(resp.crid, 16));
        if (!approve) CHECK(link_is_all_zero(resp.root, 32));
        else CHECK_MEM(resp.root, v_root, 32);

        /* Second receipt must fail. */
        CHECK(link_noise_resp_receipt(&resp, true, rcpt) == LINK_SEAL_ERR_BAD_SEAL);
        link_noise_resp_abort(&resp);
        CHECK(link_is_all_zero(resp.root, 32));
    }

    /* sc.get vector (including Blocker 4: direct borrowed slice with no NUL terminator). */
    const cJSON *sc_get = cJSON_GetObjectItemCaseSensitive(vec, "sc_get");
    const char *q_vec = jstr(sc_get, "q");
    char sc_ans_b64[23], t_ans_b64[23];
    CHECK(link_seal_sc_answer(device_id, dev_len, v_kid, v_root, q_vec, strlen(q_vec), sc,
                              sc_ans_b64, t_ans_b64) == LINK_SEAL_OK);
    CHECK_STR(sc_ans_b64, jstr(sc_get, "sc"));
    CHECK_STR(t_ans_b64, jstr(sc_get, "t"));

    /* Decode sc.get JSON and pass the borrowed non-terminated slice straight to sc_answer. */
    char scq_json[128];
    snprintf(scq_json, sizeof(scq_json), "{\"kid\":\"%s\",\"q\":\"%s\"}", jstr(vec, "kid"), q_vec);
    lj_doc_t scq_doc;
    const uint8_t *qk = NULL, *qq = NULL;
    size_t qkl = 0, qql = 0;
    CHECK(link_seal_decode_sc_query((const uint8_t *)scq_json, strlen(scq_json),
                                    s_json_ws, sizeof(s_json_ws), &scq_doc, &qk, &qkl, &qq, &qql) == LINK_SEAL_OK);
    CHECK(link_seal_sc_answer(device_id, dev_len, v_kid, v_root, (const char *)qq, qql, sc,
                              sc_ans_b64, t_ans_b64) == LINK_SEAL_OK);
    CHECK_STR(sc_ans_b64, jstr(sc_get, "sc"));
    CHECK_STR(t_ans_b64, jstr(sc_get, "t"));
    lj_doc_release(&scq_doc);

    /* Session keys vector */
    const cJSON *vsess = cJSON_GetObjectItemCaseSensitive(vec, "session");
    uint8_t ka2d_exp[32], kd2a_exp[32], ka2d_got[32], kd2a_got[32];
    CHECK(hex_must(jstr(vsess, "k_a2d"), ka2d_exp, 32) == 32);
    CHECK(hex_must(jstr(vsess, "k_d2a"), kd2a_exp, 32) == 32);
    CHECK(link_seal_derive_session_keys(v_root, sc, ka2d_got, kd2a_got) == LINK_SEAL_OK);
    CHECK_MEM(ka2d_got, ka2d_exp, 32);
    CHECK_MEM(kd2a_got, kd2a_exp, 32);

    /* Traffic blobs vectors (request open + ack/result/event/final seal) */
    const cJSON *blobs = cJSON_GetObjectItemCaseSensitive(vec, "blobs");
    {
        const cJSON *req = cJSON_GetObjectItemCaseSensitive(blobs, "request");
        const char *blob_s = jstr(req, "blob");
        const char *rname = jstr(req, "name");
        uint8_t n_req[16], kmsg_exp[32], kmsg_got[32], rid_exp[16];
        CHECK(hex_must(jstr(req, "n_hex"), n_req, 16) == 16);
        CHECK(hex_must(jstr(req, "k_msg"), kmsg_exp, 32) == 32);
        CHECK(hex_must(jstr(req, "rid_hex"), rid_exp, 16) == 16);
        CHECK(link_seal_derive_msg_key(ka2d_got, n_req, kmsg_got) == LINK_SEAL_OK);
        CHECK_MEM(kmsg_got, kmsg_exp, 32);

        /* Open with root AND with hot-path k_a2d */
        link_seal_opened_req_t opened;
        CHECK(link_seal_open_request(device_id, dev_len, v_kid, v_root, rname, strlen(rname),
                                     blob_s, strlen(blob_s), &s_scratch, &opened) == LINK_SEAL_OK);
        CHECK_MEM(opened.rid, rid_exp, 16);
        CHECK_STR(opened.rid_b64, jstr(req, "rid"));
        CHECK_STR(opened.sc_b64, jstr(vsess, "sc"));
        CHECK(link_seal_validate_cmd("show", 4, &opened.doc, opened.args_idx, NULL, LINK_JSON_NONE) == LINK_SEAL_OK);
        uint8_t canon_args[128];
        size_t canon_args_len = 0;
        CHECK(lj_write_canonical(&opened.doc, opened.args_idx, canon_args, sizeof(canon_args), &canon_args_len));
        CHECK(canon_args_len == 26 && memcmp(canon_args, "{\"text\":\"hello\",\"wpm\":250}", 26) == 0);
        link_seal_opened_req_release(&opened);
        /* Verify decoded request text is wiped from workspace after release. */
        CHECK(!buf_contains(s_json_ws, 4096, "hello"));

        CHECK(link_seal_open_request_kdir(device_id, dev_len, v_kid, ka2d_got, sc, rname, strlen(rname),
                                          blob_s, strlen(blob_s), &s_scratch, &opened) == LINK_SEAL_OK);
        CHECK_MEM(opened.rid, rid_exp, 16);
        link_seal_opened_req_release(&opened);
    }

    const char *reply_kinds[4] = { "ack", "result", "event", "final" };
    const char *reply_jsons[4] = {
        "{\"id\":\"a1\"}",
        "{\"ok\":true,\"result\":{}}",
        "{\"delta\":1,\"seq\":1}",
        "{\"index\":0}",
    };
    for (int i = 0; i < 4; i++) {
        const cJSON *rv = cJSON_GetObjectItemCaseSensitive(blobs, reply_kinds[i]);
        const char *rname = jstr(rv, "name");
        uint8_t rid_b[16], n_b[16], kmsg_exp[32], kmsg_got[32];
        CHECK(hex_must(jstr(rv, "rid_hex"), rid_b, 16) == 16);
        CHECK(hex_must(jstr(rv, "n_hex"), n_b, 16) == 16);
        CHECK(hex_must(jstr(rv, "k_msg"), kmsg_exp, 32) == 32);
        CHECK(link_seal_derive_msg_key(kd2a_got, n_b, kmsg_got) == LINK_SEAL_OK);
        CHECK_MEM(kmsg_got, kmsg_exp, 32);

        uint8_t kind_byte = link_seal_reply_kind_from_name(reply_kinds[i], strlen(reply_kinds[i]));
        char blob_got[512];
        size_t blob_len = 0;
        CHECK(link_seal_reply(device_id, dev_len, v_kid, v_root, sc, kind_byte, rname, strlen(rname),
                              rid_b, (const uint8_t *)reply_jsons[i], strlen(reply_jsons[i]),
                              n_b, &s_scratch, blob_got, sizeof(blob_got), &blob_len) == LINK_SEAL_OK);
        CHECK_STR(blob_got, jstr(rv, "blob"));

        /* Also verify hot-path k_d2a produces the exact same blob. */
        char blob_got2[512];
        size_t blob_len2 = 0;
        CHECK(link_seal_reply_kdir_det(device_id, dev_len, v_kid, kd2a_got, sc, kind_byte, rname, strlen(rname),
                                       rid_b, (const uint8_t *)reply_jsons[i], strlen(reply_jsons[i]),
                                       n_b, &s_scratch, blob_got2, sizeof(blob_got2), &blob_len2) == LINK_SEAL_OK);
        CHECK_STR(blob_got2, jstr(rv, "blob"));
    }

    /* Canonical JSON vectors */
    const cJSON *cjson_arr = cJSON_GetObjectItemCaseSensitive(vec, "canonical_json");
    int cjson_n = cJSON_GetArraySize(cjson_arr);
    CHECK(cjson_n >= 3);
    for (int i = 0; i < cjson_n; i++) {
        const cJSON *entry = cJSON_GetArrayItem(cjson_arr, i);
        uint8_t exp_bytes[512], got_bytes[512];
        size_t exp_len = hex_must(jstr(entry, "hex"), exp_bytes, sizeof(exp_bytes));
        size_t got_len = 0;
        CHECK(lj_canonicalize(exp_bytes, exp_len, true, s_json_ws, sizeof(s_json_ws),
                              got_bytes, sizeof(got_bytes), &got_len));
        CHECK(got_len == exp_len);
        CHECK_MEM(got_bytes, exp_bytes, exp_len);
    }

    /* ---- Security blocker regressions using fixture material ---- */
    /* Blocker 1 + shared m1 size limit: oversized m1 (1,025B and 33,850B) must fail BEFORE any work
     * with LINK_SEAL_ERR_BAD_INVITE and leave ad_buf/pt_buf untouched; exact 1,024B valid m1 accepts. */
    {
        /* Helper: craft authenticated Noise NNpsk0 m1 with arbitrary plaintext length. */
        uint8_t hs_h[32], hs_ck[32], hs_k[32], temp_key[32], temp_h[32];
        static uint8_t padded_pt[1024], m1_buf[1024 + 64];
        static char m1_b64_buf[2048];
        for (int delta = 0; delta <= 1; delta++) {
            size_t pt_len = (LINK_SCHEMA_MAX_PAIR_M1_BYTES - 48u) + (size_t)delta;
            const char *base = "{\"name\":\"test-agent\"}";
            size_t blen = strlen(base);
            memcpy(padded_pt, base, blen);
            memset(padded_pt + blen, ' ', pt_len - blen);

            memcpy(hs_h, LINK_NOISE_PROTOCOL_NAME, 32);
            memcpy(hs_ck, hs_h, 32);
            const uint8_t *p_pro[2] = { hs_h, prologue };
            size_t l_pro[2] = { 32, prologue_len };
            CHECK(link_sha256_parts(p_pro, l_pro, 2, hs_h));

            /* mixKeyAndHash(psk) */
            const uint8_t *p_psk = psk;
            size_t l_psk = 32;
            CHECK(link_hmac_sha256_parts(hs_ck, 32, &p_psk, &l_psk, 1, temp_key));
            uint8_t b1 = 1, b2 = 2, b3 = 3;
            const uint8_t *o1p = &b1; size_t o1l = 1;
            CHECK(link_hmac_sha256_parts(temp_key, 32, &o1p, &o1l, 1, hs_ck));
            const uint8_t *o2p[2] = { hs_ck, &b2 }; size_t o2l[2] = { 32, 1 };
            CHECK(link_hmac_sha256_parts(temp_key, 32, o2p, o2l, 2, temp_h));
            const uint8_t *o3p[2] = { temp_h, &b3 }; size_t o3l[2] = { 32, 1 };
            CHECK(link_hmac_sha256_parts(temp_key, 32, o3p, o3l, 2, hs_k));
            const uint8_t *mh[2] = { hs_h, temp_h }; size_t mhl[2] = { 32, 32 };
            CHECK(link_sha256_parts(mh, mhl, 2, hs_h));

            /* mixHash(e_init_pub); mixKey(e_init_pub) */
            const uint8_t *me[2] = { hs_h, e_init_pub }; size_t mel[2] = { 32, 32 };
            CHECK(link_sha256_parts(me, mel, 2, hs_h));
            const uint8_t *ep = e_init_pub; size_t el = 32;
            CHECK(link_hmac_sha256_parts(hs_ck, 32, &ep, &el, 1, temp_key));
            CHECK(link_hmac_sha256_parts(temp_key, 32, &o1p, &o1l, 1, hs_ck));
            CHECK(link_hmac_sha256_parts(temp_key, 32, o2p, o2l, 2, hs_k));

            memcpy(m1_buf, e_init_pub, 32);
            CHECK(link_noise_aead_encrypt(hs_k, 0, hs_h, 32, padded_pt, pt_len, m1_buf + 32) == LINK_SEAL_OK);
            size_t m1_raw_len = 48u + pt_len;
            size_t m1_b64_n = 0;
            CHECK(link_b64url_encode(m1_buf, m1_raw_len, m1_b64_buf, sizeof(m1_b64_buf), &m1_b64_n));

            memset(s_scratch.ad_buf, 0xA5, sizeof(s_scratch.ad_buf));
            link_noise_resp_t resp;
            char m2_out[256];
            size_t m2_out_len = 999;
            link_seal_err_t got = link_noise_resp_accept_det(&resp, invite, inv_len, device_id, dev_len,
                                                             m1_b64_buf, m1_b64_n, sc, e_resp_priv,
                                                             &s_scratch, m2_out, sizeof(m2_out), &m2_out_len);
            if (delta == 0) {
                CHECK(got == LINK_SEAL_OK);
                CHECK_STR(resp.name, "test-agent");
                CHECK(m2_out_len == LINK_NOISE_M2_B64_LEN);
            } else {
                CHECK(got == LINK_SEAL_ERR_BAD_INVITE);
                CHECK(m2_out_len == 0);
                /* Enforced before any work: prologue was not even written to ad_buf. */
                for (size_t i = 0; i < sizeof(s_scratch.ad_buf); i++) {
                    CHECK(s_scratch.ad_buf[i] == 0xA5);
                }
            }
            link_noise_resp_abort(&resp);
        }

        static uint8_t big_m1_raw[LINK_SEAL_MAX_BLOB];
        static char big_m1_b64[LINK_SEAL_MAX_BLOB_B64 + 8];
        memset(big_m1_raw, 0x42, sizeof(big_m1_raw));
        size_t big_m1_b64_len = 0;
        CHECK(link_b64url_encode(big_m1_raw, sizeof(big_m1_raw), big_m1_b64, sizeof(big_m1_b64), &big_m1_b64_len));
        memset(s_scratch.ad_buf, 0xA5, sizeof(s_scratch.ad_buf));
        link_noise_resp_t resp;
        char m2_out[256];
        size_t m2_out_len = 999;
        CHECK(link_noise_resp_accept_det(&resp, invite, inv_len, device_id, dev_len,
                                         big_m1_b64, big_m1_b64_len, sc, e_resp_priv,
                                         &s_scratch, m2_out, sizeof(m2_out), &m2_out_len) == LINK_SEAL_ERR_BAD_INVITE);
        CHECK(m2_out_len == 0);
        for (size_t i = 0; i < sizeof(s_scratch.ad_buf); i++) {
            CHECK(s_scratch.ad_buf[i] == 0xA5);
        }

        /* Also test noise_resp_handshake_raw directly with adjacent canary after small m1_pt_out. */
        struct { uint8_t pt[16]; uint8_t canary[16]; } guard;
        memset(guard.pt, 0x11, sizeof(guard.pt));
        memset(guard.canary, 0x5A, sizeof(guard.canary));
        size_t out_pt_len = 777;
        CHECK(link_noise_resp_handshake_raw(psk, prologue, prologue_len,
                                            m1, m1_len, guard.pt, sizeof(guard.pt), &out_pt_len,
                                            (const uint8_t *)m2_payload_str, strlen(m2_payload_str),
                                            e_resp_priv, m2_got, sizeof(m2_got), &m2_got_len,
                                            h_got, k1_got, k2_got) == LINK_SEAL_ERR_NO_SPACE);
        CHECK(out_pt_len == 0);
        for (size_t i = 0; i < sizeof(guard.canary); i++) CHECK(guard.canary[i] == 0x5A);
    }

    /* Blocker 3: wrapped m2_pt_len in link_noise_resp_handshake_raw must NOT overrun m2_out! */
    {
        uint8_t tiny_m2[16];
        memset(tiny_m2, 0xDD, sizeof(tiny_m2));
        size_t out_m2_len = 777;
        CHECK(link_noise_resp_handshake_raw(psk, prologue, prologue_len,
                                            m1, m1_len, pt1, sizeof(pt1), &pt1_len,
                                            (const uint8_t *)"x", SIZE_MAX - 40u,
                                            e_resp_priv, tiny_m2, sizeof(tiny_m2), &out_m2_len,
                                            h_got, k1_got, k2_got) == LINK_SEAL_ERR_NO_SPACE);
        CHECK(out_m2_len == 0);
        for (size_t i = 0; i < sizeof(tiny_m2); i++) CHECK(tiny_m2[i] == 0xDD);
    }

    /* Blocker 4: embedded NUL in q, device_id, and command name must be rejected. */
    {
        char q_nonterm[26];
        memcpy(q_nonterm, q_vec, 22);
        memcpy(q_nonterm + 22, "AAAA", 4); /* no NUL terminator! */
        CHECK(link_seal_sc_answer(device_id, dev_len, v_kid, v_root, q_nonterm, 22, sc,
                                  sc_ans_b64, t_ans_b64) == LINK_SEAL_OK);
        CHECK_STR(t_ans_b64, jstr(sc_get, "t"));

        char q_nul[28];
        memcpy(q_nul, q_vec, 22);
        q_nul[22] = '\0';
        memcpy(q_nul + 23, "extra", 5);
        CHECK(link_seal_sc_answer(device_id, dev_len, v_kid, v_root, q_nul, 28, sc,
                                  sc_ans_b64, t_ans_b64) == LINK_SEAL_ERR_BAD_SEAL);
        CHECK(link_seal_sc_answer("molty\0x", 7, v_kid, v_root, q_vec, 22, sc,
                                  sc_ans_b64, t_ans_b64) == LINK_SEAL_ERR_BAD_SEAL);

        const cJSON *req = cJSON_GetObjectItemCaseSensitive(blobs, "request");
        const char *blob_s = jstr(req, "blob");
        link_seal_opened_req_t opened;
        CHECK(link_seal_open_request_kdir(device_id, dev_len, v_kid, ka2d_got, sc,
                                          "show\0extra", 10, blob_s, strlen(blob_s),
                                          &s_scratch, &opened) == LINK_SEAL_ERR_BAD_SEAL);
        CHECK(link_seal_open_request_kdir("molty\0x", 7, v_kid, ka2d_got, sc,
                                          "show", 4, blob_s, strlen(blob_s),
                                          &s_scratch, &opened) == LINK_SEAL_ERR_BAD_SEAL);

        char blob_tmp[256];
        size_t bl = 0;
        uint8_t rid_z[16] = {1};
        CHECK(link_seal_reply_kdir(device_id, dev_len, v_kid, kd2a_got, sc, LINK_SEAL_KIND_RESULT,
                                   "show\0extra", 10, rid_z, (const uint8_t *)"{\"ok\":true}", 11,
                                   &s_scratch, blob_tmp, sizeof(blob_tmp), &bl) == LINK_SEAL_ERR_BAD_SEAL);
        CHECK(link_seal_reply_kdir("molty\0x", 7, v_kid, kd2a_got, sc, LINK_SEAL_KIND_RESULT,
                                   "show", 4, rid_z, (const uint8_t *)"{\"ok\":true}", 11,
                                   &s_scratch, blob_tmp, sizeof(blob_tmp), &bl) == LINK_SEAL_ERR_BAD_SEAL);
    }

    cJSON_Delete(fx);
    cJSON_Delete(vec);
}

static void test_blockers_and_limits(void)
{
    uint8_t sc1[16], sc2[16], sc3[16], root0[32], root1[32], kid0[8];
    memset(sc1, 0x11, 16);
    memset(sc2, 0x22, 16);
    memset(sc3, 0x33, 16);
    memset(root0, 0x44, 32);
    memset(root1, 0x55, 32);
    memset(kid0, 0x66, 8);

    /* Blocker 2: misaligned JSON workspace at EVERY starting alignment 0..15. */
    {
        uint8_t raw_ws[4096 + 16];
        const char *sample = "{\"b\":1.5,\"a\":[true,\"hi\",null]}";
        const char *want = "{\"a\":[true,\"hi\",null],\"b\":1.5}";
        for (size_t off = 0; off < 16; off++) {
            lj_doc_t doc;
            CHECK(lj_parse_object((const uint8_t *)sample, strlen(sample),
                                  raw_ws + off, 4096, &doc));
            CHECK(((uintptr_t)doc.vals % alignof(lj_val_t)) == 0);
            CHECK(((uintptr_t)doc.elems % alignof(uint32_t)) == 0);
            uint8_t out[64];
            size_t olen = 0;
            CHECK(lj_write_canonical(&doc, doc.root, out, sizeof(out), &olen));
            CHECK(olen == strlen(want) && memcmp(out, want, olen) == 0);
            CHECK(lj_obj_get(&doc, doc.root, "a", 1) != LINK_JSON_NONE);
            CHECK(lj_obj_get(&doc, doc.root, "b", 1) != LINK_JSON_NONE);
            lj_doc_release(&doc);
        }
    }

    /* Blocker 3: base64url and hex overflow checks. */
    {
        uint8_t b = 0xAA;
        char out[16];
        memset(out, 0xCC, sizeof(out));
        size_t olen = 999;
        const size_t bad_lens[] = {
            SIZE_MAX, SIZE_MAX - 1u, SIZE_MAX - 2u, (SIZE_MAX / 4u) * 3u + 3u
        };
        for (size_t i = 0; i < sizeof(bad_lens) / sizeof(bad_lens[0]); i++) {
            CHECK(!link_b64url_encode(&b, bad_lens[i], out, sizeof(out), &olen));
            CHECK(olen == 0);
            for (size_t k = 0; k < sizeof(out); k++) CHECK((uint8_t)out[k] == 0xCC);
        }
        uint8_t two[2] = { 0x01, 0x02 };
        CHECK(!link_hex_encode(&b, SIZE_MAX, out, sizeof(out)));
        CHECK(!link_hex_encode(two, 2, out, 4)); /* missing NUL terminator space */
        CHECK(link_hex_encode(two, 2, out, 5));
        CHECK_STR(out, "0102");
    }

    /* Blocker 5: valid long decimals (>128 chars). */
    {
        char num_json[1100];
        memcpy(num_json, "{\"n\":0.5", 8);
        memset(num_json + 8, '0', 125);
        memcpy(num_json + 133, "}", 2);
        uint8_t out[64];
        size_t olen = 0;
        CHECK(lj_canonicalize((const uint8_t *)num_json, 134, true, s_json_ws, sizeof(s_json_ws),
                              out, sizeof(out), &olen));
        CHECK(olen == 9 && memcmp(out, "{\"n\":0.5}", 9) == 0);

        memcpy(num_json, "{\"n\":0.5", 8);
        memset(num_json + 8, '0', 1000);
        memcpy(num_json + 1008, "}", 2);
        CHECK(lj_canonicalize((const uint8_t *)num_json, 1009, true, s_json_ws, sizeof(s_json_ws),
                              out, sizeof(out), &olen));
        CHECK(olen == 9 && memcmp(out, "{\"n\":0.5}", 9) == 0);
    }

    /* Follow-up: workspace wipe on parse error and after reply seal. */
    {
        uint8_t ws[4096];
        memset(ws, 0, sizeof(ws));
        const char *bad_secret = "{\"k\":\"super_secret_token_98765\",";
        lj_doc_t doc;
        CHECK(!lj_parse_object((const uint8_t *)bad_secret, strlen(bad_secret), ws, sizeof(ws), &doc));
        CHECK(!buf_contains(ws, sizeof(ws), "super_secret_token_98765"));

        uint8_t rid_z[16] = {9}, n_fix[16] = {8};
        char blob_tmp[512];
        size_t bl = 0;
        const char *rep_secret = "{\"secret\":\"reply_secret_payload_43210\"}";
        memset(s_json_ws, 0, 8192);
        CHECK(link_seal_reply("molty-test", 10, kid0, root0, sc1, LINK_SEAL_KIND_RESULT,
                              "status", 6, rid_z, (const uint8_t *)rep_secret, strlen(rep_secret),
                              n_fix, &s_scratch, blob_tmp, sizeof(blob_tmp), &bl) == LINK_SEAL_OK);
        CHECK(!buf_contains(s_json_ws, 8192, "reply_secret_payload_43210"));
    }

    /* Session lifecycle, atomic bind/roll on injected HKDF failure, and outbound seq across 20 rolls. */
    link_seal_session_t sess;
    CHECK(link_seal_session_init_det(&sess, sc1) == LINK_SEAL_OK);
    CHECK(!sess.has_prev);
    CHECK(link_seal_session_bind_slot(&sess, 0, root0) == LINK_SEAL_OK);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc1) != NULL);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc2) == NULL);
    CHECK(link_seal_session_k_d2a(&sess, 0) != NULL);

    /* Re-bind slot 0 with injected derivation failure: old keys MUST be dropped and zeroized
     * (never leave an earlier owner's keys active under a slot index after failed derive). */
    link_noise_set_hmac_fail_after(0);
    CHECK(link_seal_session_bind_slot(&sess, 0, root1) == LINK_SEAL_ERR_BAD_SEAL);
    link_noise_set_hmac_fail_after(-1);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc1) == NULL);
    CHECK(link_seal_session_k_d2a(&sess, 0) == NULL);
    CHECK(link_is_all_zero(sess.cur.k_a2d[0], 32));
    CHECK(link_is_all_zero(sess.cur.k_d2a[0], 32));

    /* Clean bind restores slot 0 for roll/move/seq checks. */
    CHECK(link_seal_session_bind_slot(&sess, 0, root0) == LINK_SEAL_OK);
    uint8_t saved_a2d[32], saved_d2a[32];
    memcpy(saved_a2d, link_seal_session_k_a2d(&sess, 0, sc1), 32);
    memcpy(saved_d2a, link_seal_session_k_d2a(&sess, 0), 32);

    int64_t s = 0;
    CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_OK && s == 1);
    CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_OK && s == 2);

    uint8_t roots[2][32];
    memcpy(roots[0], root0, 32);
    memcpy(roots[1], root1, 32);
    bool active[2] = { true, true };

    /* Failed roll mid-way (slot 0 succeeds = 4 HMACs, slot 1 fails): sess MUST remain untouched! */
    link_noise_set_hmac_fail_after(4);
    CHECK(link_seal_session_roll_det(&sess, sc2, roots, active, 2) == LINK_SEAL_ERR_BAD_SEAL);
    link_noise_set_hmac_fail_after(-1);
    CHECK(!sess.has_prev);
    CHECK_MEM(sess.cur.sc, sc1, 16);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc1) != NULL);
    CHECK_MEM(link_seal_session_k_a2d(&sess, 0, sc1), saved_a2d, 32);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc2) == NULL);

    CHECK(link_seal_session_roll_det(&sess, sc2, roots, active, 2) == LINK_SEAL_OK);
    CHECK(sess.has_prev);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc2) != NULL);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc1) != NULL); /* prev still accepted */
    CHECK(link_seal_session_k_a2d(&sess, 1, sc2) != NULL);
    CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_OK && s == 1); /* reset on roll */

    /* Rollback to prev sc1 must fail. */
    CHECK(link_seal_session_roll_det(&sess, sc1, roots, active, 2) == LINK_SEAL_ERR_BAD_SEAL);
    /* Roll to sc3 evicts sc1. */
    CHECK(link_seal_session_roll_det(&sess, sc3, roots, active, 2) == LINK_SEAL_OK);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc1) == NULL);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc2) != NULL);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc3) != NULL);

    /* Blocker 6: board outbound seq works across >16 session rolls and stops at MAX_SAFE_INT. */
    for (uint8_t r = 4; r <= 23; r++) {
        uint8_t scr[16];
        memset(scr, r, sizeof(scr));
        CHECK(link_seal_session_roll_det(&sess, scr, roots, active, 2) == LINK_SEAL_OK);
        CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_OK && s == 1);
    }
    sess.seq_out[0] = LINK_JSON_MAX_SAFE_INT - 1;
    CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_OK && s == LINK_JSON_MAX_SAFE_INT);
    CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_ERR_BAD_SEAL);

    link_seal_session_drop_slot(&sess, 0);
    CHECK(link_seal_session_k_d2a(&sess, 0) == NULL);
    CHECK(link_is_all_zero(sess.cur.k_a2d[0], 32));
    CHECK(link_is_all_zero(sess.prev.k_a2d[0], 32));

    /* Moving slot 1 -> slot 0 preserves cur+prev keys and seq_out without any HKDF call. */
    uint8_t sc_cur[16], sc_prev[16];
    memcpy(sc_cur, sess.cur.sc, 16);
    memcpy(sc_prev, sess.prev.sc, 16);
    uint8_t s1_cur_a2d[32], s1_cur_d2a[32], s1_prev_a2d[32];
    CHECK(link_seal_session_k_a2d(&sess, 1, sc_cur) != NULL);
    CHECK(link_seal_session_k_a2d(&sess, 1, sc_prev) != NULL);
    memcpy(s1_cur_a2d, link_seal_session_k_a2d(&sess, 1, sc_cur), 32);
    memcpy(s1_cur_d2a, link_seal_session_k_d2a(&sess, 1), 32);
    memcpy(s1_prev_a2d, link_seal_session_k_a2d(&sess, 1, sc_prev), 32);
    CHECK(link_seal_session_next_seq(&sess, 1, &s) == LINK_SEAL_OK && s == 1);
    link_noise_set_fail_hkdf(true);
    link_seal_session_move_slot(&sess, 0, 1);
    link_noise_set_fail_hkdf(false);
    CHECK(link_seal_session_k_a2d(&sess, 1, sc_cur) == NULL);
    CHECK(link_seal_session_k_d2a(&sess, 1) == NULL);
    CHECK(link_is_all_zero(sess.cur.k_a2d[1], 32));
    CHECK(link_is_all_zero(sess.prev.k_a2d[1], 32));
    CHECK_MEM(link_seal_session_k_a2d(&sess, 0, sc_cur), s1_cur_a2d, 32);
    CHECK_MEM(link_seal_session_k_d2a(&sess, 0), s1_cur_d2a, 32);
    CHECK_MEM(link_seal_session_k_a2d(&sess, 0, sc_prev), s1_prev_a2d, 32);
    CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_OK && s == 2);
    link_seal_session_zeroize(&sess);

    /* Replay window: cross-session duplicate, capacity 128 -> busy, eviction. */
    link_replay_window_t rw;
    link_replay_init(&rw, sc1);
    uint8_t rid[16] = {0};
    rid[15] = 1;
    CHECK(link_replay_check_and_reserve(&rw, sc1, rid) == LINK_SEAL_OK);
    CHECK(link_replay_check_and_reserve(&rw, sc1, rid) == LINK_SEAL_ERR_REPLAY);
    CHECK(link_replay_check_and_reserve(&rw, sc2, rid) == LINK_SEAL_ERR_STALE_SESSION);
    CHECK(link_replay_roll(&rw, sc2) == LINK_SEAL_OK);
    CHECK(link_replay_check_and_reserve(&rw, sc2, rid) == LINK_SEAL_ERR_REPLAY); /* cross-session */
    for (uint32_t i = 0; i < LINK_SEAL_REPLAY_SET_MAX; i++) {
        uint8_t r[16] = {0};
        r[14] = (uint8_t)((i + 10) >> 8);
        r[15] = (uint8_t)((i + 10) & 0xFF);
        CHECK(link_replay_check_and_reserve(&rw, sc2, r) == LINK_SEAL_OK);
    }
    uint8_t extra[16] = {0x99};
    CHECK(link_replay_check_and_reserve(&rw, sc2, extra) == LINK_SEAL_ERR_BUSY);

    /* Size boundary: exact 33,792B plaintext fits; 33,793B -> too_large. */
    static uint8_t big_json[LINK_SEAL_MAX_PLAINTEXT + 16];
    static char big_blob[LINK_SEAL_MAX_BLOB_B64 + 16];
    size_t blen = 0;
    uint8_t n_fixed[16] = {7};
    const char *long_dev = "molty-0123456789abcdef0123456789abcdef";
    memcpy(big_json, "{\"x\":\"", 6);
    memset(big_json + 6, 'a', LINK_SEAL_MAX_PLAINTEXT - 8);
    memcpy(big_json + LINK_SEAL_MAX_PLAINTEXT - 2, "\"}", 2);
    CHECK(link_seal_reply(long_dev, strlen(long_dev), kid0, root0, sc1,
                          LINK_SEAL_KIND_RESULT, "show", 4, rid, big_json, LINK_SEAL_MAX_PLAINTEXT,
                          n_fixed, &s_scratch, big_blob, sizeof(big_blob), &blen) == LINK_SEAL_OK);
    CHECK(blen == LINK_SEAL_MAX_BLOB_B64);

    /* One byte larger -> too_large before encryption. */
    memcpy(big_json, "{\"x\":\"", 6);
    memset(big_json + 6, 'a', LINK_SEAL_MAX_PLAINTEXT - 7);
    memcpy(big_json + LINK_SEAL_MAX_PLAINTEXT - 1, "\"}", 2);
    CHECK(link_seal_reply(long_dev, strlen(long_dev), kid0, root0, sc1,
                          LINK_SEAL_KIND_RESULT, "show", 4, rid, big_json, LINK_SEAL_MAX_PLAINTEXT + 1,
                          n_fixed, &s_scratch, big_blob, sizeof(big_blob), &blen) == LINK_SEAL_ERR_TOO_LARGE);

    /* Early-failure output clearing: releasing after an early failure must never touch garbage. */
    {
        lj_doc_t bad_doc;
        memset(&bad_doc, 0xAA, sizeof(bad_doc));
        CHECK(lj_parse_ex(NULL, 0, s_json_ws, sizeof(s_json_ws), LINK_SCHEMA_MAX_JSON_VALUES, true, &bad_doc) == LJ_ERR_INVALID);
        lj_doc_release(&bad_doc);
        CHECK(bad_doc.root == LINK_JSON_NONE);

        link_seal_opened_req_t bad_req;
        memset(&bad_req, 0xAA, sizeof(bad_req));
        CHECK(link_seal_open_request(long_dev, strlen(long_dev), kid0, root0, "show", 4,
                                     "bad!", 4, &s_scratch, &bad_req) == LINK_SEAL_ERR_BAD_SEAL);
        link_seal_opened_req_release(&bad_req);
        CHECK(bad_req.doc.root == LINK_JSON_NONE);
    }

    /* Worst-case board parse workspace: schema-valid rhythm.play hitting BOTH 33,792B plaintext
     * and exact 4,096 JSON values fits at every start alignment 0..15 in link_seal_json_ws_bytes()
     * (well under 128 KiB), and 4,097 values fails with LINK_SEAL_ERR_TOO_LARGE before allocating past it. */
    {
        size_t worst_ws = link_seal_json_ws_bytes();
        CHECK(worst_ws < 128u * 1024u);
        CHECK(worst_ws <= sizeof(s_json_ws));

        /* Build {"args":{"bpm":120,"pick":0,"regions":[{"p":[0,0,...],"s":"aaa..."}],"rhythms":[{}]},"rid":"<22>"}
         * Fixed nodes: root(1), rid(1), args(1), bpm(1), pick(1), regions(1), regions[0](1), p(1), s(1), rhythms(1), rhythms[0](1) = 11.
         * Add K = 4096 - 11 = 4085 zeros in p -> total 4096 nodes, and pad s to exact 33,792 bytes! */
        uint8_t ka2d_w[32], kd2a_w[32], kmsg_w[32], hdr_w[LINK_SEAL_HEADER_BYTES];
        CHECK(link_seal_derive_session_keys(root0, sc1, ka2d_w, kd2a_w) == LINK_SEAL_OK);
        CHECK(link_seal_derive_msg_key(ka2d_w, n_fixed, kmsg_w) == LINK_SEAL_OK);
        link_seal_build_header(LINK_SEAL_KIND_REQUEST, kid0, sc1, n_fixed, hdr_w);
        uint8_t zero_bind[16] = {0}, zero_iv[12] = {0};
        size_t ad_w_len = 0;
        CHECK(link_seal_build_ad(LINK_SEAL_DIR_A2D, (const uint8_t *)long_dev, strlen(long_dev),
                                 (const uint8_t *)"rhythm.play", 11, zero_bind, hdr_w,
                                 s_scratch.ad_buf, sizeof(s_scratch.ad_buf), &ad_w_len));

        for (int extra = 0; extra <= 1; extra++) {
            uint32_t k_zeros = (LINK_SCHEMA_MAX_JSON_VALUES - 11u) + (uint32_t)extra;
            const char *pre = "{\"args\":{\"bpm\":120,\"pick\":0,\"regions\":[{\"p\":[";
            const char *mid = "],\"s\":\"";
            const char *suf = "\"}],\"rhythms\":[{}]},\"rid\":\"AAAAAAAAAAAAAAAAAAAAAA\"}";
            size_t p_len = (size_t)k_zeros * 2u - 1u;
            size_t fixed_len = strlen(pre) + p_len + strlen(mid) + strlen(suf);
            CHECK(fixed_len <= LINK_SEAL_MAX_PLAINTEXT);
            size_t s_pad = LINK_SEAL_MAX_PLAINTEXT - fixed_len;

            size_t pos = 0;
            memcpy(big_json + pos, pre, strlen(pre)); pos += strlen(pre);
            for (uint32_t i = 0; i < k_zeros; i++) {
                if (i > 0) big_json[pos++] = ',';
                big_json[pos++] = '0';
            }
            memcpy(big_json + pos, mid, strlen(mid)); pos += strlen(mid);
            memset(big_json + pos, 'a', s_pad); pos += s_pad;
            memcpy(big_json + pos, suf, strlen(suf)); pos += strlen(suf);
            CHECK(pos == LINK_SEAL_MAX_PLAINTEXT);

            static uint8_t ct_buf[LINK_SEAL_MAX_BLOB];
            memcpy(ct_buf, hdr_w, LINK_SEAL_HEADER_BYTES);
            CHECK(link_aes_gcm_encrypt(kmsg_w, zero_iv, s_scratch.ad_buf, ad_w_len,
                                       big_json, LINK_SEAL_MAX_PLAINTEXT,
                                       ct_buf + LINK_SEAL_HEADER_BYTES,
                                       ct_buf + LINK_SEAL_HEADER_BYTES + LINK_SEAL_MAX_PLAINTEXT) == LINK_SEAL_OK);
            size_t wblob_len = 0;
            CHECK(link_b64url_encode(ct_buf, LINK_SEAL_MAX_BLOB, big_blob, sizeof(big_blob), &wblob_len));

            static uint8_t exact_ws[112 * 1024 + 16];
            for (size_t off = 0; off < 16; off++) {
                s_scratch.json_ws = exact_ws + off;
                s_scratch.json_ws_cap = worst_ws;
                link_seal_opened_req_t opened;
                link_seal_err_t rc = link_seal_open_request_kdir(
                    long_dev, strlen(long_dev), kid0, ka2d_w, sc1,
                    "rhythm.play", 11, big_blob, wblob_len, &s_scratch, &opened);
                if (extra == 0) {
                    CHECK(rc == LINK_SEAL_OK);
                    CHECK(opened.doc.val_count == LINK_SCHEMA_MAX_JSON_VALUES);
                    CHECK(link_seal_validate_cmd("rhythm.play", 11, &opened.doc, opened.args_idx,
                                                 NULL, LINK_JSON_NONE) == LINK_SEAL_OK);
                    link_seal_opened_req_release(&opened);
                } else {
                    CHECK(rc == LINK_SEAL_ERR_TOO_LARGE);
                    CHECK(opened.doc.val_count == 0);
                    link_seal_opened_req_release(&opened);
                }
            }
        }
        s_scratch.json_ws = s_json_ws;
        s_scratch.json_ws_cap = sizeof(s_json_ws);
    }

    /* Shared sc.get query size limit (LINK_SCHEMA_MAX_SC_MSG_BYTES = 512) and strict JSON
     * error-precedence checks (duplicate key deferred to object close, cap before depth/number). */
    {
        static uint8_t sc_buf[70000];
        const char *qpre = "{\"kid\":\"0123456789abcdef\",";
        const char *qsuf = "\"q\":\"AAAAAAAAAAAAAAAAAAAAAA\"}";
        const size_t sc_sizes[] = {
            LINK_SCHEMA_MAX_SC_MSG_BYTES,
            LINK_SCHEMA_MAX_SC_MSG_BYTES + 1u,
            LINK_SEAL_MAX_PLAINTEXT + 1u,
            70000u,
        };
        for (size_t si = 0; si < sizeof(sc_sizes) / sizeof(sc_sizes[0]); si++) {
            size_t sz = sc_sizes[si];
            size_t plen = strlen(qpre), slen = strlen(qsuf);
            memcpy(sc_buf, qpre, plen);
            memset(sc_buf + plen, ' ', sz - plen - slen);
            memcpy(sc_buf + sz - slen, qsuf, slen);
            lj_doc_t sdoc;
            const uint8_t *kp = NULL, *qp = NULL;
            size_t kl = 0, ql = 0;
            link_seal_err_t rc = link_seal_decode_sc_query(
                sc_buf, sz, s_json_ws, link_seal_json_ws_bytes(),
                &sdoc, &kp, &kl, &qp, &ql);
            if (sz <= LINK_SCHEMA_MAX_SC_MSG_BYTES) {
                CHECK(rc == LINK_SEAL_OK);
                CHECK(kl == 16 && ql == 22);
                lj_doc_release(&sdoc);
            } else {
                CHECK(rc == LINK_SEAL_ERR_TOO_LARGE);
                CHECK(sdoc.root == LINK_JSON_NONE);
            }
        }

        /* Duplicate key before 4093 zeros (4096 total -> bad_seal), 4094/4095 zeros (-> too_large),
         * and inner duplicate closing before outer 4095-zero array (-> bad_seal). */
        static uint8_t prec_buf[16384];
        const struct { const char *pre; uint32_t zeros; const char *suf; lj_err_t want; } pcases[] = {
            { "{\"a\":0,\"a\":[", 4093u, "]}", LJ_ERR_INVALID },
            { "{\"a\":0,\"a\":[", 4094u, "]}", LJ_ERR_TOO_LARGE },
            { "{\"a\":0,\"a\":[", 4095u, "]}", LJ_ERR_TOO_LARGE },
            { "{\"o\":{\"a\":0,\"a\":1},\"p\":[", 4095u, "]}", LJ_ERR_INVALID },
        };
        for (size_t pi = 0; pi < sizeof(pcases) / sizeof(pcases[0]); pi++) {
            size_t pos = 0;
            size_t lpre = strlen(pcases[pi].pre), lsuf = strlen(pcases[pi].suf);
            memcpy(prec_buf + pos, pcases[pi].pre, lpre); pos += lpre;
            for (uint32_t k = 0; k < pcases[pi].zeros; k++) {
                if (k > 0) prec_buf[pos++] = ',';
                prec_buf[pos++] = '0';
            }
            memcpy(prec_buf + pos, pcases[pi].suf, lsuf); pos += lsuf;
            lj_doc_t pdoc;
            CHECK(lj_parse_ex(prec_buf, pos, s_json_ws, sizeof(s_json_ws),
                              LINK_SCHEMA_MAX_JSON_VALUES, true, &pdoc) == pcases[pi].want);
            lj_doc_release(&pdoc);
        }
    }

    /* Allowlist & unsealed allowlist sanity (including Blocker 4 embedded NULs). */
    CHECK(link_seal_is_private_allowed("show", 4));
    CHECK(link_seal_is_private_allowed("pkg.install", 11));
    CHECK(!link_seal_is_private_allowed("show\0extra", 10));
    CHECK(!link_seal_is_private_allowed("say", 3));
    CHECK(!link_seal_is_private_allowed("atlas.load", 10));
    CHECK(!link_seal_is_private_allowed("state", 5));
    CHECK(link_seal_is_unsealed_allowed("status", 6));
    CHECK(link_seal_is_unsealed_allowed("sc.get", 6));
    CHECK(!link_seal_is_unsealed_allowed("status\0x", 8));
    CHECK(!link_seal_is_unsealed_allowed("show", 4));
    CHECK(!link_seal_is_mutation("status", 6));
    CHECK(link_seal_is_mutation("status\0x", 8));
    CHECK(!link_seal_is_mutation("imu", 3));
    CHECK(link_seal_is_mutation("show", 4));

    lj_doc_t show_doc;
    const char *show_args = "{\"text\":\"hi\"}";
    CHECK(lj_parse_object((const uint8_t *)show_args, strlen(show_args), s_json_ws, sizeof(s_json_ws), &show_doc));
    CHECK(link_seal_validate_cmd("show", 4, &show_doc, show_doc.root, NULL, LINK_JSON_NONE) == LINK_SEAL_OK);
    CHECK(link_seal_validate_cmd("show\0extra", 10, &show_doc, show_doc.root, NULL, LINK_JSON_NONE) == LINK_SEAL_ERR_PRIVATE_MODE);
    lj_doc_release(&show_doc);

    /* Double formatter tricky values (subnormal, powers of 2, near-integers, boundaries). */
    const struct { double v; const char *want; } dcases[] = {
        { 0.0, "0" },
        { -0.0, "0" },
        { 5e-324, "5e-324" },
        { -5e-324, "-5e-324" },
        { 2.2250738585072014e-308, "2.2250738585072014e-308" },
        { 2.225073858507201e-308, "2.225073858507201e-308" },
        { 0.5, "0.5" },
        { 0.1, "0.1" },
        { 0.2, "0.2" },
        { 0.3, "0.3" },
        { 0.000001, "0.000001" },
        { 1e-7, "1e-7" },
        { 1.25e-7, "1.25e-7" },
        { 123456.789, "123456.789" },
        { 9007199254740991.0, "9007199254740991" },
        { -9007199254740991.0, "-9007199254740991" },
        { 0.9999999999999999, "0.9999999999999999" },
    };
    for (size_t i = 0; i < sizeof(dcases) / sizeof(dcases[0]); i++) {
        char dbuf[40];
        size_t dlen = 0;
        CHECK(lj_format_double(dcases[i].v, dbuf, sizeof(dbuf), &dlen));
        dbuf[dlen] = '\0';
        CHECK_STR(dbuf, dcases[i].want);
    }
}

/* ---- Deterministic fixed-seed fuzz pass over all C parsers and openers ---- */

static uint64_t s_fseed = UINT64_C(0x5ea1f0222026cafe);

static uint64_t fnext(void)
{
    uint64_t x = s_fseed;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    s_fseed = x;
    return x * UINT64_C(2685821657736338717);
}

static size_t fuzz_bytes(uint8_t *buf, size_t max_len)
{
    static const char toks[] = "{}[]\":,-0123456789.eE+truefalsn\\u0000\x00\xFF\xEF\xBB\xBF ";
    size_t len = (size_t)(fnext() % (max_len + 1u));
    bool structured = (fnext() & 1u) != 0;
    for (size_t i = 0; i < len; i++) {
        buf[i] = structured ? (uint8_t)toks[fnext() % (sizeof(toks) - 1u)] : (uint8_t)(fnext() & 0xFFu);
    }
    return len;
}

static size_t fuzz_b64(char *buf, size_t max_len)
{
    static const char b64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_+/=!\x00";
    size_t len = (size_t)(fnext() % (max_len + 1u));
    for (size_t i = 0; i < len; i++) buf[i] = b64[fnext() % (sizeof(b64) - 1u)];
    return len;
}

static int test_deterministic_fuzz(const char *fixture_dir)
{
    char fx_path[512], vec_path[512];
    snprintf(fx_path, sizeof(fx_path), "%s/noise-nnpsk0.json", fixture_dir);
    snprintf(vec_path, sizeof(vec_path), "%s/vectors.json", fixture_dir);
    cJSON *fx = load_json_or_die(fx_path);
    cJSON *vec = load_json_or_die(vec_path);

    const char *device_id = jstr(fx, "device_id");
    size_t dev_len = strlen(device_id);
    const char *invite = jstr(fx, "invite");
    size_t inv_len = strlen(invite);
    uint8_t sc[16], e_resp_priv[32], kid[8], root[32], ka2d[32], kd2a[32], m1_raw[256];
    CHECK(hex_must(jstr(fx, "sc"), sc, 16) == 16);
    CHECK(hex_must(jstr(fx, "e_resp_priv"), e_resp_priv, 32) == 32);
    CHECK(hex_must(jstr(vec, "kid"), kid, 8) == 8);
    CHECK(hex_must(jstr(vec, "root"), root, 32) == 32);
    size_t m1_raw_len = hex_must(jstr(fx, "m1"), m1_raw, sizeof(m1_raw));
    CHECK(link_seal_derive_session_keys(root, sc, ka2d, kd2a) == LINK_SEAL_OK);

    char valid_m1_b64[256];
    size_t valid_m1_len = 0;
    CHECK(link_b64url_encode(m1_raw, m1_raw_len, valid_m1_b64, sizeof(valid_m1_b64), &valid_m1_len));

    link_rand_set_wifi_started(true);
    int iters = 0;

    /* 1. Canonical JSON fuzz (600 iters, varied alignments 0..15 and workspace caps). */
    for (int i = 0; i < 600; i++, iters++) {
        uint8_t raw[300], out[512], ws_buf[8192 + 16];
        size_t rlen = fuzz_bytes(raw, sizeof(raw));
        size_t off = (size_t)(fnext() % 16u);
        size_t cap = (i % 5 == 0) ? (size_t)(fnext() % 256u) : 8192u;
        size_t olen = 0;
        (void)lj_canonicalize(raw, rlen, (i & 1) != 0, ws_buf + off, cap, out, sizeof(out), &olen);
    }

    /* 2. m1 responder fuzz (400 iters, random/mutated/oversized base64url + canary check). */
    for (int i = 0; i < 400; i++, iters++) {
        char f_m1[512], m2_out[256];
        size_t flen, m2l = 0;
        if (i % 4 == 0) {
            flen = valid_m1_len;
            memcpy(f_m1, valid_m1_b64, flen);
            f_m1[fnext() % flen] ^= (char)(1u + (fnext() % 63u));
        } else {
            flen = fuzz_b64(f_m1, sizeof(f_m1));
        }
        memset(s_scratch.ad_buf, 0xCC, sizeof(s_scratch.ad_buf));
        link_noise_resp_t resp;
        (void)link_noise_resp_accept(&resp, invite, inv_len, device_id, dev_len,
                                     f_m1, flen, sc, &s_scratch, m2_out, sizeof(m2_out), &m2l);
        link_noise_resp_abort(&resp);
    }

    /* 3. confirm fuzz (400 iters against a live OFFERED responder). */
    {
        link_noise_resp_t resp;
        char m2_out[256];
        size_t m2l = 0;
        CHECK(link_noise_resp_accept_det(&resp, invite, inv_len, device_id, dev_len,
                                         valid_m1_b64, valid_m1_len, sc, e_resp_priv,
                                         &s_scratch, m2_out, sizeof(m2_out), &m2l) == LINK_SEAL_OK);
        for (int i = 0; i < 400; i++, iters++) {
            char conf[128];
            size_t clen = fuzz_b64(conf, sizeof(conf));
            CHECK(link_noise_resp_verify_confirm(&resp, conf, clen) == LINK_SEAL_ERR_BAD_SEAL);
            CHECK(resp.stage == LINK_RESP_OFFERED);
        }
        link_noise_resp_abort(&resp);
    }

    /* 4. sc.get decode + answer fuzz (400 iters). */
    for (int i = 0; i < 400; i++, iters++) {
        uint8_t raw[256];
        size_t rlen = fuzz_bytes(raw, sizeof(raw));
        lj_doc_t doc;
        const uint8_t *kp = NULL, *qp = NULL;
        size_t kl = 0, ql = 0;
        char sc_b64[23], t_b64[23];
        if (link_seal_decode_sc_query(raw, rlen, s_json_ws, sizeof(s_json_ws),
                                      &doc, &kp, &kl, &qp, &ql) == LINK_SEAL_OK) {
            (void)link_seal_sc_answer(device_id, dev_len, kid, root, (const char *)qp, ql,
                                      sc, sc_b64, t_b64);
            lj_doc_release(&doc);
        }
        char q_fuzz[48];
        size_t qfl = fuzz_b64(q_fuzz, sizeof(q_fuzz));
        (void)link_seal_sc_answer(device_id, dev_len, kid, root, q_fuzz, qfl, sc, sc_b64, t_b64);
    }

    /* 5. Sealed request open + peek + validate_cmd + reply fuzz (400 iters). */
    for (int i = 0; i < 400; i++, iters++) {
        char blob[512];
        size_t blen = fuzz_b64(blob, sizeof(blob));
        uint8_t kind = 0, pkid[8], psc[16];
        (void)link_seal_peek_header(blob, blen, &kind, pkid, psc);

        char fname[24];
        size_t fnlen = fuzz_bytes((uint8_t *)fname, sizeof(fname));
        link_seal_opened_req_t opened;
        if (link_seal_open_request_kdir(device_id, dev_len, kid, ka2d, sc, fname, fnlen,
                                        blob, blen, &s_scratch, &opened) == LINK_SEAL_OK) {
            (void)link_seal_validate_cmd(fname, fnlen, &opened.doc, opened.args_idx, NULL, LINK_JSON_NONE);
            link_seal_opened_req_release(&opened);
        }

        uint8_t raw_rep[256];
        size_t rlen = fuzz_bytes(raw_rep, sizeof(raw_rep));
        char out_b[256];
        size_t out_l = 0;
        uint8_t rid_z[16] = {1};
        (void)link_seal_reply_kdir(device_id, dev_len, kid, kd2a, sc, LINK_SEAL_KIND_RESULT,
                                   "show", 4, rid_z, raw_rep, rlen, &s_scratch,
                                   out_b, (size_t)(fnext() % sizeof(out_b)), &out_l);
    }

    link_rand_reset();
    cJSON_Delete(fx);
    cJSON_Delete(vec);
    return iters;
}

int main(int argc, char **argv)
{
    if (argc < 2) {
        fprintf(stderr, "usage: %s <tools/e2e-fixture dir>\n", argv[0]);
        return 2;
    }
    init_scratch();
    test_entropy_rule();
    test_noise_fixture_and_vectors(argv[1]);
    test_blockers_and_limits();
    int fuzz_iters = test_deterministic_fuzz(argv[1]);
    printf("LINK SEAL HOST PASS: %d checks, %d fuzz iterations (Noise NNpsk0, vectors.json, entropy rule, atomic sessions, replay window, size/alignment/NUL/decimal regressions, deterministic fuzz)\n",
           g_checks, fuzz_iters);
    return 0;
}
