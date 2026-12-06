/* SPDX-License-Identifier: MIT */
#include "link_seal.h"

#include <string.h>

#include "link_noise.h"
#include "link_rand.h"
#include "link_schema.h"

#ifdef LINK_SEAL_HOST_TEST
#define HOST_VIS
#else
#define HOST_VIS static
#endif

static const uint8_t ZERO_NONCE_12[12] = { 0 };
static const uint8_t ZERO_BIND_16[16] = { 0 };

static link_seal_err_t seal_err_from_lj(lj_err_t err)
{
    switch (err) {
    case LJ_OK:            return LINK_SEAL_OK;
    case LJ_ERR_TOO_LARGE: return LINK_SEAL_ERR_TOO_LARGE;
    case LJ_ERR_NO_SPACE:  return LINK_SEAL_ERR_NO_SPACE;
    default:               return LINK_SEAL_ERR_BAD_SEAL;
    }
}

size_t link_seal_json_ws_bytes(void)
{
    return lj_workspace_bytes(LINK_SEAL_MAX_PLAINTEXT, LINK_SCHEMA_MAX_JSON_VALUES);
}

const char *link_seal_err_str(link_seal_err_t err)
{
    switch (err) {
    case LINK_SEAL_OK:                return "";
    case LINK_SEAL_ERR_BAD_SEAL:      return "bad_seal";
    case LINK_SEAL_ERR_BAD_INVITE:    return "bad_invite";
    case LINK_SEAL_ERR_TOO_LARGE:     return "too_large";
    case LINK_SEAL_ERR_REPLAY:        return "replay";
    case LINK_SEAL_ERR_STALE_SESSION: return "stale_session";
    case LINK_SEAL_ERR_BUSY:          return "busy";
    case LINK_SEAL_ERR_PRIVATE_MODE:  return "private_mode";
    case LINK_SEAL_ERR_NOT_CONFIRMED: return "not_confirmed";
    case LINK_SEAL_ERR_NO_ENTROPY:    return "bad_seal";
    case LINK_SEAL_ERR_NO_SPACE:      return "too_large";
    default:                          return "bad_seal";
    }
}

#ifdef LINK_SEAL_HOST_TEST
uint8_t link_seal_reply_kind_from_name(const char *kind_name, size_t kind_len)
{
    if (!kind_name) return 0;
    if (kind_len == 3 && memcmp(kind_name, "ack", 3) == 0) return LINK_SEAL_KIND_ACK;
    if (kind_len == 6 && memcmp(kind_name, "result", 6) == 0) return LINK_SEAL_KIND_RESULT;
    if (kind_len == 5 && memcmp(kind_name, "event", 5) == 0) return LINK_SEAL_KIND_EVENT;
    if (kind_len == 5 && memcmp(kind_name, "final", 5) == 0) return LINK_SEAL_KIND_FINAL;
    return 0;
}
#endif

/* ---- Header & AD builders ---- */

HOST_VIS void link_seal_build_header(uint8_t kind_byte, const uint8_t kid[LINK_SEAL_KID_BYTES],
                                     const uint8_t sc[LINK_SEAL_SC_BYTES],
                                     const uint8_t n[LINK_SEAL_NONCE_BYTES],
                                     uint8_t out[LINK_SEAL_HEADER_BYTES])
{
    out[0] = LINK_SEAL_BLOB_VERSION;
    out[1] = kind_byte;
    memcpy(out + 2, kid, LINK_SEAL_KID_BYTES);
    memcpy(out + 10, sc, LINK_SEAL_SC_BYTES);
    memcpy(out + 26, n, LINK_SEAL_NONCE_BYTES);
}

HOST_VIS bool link_seal_build_ad(uint8_t dir_byte,
                                 const uint8_t *device_id, size_t device_id_len,
                                 const uint8_t *name, size_t name_len,
                                 const uint8_t bind[LINK_SEAL_RID_BYTES],
                                 const uint8_t header[LINK_SEAL_HEADER_BYTES],
                                 uint8_t *out, size_t out_cap, size_t *out_len)
{
    if (out_len) *out_len = 0;
    if (!device_id || !name || !bind || !header || !out || device_id_len > 255 || name_len > 255) {
        return false;
    }
    size_t need = 7u + 1u + 1u + device_id_len + 1u + name_len + 16u + LINK_SEAL_HEADER_BYTES;
    if (out_cap < need) return false;
    size_t p = 0;
    memcpy(out + p, "molty/1", 7); p += 7;
    out[p++] = dir_byte;
    out[p++] = (uint8_t)device_id_len;
    memcpy(out + p, device_id, device_id_len); p += device_id_len;
    out[p++] = (uint8_t)name_len;
    memcpy(out + p, name, name_len); p += name_len;
    memcpy(out + p, bind, 16); p += 16;
    memcpy(out + p, header, LINK_SEAL_HEADER_BYTES);
    if (out_len) *out_len = need;
    return true;
}

/* ---- Per-boot session state ---- */

