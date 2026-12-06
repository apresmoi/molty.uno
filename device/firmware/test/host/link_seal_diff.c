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

/* Reusable workspaces (zero hot-path heap churn). */
static uint8_t s_json_ws1[512 * 1024];
static uint8_t s_json_ws2[64 * 1024];
static link_seal_scratch_t s_scratch;
static uint8_t s_bin1[128 * 1024];
static uint8_t s_bin2[64 * 1024];
static uint8_t s_bin3[1024];
static uint8_t s_bin4[1024];
static char s_out_buf[128 * 1024];
static char s_line_buf[256 * 1024];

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

/* Stateful handles for replay_window, seq_tracker, and live responder pairing. */
#define MAX_HANDLES 32
typedef struct {
    char name[32];
    bool used;
    link_replay_window_t win;
} rw_slot_t;
typedef struct {
    char name[32];
    bool used;
    link_seq_tracker_t trk;
} seq_slot_t;
typedef struct {
    char name[32];
    bool used;
    link_noise_resp_t resp;
} resp_slot_t;

static rw_slot_t s_rws[MAX_HANDLES];
static seq_slot_t s_seqs[MAX_HANDLES];
static resp_slot_t s_resps[MAX_HANDLES];

static rw_slot_t *find_rw(const char *h, bool create)
{
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (s_rws[i].used && strcmp(s_rws[i].name, h) == 0) return &s_rws[i];
    }
    if (!create) return NULL;
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (!s_rws[i].used) {
            s_rws[i].used = true;
            snprintf(s_rws[i].name, sizeof(s_rws[i].name), "%s", h);
            return &s_rws[i];
        }
    }
    return NULL;
}

static seq_slot_t *find_seq(const char *h, bool create)
{
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (s_seqs[i].used && strcmp(s_seqs[i].name, h) == 0) return &s_seqs[i];
    }
    if (!create) return NULL;
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (!s_seqs[i].used) {
            s_seqs[i].used = true;
            snprintf(s_seqs[i].name, sizeof(s_seqs[i].name), "%s", h);
            return &s_seqs[i];
        }
    }
    return NULL;
}

