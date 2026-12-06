/* SPDX-License-Identifier: MIT
 * link_seal_diff.c - NDJSON stdin/stdout differential harness for the C board seal module.
 * Driven by tools/e2e-fixture/diff-test.mjs to compare Node, Go, and C across every
 * shared function, mutated wire input, and live cross-language protocol run. */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "link_cjson.h"
#include "link_noise.h"
#include "link_rand.h"
#include "link_schema.h"
#include "link_seal.h"

/* Reusable workspaces (zero hot-path heap churn; 128 KiB covers max 33,792B/4,096-node requests and 64 KiB diff-edge). */
static uint8_t s_json_ws1[128 * 1024];
static uint8_t s_json_ws2[128 * 1024];
static link_seal_scratch_t s_scratch;
static uint8_t s_bin1[128 * 1024];
static uint8_t s_bin2[64 * 1024];
static uint8_t s_bin3[1024];
static uint8_t s_bin4[1024];
static uint8_t s_str1[64 * 1024];
static uint8_t s_str2[64 * 1024];
static uint8_t s_str3[64 * 1024];
static char s_out_buf[256 * 1024 + 16];
static char s_line_buf[512 * 1024];

/* Fixture constants loaded at startup from tools/e2e-fixture/. */
static char s_fx_device_id[256];
static char s_fx_invite[64];
static uint8_t s_fx_sc[16];
static uint8_t s_fx_e_resp_priv[32];
static char s_fx_m1_b64[256];
static char s_vec_kid_hex[17];
static uint8_t s_vec_kid[8];
static uint8_t s_vec_root[32];
static char s_vec_confirm[128];

/* Stateful handles for replay_window and live responder pairing. */
#define MAX_HANDLES 32
typedef struct {
    char name[32];
    bool used;
    link_replay_window_t win;
} rw_slot_t;
typedef struct {
    char name[32];
    bool used;
    link_noise_resp_t resp;
} resp_slot_t;

static rw_slot_t s_rws[MAX_HANDLES];
static resp_slot_t s_resps[MAX_HANDLES];

static rw_slot_t *find_rw(const char *h, bool create)
{
    size_t hlen = strlen(h);
    if (hlen == 0 || hlen >= sizeof(s_rws[0].name)) return NULL;
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (s_rws[i].used && strcmp(s_rws[i].name, h) == 0) return &s_rws[i];
    }
    if (!create) return NULL;
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (!s_rws[i].used) {
            s_rws[i].used = true;
            memcpy(s_rws[i].name, h, hlen + 1u);
            return &s_rws[i];
        }
    }
    return NULL;
}

static resp_slot_t *find_resp(const char *h, bool create)
{
    size_t hlen = strlen(h);
    if (hlen == 0 || hlen >= sizeof(s_resps[0].name)) return NULL;
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (s_resps[i].used && strcmp(s_resps[i].name, h) == 0) return &s_resps[i];
    }
    if (!create) return NULL;
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (!s_resps[i].used) {
            s_resps[i].used = true;
            memcpy(s_resps[i].name, h, hlen + 1u);
            return &s_resps[i];
        }
    }
    return NULL;
}

static const char *jstr_opt(const cJSON *obj, const char *key)
{
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    return (cJSON_IsString(it) && it->valuestring) ? it->valuestring : "";
}

static bool jhas(const cJSON *obj, const char *key)
{
    return cJSON_GetObjectItemCaseSensitive(obj, key) != NULL;
}

static bool jbool_opt(const cJSON *obj, const char *key)
{
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    return cJSON_IsBool(it) && cJSON_IsTrue(it);
}

static bool ju8_strict(const cJSON *obj, const char *key, uint8_t *out)
{
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    if (!cJSON_IsNumber(it)) return false;
    double d = it->valuedouble;
    if (isnan(d) || isinf(d) || trunc(d) != d || d < 0.0 || d > 255.0) return false;
    *out = (uint8_t)d;
    return true;
}