static link_seal_err_t session_init_impl(link_seal_session_t *sess, const uint8_t *sc_opt)
{
    if (!sess) return LINK_SEAL_ERR_BAD_SEAL;
    link_zeroize(sess, sizeof(*sess));
    if (sc_opt) {
        memcpy(sess->cur.sc, sc_opt, LINK_SEAL_SC_BYTES);
    } else if (!link_rand_fill(sess->cur.sc, LINK_SEAL_SC_BYTES)) {
        return LINK_SEAL_ERR_NO_ENTROPY;
    }
    return LINK_SEAL_OK;
}

link_seal_err_t link_seal_session_init(link_seal_session_t *sess)
{
    return session_init_impl(sess, NULL);
}

#ifdef LINK_SEAL_HOST_TEST
link_seal_err_t link_seal_session_init_det(link_seal_session_t *sess, const uint8_t *sc_opt)
{
    return session_init_impl(sess, sc_opt);
}
#endif

link_seal_err_t link_seal_session_bind_slot(link_seal_session_t *sess, size_t slot_idx,
                                            const uint8_t root[LINK_SEAL_KEY_BYTES])
{
    if (!sess || !root || slot_idx >= LINK_SEAL_MAX_SLOTS) return LINK_SEAL_ERR_BAD_SEAL;
    uint8_t cur_a2d[LINK_SEAL_KEY_BYTES], cur_d2a[LINK_SEAL_KEY_BYTES];
    uint8_t prev_a2d[LINK_SEAL_KEY_BYTES], prev_d2a[LINK_SEAL_KEY_BYTES];

    link_seal_err_t err = link_seal_derive_session_keys(root, sess->cur.sc, cur_a2d, cur_d2a);
    if (err == LINK_SEAL_OK && sess->has_prev) {
        err = link_seal_derive_session_keys(root, sess->prev.sc, prev_a2d, prev_d2a);
    }
    if (err == LINK_SEAL_OK) {
        memcpy(sess->cur.k_a2d[slot_idx], cur_a2d, LINK_SEAL_KEY_BYTES);
        memcpy(sess->cur.k_d2a[slot_idx], cur_d2a, LINK_SEAL_KEY_BYTES);
        sess->cur.slot_valid[slot_idx] = 1;
        if (sess->has_prev) {
            memcpy(sess->prev.k_a2d[slot_idx], prev_a2d, LINK_SEAL_KEY_BYTES);
            memcpy(sess->prev.k_d2a[slot_idx], prev_d2a, LINK_SEAL_KEY_BYTES);
            sess->prev.slot_valid[slot_idx] = 1;
        } else {
            link_zeroize(sess->prev.k_a2d[slot_idx], LINK_SEAL_KEY_BYTES);
            link_zeroize(sess->prev.k_d2a[slot_idx], LINK_SEAL_KEY_BYTES);
            sess->prev.slot_valid[slot_idx] = 0;
        }
    } else {
        /* Never keep stale keys or validity bit under this slot index after a failed derivation. */
        link_seal_session_drop_slot(sess, slot_idx);
    }
    link_zeroize(cur_a2d, sizeof(cur_a2d));
    link_zeroize(cur_d2a, sizeof(cur_d2a));
    link_zeroize(prev_a2d, sizeof(prev_a2d));
    link_zeroize(prev_d2a, sizeof(prev_d2a));
    return err;
}

void link_seal_session_drop_slot(link_seal_session_t *sess, size_t slot_idx)
{
    if (!sess || slot_idx >= LINK_SEAL_MAX_SLOTS) return;
    link_zeroize(sess->cur.k_a2d[slot_idx], LINK_SEAL_KEY_BYTES);
    link_zeroize(sess->cur.k_d2a[slot_idx], LINK_SEAL_KEY_BYTES);
    sess->cur.slot_valid[slot_idx] = 0;
    link_zeroize(sess->prev.k_a2d[slot_idx], LINK_SEAL_KEY_BYTES);
    link_zeroize(sess->prev.k_d2a[slot_idx], LINK_SEAL_KEY_BYTES);
    sess->prev.slot_valid[slot_idx] = 0;
    sess->seq_out[slot_idx] = 0;
}

void link_seal_session_move_slot(link_seal_session_t *sess, size_t dst_idx, size_t src_idx)
{
    if (!sess || dst_idx >= LINK_SEAL_MAX_SLOTS || src_idx >= LINK_SEAL_MAX_SLOTS) return;
    if (dst_idx == src_idx) return;
    memcpy(sess->cur.k_a2d[dst_idx], sess->cur.k_a2d[src_idx], LINK_SEAL_KEY_BYTES);
    memcpy(sess->cur.k_d2a[dst_idx], sess->cur.k_d2a[src_idx], LINK_SEAL_KEY_BYTES);
    sess->cur.slot_valid[dst_idx] = sess->cur.slot_valid[src_idx];
    memcpy(sess->prev.k_a2d[dst_idx], sess->prev.k_a2d[src_idx], LINK_SEAL_KEY_BYTES);
    memcpy(sess->prev.k_d2a[dst_idx], sess->prev.k_d2a[src_idx], LINK_SEAL_KEY_BYTES);
    sess->prev.slot_valid[dst_idx] = sess->prev.slot_valid[src_idx];
    sess->seq_out[dst_idx] = sess->seq_out[src_idx];
    link_seal_session_drop_slot(sess, src_idx);
}