static resp_slot_t *find_resp(const char *h, bool create)
{
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (s_resps[i].used && strcmp(s_resps[i].name, h) == 0) return &s_resps[i];
    }
    if (!create) return NULL;
    for (int i = 0; i < MAX_HANDLES; i++) {
        if (!s_resps[i].used) {
            s_resps[i].used = true;
            snprintf(s_resps[i].name, sizeof(s_resps[i].name), "%s", h);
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

static int64_t ji64_opt(const cJSON *obj, const char *key)
{
    const cJSON *it = cJSON_GetObjectItemCaseSensitive(obj, key);
    return cJSON_IsNumber(it) ? (int64_t)it->valuedouble : 0;
}

static size_t hex_decode_any(const char *hex, uint8_t *out, size_t cap)
{
    size_t n = strlen(hex);
    if ((n & 1u) != 0 || n / 2u > cap) return 0;
    for (size_t i = 0; i < n / 2u; i++) {
        unsigned v = 0;
        for (int k = 0; k < 2; k++) {
            char c = hex[i * 2 + (size_t)k];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= (unsigned)(c - '0');
            else if (c >= 'a' && c <= 'f') v |= (unsigned)(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= (unsigned)(c - 'A' + 10);
        }
        out[i] = (uint8_t)v;
    }
    return n / 2u;
}

static bool extract_link(const cJSON *tc, const char **dev_out, uint8_t kid_out[8], uint8_t root_out[32])
{
    if (!jbool_opt(tc, "has_link")) {
        *dev_out = s_fx_device_id;
        memcpy(kid_out, s_vec_kid, 8);
        memcpy(root_out, s_vec_root, 32);
        return true;
    }
    const char *dev = jstr_opt(tc, "link_dev");
    const char *kid_s = jstr_opt(tc, "link_kid");
    const char *root_s = jstr_opt(tc, "link_root");
    if (!link_validate_ascii(dev, strlen(dev))) return false;
    size_t kl = 0;
    if (strlen(kid_s) != 16 || !link_hex_decode_lower(kid_s, 16, kid_out, 8, &kl) || kl != 8) {
        return false;
    }
    size_t rl = 0;
    if (!link_b64url_decode(root_s, strlen(root_s), root_out, 32, &rl) || rl != 32) return false;
    *dev_out = dev;
    return true;
}

static void make_offered_resp(link_noise_resp_t *rs)
{
    char m2[256];
    size_t m2l = 0;
    link_seal_err_t e = link_noise_resp_accept(rs, s_fx_invite, strlen(s_fx_invite),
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
    fputs(s, stdout);
    fputc('\n', stdout);
    free(s);
    cJSON_Delete(r);
}

static void load_fixtures(const char *dir)
{
    char p1[512], p2[512];
    snprintf(p1, sizeof(p1), "%s/noise-nnpsk0.json", dir);
    snprintf(p2, sizeof(p2), "%s/vectors.json", dir);
    FILE *f1 = fopen(p1, "rb");
    FILE *f2 = fopen(p2, "rb");
    if (!f1 || !f2) { fprintf(stderr, "cannot open fixtures in %s\n", dir); exit(1); }
    size_t n1 = fread(s_line_buf, 1, sizeof(s_line_buf) - 1, f1);
    s_line_buf[n1] = '\0';
    fclose(f1);
    cJSON *fx = cJSON_Parse(s_line_buf);

    size_t n2 = fread(s_line_buf, 1, sizeof(s_line_buf) - 1, f2);
    s_line_buf[n2] = '\0';
    fclose(f2);
    cJSON *vec = cJSON_Parse(s_line_buf);

    snprintf(s_fx_device_id, sizeof(s_fx_device_id), "%s", jstr_opt(fx, "device_id"));
    snprintf(s_fx_invite, sizeof(s_fx_invite), "%s", jstr_opt(fx, "invite"));
    hex_decode_any(jstr_opt(fx, "sc"), s_fx_sc, 16);
    hex_decode_any(jstr_opt(fx, "e_resp_priv"), s_fx_e_resp_priv, 32);
    size_t m1_len = hex_decode_any(jstr_opt(fx, "m1"), s_bin1, sizeof(s_bin1));
    size_t m1_b64_len = 0;
    link_b64url_encode(s_bin1, m1_len, s_fx_m1_b64, sizeof(s_fx_m1_b64), &m1_b64_len);

    snprintf(s_vec_kid_hex, sizeof(s_vec_kid_hex), "%s", jstr_opt(vec, "kid"));
    hex_decode_any(s_vec_kid_hex, s_vec_kid, 8);
    hex_decode_any(jstr_opt(vec, "root"), s_vec_root, 32);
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
        size_t n = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        link_zeroize(s_bin1, n);
        link_hex_encode(s_bin1, n, s_out_buf);
        accept = true;
    } else if (strcmp(op, "b64url_encode") == 0) {
        size_t n = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        size_t ol = 0;
        link_b64url_encode(s_bin1, n, s_out_buf, sizeof(s_out_buf), &ol);
        s_out_buf[ol] = '\0';
        accept = true;
    } else if (strcmp(op, "b64url_decode") == 0) {
        const char *t = jstr_opt(tc, "text");
        size_t ol = 0;
        if (link_b64url_decode(t, strlen(t), s_bin1, sizeof(s_bin1), &ol)) {
            link_hex_encode(s_bin1, ol, s_out_buf);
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
                                s_json_ws1, sizeof(s_json_ws1), s_bin1, sizeof(s_bin1), &ol)) {
                link_hex_encode(s_bin1, ol, s_out_buf);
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
        size_t n = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        size_t ol = 0;
        bool req_obj = (strcmp(op, "parse_json_object") == 0);
        if (lj_canonicalize(s_bin1, n, req_obj, s_json_ws1, sizeof(s_json_ws1),
                            s_bin2, sizeof(s_bin2), &ol)) {
            link_hex_encode(s_bin2, ol, s_out_buf);
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "format_invite") == 0) {
        size_t n = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        if (n == 32 && link_invite_format(s_bin1, s_out_buf) == LINK_SEAL_OK) {
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "parse_invite") == 0) {
        const char *t = jstr_opt(tc, "text");
        uint8_t psk[32];
        if (link_invite_parse(t, strlen(t), psk) == LINK_SEAL_OK) {
            link_hex_encode(psk, 32, s_out_buf);
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "derive_invite_id") == 0) {
        size_t n = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        uint8_t inv[8];
        if (n == 32 && link_invite_derive_id(s_bin1, inv) == LINK_SEAL_OK) {
            link_hex_encode(inv, 8, s_out_buf);
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "build_prologue") == 0) {
        /* Note: JSON text may contain \u0000 in nul_dev; pass via text_hex when present. */
        const char *dev = jstr_opt(tc, "text");
        size_t dev_len = strlen(dev);
        if (jhas(tc, "text_hex")) {
            dev_len = hex_decode_any(jstr_opt(tc, "text_hex"), s_bin2, sizeof(s_bin2));
            dev = (const char *)s_bin2;
        }
        size_t inv_len = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        size_t ol = 0;
        if (inv_len == 8 &&
            link_noise_build_prologue(dev, dev_len, s_bin1, s_bin3, sizeof(s_bin3), &ol) == LINK_SEAL_OK) {
            link_hex_encode(s_bin3, ol, s_out_buf);
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "x25519_pub") == 0) {
        size_t n = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        uint8_t pub[32];
        if (n == 32 && link_x25519_public_key(s_bin1, pub) == LINK_SEAL_OK) {
            link_hex_encode(pub, 32, s_out_buf);
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "x25519_dh") == 0) {
        size_t n1 = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        size_t n2 = hex_decode_any(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2));
        uint8_t sh[32];
        if (n1 == 32 && n2 == 32 && link_x25519_dh(s_bin1, s_bin2, sh) == LINK_SEAL_OK) {
            link_hex_encode(sh, 32, s_out_buf);
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "derive_root") == 0) {
        size_t n1 = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        size_t n2 = hex_decode_any(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2));
        size_t n3 = hex_decode_any(jstr_opt(tc, "raw_hex3"), s_bin3, sizeof(s_bin3));
        link_derived_keys_t dk;
        if (n1 == 32 && n2 == 32 && n3 == 32 &&
            link_seal_derive_root(s_bin1, s_bin2, s_bin3, &dk) == LINK_SEAL_OK) {
            char h_root[65], h_conf[65], h_rcpt[65], h_sc[65], h_notes[65];
            link_hex_encode(dk.root, 32, h_root);
            link_hex_encode(dk.k_conf, 32, h_conf);
            link_hex_encode(dk.k_rcpt, 32, h_rcpt);
            link_hex_encode(dk.k_sc, 32, h_sc);
            link_hex_encode(dk.k_notes, 32, h_notes);
            snprintf(s_out_buf, sizeof(s_out_buf), "%s:%s:%s:%s:%s:%s",
                     h_root, dk.kid_hex, h_conf, h_rcpt, h_sc, h_notes);
            accept = true;
        } else {
            err = "bad_invite";
        }
    } else if (strcmp(op, "derive_session_keys") == 0) {
        size_t n1 = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        size_t n2 = hex_decode_any(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2));
        uint8_t a[32], d[32];
        if (n1 == 32 && n2 == 16 && link_seal_derive_session_keys(s_bin1, s_bin2, a, d) == LINK_SEAL_OK) {
            char ha[65], hd[65];
            link_hex_encode(a, 32, ha);
            link_hex_encode(d, 32, hd);
            snprintf(s_out_buf, sizeof(s_out_buf), "%s:%s", ha, hd);
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "derive_message_key") == 0) {
        size_t n1 = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        size_t n2 = hex_decode_any(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2));
        uint8_t km[32];
        if (n1 == 32 && n2 == 16 && link_seal_derive_msg_key(s_bin1, s_bin2, km) == LINK_SEAL_OK) {
            link_hex_encode(km, 32, s_out_buf);
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "build_blob_header") == 0) {
        uint8_t kind = (uint8_t)ji64_opt(tc, "num");
        hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, 8);
        hex_decode_any(jstr_opt(tc, "raw_hex2"), s_bin2, 16);
        hex_decode_any(jstr_opt(tc, "raw_hex3"), s_bin3, 16);
        uint8_t hdr[LINK_SEAL_HEADER_BYTES];
        link_seal_build_header(kind, s_bin1, s_bin2, s_bin3, hdr);
        link_hex_encode(hdr, sizeof(hdr), s_out_buf);
        accept = true;
    } else if (strcmp(op, "build_blob_ad") == 0) {
        uint8_t dir = (uint8_t)ji64_opt(tc, "num");
        size_t n1 = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        size_t n2 = hex_decode_any(jstr_opt(tc, "raw_hex2"), s_bin2, sizeof(s_bin2));
        hex_decode_any(jstr_opt(tc, "raw_hex3"), s_bin3, 16);
        hex_decode_any(jstr_opt(tc, "raw_hex4"), s_bin4, LINK_SEAL_HEADER_BYTES);
        uint8_t ad[600];
        size_t ad_len = 0;
        if (link_seal_build_ad(dir, s_bin1, n1, s_bin2, n2, s_bin3, s_bin4, ad, sizeof(ad), &ad_len)) {
            link_hex_encode(ad, ad_len, s_out_buf);
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "sc_query_decode") == 0) {
        size_t n = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        lj_doc_t doc;
        const uint8_t *kp = NULL, *qp = NULL;
        size_t kl = 0, ql = 0;
        if (link_seal_decode_sc_query(s_bin1, n, s_json_ws1, sizeof(s_json_ws1),
                                      &doc, &kp, &kl, &qp, &ql) == LINK_SEAL_OK) {
            size_t ol = 0;
            lj_write_canonical(&doc, doc.root, (uint8_t *)s_out_buf, sizeof(s_out_buf) - 1, &ol);
            s_out_buf[ol] = '\0';
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "sc_answer") == 0) {
        const char *dev = NULL;
        uint8_t kid[8], root[32];
        size_t sc_len = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        char sc_b64[23], t_b64[23];
        if (extract_link(tc, &dev, kid, root) && sc_len == 16 &&
            link_seal_sc_answer(dev, kid, root, jstr_opt(tc, "text"), s_bin1, sc_b64, t_b64) == LINK_SEAL_OK) {
            snprintf(s_out_buf, sizeof(s_out_buf), "{\"sc\":\"%s\",\"t\":\"%s\"}", sc_b64, t_b64);
            accept = true;
        } else {
            err = "bad_seal";
        }
    } else if (strcmp(op, "is_mutation") == 0) {
        strcpy(s_out_buf, link_seal_is_mutation(jstr_opt(tc, "name")) ? "true" : "false");
        accept = true;
    } else if (strcmp(op, "is_private_allowed") == 0) {
        strcpy(s_out_buf, link_seal_is_private_allowed(jstr_opt(tc, "name")) ? "true" : "false");
        accept = true;
    } else if (strcmp(op, "layout_has_atlas") == 0) {
        size_t n = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        lj_doc_t doc;
        bool has = lj_parse(s_bin1, n, s_json_ws1, sizeof(s_json_ws1), &doc) &&
                   link_seal_layout_has_atlas(&doc, doc.root);
        strcpy(s_out_buf, has ? "true" : "false");
        accept = true;
    } else if (strcmp(op, "private_command_validate") == 0) {
        size_t an = hex_decode_any(jstr_opt(tc, "args_hex"), s_bin1, sizeof(s_bin1));
        const char *lhex = jstr_opt(tc, "layout_hex");
        lj_doc_t adoc, ldoc;
        if (!lj_parse(s_bin1, an, s_json_ws1, sizeof(s_json_ws1), &adoc)) {
            err = "bad_seal";
        } else {
            bool l_ok = true;
            const lj_doc_t *ldoc_p = NULL;
            uint32_t l_idx = LINK_JSON_NONE;
            if (lhex[0] != '\0') {
                size_t ln = hex_decode_any(lhex, s_bin2, sizeof(s_bin2));
                if (!lj_parse_object(s_bin2, ln, s_json_ws2, sizeof(s_json_ws2), &ldoc)) {
                    l_ok = false;
                } else {
                    ldoc_p = &ldoc;
                    l_idx = ldoc.root;
                }
            }
            if (!l_ok) {
                err = "bad_seal";
            } else {
                link_seal_err_t e = link_seal_validate_cmd(jstr_opt(tc, "name"), &adoc, adoc.root,
                                                           ldoc_p, l_idx);
                if (e == LINK_SEAL_OK) accept = true;
                else err = link_seal_err_str(e);
            }
        }
    } else if (strcmp(op, "cue_mark_json") == 0) {
        size_t n = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        lj_doc_t mdoc;
        if (!lj_parse(s_bin1, n, s_json_ws2, sizeof(s_json_ws2), &mdoc)) {
            err = "bad_seal";
        } else {
            /* Wrap as {"text":"a","marks":[<raw>]} and validate via show schema! */
            static uint8_t wrap[8192];
            size_t wl = 0;
            memcpy(wrap, "{\"text\":\"a\",\"marks\":[", 21); wl = 21;
            size_t cn = 0;
            if (!lj_write_canonical(&mdoc, mdoc.root, wrap + wl, sizeof(wrap) - wl - 3, &cn)) {
                err = "bad_seal";
            } else {
                wl += cn;
                memcpy(wrap + wl, "]}", 2); wl += 2;
                lj_doc_t sdoc;
                if (lj_parse_object(wrap, wl, s_json_ws1, sizeof(s_json_ws1), &sdoc) &&
                    link_seal_validate_cmd("show", &sdoc, sdoc.root, NULL, LINK_JSON_NONE) == LINK_SEAL_OK) {
                    memcpy(s_out_buf, wrap + 21, cn);
                    s_out_buf[cn] = '\0';
                    accept = true;
                } else {
                    err = "bad_seal";
                }
            }
        }
    } else if (strcmp(op, "sealed_request") == 0) {
        const char *dev = NULL;
        uint8_t kid[8], root[32];
        const char *blob = jstr_opt(tc, "blob");
        link_seal_opened_req_t opened;
        if (!extract_link(tc, &dev, kid, root)) {
            err = "bad_seal";
        } else {
            link_seal_err_t e = link_seal_open_request(dev, kid, root, jstr_opt(tc, "name"),
                                                       blob, strlen(blob), &s_scratch, &opened);
            if (e != LINK_SEAL_OK) {
                err = link_seal_err_str(e);
            } else {
                size_t pos = (size_t)snprintf(s_out_buf, sizeof(s_out_buf), "%s:%s:",
                                              opened.rid_b64, opened.sc_b64);
                size_t cl = 0;
                lj_write_canonical(&opened.doc, opened.args_idx,
                                   (uint8_t *)s_out_buf + pos, sizeof(s_out_buf) - pos - 1, &cl);
                s_out_buf[pos + cl] = '\0';
                accept = true;
            }
        }
    } else if (strcmp(op, "seal_reply") == 0) {
        const char *dev = NULL;
        uint8_t kid[8], root[32], sc[16], rid[16];
        size_t sc_len = 16, rid_len = 0;
        bool sc_ok = true;
        if (jbool_opt(tc, "flag")) {
            const char *sc_s = jstr_opt(tc, "sc");
            sc_ok = link_b64url_decode(sc_s, strlen(sc_s), sc, 16, &sc_len) && sc_len == 16;
        } else {
            memcpy(sc, s_fx_sc, 16);
        }
        const char *rid_s = jstr_opt(tc, "rid");
        bool rid_ok = link_b64url_decode(rid_s, strlen(rid_s), rid, 16, &rid_len) && rid_len == 16;
        uint8_t kb = link_seal_reply_kind_from_name(jstr_opt(tc, "kind"));
        size_t dn = hex_decode_any(jstr_opt(tc, "raw_hex"), s_bin1, sizeof(s_bin1));
        if (!extract_link(tc, &dev, kid, root) || !sc_ok || !rid_ok || kb == 0) {
            err = "bad_seal";
        } else {
            size_t bl = 0;
            link_seal_err_t e = link_seal_reply(dev, kid, root, sc, kb, jstr_opt(tc, "name"),
                                                rid, s_bin1, dn, NULL, &s_scratch,
                                                s_out_buf, sizeof(s_out_buf) - 1, &bl);
            if (e == LINK_SEAL_OK) {
                s_out_buf[bl] = '\0';
                accept = true;
            } else {
                err = link_seal_err_str(e);
            }
        }
    } else if (strcmp(op, "pair_m1") == 0) {
        const char *inv = s_fx_invite, *dev = s_fx_device_id;
        size_t sc_len = 16;
        uint8_t sc[16];
        memcpy(sc, s_fx_sc, 16);
        if (jbool_opt(tc, "flag")) {
            inv = jstr_opt(tc, "text");
            dev = jstr_opt(tc, "name");
            sc_len = hex_decode_any(jstr_opt(tc, "raw_hex"), sc, sizeof(sc));
        }
        const char *m1 = jstr_opt(tc, "m1");
        link_noise_resp_t rs;
        char m2[256];
        size_t m2l = 0;
        if (sc_len != 16) {
            err = "bad_invite";
        } else {
            link_seal_err_t e = link_noise_resp_accept(&rs, inv, strlen(inv), dev, strlen(dev),
                                                       m1, strlen(m1), sc, NULL, &s_scratch,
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
        const char *conf = jstr_opt(tc, "text");
        link_seal_err_t e = link_noise_resp_verify_confirm(&rs, conf, strlen(conf));
        if (e == LINK_SEAL_OK) accept = true;
        else err = link_seal_err_str(e);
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
        const char *inv = jstr_opt(tc, "text");
        const char *dev = jstr_opt(tc, "name");
        const char *m1 = jstr_opt(tc, "m1");
        uint8_t sc[16];
        size_t sc_len = hex_decode_any(jstr_opt(tc, "raw_hex"), sc, sizeof(sc));
        char m2[256];
        size_t m2l = 0;
        if (!slot || sc_len != 16) {
            err = "bad_invite";
        } else {
            link_seal_err_t e = link_noise_resp_accept(&slot->resp, inv, strlen(inv),
                                                       dev, strlen(dev), m1, strlen(m1),
                                                       sc, NULL, &s_scratch, m2, sizeof(m2), &m2l);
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
        const char *conf = jstr_opt(tc, "text");
        link_seal_err_t e = slot ? link_noise_resp_verify_confirm(&slot->resp, conf, strlen(conf))
                                 : LINK_SEAL_ERR_BAD_SEAL;
        if (e == LINK_SEAL_OK) accept = true;
        else err = link_seal_err_str(e);
    } else if (strcmp(op, "live_resp_receipt") == 0) {
        resp_slot_t *slot = find_resp(jstr_opt(tc, "handle"), false);
        bool approved = jbool_opt(tc, "flag");
        char rcpt[LINK_NOISE_RECEIPT_B64_LEN + 1];
        link_seal_err_t e = slot ? link_noise_resp_receipt(&slot->resp, approved, rcpt)
                                 : LINK_SEAL_ERR_BAD_SEAL;
        if (e == LINK_SEAL_OK) {
            strcpy(s_out_buf, rcpt);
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
            link_replay_init(&slot->win, sc);
            accept = true;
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
    } else if (strcmp(op, "seq_new") == 0) {
        seq_slot_t *slot = find_seq(jstr_opt(tc, "handle"), true);
        link_seq_tracker_init(&slot->trk);
        accept = true;
    } else if (strcmp(op, "seq_accept") == 0) {
        seq_slot_t *slot = find_seq(jstr_opt(tc, "handle"), false);
        const char *sc_s = jstr_opt(tc, "sc");
        uint8_t sc[16];
        size_t sl = 0;
        if (!slot || !link_b64url_decode(sc_s, strlen(sc_s), sc, 16, &sl) || sl != 16) {
            err = "bad_seal";
        } else {
            link_seal_err_t e = link_seq_tracker_accept(&slot->trk, sc, ji64_opt(tc, "num"));
            if (e == LINK_SEAL_OK) accept = true;
            else err = link_seal_err_str(e);
        }
    } else if (strcmp(op, "seq_highest") == 0) {
        seq_slot_t *slot = find_seq(jstr_opt(tc, "handle"), false);
        const char *sc_s = jstr_opt(tc, "sc");
        uint8_t sc[16];
        size_t sl = 0;
        if (!slot || !link_b64url_decode(sc_s, strlen(sc_s), sc, 16, &sl) || sl != 16) {
            err = "bad_seal";
        } else {
            int64_t hi = link_seq_tracker_highest(&slot->trk, sc);
            snprintf(s_out_buf, sizeof(s_out_buf), "%lld", (long long)hi);
            accept = true;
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
