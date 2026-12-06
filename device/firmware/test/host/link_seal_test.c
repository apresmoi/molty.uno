/* SPDX-License-Identifier: MIT
 * link_seal_test.c - Host test suite for the board-side E2E C seal module.
 * Replays tools/e2e-fixture/noise-nnpsk0.json and vectors.json byte for byte
 * in the responder role, with negative controls, entropy rule, session/replay/seq,
 * allowlist, and size boundary checks. */
#include <assert.h>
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

static uint8_t s_json_ws[256 * 1024];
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

static void test_entropy_rule(void)
{
    uint8_t buf[32];
    link_rand_reset();
    CHECK(!link_rand_ready());
    CHECK(!link_rand_fill(buf, sizeof(buf)));

    /* session_init and seal_reply must refuse when no entropy source is active. */
    link_seal_session_t sess;
    CHECK(link_seal_session_init(&sess, NULL) == LINK_SEAL_ERR_NO_ENTROPY);

    uint8_t kid[8] = {1}, root[32] = {2}, sc[16] = {3}, rid[16] = {4};
    char blob_out[256];
    size_t blob_len = 0;
    CHECK(link_seal_reply("molty-test", kid, root, sc, LINK_SEAL_KIND_RESULT, "status",
                          rid, (const uint8_t *)"{\"ok\":true}", 11, NULL,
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
    const char *invite = jstr(fx, "invite");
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
    CHECK(link_invite_parse(invite, strlen(invite), parsed_psk) == LINK_SEAL_OK);
    CHECK_MEM(parsed_psk, psk, 32);
    CHECK(link_invite_format(psk, fmt_inv) == LINK_SEAL_OK);
    CHECK_STR(fmt_inv, invite);
    CHECK(link_invite_derive_id(psk, derived_inv_id) == LINK_SEAL_OK);
    CHECK_MEM(derived_inv_id, invite_id, 8);
    size_t bp_len = 0;
    CHECK(link_noise_build_prologue(device_id, strlen(device_id), invite_id,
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

    /* Responder Noise NNpsk0 replay via host link_rand hook! */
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

    /* Verify c1, c1_n1, c2 under k1 and k2 (pins k1, k2 and Split order!). */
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
        CHECK(link_noise_resp_accept(&resp, invite, strlen(invite), device_id, strlen(device_id),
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

        /* Receipt before confirm must fail. */
        char rcpt[LINK_NOISE_RECEIPT_B64_LEN + 1];
        CHECK(link_noise_resp_receipt(&resp, true, rcpt) == LINK_SEAL_ERR_BAD_SEAL);

        /* Valid confirm transitions to CONFIRMED and zeroizes k_conf. */
        CHECK(link_noise_resp_verify_confirm(&resp, v_confirm, strlen(v_confirm)) == LINK_SEAL_OK);
        CHECK(resp.stage == LINK_RESP_CONFIRMED);
        CHECK(link_is_all_zero(resp.k_conf, 32));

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

    /* sc.get vector */
    const cJSON *sc_get = cJSON_GetObjectItemCaseSensitive(vec, "sc_get");
    char sc_ans_b64[23], t_ans_b64[23];
    CHECK(link_seal_sc_answer(device_id, v_kid, v_root, jstr(sc_get, "q"), sc,
                              sc_ans_b64, t_ans_b64) == LINK_SEAL_OK);
    CHECK_STR(sc_ans_b64, jstr(sc_get, "sc"));
    CHECK_STR(t_ans_b64, jstr(sc_get, "t"));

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
        uint8_t n_req[16], kmsg_exp[32], kmsg_got[32], rid_exp[16];
        CHECK(hex_must(jstr(req, "n_hex"), n_req, 16) == 16);
        CHECK(hex_must(jstr(req, "k_msg"), kmsg_exp, 32) == 32);
        CHECK(hex_must(jstr(req, "rid_hex"), rid_exp, 16) == 16);
        CHECK(link_seal_derive_msg_key(ka2d_got, n_req, kmsg_got) == LINK_SEAL_OK);
        CHECK_MEM(kmsg_got, kmsg_exp, 32);

        /* Open with root AND with hot-path k_a2d */
        link_seal_opened_req_t opened;
        CHECK(link_seal_open_request(device_id, v_kid, v_root, jstr(req, "name"),
                                     blob_s, strlen(blob_s), &s_scratch, &opened) == LINK_SEAL_OK);
        CHECK_MEM(opened.rid, rid_exp, 16);
        CHECK_STR(opened.rid_b64, jstr(req, "rid"));
        CHECK_STR(opened.sc_b64, jstr(vsess, "sc"));
        CHECK(link_seal_validate_cmd("show", &opened.doc, opened.args_idx, NULL, LINK_JSON_NONE) == LINK_SEAL_OK);
        uint8_t canon_args[128];
        size_t canon_args_len = 0;
        CHECK(lj_write_canonical(&opened.doc, opened.args_idx, canon_args, sizeof(canon_args), &canon_args_len));
        CHECK(canon_args_len == 26 && memcmp(canon_args, "{\"text\":\"hello\",\"wpm\":250}", 26) == 0);

        CHECK(link_seal_open_request_kdir(device_id, v_kid, ka2d_got, sc, jstr(req, "name"),
                                          blob_s, strlen(blob_s), &s_scratch, &opened) == LINK_SEAL_OK);
        CHECK_MEM(opened.rid, rid_exp, 16);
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
        uint8_t rid_b[16], n_b[16], kmsg_exp[32], kmsg_got[32];
        CHECK(hex_must(jstr(rv, "rid_hex"), rid_b, 16) == 16);
        CHECK(hex_must(jstr(rv, "n_hex"), n_b, 16) == 16);
        CHECK(hex_must(jstr(rv, "k_msg"), kmsg_exp, 32) == 32);
        CHECK(link_seal_derive_msg_key(kd2a_got, n_b, kmsg_got) == LINK_SEAL_OK);
        CHECK_MEM(kmsg_got, kmsg_exp, 32);

        uint8_t kind_byte = link_seal_reply_kind_from_name(reply_kinds[i]);
        char blob_got[512];
        size_t blob_len = 0;
        CHECK(link_seal_reply(device_id, v_kid, v_root, sc, kind_byte, jstr(rv, "name"),
                              rid_b, (const uint8_t *)reply_jsons[i], strlen(reply_jsons[i]),
                              n_b, &s_scratch, blob_got, sizeof(blob_got), &blob_len) == LINK_SEAL_OK);
        CHECK_STR(blob_got, jstr(rv, "blob"));

        /* Also verify hot-path k_d2a produces the exact same blob. */
        char blob_got2[512];
        size_t blob_len2 = 0;
        CHECK(link_seal_reply_kdir(device_id, v_kid, kd2a_got, sc, kind_byte, jstr(rv, "name"),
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

    cJSON_Delete(fx);
    cJSON_Delete(vec);
}

static void test_session_replay_seq_and_limits(void)
{
    uint8_t sc1[16], sc2[16], sc3[16], root0[32], root1[32], kid0[8];
    memset(sc1, 0x11, 16);
    memset(sc2, 0x22, 16);
    memset(sc3, 0x33, 16);
    memset(root0, 0x44, 32);
    memset(root1, 0x55, 32);
    memset(kid0, 0x66, 8);

    /* Session lifecycle: init, bind, roll, prev lookup, eviction, seq reset, drop. */
    link_seal_session_t sess;
    CHECK(link_seal_session_init(&sess, sc1) == LINK_SEAL_OK);
    CHECK(!sess.has_prev);
    CHECK(link_seal_session_bind_slot(&sess, 0, root0) == LINK_SEAL_OK);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc1) != NULL);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc2) == NULL);
    CHECK(link_seal_session_k_d2a(&sess, 0) != NULL);

    int64_t s = 0;
    CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_OK && s == 1);
    CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_OK && s == 2);

    uint8_t roots[2][32];
    memcpy(roots[0], root0, 32);
    memcpy(roots[1], root1, 32);
    bool active[2] = { true, true };
    CHECK(link_seal_session_roll(&sess, sc2, roots, active, 2) == LINK_SEAL_OK);
    CHECK(sess.has_prev);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc2) != NULL);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc1) != NULL); /* prev still accepted */
    CHECK(link_seal_session_k_a2d(&sess, 1, sc2) != NULL);
    CHECK(link_seal_session_next_seq(&sess, 0, &s) == LINK_SEAL_OK && s == 1); /* reset on roll */

    /* Rollback to prev sc1 must fail. */
    CHECK(link_seal_session_roll(&sess, sc1, roots, active, 2) == LINK_SEAL_ERR_BAD_SEAL);
    /* Roll to sc3 evicts sc1. */
    CHECK(link_seal_session_roll(&sess, sc3, roots, active, 2) == LINK_SEAL_OK);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc1) == NULL);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc2) != NULL);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc3) != NULL);

    link_seal_session_drop_slot(&sess, 0);
    CHECK(link_seal_session_k_a2d(&sess, 0, sc3) == NULL);
    CHECK(link_seal_session_k_d2a(&sess, 0) == NULL);
    CHECK(link_is_all_zero(sess.cur.k_a2d[0], 32));
    CHECK(link_is_all_zero(sess.prev.k_a2d[0], 32));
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
    /* {"x":"aaa..."} has 8 bytes wrapper; 33792 - 8 = 33784 'a's -> exact 33792 bytes! */
    memcpy(big_json, "{\"x\":\"", 6);
    memset(big_json + 6, 'a', LINK_SEAL_MAX_PLAINTEXT - 8);
    memcpy(big_json + LINK_SEAL_MAX_PLAINTEXT - 2, "\"}", 2);
    CHECK(link_seal_reply("molty-0123456789abcdef0123456789abcdef", kid0, root0, sc1,
                          LINK_SEAL_KIND_RESULT, "show", rid, big_json, LINK_SEAL_MAX_PLAINTEXT,
                          n_fixed, &s_scratch, big_blob, sizeof(big_blob), &blen) == LINK_SEAL_OK);
    CHECK(blen == LINK_SEAL_MAX_BLOB_B64);

    /* One byte larger -> too_large before encryption. */
    memcpy(big_json, "{\"x\":\"", 6);
    memset(big_json + 6, 'a', LINK_SEAL_MAX_PLAINTEXT - 7);
    memcpy(big_json + LINK_SEAL_MAX_PLAINTEXT - 1, "\"}", 2);
    CHECK(link_seal_reply("molty-0123456789abcdef0123456789abcdef", kid0, root0, sc1,
                          LINK_SEAL_KIND_RESULT, "show", rid, big_json, LINK_SEAL_MAX_PLAINTEXT + 1,
                          n_fixed, &s_scratch, big_blob, sizeof(big_blob), &blen) == LINK_SEAL_ERR_TOO_LARGE);

    /* Allowlist & unsealed allowlist sanity. */
    CHECK(link_seal_is_private_allowed("show"));
    CHECK(link_seal_is_private_allowed("pkg.install"));
    CHECK(!link_seal_is_private_allowed("say"));
    CHECK(!link_seal_is_private_allowed("atlas.load"));
    CHECK(!link_seal_is_private_allowed("state"));
    CHECK(link_seal_is_unsealed_allowed("status"));
    CHECK(link_seal_is_unsealed_allowed("sc.get"));
    CHECK(!link_seal_is_unsealed_allowed("show"));
    CHECK(!link_seal_is_mutation("status"));
    CHECK(!link_seal_is_mutation("imu"));
    CHECK(link_seal_is_mutation("show"));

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

int main(int argc, char **argv)
{
    if (argc < 2) {
        fprintf(stderr, "usage: %s <tools/e2e-fixture dir>\n", argv[0]);
        return 2;
    }
    init_scratch();
    test_entropy_rule();
    test_noise_fixture_and_vectors(argv[1]);
    test_session_replay_seq_and_limits();
    printf("LINK SEAL HOST PASS: %d checks (Noise NNpsk0 responder fixture + negative controls, vectors.json, entropy rule, sessions, replay window, seq, size bounds, allowlist, canonical JSON)\n", g_checks);
    return 0;
}