static link_seal_err_t session_roll_impl(link_seal_session_t *sess, const uint8_t *new_sc_opt,
                                         const uint8_t roots[][LINK_SEAL_KEY_BYTES],
                                         const bool slot_active[], size_t slot_count)
{
    if (!sess || slot_count > LINK_SEAL_MAX_SLOTS) return LINK_SEAL_ERR_BAD_SEAL;
    uint8_t next_sc[LINK_SEAL_SC_BYTES];
    if (new_sc_opt) {
        memcpy(next_sc, new_sc_opt, LINK_SEAL_SC_BYTES);
    } else if (!link_rand_fill(next_sc, LINK_SEAL_SC_BYTES)) {
        return LINK_SEAL_ERR_NO_ENTROPY;
    }
    if (link_ct_equal(next_sc, sess->cur.sc, LINK_SEAL_SC_BYTES)) return LINK_SEAL_OK;
    if (sess->has_prev && link_ct_equal(next_sc, sess->prev.sc, LINK_SEAL_SC_BYTES)) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    /* Derive the full replacement epoch before touching sess. */
    link_seal_sess_epoch_t next_cur;
    memset(&next_cur, 0, sizeof(next_cur));
    memcpy(next_cur.sc, next_sc, LINK_SEAL_SC_BYTES);

    for (size_t i = 0; i < slot_count; i++) {
        if (slot_active && slot_active[i]) {
            if (!roots) {
                link_zeroize(&next_cur, sizeof(next_cur));
                return LINK_SEAL_ERR_BAD_SEAL;
            }
            link_seal_err_t err = link_seal_derive_session_keys(roots[i], next_cur.sc,
                                                                next_cur.k_a2d[i],
                                                                next_cur.k_d2a[i]);
            if (err != LINK_SEAL_OK) {
                link_zeroize(&next_cur, sizeof(next_cur));
                return err;
            }
            next_cur.slot_valid[i] = 1;
        }
    }

    link_zeroize(&sess->prev, sizeof(sess->prev));
    sess->prev = sess->cur;
    sess->has_prev = true;
    link_zeroize(&sess->cur, sizeof(sess->cur));
    sess->cur = next_cur;
    link_zeroize(&next_cur, sizeof(next_cur));
    memset(sess->seq_out, 0, sizeof(sess->seq_out));
    return LINK_SEAL_OK;
}

link_seal_err_t link_seal_session_roll(link_seal_session_t *sess,
                                       const uint8_t roots[][LINK_SEAL_KEY_BYTES],
                                       const bool slot_active[], size_t slot_count)
{
    return session_roll_impl(sess, NULL, roots, slot_active, slot_count);
}

#ifdef LINK_SEAL_HOST_TEST
link_seal_err_t link_seal_session_roll_det(link_seal_session_t *sess, const uint8_t *new_sc_opt,
                                           const uint8_t roots[][LINK_SEAL_KEY_BYTES],
                                           const bool slot_active[], size_t slot_count)
{
    return session_roll_impl(sess, new_sc_opt, roots, slot_active, slot_count);
}
#endif

const uint8_t *link_seal_session_k_a2d(const link_seal_session_t *sess, size_t slot_idx,
                                       const uint8_t sc[LINK_SEAL_SC_BYTES])
{
    if (!sess || !sc || slot_idx >= LINK_SEAL_MAX_SLOTS) return NULL;
    if (sess->cur.slot_valid[slot_idx] && link_ct_equal(sc, sess->cur.sc, LINK_SEAL_SC_BYTES)) {
        return sess->cur.k_a2d[slot_idx];
    }
    if (sess->has_prev && sess->prev.slot_valid[slot_idx] &&
        link_ct_equal(sc, sess->prev.sc, LINK_SEAL_SC_BYTES)) {
        return sess->prev.k_a2d[slot_idx];
    }
    return NULL;
}

const uint8_t *link_seal_session_k_d2a(const link_seal_session_t *sess, size_t slot_idx)
{
    if (!sess || slot_idx >= LINK_SEAL_MAX_SLOTS || !sess->cur.slot_valid[slot_idx]) return NULL;
    return sess->cur.k_d2a[slot_idx];
}

link_seal_err_t link_seal_session_next_seq(link_seal_session_t *sess, size_t slot_idx, int64_t *out_seq)
{
    if (!sess || !out_seq || slot_idx >= LINK_SEAL_MAX_SLOTS) return LINK_SEAL_ERR_BAD_SEAL;
    if (sess->seq_out[slot_idx] >= LINK_JSON_MAX_SAFE_INT) return LINK_SEAL_ERR_BAD_SEAL;
    sess->seq_out[slot_idx]++;
    *out_seq = sess->seq_out[slot_idx];
    return LINK_SEAL_OK;
}