static bool hex_decode_strict(const char *hex, uint8_t *out, size_t cap, size_t *out_len)
{
    *out_len = 0;
    if (!hex) return false;
    size_t n = strlen(hex);
    if ((n & 1u) != 0 || n / 2u > cap) return false;
    for (size_t i = 0; i < n / 2u; i++) {
        unsigned v = 0;
        for (int k = 0; k < 2; k++) {
            char c = hex[i * 2u + (size_t)k];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= (unsigned)(c - '0');
            else if (c >= 'a' && c <= 'f') v |= (unsigned)(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= (unsigned)(c - 'A' + 10);
            else return false;
        }
        out[i] = (uint8_t)v;
    }
    *out_len = n / 2u;
    return true;
}

/* Decode wire string carrying embedded NULs via <key>_hex when present. */
static bool jbytes_opt(const cJSON *obj, const char *key, const char *hex_key,
                       uint8_t *tmp, size_t tmp_cap,
                       const char **out_ptr, size_t *out_len)
{
    if (hex_key && jhas(obj, hex_key)) {
        size_t n = 0;
        if (!hex_decode_strict(jstr_opt(obj, hex_key), tmp, tmp_cap, &n)) return false;
        *out_ptr = (const char *)tmp;
        *out_len = n;
        return true;
    }
    const char *s = jstr_opt(obj, key);
    *out_ptr = s;
    *out_len = strlen(s);
    return true;
}

static bool extract_link(const cJSON *tc, const char **dev_out, size_t *dev_len_out,
                         uint8_t kid_out[8], uint8_t root_out[32])
{
    if (!jbool_opt(tc, "has_link")) {
        *dev_out = s_fx_device_id;
        *dev_len_out = strlen(s_fx_device_id);
        memcpy(kid_out, s_vec_kid, 8);
        memcpy(root_out, s_vec_root, 32);
        return true;
    }
    const char *dev = NULL;
    size_t dev_len = 0;
    if (!jbytes_opt(tc, "link_dev", "link_dev_hex", s_str3, sizeof(s_str3), &dev, &dev_len)) {
        return false;
    }
    const char *kid_s = jstr_opt(tc, "link_kid");
    const char *root_s = jstr_opt(tc, "link_root");
    if (!link_validate_ascii(dev, dev_len)) return false;
    size_t kl = 0;
    if (strlen(kid_s) != 16 || !link_hex_decode_lower(kid_s, 16, kid_out, 8, &kl) || kl != 8) {
        return false;
    }
    size_t rl = 0;
    if (!link_b64url_decode(root_s, strlen(root_s), root_out, 32, &rl) || rl != 32) return false;
    *dev_out = dev;
    *dev_len_out = dev_len;
    return true;
}

static void make_offered_resp(link_noise_resp_t *rs)
{
    char m2[256];
    size_t m2l = 0;
    link_seal_err_t e = link_noise_resp_accept_det(rs, s_fx_invite, strlen(s_fx_invite),
                                                   s_fx_device_id, strlen(s_fx_device_id),
                                                   s_fx_m1_b64, strlen(s_fx_m1_b64),
                                                   s_fx_sc, s_fx_e_resp_priv,
                                                   &s_scratch, m2, sizeof(m2), &m2l);
    if (e != LINK_SEAL_OK) {
        fprintf(stderr, "make_offered_resp failed: %d\n", (int)e);
        exit(1);
    }
}

static void write_result(const char *id, bool accept, const char *err, const char *out)
{
    cJSON *r = cJSON_CreateObject();
    cJSON_AddStringToObject(r, "id", id);
    cJSON_AddBoolToObject(r, "accept", accept);
    if (err && err[0]) cJSON_AddStringToObject(r, "error", err);
    if (out && out[0]) cJSON_AddStringToObject(r, "out", out);
    char *s = cJSON_PrintUnformatted(r);
    if (!s) {
        fprintf(stderr, "cJSON_PrintUnformatted OOM\n");
        exit(1);
    }
    fputs(s, stdout);
    fputc('\n', stdout);
    free(s);
    cJSON_Delete(r);
}

static void load_fixtures(const char *dir)
{
    char p1[512], p2[512];
    int r1 = snprintf(p1, sizeof(p1), "%s/noise-nnpsk0.json", dir);
    int r2 = snprintf(p2, sizeof(p2), "%s/vectors.json", dir);
    if (r1 < 0 || (size_t)r1 >= sizeof(p1) || r2 < 0 || (size_t)r2 >= sizeof(p2)) {
        fprintf(stderr, "fixture path too long\n");
        exit(1);
    }
    FILE *f1 = fopen(p1, "rb");
    FILE *f2 = fopen(p2, "rb");
    if (!f1 || !f2) { fprintf(stderr, "cannot open fixtures in %s\n", dir); exit(1); }
    size_t n1 = fread(s_line_buf, 1, sizeof(s_line_buf) - 1u, f1);
    s_line_buf[n1] = '\0';
    fclose(f1);
    cJSON *fx = cJSON_Parse(s_line_buf);

    size_t n2 = fread(s_line_buf, 1, sizeof(s_line_buf) - 1u, f2);
    s_line_buf[n2] = '\0';
    fclose(f2);
    cJSON *vec = cJSON_Parse(s_line_buf);
    if (!fx || !vec) { fprintf(stderr, "invalid fixture JSON\n"); exit(1); }

    snprintf(s_fx_device_id, sizeof(s_fx_device_id), "%s", jstr_opt(fx, "device_id"));
    snprintf(s_fx_invite, sizeof(s_fx_invite), "%s", jstr_opt(fx, "invite"));
    size_t sl = 0, el = 0, m1_len = 0, kl = 0, rl = 0;
    if (!hex_decode_strict(jstr_opt(fx, "sc"), s_fx_sc, sizeof(s_fx_sc), &sl) || sl != 16 ||
        !hex_decode_strict(jstr_opt(fx, "e_resp_priv"), s_fx_e_resp_priv, sizeof(s_fx_e_resp_priv), &el) || el != 32 ||
        !hex_decode_strict(jstr_opt(fx, "m1"), s_bin1, sizeof(s_bin1), &m1_len)) {
        fprintf(stderr, "bad fixture hex\n");
        exit(1);
    }
    size_t m1_b64_len = 0;
    if (!link_b64url_encode(s_bin1, m1_len, s_fx_m1_b64, sizeof(s_fx_m1_b64) - 1u, &m1_b64_len)) {
        fprintf(stderr, "fixture m1 b64 encode failed\n");
        exit(1);
    }
    s_fx_m1_b64[m1_b64_len] = '\0';

    snprintf(s_vec_kid_hex, sizeof(s_vec_kid_hex), "%s", jstr_opt(vec, "kid"));
    if (!hex_decode_strict(s_vec_kid_hex, s_vec_kid, sizeof(s_vec_kid), &kl) || kl != 8 ||
        !hex_decode_strict(jstr_opt(vec, "root"), s_vec_root, sizeof(s_vec_root), &rl) || rl != 32) {
        fprintf(stderr, "bad vector hex\n");
        exit(1);
    }
    snprintf(s_vec_confirm, sizeof(s_vec_confirm), "%s", jstr_opt(vec, "confirm"));

    cJSON_Delete(fx);
    cJSON_Delete(vec);
}

static void handle_case(const cJSON *tc)
{
    const char *id = jstr_opt(tc, "id");
    const char *op = jstr_opt(tc, "op");
    bool accept = false;
    const char *err = "";
    s_out_buf[0] = '\0';

    if (strcmp(op, "zeroize") == 0) {
        size_t n = 0;
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n)) {
            link_zeroize(s_bin1, n);
            if (link_hex_encode(s_bin1, n, s_out_buf, sizeof(s_out_buf))) accept = true;
            else err = "too_large";
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "b64url_encode") == 0) {
        size_t n = 0, ol = 0;
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n) &&
            link_b64url_encode(s_bin1, n, s_out_buf, sizeof(s_out_buf) - 1u, &ol)) {
            s_out_buf[ol] = '\0';
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "b64url_decode") == 0) {
        const char *t = NULL;
        size_t tlen = 0, ol = 0;
        if (jbytes_opt(tc, "text", "text_hex", s_str1, sizeof(s_str1), &t, &tlen) &&
            link_b64url_decode(t, tlen, s_bin1, sizeof(s_bin1), &ol) &&
            link_hex_encode(s_bin1, ol, s_out_buf, sizeof(s_out_buf))) {
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "canonical_encode") == 0) {
        const char *kind = jstr_opt(tc, "kind");
        if (strcmp(kind, "valid_complex") == 0) {
            const char *src =
                "{\"\\ud800\\udc00\":1,\"\\ue000\":2,\"z\":-0,\"u\":\"\\u2028\","
                "\"f\":1e-7,\"max\":9007199254740991,\"min\":-9007199254740991,"
                "\"arr\":[true,false,null,\"a\\\"b\\\\c\\n\"]}";
            size_t ol = 0;
            if (lj_canonicalize((const uint8_t *)src, strlen(src), false,
                                s_json_ws1, sizeof(s_json_ws1), s_bin1, sizeof(s_bin1), &ol) &&
                link_hex_encode(s_bin1, ol, s_out_buf, sizeof(s_out_buf))) {
                accept = true;
            } else {
                err = "bad_seal";
            }
        } else if (strcmp(kind, "unsafe_pos") == 0) {
            char b[32]; size_t l = 0;
            accept = lj_format_double(9007199254740992.0, b, sizeof(b), &l);
            if (!accept) err = "bad_seal";
        } else if (strcmp(kind, "unsafe_neg") == 0) {
            char b[32]; size_t l = 0;
            accept = lj_format_double(-9007199254740992.0, b, sizeof(b), &l);
            if (!accept) err = "bad_seal";
        } else if (strcmp(kind, "nan") == 0) {
            char b[32]; size_t l = 0;
            accept = lj_format_double(NAN, b, sizeof(b), &l);
            if (!accept) err = "bad_seal";
        } else if (strcmp(kind, "inf") == 0) {
            char b[32]; size_t l = 0;
            accept = lj_format_double(INFINITY, b, sizeof(b), &l);
            if (!accept) err = "bad_seal";
        } else if (strcmp(kind, "neg_inf") == 0) {
            char b[32]; size_t l = 0;
            accept = lj_format_double(-INFINITY, b, sizeof(b), &l);
            if (!accept) err = "bad_seal";
        } else if (strcmp(kind, "depth65") == 0) {
            uint8_t d65[132];
            memset(d65, '[', 65);
            d65[65] = '0';
            memset(d65 + 66, ']', 65);
            size_t ol = 0;
            accept = lj_canonicalize(d65, 131, false, s_json_ws1, sizeof(s_json_ws1),
                                     s_bin1, sizeof(s_bin1), &ol);
            if (!accept) err = "bad_seal";
        } else if (strcmp(kind, "bad_str") == 0) {
            uint8_t bad[1] = { 0xFF };
            size_t ol = 0;
            accept = lj_format_string(bad, 1, s_bin1, sizeof(s_bin1), &ol);
            if (!accept) err = "bad_seal";
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "canonical_roundtrip") == 0 || strcmp(op, "parse_json_object") == 0) {
        size_t n = 0, ol = 0;
        bool req_obj = (strcmp(op, "parse_json_object") == 0);
        if (!hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n)) {
            err = "bad_seal";
        } else {
            lj_err_t je = lj_canonicalize_ex(s_bin1, n, req_obj, LINK_SCHEMA_MAX_JSON_VALUES,
                                             s_json_ws1, sizeof(s_json_ws1),
                                             s_bin2, sizeof(s_bin2), &ol);
            if (je == LJ_OK && link_hex_encode(s_bin2, ol, s_out_buf, sizeof(s_out_buf))) {
                accept = true;
            } else if (je == LJ_ERR_TOO_LARGE) {
                err = "too_large";
            } else {
                err = "bad_seal";
            }
        }
    } else if (strcmp(op, "format_invite") == 0) {
        size_t n = 0;
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n) &&
            n == 32 && link_invite_format(s_bin1, s_out_buf) == LINK_SEAL_OK) {
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "parse_invite") == 0) {
        const char *t = NULL;
        size_t tlen = 0;
        uint8_t psk[32];
        if (jbytes_opt(tc, "text", "text_hex", s_str1, sizeof(s_str1), &t, &tlen) &&
            link_invite_parse(t, tlen, psk) == LINK_SEAL_OK &&
            link_hex_encode(psk, 32, s_out_buf, sizeof(s_out_buf))) {
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "derive_invite_id") == 0) {
        size_t n = 0;
        uint8_t inv[8];
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n) &&
            n == 32 && link_invite_derive_id(s_bin1, inv) == LINK_SEAL_OK &&
            link_hex_encode(inv, 8, s_out_buf, sizeof(s_out_buf))) {
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "build_prologue") == 0) {
        const char *dev = NULL;
        size_t dev_len = 0, inv_len = 0, ol = 0;
        if (jbytes_opt(tc, "text", "text_hex", s_str1, sizeof(s_str1), &dev, &dev_len) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &inv_len) &&
            inv_len == 8 &&
            link_noise_build_prologue(dev, dev_len, s_bin1, s_bin3, sizeof(s_bin3), &ol) == LINK_SEAL_OK &&
            link_hex_encode(s_bin3, ol, s_out_buf, sizeof(s_out_buf))) {
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "x25519_pub") == 0) {
        size_t n = 0;
        uint8_t pub[32];
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n) &&
            n == 32 && link_x25519_public_key(s_bin1, pub) == LINK_SEAL_OK &&
            link_hex_encode(pub, 32, s_out_buf, sizeof(s_out_buf))) {
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "x25519_dh") == 0) {
        size_t n1 = 0, n2 = 0;
        uint8_t sh[32];
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n1) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2), &n2) &&
            n1 == 32 && n2 == 32 && link_x25519_dh(s_bin1, s_bin2, sh) == LINK_SEAL_OK &&
            link_hex_encode(sh, 32, s_out_buf, sizeof(s_out_buf))) {
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "derive_root") == 0) {
        size_t n1 = 0, n2 = 0, n3 = 0;
        link_derived_keys_t dk;
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n1) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2), &n2) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex3"), s_bin3, sizeof(s_bin3), &n3) &&
            n1 == 32 && n2 == 32 && n3 == 32 &&
            link_seal_derive_root(s_bin1, s_bin2, s_bin3, &dk) == LINK_SEAL_OK) {
            char h_root[65], h_conf[65], h_rcpt[65], h_sc[65], h_notes[65];
            if (link_hex_encode(dk.root, 32, h_root, sizeof(h_root)) &&
                link_hex_encode(dk.k_conf, 32, h_conf, sizeof(h_conf)) &&
                link_hex_encode(dk.k_rcpt, 32, h_rcpt, sizeof(h_rcpt)) &&
                link_hex_encode(dk.k_sc, 32, h_sc, sizeof(h_sc)) &&
                link_hex_encode(dk.k_notes, 32, h_notes, sizeof(h_notes))) {
                snprintf(s_out_buf, sizeof(s_out_buf), "%s:%s:%s:%s:%s:%s",
                         h_root, dk.kid_hex, h_conf, h_rcpt, h_sc, h_notes);
                accept = true;
            } else {
                err = "bad_invite";
            }
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "derive_session_keys") == 0) {
        size_t n1 = 0, n2 = 0;
        uint8_t a[32], d[32];
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n1) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2), &n2) &&
            n1 == 32 && n2 == 16 && link_seal_derive_session_keys(s_bin1, s_bin2, a, d) == LINK_SEAL_OK) {
            char ha[65], hd[65];
            if (link_hex_encode(a, 32, ha, sizeof(ha)) && link_hex_encode(d, 32, hd, sizeof(hd))) {
                snprintf(s_out_buf, sizeof(s_out_buf), "%s:%s", ha, hd);
                accept = true;
            } else {
                err = "bad_seal";
            }
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "derive_message_key") == 0) {
        size_t n1 = 0, n2 = 0;
        uint8_t km[32];
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n1) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2), &n2) &&
            n1 == 32 && n2 == 16 && link_seal_derive_msg_key(s_bin1, s_bin2, km) == LINK_SEAL_OK &&
            link_hex_encode(km, 32, s_out_buf, sizeof(s_out_buf))) {
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "build_blob_header") == 0) {
        uint8_t kind = 0;
        size_t n1 = 0, n2 = 0, n3 = 0;
        uint8_t hdr[LINK_SEAL_HEADER_BYTES];
        if (ju8_strict(tc, "num", &kind) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, 8, &n1) && n1 == 8 &&
            hex_decode_strict(jstr_opt(tc, "raw_hex2"), s_bin2, 16, &n2) && n2 == 16 &&
            hex_decode_strict(jstr_opt(tc, "raw_hex3"), s_bin3, 16, &n3) && n3 == 16) {
            link_seal_build_header(kind, s_bin1, s_bin2, s_bin3, hdr);
            if (link_hex_encode(hdr, sizeof(hdr), s_out_buf, sizeof(s_out_buf))) accept = true;
            else err = "bad_seal";
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "build_blob_ad") == 0) {
        uint8_t dir = 0;
        size_t n1 = 0, n2 = 0, n3 = 0, n4 = 0, ad_len = 0;
        uint8_t ad[600];
        if (ju8_strict(tc, "num", &dir) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n1) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2), &n2) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex3"), s_bin3, 16, &n3) && n3 == 16 &&
            hex_decode_strict(jstr_opt(tc, "raw_hex4"), s_bin4, LINK_SEAL_HEADER_BYTES, &n4) &&
            n4 == LINK_SEAL_HEADER_BYTES &&
            link_seal_build_ad(dir, s_bin1, n1, s_bin2, n2, s_bin3, s_bin4, ad, sizeof(ad), &ad_len) &&
            link_hex_encode(ad, ad_len, s_out_buf, sizeof(s_out_buf))) {
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "sc_query_decode") == 0) {
        size_t n = 0;
        lj_doc_t doc;
        const uint8_t *kp = NULL, *qp = NULL;
        size_t kl = 0, ql = 0;
        if (!hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n)) {
            err = "bad_seal";
        } else {
            link_seal_err_t e = link_seal_decode_sc_query(s_bin1, n, s_json_ws1, sizeof(s_json_ws1),
                                                          &doc, &kp, &kl, &qp, &ql);
            if (e == LINK_SEAL_OK) {
                size_t ol = 0;
                if (lj_write_canonical(&doc, doc.root, (uint8_t *)s_out_buf, sizeof(s_out_buf) - 1u, &ol)) {
                    s_out_buf[ol] = '\0';
                    accept = true;
                } else {
                    err = "too_large";
                }
                lj_doc_release(&doc);
            } else {
                err = link_seal_err_str(e);
            }
        }
    } else if (strcmp(op, "sc_answer") == 0) {
        const char *dev = NULL, *q = NULL;
        size_t dev_len = 0, q_len = 0, sc_len = 0;
        uint8_t kid[8], root[32];
        char sc_b64[23], t_b64[23];
        if (extract_link(tc, &dev, &dev_len, kid, root) &&
            jbytes_opt(tc, "text", "text_hex", s_str1, sizeof(s_str1), &q, &q_len) &&
            hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &sc_len) &&
            sc_len == 16 &&
            link_seal_sc_answer(dev, dev_len, kid, root, q, q_len, s_bin1, sc_b64, t_b64) == LINK_SEAL_OK) {
            snprintf(s_out_buf, sizeof(s_out_buf), "{\"sc\":\"%s\",\"t\":\"%s\"}", sc_b64, t_b64);
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "is_mutation") == 0) {
        const char *name = NULL;
        size_t name_len = 0;
        if (jbytes_opt(tc, "name", "name_hex", s_str1, sizeof(s_str1), &name, &name_len)) {
            snprintf(s_out_buf, sizeof(s_out_buf), "%s",
                     link_seal_is_mutation(name, name_len) ? "true" : "false");
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "is_private_allowed") == 0) {
        const char *name = NULL;
        size_t name_len = 0;
        if (jbytes_opt(tc, "name", "name_hex", s_str1, sizeof(s_str1), &name, &name_len)) {
            snprintf(s_out_buf, sizeof(s_out_buf), "%s",
                     link_seal_is_private_allowed(name, name_len) ? "true" : "false");
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "layout_has_atlas") == 0) {
        size_t n = 0;
        lj_doc_t doc;
        bool has = false;
        if (hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n) &&
            lj_parse_ex(s_bin1, n, s_json_ws1, sizeof(s_json_ws1),
                        LINK_SCHEMA_MAX_JSON_VALUES, false, &doc) == LJ_OK) {
            has = link_seal_layout_has_atlas(&doc, doc.root);
            lj_doc_release(&doc);
        }
        snprintf(s_out_buf, sizeof(s_out_buf), "%s", has ? "true" : "false");
        accept = true;
    } else if (strcmp(op, "private_command_validate") == 0) {
        const char *name = NULL;
        size_t name_len = 0, an = 0;
        const char *lhex = jstr_opt(tc, "layout_hex");
        lj_doc_t adoc, ldoc;
        if (!jbytes_opt(tc, "name", "name_hex", s_str1, sizeof(s_str1), &name, &name_len) ||
            !hex_decode_strict(jstr_opt(tc, "args_hex"), s_bin1, sizeof(s_bin1), &an)) {
            err = "bad_seal";
        } else {
            lj_err_t aerr = lj_parse_ex(s_bin1, an, s_json_ws1, sizeof(s_json_ws1),
                                        LINK_SCHEMA_MAX_JSON_VALUES, false, &adoc);
            if (aerr != LJ_OK) {
                err = (aerr == LJ_ERR_TOO_LARGE) ? "too_large" : "bad_seal";
            } else {
                lj_err_t lerr = LJ_OK;
                const lj_doc_t *ldoc_p = NULL;
                uint32_t l_idx = LINK_JSON_NONE;
                if (lhex[0] != '\0') {
                    size_t ln = 0;
                    if (!hex_decode_strict(lhex, s_bin2, sizeof(s_bin2), &ln)) {
                        lerr = LJ_ERR_INVALID;
                    } else {
                        lerr = lj_parse_ex(s_bin2, ln, s_json_ws2, sizeof(s_json_ws2),
                                           LINK_SCHEMA_MAX_JSON_VALUES, true, &ldoc);
                        if (lerr == LJ_OK) {
                            ldoc_p = &ldoc;
                            l_idx = ldoc.root;
                        }
                    }
                }
                if (lerr != LJ_OK) {
                    err = (lerr == LJ_ERR_TOO_LARGE) ? "too_large" : "bad_seal";
                } else {
                    link_seal_err_t e = link_seal_validate_cmd(name, name_len, &adoc, adoc.root,
                                                               ldoc_p, l_idx);
                    if (e == LINK_SEAL_OK) accept = true;
                    else err = link_seal_err_str(e);
                }
                if (ldoc_p) lj_doc_release(&ldoc);
                lj_doc_release(&adoc);
            }
        }
    } else if (strcmp(op, "cue_mark_json") == 0) {
        size_t n = 0;
        lj_doc_t mdoc;
        if (!hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &n) ||
            !lj_parse(s_bin1, n, s_json_ws2, sizeof(s_json_ws2), &mdoc)) {
            err = "bad_seal";
        } else {
            static uint8_t wrap[8192];
            size_t wl = 21;
            memcpy(wrap, "{\"text\":\"a\",\"marks\":[", 21);
            size_t cn = 0;
            if (!lj_write_canonical(&mdoc, mdoc.root, wrap + wl, sizeof(wrap) - wl - 3u, &cn)) {
                err = "bad_seal";
            } else {
                wl += cn;
                memcpy(wrap + wl, "]}", 2); wl += 2;
                lj_doc_t sdoc;
                if (lj_parse_object(wrap, wl, s_json_ws1, sizeof(s_json_ws1), &sdoc)) {
                    if (link_seal_validate_cmd("show", 4, &sdoc, sdoc.root, NULL, LINK_JSON_NONE) == LINK_SEAL_OK &&
                        cn < sizeof(s_out_buf)) {
                        memcpy(s_out_buf, wrap + 21, cn);
                        s_out_buf[cn] = '\0';
                        accept = true;
                    } else {
                        err = "bad_seal";
                    }
                    lj_doc_release(&sdoc);
                } else {
                    err = "bad_seal";
                }
            }
            lj_doc_release(&mdoc);
        }
    } else if (strcmp(op, "sealed_request") == 0) {
        const char *dev = NULL, *name = NULL, *blob = NULL;
        size_t dev_len = 0, name_len = 0, blob_len = 0;
        uint8_t kid[8], root[32];
        link_seal_opened_req_t opened;
        if (!extract_link(tc, &dev, &dev_len, kid, root) ||
            !jbytes_opt(tc, "name", "name_hex", s_str1, sizeof(s_str1), &name, &name_len) ||
            !jbytes_opt(tc, "blob", "blob_hex", s_str2, sizeof(s_str2), &blob, &blob_len)) {
            err = "bad_seal";
        } else {
            link_seal_err_t e = link_seal_open_request(dev, dev_len, kid, root, name, name_len,
                                                       blob, blob_len, &s_scratch, &opened);
            if (e != LINK_SEAL_OK) {
                err = link_seal_err_str(e);
            } else {
                int pn = snprintf(s_out_buf, sizeof(s_out_buf), "%s:%s:",
                                  opened.rid_b64, opened.sc_b64);
                size_t cl = 0;
                if (pn >= 0 && (size_t)pn < sizeof(s_out_buf) - 1u &&
                    lj_write_canonical(&opened.doc, opened.args_idx,
                                       (uint8_t *)s_out_buf + (size_t)pn,
                                       sizeof(s_out_buf) - (size_t)pn - 1u, &cl)) {
                    s_out_buf[(size_t)pn + cl] = '\0';
                    accept = true;
                } else {
                    err = "too_large";
                }
                link_seal_opened_req_release(&opened);
            }
        }
    } else if (strcmp(op, "seal_reply") == 0) {
        const char *dev = NULL, *name = NULL, *kind = NULL;
        size_t dev_len = 0, name_len = 0, kind_len = 0, sc_len = 16, rid_len = 0, dn = 0;
        uint8_t kid[8], root[32], sc[16], rid[16];
        bool sc_ok = true;
        if (jbool_opt(tc, "flag")) {
            const char *sc_s = jstr_opt(tc, "sc");
            sc_ok = link_b64url_decode(sc_s, strlen(sc_s), sc, 16, &sc_len) && sc_len == 16;
        } else {
            memcpy(sc, s_fx_sc, 16);
        }
        const char *rid_s = jstr_opt(tc, "rid");
        bool rid_ok = link_b64url_decode(rid_s, strlen(rid_s), rid, 16, &rid_len) && rid_len == 16;
        bool kind_ok = jbytes_opt(tc, "kind", "kind_hex", s_str2, sizeof(s_str2), &kind, &kind_len);
        uint8_t kb = kind_ok ? link_seal_reply_kind_from_name(kind, kind_len) : 0;
        if (!extract_link(tc, &dev, &dev_len, kid, root) ||
            !jbytes_opt(tc, "name", "name_hex", s_str1, sizeof(s_str1), &name, &name_len) ||
            !hex_decode_strict(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1), &dn) ||
            !sc_ok || !rid_ok || kb == 0) {
            err = "bad_seal";
        } else {
            size_t bl = 0;
            link_seal_err_t e = link_seal_reply(dev, dev_len, kid, root, sc, kb, name, name_len,
                                                rid, s_bin1, dn, NULL, &s_scratch,
                                                s_out_buf, sizeof(s_out_buf) - 1u, &bl);
            if (e == LINK_SEAL_OK) {
                s_out_buf[bl] = '\0';
                accept = true;
            } else {
                err = link_seal_err_str(e);
            }
        }
    } else if (strcmp(op, "pair_m1") == 0) {
        const char *inv = s_fx_invite, *dev = s_fx_device_id, *m1 = NULL;
        size_t inv_len = strlen(s_fx_invite), dev_len = strlen(s_fx_device_id), m1_len = 0, sc_len = 16;
        uint8_t sc[16];
        memcpy(sc, s_fx_sc, 16);
        bool ok_args = jbytes_opt(tc, "m1", "m1_hex", s_str3, sizeof(s_str3), &m1, &m1_len);
        if (ok_args && jbool_opt(tc, "flag")) {
            ok_args = jbytes_opt(tc, "text", "text_hex", s_str1, sizeof(s_str1), &inv, &inv_len) &&
                      jbytes_opt(tc, "name", "name_hex", s_str2, sizeof(s_str2), &dev, &dev_len) &&
                      hex_decode_strict(jstr_opt(tc, "raw_hex"), sc, sizeof(sc), &sc_len);
        }
        link_noise_resp_t rs;
        char m2[256];
        size_t m2l = 0;
        if (!ok_args || sc_len != 16) {
            err = "bad_invite";
        } else {
            link_seal_err_t e = link_noise_resp_accept(&rs, inv, inv_len, dev, dev_len,
                                                       m1, m1_len, sc, &s_scratch,
                                                       m2, sizeof(m2), &m2l);
            if (e == LINK_SEAL_OK) {
                snprintf(s_out_buf, sizeof(s_out_buf), "%s:%zu", rs.name, m2l);
                accept = true;
            } else {
                err = link_seal_err_str(e);
            }
            link_noise_resp_abort(&rs);
        }
    } else if (strcmp(op, "pair_confirm") == 0) {
        link_noise_resp_t rs;
        make_offered_resp(&rs);
        const char *conf = NULL;
        size_t conf_len = 0;
        if (!jbytes_opt(tc, "text", "text_hex", s_str1, sizeof(s_str1), &conf, &conf_len)) {
            err = "bad_seal";
        } else {
            link_seal_err_t e = link_noise_resp_verify_confirm(&rs, conf, conf_len);
            if (e == LINK_SEAL_OK) accept = true;
            else err = link_seal_err_str(e);
        }
        link_noise_resp_abort(&rs);
    } else if (strcmp(op, "pair_receipt_state") == 0) {
        const char *kind = jstr_opt(tc, "kind");
        bool flag = jbool_opt(tc, "flag");
        char rcpt[LINK_NOISE_RECEIPT_B64_LEN + 1];
        link_noise_resp_t rs;
        link_noise_resp_t *p = &rs;
        if (strcmp(kind, "offered") == 0) {
            make_offered_resp(&rs);
        } else if (strcmp(kind, "done") == 0) {
            make_offered_resp(&rs);
            link_noise_resp_verify_confirm(&rs, s_vec_confirm, strlen(s_vec_confirm));
            link_noise_resp_receipt(&rs, true, rcpt);
        } else {
            p = NULL;
        }
        link_seal_err_t e = link_noise_resp_receipt(p, flag, rcpt);
        if (e == LINK_SEAL_OK) accept = true;
        else err = link_seal_err_str(e);
        if (p) link_noise_resp_abort(p);
    } else if (strcmp(op, "live_resp_accept") == 0) {
        resp_slot_t *slot = find_resp(jstr_opt(tc, "handle"), true);
        const char *inv = NULL, *dev = NULL, *m1 = NULL;
        size_t inv_len = 0, dev_len = 0, m1_len = 0, sc_len = 0;
        uint8_t sc[16];
        char m2[256];
        size_t m2l = 0;
        if (!slot) {
            err = "busy";
        } else if (!jbytes_opt(tc, "text", "text_hex", s_str1, sizeof(s_str1), &inv, &inv_len) ||
                   !jbytes_opt(tc, "name", "name_hex", s_str2, sizeof(s_str2), &dev, &dev_len) ||
                   !jbytes_opt(tc, "m1", "m1_hex", s_str3, sizeof(s_str3), &m1, &m1_len) ||
                   !hex_decode_strict(jstr_opt(tc, "raw_hex"), sc, sizeof(sc), &sc_len) ||
                   sc_len != 16) {
            err = "bad_invite";
        } else {
            link_seal_err_t e = link_noise_resp_accept(&slot->resp, inv, inv_len,
                                                       dev, dev_len, m1, m1_len,
                                                       sc, &s_scratch, m2, sizeof(m2), &m2l);
            if (e == LINK_SEAL_OK) {
                snprintf(s_out_buf, sizeof(s_out_buf), "{\"name\":\"%s\",\"m2\":\"%s\"}",
                         slot->resp.name, m2);
                accept = true;
            } else {
                err = link_seal_err_str(e);
            }
        }
    } else if (strcmp(op, "live_resp_confirm") == 0) {
        resp_slot_t *slot = find_resp(jstr_opt(tc, "handle"), false);
        const char *conf = NULL;
        size_t conf_len = 0;
        if (!slot || !jbytes_opt(tc, "text", "text_hex", s_str1, sizeof(s_str1), &conf, &conf_len)) {
            err = "bad_seal";
        } else {
            link_seal_err_t e = link_noise_resp_verify_confirm(&slot->resp, conf, conf_len);
            if (e == LINK_SEAL_OK) accept = true;
            else err = link_seal_err_str(e);
        }
    } else if (strcmp(op, "live_resp_receipt") == 0) {
        resp_slot_t *slot = find_resp(jstr_opt(tc, "handle"), false);
        bool approved = jbool_opt(tc, "flag");
        char rcpt[LINK_NOISE_RECEIPT_B64_LEN + 1];
        link_seal_err_t e = slot ? link_noise_resp_receipt(&slot->resp, approved, rcpt)
                                 : LINK_SEAL_ERR_BAD_SEAL;
        if (e == LINK_SEAL_OK) {
            snprintf(s_out_buf, sizeof(s_out_buf), "%s", rcpt);
            accept = true;
        } else {
            err = link_seal_err_str(e);
        }
    } else if (strcmp(op, "replay_new") == 0) {
        const char *sc_s = jstr_opt(tc, "sc");
        uint8_t sc[16];
        size_t sl = 0;
        if (link_b64url_decode(sc_s, strlen(sc_s), sc, 16, &sl) && sl == 16) {
            rw_slot_t *slot = find_rw(jstr_opt(tc, "handle"), true);
            if (!slot) {
                err = "busy";
            } else {
                link_replay_init(&slot->win, sc);
                accept = true;
            }
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "replay_roll") == 0) {
        rw_slot_t *slot = find_rw(jstr_opt(tc, "handle"), false);
        const char *sc_s = jstr_opt(tc, "sc");
        uint8_t sc[16];
        size_t sl = 0;
        if (!slot || !link_b64url_decode(sc_s, strlen(sc_s), sc, 16, &sl) || sl != 16) {
            err = "bad_seal";
        } else {
            link_seal_err_t e = link_replay_roll(&slot->win, sc);
            if (e == LINK_SEAL_OK) accept = true;
            else err = link_seal_err_str(e);
        }
    } else if (strcmp(op, "replay_check") == 0) {
        rw_slot_t *slot = find_rw(jstr_opt(tc, "handle"), false);
        const char *sc_s = jstr_opt(tc, "sc");
        const char *rid_s = jstr_opt(tc, "rid");
        uint8_t sc[16], rid[16];
        size_t sl = 0, rl = 0;
        if (!slot || !link_b64url_decode(sc_s, strlen(sc_s), sc, 16, &sl) || sl != 16 ||
            !link_b64url_decode(rid_s, strlen(rid_s), rid, 16, &rl) || rl != 16) {
            err = "bad_seal";
        } else {
            link_seal_err_t e = link_replay_check_and_reserve(&slot->win, sc, rid);
            if (e == LINK_SEAL_OK) accept = true;
            else err = link_seal_err_str(e);
        }
    } else {
        fprintf(stderr, "unknown C diff op: %s\n", op);
        exit(2);
    }

    write_result(id, accept, err, s_out_buf);
}