void link_seal_session_zeroize(link_seal_session_t *sess)
{
    if (sess) link_zeroize(sess, sizeof(*sess));
}

/* ---- sc.get responder ---- */

link_seal_err_t link_seal_decode_sc_query(const uint8_t *raw, size_t raw_len,
                                          void *json_ws, size_t json_ws_cap,
                                          lj_doc_t *out_doc,
                                          const uint8_t **out_kid, size_t *out_kid_len,
                                          const uint8_t **out_q, size_t *out_q_len)
{
    if (out_doc) {
        memset(out_doc, 0, sizeof(*out_doc));
        out_doc->root = LINK_JSON_NONE;
    }
    if (!raw || !json_ws || !out_doc || !out_kid || !out_kid_len || !out_q || !out_q_len) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (raw_len > LINK_SCHEMA_MAX_SC_MSG_BYTES) {
        return LINK_SEAL_ERR_TOO_LARGE;
    }
    lj_err_t jerr = lj_parse_ex(raw, raw_len, json_ws, json_ws_cap,
                                LINK_SCHEMA_MAX_JSON_VALUES, true, out_doc);
    if (jerr != LJ_OK) return seal_err_from_lj(jerr);
    const lj_val_t *root = lj_val(out_doc, out_doc->root);
    if (!root || root->u.list.count != 2) goto fail;
    uint32_t k_idx = lj_obj_get(out_doc, out_doc->root, "kid", 3);
    uint32_t q_idx = lj_obj_get(out_doc, out_doc->root, "q", 1);
    const lj_val_t *kv = lj_val(out_doc, k_idx);
    const lj_val_t *qv = lj_val(out_doc, q_idx);
    if (!kv || kv->type != LJ_STRING || !qv || qv->type != LJ_STRING) goto fail;
    *out_kid = lj_str_ptr(out_doc, kv->u.str.off);
    *out_kid_len = kv->u.str.len;
    *out_q = lj_str_ptr(out_doc, qv->u.str.off);
    *out_q_len = qv->u.str.len;
    return LINK_SEAL_OK;

fail:
    lj_doc_release(out_doc);
    return LINK_SEAL_ERR_BAD_SEAL;
}

link_seal_err_t link_seal_sc_answer(const char *device_id, size_t device_id_len,
                                    const uint8_t kid[LINK_SEAL_KID_BYTES],
                                    const uint8_t root[LINK_SEAL_KEY_BYTES],
                                    const char *q_b64, size_t q_b64_len,
                                    const uint8_t sc[LINK_SEAL_SC_BYTES],
                                    char out_sc_b64[23], char out_t_b64[23])
{
    if (!device_id || !kid || !root || !q_b64 || !sc || !out_sc_b64 || !out_t_b64) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (!link_validate_ascii(device_id, device_id_len)) return LINK_SEAL_ERR_BAD_SEAL;

    uint8_t q_raw[16];
    size_t q_dec = 0;
    if (q_b64_len != 22 ||
        !link_b64url_decode(q_b64, q_b64_len, q_raw, sizeof(q_raw), &q_dec) ||
        q_dec != 16) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    uint8_t k_sc[32], mac[32];
    link_seal_err_t err = link_seal_derive_sc_key(root, k_sc);
    if (err != LINK_SEAL_OK) return err;

    uint8_t dev_len_b = (uint8_t)device_id_len;
    const uint8_t *parts[6] = {
        (const uint8_t *)"molty/1 sc", &dev_len_b, (const uint8_t *)device_id, kid, q_raw, sc
    };
    size_t lens[6] = { 10, 1, device_id_len, LINK_SEAL_KID_BYTES, 16, LINK_SEAL_SC_BYTES };
    bool ok = link_hmac_sha256_parts(k_sc, 32, parts, lens, 6, mac);
    link_zeroize(k_sc, sizeof(k_sc));
    if (!ok) {
        link_zeroize(mac, sizeof(mac));
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    size_t n1 = 0, n2 = 0;
    ok = link_b64url_encode(sc, LINK_SEAL_SC_BYTES, out_sc_b64, 23, &n1) && n1 == 22 &&
         link_b64url_encode(mac, 16, out_t_b64, 23, &n2) && n2 == 22;
    link_zeroize(mac, sizeof(mac));
    if (!ok) return LINK_SEAL_ERR_BAD_SEAL;
    out_sc_b64[22] = '\0';
    out_t_b64[22] = '\0';
    return LINK_SEAL_OK;
}

/* ---- Sealed traffic blobs (open request, seal reply/event) ---- */

link_seal_err_t link_seal_peek_header(const char *blob_b64, size_t blob_b64_len,
                                      uint8_t *out_kind,
                                      uint8_t out_kid[LINK_SEAL_KID_BYTES],
                                      uint8_t out_sc[LINK_SEAL_SC_BYTES])
{
    /* First 56 base64url chars decode to 42 header bytes; validate full length too. */
    if (!blob_b64 || blob_b64_len < 56 || blob_b64_len > LINK_SEAL_MAX_BLOB_B64) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    uint8_t hdr[LINK_SEAL_HEADER_BYTES];
    size_t dec = 0;
    if (!link_b64url_decode(blob_b64, 56, hdr, sizeof(hdr), &dec) || dec != LINK_SEAL_HEADER_BYTES) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (hdr[0] != LINK_SEAL_BLOB_VERSION) return LINK_SEAL_ERR_BAD_SEAL;
    if (out_kind) *out_kind = hdr[1];
    if (out_kid) memcpy(out_kid, hdr + 2, LINK_SEAL_KID_BYTES);
    if (out_sc) memcpy(out_sc, hdr + 10, LINK_SEAL_SC_BYTES);
    return LINK_SEAL_OK;
}

static bool unpad_plaintext(const uint8_t *padded, size_t padded_len, size_t *out_len)
{
    if (padded_len == 0 || padded_len > LINK_SEAL_MAX_PLAINTEXT ||
        (padded_len % LINK_SEAL_PAD_BLOCK) != 0) {
        return false;
    }
    size_t end = padded_len;
    while (end > 0 && padded[end - 1] == 0x00u) end--;
    if (end == 0 || padded_len - end >= LINK_SEAL_PAD_BLOCK) return false;
    if (memchr(padded, 0, end) != NULL) return false;
    *out_len = end;
    return true;
}

static link_seal_err_t open_request_impl(const char *device_id, size_t device_id_len,
                                         const uint8_t kid[LINK_SEAL_KID_BYTES],
                                         const uint8_t *root_opt,
                                         const uint8_t *k_a2d_opt,
                                         const uint8_t *expected_sc_opt,
                                         const char *name, size_t name_len,
                                         const char *blob_b64, size_t blob_b64_len,
                                         link_seal_scratch_t *scratch,
                                         link_seal_opened_req_t *out)
{
    if (out) {
        memset(out, 0, sizeof(*out));
        out->doc.root = LINK_JSON_NONE;
        out->args_idx = LINK_JSON_NONE;
    }
    if (!device_id || !kid || !name || !blob_b64 || !scratch || !scratch->json_ws || !out) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (!link_validate_ascii(device_id, device_id_len) || !link_validate_ascii(name, name_len)) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    size_t raw_len = 0;
    if (!link_b64url_decode(blob_b64, blob_b64_len, scratch->raw_buf, sizeof(scratch->raw_buf), &raw_len)) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (raw_len < LINK_SEAL_BLOB_OVERHEAD + LINK_SEAL_PAD_BLOCK ||
        raw_len > LINK_SEAL_MAX_BLOB ||
        ((raw_len - LINK_SEAL_BLOB_OVERHEAD) % LINK_SEAL_PAD_BLOCK) != 0) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    const uint8_t *hdr = scratch->raw_buf;
    if (hdr[0] != LINK_SEAL_BLOB_VERSION || hdr[1] != LINK_SEAL_KIND_REQUEST) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (!link_ct_equal(hdr + 2, kid, LINK_SEAL_KID_BYTES)) return LINK_SEAL_ERR_BAD_SEAL;

    const uint8_t *sc_ptr = hdr + 10;
    const uint8_t *n_ptr = hdr + 26;
    if (expected_sc_opt && !link_ct_equal(sc_ptr, expected_sc_opt, LINK_SEAL_SC_BYTES)) {
        return LINK_SEAL_ERR_STALE_SESSION;
    }

    uint8_t k_dir[32], k_msg[32];
    const uint8_t *use_kdir = k_a2d_opt;
    if (!use_kdir) {
        if (!root_opt || !link_hkdf_sha256(sc_ptr, 16, root_opt, 32,
                                           (const uint8_t *)"molty/1 a2d", 11, k_dir)) {
            return LINK_SEAL_ERR_BAD_SEAL;
        }
        use_kdir = k_dir;
    }
    link_seal_err_t err = link_seal_derive_msg_key(use_kdir, n_ptr, k_msg);
    if (!k_a2d_opt) link_zeroize(k_dir, sizeof(k_dir));
    if (err != LINK_SEAL_OK) return LINK_SEAL_ERR_BAD_SEAL;

    size_t ad_len = 0;
    if (!link_seal_build_ad(LINK_SEAL_DIR_A2D, (const uint8_t *)device_id, device_id_len,
                            (const uint8_t *)name, name_len, ZERO_BIND_16, hdr,
                            scratch->ad_buf, sizeof(scratch->ad_buf), &ad_len)) {
        link_zeroize(k_msg, sizeof(k_msg));
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    size_t ct_len = raw_len - LINK_SEAL_BLOB_OVERHEAD;
    const uint8_t *ct = scratch->raw_buf + LINK_SEAL_HEADER_BYTES;
    const uint8_t *tag = ct + ct_len;
    err = link_aes_gcm_decrypt(k_msg, ZERO_NONCE_12, scratch->ad_buf, ad_len, ct, ct_len, tag, scratch->pt_buf);
    link_zeroize(k_msg, sizeof(k_msg));
    if (err != LINK_SEAL_OK) return LINK_SEAL_ERR_BAD_SEAL;

    size_t json_len = 0;
    if (!unpad_plaintext(scratch->pt_buf, ct_len, &json_len)) {
        link_zeroize(scratch->pt_buf, ct_len);
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    lj_err_t jerr = lj_parse_ex(scratch->pt_buf, json_len, scratch->json_ws, scratch->json_ws_cap,
                                LINK_SCHEMA_MAX_JSON_VALUES, true, &out->doc);
    link_zeroize(scratch->pt_buf, ct_len);
    if (jerr != LJ_OK) {
        return seal_err_from_lj(jerr);
    }

    const lj_val_t *rv = lj_val(&out->doc, out->doc.root);
    if (!rv || rv->u.list.count != 2) goto fail_doc;
    uint32_t rid_idx = lj_obj_get(&out->doc, out->doc.root, "rid", 3);
    uint32_t args_idx = lj_obj_get(&out->doc, out->doc.root, "args", 4);
    const lj_val_t *rid_v = lj_val(&out->doc, rid_idx);
    const lj_val_t *args_v = lj_val(&out->doc, args_idx);
    if (!rid_v || rid_v->type != LJ_STRING || !args_v || args_v->type != LJ_OBJECT) goto fail_doc;

    size_t rid_dec = 0;
    const char *rid_str = (const char *)lj_str_ptr(&out->doc, rid_v->u.str.off);
    if (rid_v->u.str.len != 22 ||
        !link_b64url_decode(rid_str, rid_v->u.str.len, out->rid, sizeof(out->rid), &rid_dec) ||
        rid_dec != LINK_SEAL_RID_BYTES) {
        goto fail_doc;
    }

    out->kind_byte = LINK_SEAL_KIND_REQUEST;
    memcpy(out->sc, sc_ptr, LINK_SEAL_SC_BYTES);
    size_t sc_n = 0;
    if (!link_b64url_encode(out->sc, LINK_SEAL_SC_BYTES, out->sc_b64, sizeof(out->sc_b64), &sc_n) ||
        sc_n != 22) {
        goto fail_doc;
    }
    out->sc_b64[22] = '\0';
    memcpy(out->rid_b64, rid_str, 22);
    out->rid_b64[22] = '\0';
    out->args_idx = args_idx;
    return LINK_SEAL_OK;

fail_doc:
    link_seal_opened_req_release(out);
    return LINK_SEAL_ERR_BAD_SEAL;
}

void link_seal_opened_req_release(link_seal_opened_req_t *req)
{
    if (!req) return;
    lj_doc_release(&req->doc);
    link_zeroize(req, sizeof(*req));
    req->doc.root = LINK_JSON_NONE;
    req->args_idx = LINK_JSON_NONE;
}

#ifdef LINK_SEAL_HOST_TEST
link_seal_err_t link_seal_open_request(const char *device_id, size_t device_id_len,
                                       const uint8_t kid[LINK_SEAL_KID_BYTES],
                                       const uint8_t root[LINK_SEAL_KEY_BYTES],
                                       const char *name, size_t name_len,
                                       const char *blob_b64, size_t blob_b64_len,
                                       link_seal_scratch_t *scratch,
                                       link_seal_opened_req_t *out)
{
    return open_request_impl(device_id, device_id_len, kid, root, NULL, NULL,
                             name, name_len, blob_b64, blob_b64_len, scratch, out);
}
#endif

link_seal_err_t link_seal_open_request_kdir(const char *device_id, size_t device_id_len,
                                            const uint8_t kid[LINK_SEAL_KID_BYTES],
                                            const uint8_t k_a2d[LINK_SEAL_KEY_BYTES],
                                            const uint8_t expected_sc[LINK_SEAL_SC_BYTES],
                                            const char *name, size_t name_len,
                                            const char *blob_b64, size_t blob_b64_len,
                                            link_seal_scratch_t *scratch,
                                            link_seal_opened_req_t *out)
{
    return open_request_impl(device_id, device_id_len, kid, NULL, k_a2d, expected_sc,
                             name, name_len, blob_b64, blob_b64_len, scratch, out);
}

static link_seal_err_t seal_reply_impl(const char *device_id, size_t device_id_len,
                                       const uint8_t kid[LINK_SEAL_KID_BYTES],
                                       const uint8_t *root_opt,
                                       const uint8_t *k_d2a_opt,
                                       const uint8_t sc[LINK_SEAL_SC_BYTES],
                                       uint8_t kind_byte,
                                       const char *name, size_t name_len,
                                       const uint8_t rid[LINK_SEAL_RID_BYTES],
                                       const uint8_t *data_json, size_t data_json_len,
                                       const uint8_t *n_opt,
                                       link_seal_scratch_t *scratch,
                                       char *out_blob_b64, size_t out_cap, size_t *out_len)
{
    if (out_len) *out_len = 0;
    if (!device_id || !kid || !sc || !name || !rid || !data_json || !scratch ||
        !scratch->json_ws || !out_blob_b64) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (kind_byte < LINK_SEAL_KIND_ACK || kind_byte > LINK_SEAL_KIND_FINAL) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (!link_validate_ascii(device_id, device_id_len) || !link_validate_ascii(name, name_len)) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    lj_doc_t doc;
    lj_err_t jerr = lj_parse_ex(data_json, data_json_len, scratch->json_ws, scratch->json_ws_cap,
                                LINK_SCHEMA_MAX_JSON_VALUES, true, &doc);
    if (jerr != LJ_OK) {
        return seal_err_from_lj(jerr);
    }
    size_t canon_len = 0;
    if (!lj_canonical_len(&doc, doc.root, &canon_len) || canon_len == 0) {
        lj_doc_release(&doc);
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (canon_len > LINK_SEAL_MAX_PLAINTEXT) {
        lj_doc_release(&doc);
        return LINK_SEAL_ERR_TOO_LARGE;
    }
    size_t padded_len = ((canon_len + LINK_SEAL_PAD_BLOCK - 1u) / LINK_SEAL_PAD_BLOCK) * LINK_SEAL_PAD_BLOCK;

    size_t written = 0;
    bool wrote = lj_write_canonical(&doc, doc.root, scratch->pt_buf, padded_len, &written) &&
                 written == canon_len;
    lj_doc_release(&doc);
    if (!wrote) {
        link_zeroize(scratch->pt_buf, padded_len);
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    if (padded_len > canon_len) {
        memset(scratch->pt_buf + canon_len, 0, padded_len - canon_len);
    }

    uint8_t n_bytes[LINK_SEAL_NONCE_BYTES];
    if (n_opt) {
        memcpy(n_bytes, n_opt, sizeof(n_bytes));
    } else if (!link_rand_fill(n_bytes, sizeof(n_bytes))) {
        link_zeroize(scratch->pt_buf, padded_len);
        return LINK_SEAL_ERR_NO_ENTROPY;
    }

    uint8_t *hdr = scratch->raw_buf;
    link_seal_build_header(kind_byte, kid, sc, n_bytes, hdr);

    uint8_t k_dir[32], k_msg[32];
    const uint8_t *use_kdir = k_d2a_opt;
    if (!use_kdir) {
        if (!root_opt || !link_hkdf_sha256(sc, 16, root_opt, 32,
                                           (const uint8_t *)"molty/1 d2a", 11, k_dir)) {
            link_zeroize(scratch->pt_buf, padded_len);
            return LINK_SEAL_ERR_BAD_SEAL;
        }
        use_kdir = k_dir;
    }
    link_seal_err_t err = link_seal_derive_msg_key(use_kdir, n_bytes, k_msg);
    if (!k_d2a_opt) link_zeroize(k_dir, sizeof(k_dir));
    if (err != LINK_SEAL_OK) {
        link_zeroize(scratch->pt_buf, padded_len);
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    size_t ad_len = 0;
    if (!link_seal_build_ad(LINK_SEAL_DIR_D2A, (const uint8_t *)device_id, device_id_len,
                            (const uint8_t *)name, name_len, rid, hdr,
                            scratch->ad_buf, sizeof(scratch->ad_buf), &ad_len)) {
        link_zeroize(k_msg, sizeof(k_msg));
        link_zeroize(scratch->pt_buf, padded_len);
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    uint8_t *ct = scratch->raw_buf + LINK_SEAL_HEADER_BYTES;
    uint8_t *tag = ct + padded_len;
    err = link_aes_gcm_encrypt(k_msg, ZERO_NONCE_12, scratch->ad_buf, ad_len,
                               scratch->pt_buf, padded_len, ct, tag);
    link_zeroize(k_msg, sizeof(k_msg));
    link_zeroize(scratch->pt_buf, padded_len);
    if (err != LINK_SEAL_OK) return LINK_SEAL_ERR_BAD_SEAL;

    size_t blob_raw_len = LINK_SEAL_HEADER_BYTES + padded_len + LINK_SEAL_GCM_TAG_BYTES;
    if (!link_b64url_encode(scratch->raw_buf, blob_raw_len, out_blob_b64, out_cap, out_len)) {
        return LINK_SEAL_ERR_NO_SPACE;
    }
    return LINK_SEAL_OK;
}

link_seal_err_t link_seal_reply_kdir(const char *device_id, size_t device_id_len,
                                     const uint8_t kid[LINK_SEAL_KID_BYTES],
                                     const uint8_t k_d2a[LINK_SEAL_KEY_BYTES],
                                     const uint8_t sc[LINK_SEAL_SC_BYTES],
                                     uint8_t kind_byte,
                                     const char *name, size_t name_len,
                                     const uint8_t rid[LINK_SEAL_RID_BYTES],
                                     const uint8_t *data_json, size_t data_json_len,
                                     link_seal_scratch_t *scratch,
                                     char *out_blob_b64, size_t out_cap, size_t *out_len)
{
    return seal_reply_impl(device_id, device_id_len, kid, NULL, k_d2a, sc, kind_byte,
                           name, name_len, rid, data_json, data_json_len, NULL, scratch,
                           out_blob_b64, out_cap, out_len);
}

#ifdef LINK_SEAL_HOST_TEST
link_seal_err_t link_seal_reply(const char *device_id, size_t device_id_len,
                                const uint8_t kid[LINK_SEAL_KID_BYTES],
                                const uint8_t root[LINK_SEAL_KEY_BYTES],
                                const uint8_t sc[LINK_SEAL_SC_BYTES],
                                uint8_t kind_byte,
                                const char *name, size_t name_len,
                                const uint8_t rid[LINK_SEAL_RID_BYTES],
                                const uint8_t *data_json, size_t data_json_len,
                                const uint8_t *n_opt,
                                link_seal_scratch_t *scratch,
                                char *out_blob_b64, size_t out_cap, size_t *out_len)
{
    return seal_reply_impl(device_id, device_id_len, kid, root, NULL, sc, kind_byte,
                           name, name_len, rid, data_json, data_json_len, n_opt, scratch,
                           out_blob_b64, out_cap, out_len);
}

link_seal_err_t link_seal_reply_kdir_det(const char *device_id, size_t device_id_len,
                                         const uint8_t kid[LINK_SEAL_KID_BYTES],
                                         const uint8_t k_d2a[LINK_SEAL_KEY_BYTES],
                                         const uint8_t sc[LINK_SEAL_SC_BYTES],
                                         uint8_t kind_byte,
                                         const char *name, size_t name_len,
                                         const uint8_t rid[LINK_SEAL_RID_BYTES],
                                         const uint8_t *data_json, size_t data_json_len,
                                         const uint8_t *n_opt,
                                         link_seal_scratch_t *scratch,
                                         char *out_blob_b64, size_t out_cap, size_t *out_len)
{
    return seal_reply_impl(device_id, device_id_len, kid, NULL, k_d2a, sc, kind_byte,
                           name, name_len, rid, data_json, data_json_len, n_opt, scratch,
                           out_blob_b64, out_cap, out_len);
}
#endif

/* ---- Replay window ---- */

void link_replay_init(link_replay_window_t *w, const uint8_t initial_sc[LINK_SEAL_SC_BYTES])
{
    memset(w, 0, sizeof(*w));
    memcpy(w->cur.sc, initial_sc, LINK_SEAL_SC_BYTES);
    w->cur.count = 0;
    w->has_prev = false;
}

link_seal_err_t link_replay_roll(link_replay_window_t *w, const uint8_t new_sc[LINK_SEAL_SC_BYTES])
{
    if (!w || !new_sc) return LINK_SEAL_ERR_BAD_SEAL;
    if (memcmp(new_sc, w->cur.sc, LINK_SEAL_SC_BYTES) == 0) return LINK_SEAL_OK;
    if (w->has_prev && memcmp(new_sc, w->prev.sc, LINK_SEAL_SC_BYTES) == 0) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    w->prev = w->cur;
    w->has_prev = true;
    memset(&w->cur, 0, sizeof(w->cur));
    memcpy(w->cur.sc, new_sc, LINK_SEAL_SC_BYTES);
    return LINK_SEAL_OK;
}

static bool replay_set_has(const link_replay_set_t *s, const uint8_t rid[LINK_SEAL_RID_BYTES])
{
    for (uint16_t i = 0; i < s->count; i++) {
        if (memcmp(s->rids[i], rid, LINK_SEAL_RID_BYTES) == 0) return true;
    }
    return false;
}

link_seal_err_t link_replay_check_and_reserve(link_replay_window_t *w,
                                              const uint8_t sc[LINK_SEAL_SC_BYTES],
                                              const uint8_t rid[LINK_SEAL_RID_BYTES])
{
    if (!w || !sc || !rid) return LINK_SEAL_ERR_BAD_SEAL;
    link_replay_set_t *target = NULL;
    if (memcmp(sc, w->cur.sc, LINK_SEAL_SC_BYTES) == 0) {
        target = &w->cur;
    } else if (w->has_prev && memcmp(sc, w->prev.sc, LINK_SEAL_SC_BYTES) == 0) {
        target = &w->prev;
    } else {
        return LINK_SEAL_ERR_STALE_SESSION;
    }
    if (replay_set_has(&w->cur, rid) || (w->has_prev && replay_set_has(&w->prev, rid))) {
        return LINK_SEAL_ERR_REPLAY;
    }
    const uint16_t n = target->count;
    if (n >= LINK_SEAL_REPLAY_SET_MAX) return LINK_SEAL_ERR_BUSY;
    uint8_t *slot = &target->rids[n][0];
    for (size_t i = 0; i < LINK_SEAL_RID_BYTES; i++) slot[i] = rid[i];
    target->count = (uint16_t)(n + 1u);
    return LINK_SEAL_OK;
}