int main(int argc, char **argv)
{
    if (argc < 2) {
        fprintf(stderr, "usage: %s <tools/e2e-fixture dir>\n", argv[0]);
        return 2;
    }
    memset(&s_scratch, 0, sizeof(s_scratch));
    s_scratch.json_ws = s_json_ws1;
    s_scratch.json_ws_cap = sizeof(s_json_ws1);
    link_rand_set_wifi_started(true); /* enable host /dev/urandom for live crypto */
    load_fixtures(argv[1]);

    while (fgets(s_line_buf, sizeof(s_line_buf), stdin) != NULL) {
        size_t len = strlen(s_line_buf);
        if (len == sizeof(s_line_buf) - 1u && s_line_buf[len - 1u] != '\n' && !feof(stdin)) {
            fprintf(stderr, "input JSON line exceeds buffer\n");
            return 1;
        }
        while (len > 0 && (s_line_buf[len - 1] == '\n' || s_line_buf[len - 1] == '\r')) {
            s_line_buf[--len] = '\0';
        }
        if (len == 0) continue;
        cJSON *tc = cJSON_Parse(s_line_buf);
        if (!tc) {
            fprintf(stderr, "bad input JSON line\n");
            return 1;
        }
        handle_case(tc);
        cJSON_Delete(tc);
        fflush(stdout);
    }
    return 0;
}
