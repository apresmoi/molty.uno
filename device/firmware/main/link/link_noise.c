/* SPDX-License-Identifier: MIT */
#include "link_noise.h"

#include <string.h>

#include "link_cjson.h"
#include "link_rand.h"
#include "link_schema.h"
#include "mbedtls/constant_time.h"
#include "mbedtls/ecdh.h"
#include "mbedtls/ecp.h"
#include "mbedtls/gcm.h"
#include "mbedtls/platform_util.h"
#include "mbedtls/sha256.h"

#if defined(__GNUC__) || defined(__clang__)
#define NOINLINE __attribute__((noinline))
#else
#define NOINLINE
#endif

#ifdef LINK_SEAL_HOST_TEST
#define HOST_VIS
static int s_hmac_fail_after = -1;
void link_noise_set_hmac_fail_after(int n) { s_hmac_fail_after = n; }
#else
#define HOST_VIS static
#endif

/* ---- Primitives ---- */

void link_zeroize(void *buf, size_t len)
{
    if (buf && len > 0) mbedtls_platform_zeroize(buf, len);
}

bool link_ct_equal(const uint8_t *a, const uint8_t *b, size_t len)
{
    if (len == 0) return true;
    if (!a || !b) return false;
    return mbedtls_ct_memcmp(a, b, len) == 0;
}

bool link_is_all_zero(const uint8_t *buf, size_t len)
{
    uint8_t acc = 0;
    for (size_t i = 0; i < len; i++) acc |= buf[i];
    return acc == 0;
}

bool link_sha256_parts(const uint8_t *const *parts, const size_t *lens, size_t nparts,
                       uint8_t out[32])
{
    mbedtls_sha256_context ctx;
    mbedtls_sha256_init(&ctx);
    bool ok = mbedtls_sha256_starts(&ctx, 0) == 0;
    for (size_t i = 0; ok && i < nparts; i++) {
        if (lens[i] > 0) ok = mbedtls_sha256_update(&ctx, parts[i], lens[i]) == 0;
    }
    if (ok) ok = mbedtls_sha256_finish(&ctx, out) == 0;
    mbedtls_sha256_free(&ctx);
    return ok;
}

/* RFC 2104 HMAC-SHA256 directly over mbedtls_sha256 (zero heap allocations). */
bool link_hmac_sha256_parts(const uint8_t *key, size_t key_len,
                            const uint8_t *const *parts, const size_t *lens, size_t nparts,
                            uint8_t out[32])
{
#ifdef LINK_SEAL_HOST_TEST
    if (s_hmac_fail_after == 0) return false;
    if (s_hmac_fail_after > 0) s_hmac_fail_after--;
#endif
    uint8_t kblock[64];
    uint8_t pad[64];
    uint8_t inner[32];
    mbedtls_sha256_context ctx;
    bool ok = true;

    memset(kblock, 0, sizeof(kblock));
    if (key_len > 64) {
        ok = link_sha256_parts(&key, &key_len, 1, kblock);
    } else if (key_len > 0) {
        memcpy(kblock, key, key_len);
    }

    mbedtls_sha256_init(&ctx);
    if (ok) {
        for (size_t i = 0; i < 64; i++) pad[i] = kblock[i] ^ 0x36u;
        ok = mbedtls_sha256_starts(&ctx, 0) == 0 &&
             mbedtls_sha256_update(&ctx, pad, 64) == 0;
        for (size_t i = 0; ok && i < nparts; i++) {
            if (lens[i] > 0) ok = mbedtls_sha256_update(&ctx, parts[i], lens[i]) == 0;
        }
        if (ok) ok = mbedtls_sha256_finish(&ctx, inner) == 0;
    }
    if (ok) {
        for (size_t i = 0; i < 64; i++) pad[i] = kblock[i] ^ 0x5Cu;
        ok = mbedtls_sha256_starts(&ctx, 0) == 0 &&
             mbedtls_sha256_update(&ctx, pad, 64) == 0 &&
             mbedtls_sha256_update(&ctx, inner, 32) == 0 &&
             mbedtls_sha256_finish(&ctx, out) == 0;
    }
    mbedtls_sha256_free(&ctx);
    link_zeroize(kblock, sizeof(kblock));
    link_zeroize(pad, sizeof(pad));
    link_zeroize(inner, sizeof(inner));
    return ok;
}

bool link_hkdf_sha256(const uint8_t *salt, size_t salt_len,
                      const uint8_t *ikm, size_t ikm_len,
                      const uint8_t *info, size_t info_len,
                      uint8_t out[32])
{
    uint8_t zero_salt[32];
    uint8_t prk[32];
    const uint8_t *use_salt = salt;
    size_t use_salt_len = salt_len;
    if (!use_salt || use_salt_len == 0) {
        memset(zero_salt, 0, sizeof(zero_salt));
        use_salt = zero_salt;
        use_salt_len = sizeof(zero_salt);
    }
    bool ok = link_hmac_sha256_parts(use_salt, use_salt_len, &ikm, &ikm_len, 1, prk);
    if (ok) {
        uint8_t one = 0x01u;
        const uint8_t *parts[2] = { info, &one };
        size_t lens[2] = { info_len, 1 };
        ok = link_hmac_sha256_parts(prk, 32, parts, lens, 2, out);
    }
    link_zeroize(prk, sizeof(prk));
    if (!ok) link_zeroize(out, 32);
    return ok;
}

NOINLINE link_seal_err_t link_aes_gcm_encrypt(const uint8_t key[32], const uint8_t nonce[12],
                                              const uint8_t *ad, size_t ad_len,
                                              const uint8_t *pt, size_t pt_len,
                                              uint8_t *ct_out, uint8_t tag_out[16])
{
    mbedtls_gcm_context gcm;
    mbedtls_gcm_init(&gcm);
    int rc = mbedtls_gcm_setkey(&gcm, MBEDTLS_CIPHER_ID_AES, key, 256);
    if (rc == 0) {
        rc = mbedtls_gcm_crypt_and_tag(&gcm, MBEDTLS_GCM_ENCRYPT, pt_len,
                                       nonce, 12, ad, ad_len, pt, ct_out, 16, tag_out);
    }
    mbedtls_gcm_free(&gcm);
    return rc == 0 ? LINK_SEAL_OK : LINK_SEAL_ERR_BAD_SEAL;
}

NOINLINE link_seal_err_t link_aes_gcm_decrypt(const uint8_t key[32], const uint8_t nonce[12],
                                              const uint8_t *ad, size_t ad_len,
                                              const uint8_t *ct, size_t ct_len,
                                              const uint8_t tag[16], uint8_t *pt_out)
{
    mbedtls_gcm_context gcm;
    mbedtls_gcm_init(&gcm);
    int rc = mbedtls_gcm_setkey(&gcm, MBEDTLS_CIPHER_ID_AES, key, 256);
    if (rc == 0) {
        rc = mbedtls_gcm_auth_decrypt(&gcm, ct_len, nonce, 12, ad, ad_len,
                                      tag, 16, ct, pt_out);
    }
    mbedtls_gcm_free(&gcm);
    if (rc != 0) {
        if (pt_out && ct_len > 0) link_zeroize(pt_out, ct_len);
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    return LINK_SEAL_OK;
}

static int read_x25519_scalar(mbedtls_mpi *d, const uint8_t priv[32])
{
    uint8_t clamped[32];
    memcpy(clamped, priv, 32);
    clamped[0] &= 248u;
    clamped[31] &= 127u;
    clamped[31] |= 64u;
    int rc = mbedtls_mpi_read_binary_le(d, clamped, 32);
    link_zeroize(clamped, sizeof(clamped));
    return rc;
}

HOST_VIS NOINLINE link_seal_err_t link_x25519_public_key(const uint8_t priv[32], uint8_t pub_out[32])
{
    if (!priv || !pub_out) return LINK_SEAL_ERR_BAD_INVITE;
    mbedtls_ecp_group grp;
    mbedtls_mpi d;
    mbedtls_ecp_point Q;
    mbedtls_ecp_group_init(&grp);
    mbedtls_mpi_init(&d);
    mbedtls_ecp_point_init(&Q);

    size_t olen = 0;
    int rc = mbedtls_ecp_group_load(&grp, MBEDTLS_ECP_DP_CURVE25519);
    if (rc == 0) rc = read_x25519_scalar(&d, priv);
    if (rc == 0) rc = mbedtls_ecp_mul(&grp, &Q, &d, &grp.G, link_rand_mbedtls_cb, NULL);
    if (rc == 0) {
        rc = mbedtls_ecp_point_write_binary(&grp, &Q, MBEDTLS_ECP_PF_UNCOMPRESSED,
                                            &olen, pub_out, 32);
    }
    mbedtls_ecp_point_free(&Q);
    mbedtls_mpi_free(&d);
    mbedtls_ecp_group_free(&grp);
    if (rc != 0 || olen != 32) {
        link_zeroize(pub_out, 32);
        return LINK_SEAL_ERR_BAD_INVITE;
    }
    return LINK_SEAL_OK;
}

HOST_VIS NOINLINE link_seal_err_t link_x25519_dh(const uint8_t priv[32], const uint8_t pub[32],
                                                 uint8_t shared_out[32])
{
    if (!priv || !pub || !shared_out) return LINK_SEAL_ERR_BAD_INVITE;
    mbedtls_ecp_group grp;
    mbedtls_mpi d, z;
    mbedtls_ecp_point Q;
    mbedtls_ecp_group_init(&grp);
    mbedtls_mpi_init(&d);
    mbedtls_mpi_init(&z);
    mbedtls_ecp_point_init(&Q);

    int rc = mbedtls_ecp_group_load(&grp, MBEDTLS_ECP_DP_CURVE25519);
    if (rc == 0) rc = read_x25519_scalar(&d, priv);
    if (rc == 0) rc = mbedtls_ecp_point_read_binary(&grp, &Q, pub, 32);
    if (rc == 0) rc = mbedtls_ecdh_compute_shared(&grp, &z, &Q, &d, link_rand_mbedtls_cb, NULL);
    if (rc == 0) rc = mbedtls_mpi_write_binary_le(&z, shared_out, 32);

    mbedtls_ecp_point_free(&Q);
    mbedtls_mpi_free(&z);
    mbedtls_mpi_free(&d);
    mbedtls_ecp_group_free(&grp);

    if (rc != 0 || link_is_all_zero(shared_out, 32)) {
        link_zeroize(shared_out, 32);
        return LINK_SEAL_ERR_BAD_INVITE;
    }
    return LINK_SEAL_OK;
}

/* ---- Canonical Base64URL & hex ---- */

static bool b64url_calc_encoded_len(size_t raw_len, size_t *out_need)
{
    size_t groups = raw_len / 3u;
    size_t rem = raw_len % 3u;
    size_t tail = rem ? (rem + 1u) : 0u;
    if (groups > SIZE_MAX / 4u) return false;
    size_t base = groups * 4u;
    if (tail > SIZE_MAX - base) return false;
    *out_need = base + tail;
    return true;
}

bool link_b64url_encode(const uint8_t *in, size_t in_len, char *out, size_t out_cap, size_t *out_len)
{
    static const char tbl[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    if (out_len) *out_len = 0;
    if (!out || (in_len > 0 && !in)) return false;
    size_t need = 0;
    if (!b64url_calc_encoded_len(in_len, &need) || need > out_cap) return false;

    size_t i = 0, o = 0;
    while (in_len - i >= 3u) {
        uint32_t v = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8) | in[i + 2];
        out[o++] = tbl[(v >> 18) & 63u];
        out[o++] = tbl[(v >> 12) & 63u];
        out[o++] = tbl[(v >> 6) & 63u];
        out[o++] = tbl[v & 63u];
        i += 3u;
    }
    size_t rem = in_len - i;
    if (rem == 1u) {
        uint32_t v = (uint32_t)in[i] << 16;
        out[o++] = tbl[(v >> 18) & 63u];
        out[o++] = tbl[(v >> 12) & 63u];
    } else if (rem == 2u) {
        uint32_t v = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8);
        out[o++] = tbl[(v >> 18) & 63u];
        out[o++] = tbl[(v >> 12) & 63u];
        out[o++] = tbl[(v >> 6) & 63u];
    }
    if (o < out_cap) out[o] = '\0';
    if (out_len) *out_len = o;
    return true;
}

static int b64url_val(uint8_t c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-') return 62;
    if (c == '_') return 63;
    return -1;
}

bool link_b64url_decode(const char *in, size_t in_len, uint8_t *out, size_t out_cap, size_t *out_len)
{
    if (out_len) *out_len = 0;
    if (!in || !out || in_len == 0 || (in_len & 3u) == 1u) return false;
    size_t rem = in_len & 3u;
    size_t dec_len = (in_len / 4u) * 3u + (rem ? rem - 1u : 0u);
    if (dec_len > out_cap) return false;

    size_t i = 0, o = 0;
    while (in_len - i >= 4u) {
        int a = b64url_val((uint8_t)in[i]);
        int b = b64url_val((uint8_t)in[i + 1]);
        int c = b64url_val((uint8_t)in[i + 2]);
        int d = b64url_val((uint8_t)in[i + 3]);
        if ((a | b | c | d) < 0) {
            link_zeroize(out, o);
            return false;
        }
        uint32_t v = ((uint32_t)a << 18) | ((uint32_t)b << 12) | ((uint32_t)c << 6) | (uint32_t)d;
        out[o++] = (uint8_t)(v >> 16);
        out[o++] = (uint8_t)(v >> 8);
        out[o++] = (uint8_t)v;
        i += 4u;
    }
    if (rem == 2u) {
        int a = b64url_val((uint8_t)in[i]);
        int b = b64url_val((uint8_t)in[i + 1]);
        if ((a | b) < 0 || (b & 0x0F) != 0) { /* canonical check */
            link_zeroize(out, o);
            return false;
        }
        out[o++] = (uint8_t)(((uint32_t)a << 2) | ((uint32_t)b >> 4));
    } else if (rem == 3u) {
        int a = b64url_val((uint8_t)in[i]);
        int b = b64url_val((uint8_t)in[i + 1]);
        int c = b64url_val((uint8_t)in[i + 2]);
        if ((a | b | c) < 0 || (c & 0x03) != 0) { /* canonical check */
            link_zeroize(out, o);
            return false;
        }
        uint32_t v = ((uint32_t)a << 10) | ((uint32_t)b << 4) | ((uint32_t)c >> 2);
        out[o++] = (uint8_t)(v >> 8);
        out[o++] = (uint8_t)v;
    }
    if (out_len) *out_len = o;
    return true;
}

bool link_hex_encode(const uint8_t *in, size_t in_len, char *out, size_t out_cap)
{
    static const char hex[] = "0123456789abcdef";
    if (!out || out_cap == 0 || (in_len > 0 && !in)) return false;
    if (in_len > (out_cap - 1u) / 2u) return false;
    for (size_t i = 0; i < in_len; i++) {
        out[i * 2] = hex[in[i] >> 4];
        out[i * 2 + 1] = hex[in[i] & 0x0F];
    }
    out[in_len * 2] = '\0';
    return true;
}

bool link_hex_decode_lower(const char *in, size_t in_len, uint8_t *out, size_t out_cap, size_t *out_len)
{
    if (out_len) *out_len = 0;
    if (!in || !out || (in_len & 1u) != 0u) return false;
    size_t n = in_len / 2u;
    if (n > out_cap) return false;
    for (size_t i = 0; i < n; i++) {
        uint8_t hi = (uint8_t)in[i * 2];
        uint8_t lo = (uint8_t)in[i * 2 + 1];
        int hv = (hi >= '0' && hi <= '9') ? (hi - '0') : (hi >= 'a' && hi <= 'f') ? (hi - 'a' + 10) : -1;
        int lv = (lo >= '0' && lo <= '9') ? (lo - '0') : (lo >= 'a' && lo <= 'f') ? (lo - 'a' + 10) : -1;
        if ((hv | lv) < 0) {
            link_zeroize(out, i);
            return false;
        }
        out[i] = (uint8_t)((hv << 4) | lv);
    }
    if (out_len) *out_len = n;
    return true;
}

bool link_validate_ascii(const char *s, size_t len)
{
    if (!s || len == 0 || len > 255) return false;
    for (size_t i = 0; i < len; i++) {
        uint8_t c = (uint8_t)s[i];
        if (c == 0 || c > 0x7F) return false;
    }
    return true;
}

bool link_validate_agent_name(const char *s, size_t len)
{
    if (!s || len < 1 || len > LINK_NOISE_AGENT_NAME_MAX) return false;
    for (size_t i = 0; i < len; i++) {
        uint8_t c = (uint8_t)s[i];
        if (c < 0x20 || c > 0x7E) return false;
    }
    return true;
}

/* ---- Invite & prologue ---- */

link_seal_err_t link_invite_format(const uint8_t psk[32], char out[LINK_NOISE_INVITE_STR_LEN + 1])
{
    if (!psk || !out) return LINK_SEAL_ERR_BAD_INVITE;
    memcpy(out, LINK_NOISE_INVITE_PREFIX, 4);
    size_t n = 0;
    if (!link_b64url_encode(psk, 32, out + 4, LINK_NOISE_INVITE_B64_LEN + 1, &n) ||
        n != LINK_NOISE_INVITE_B64_LEN) {
        return LINK_SEAL_ERR_BAD_INVITE;
    }
    out[LINK_NOISE_INVITE_STR_LEN] = '\0';
    return LINK_SEAL_OK;
}

HOST_VIS link_seal_err_t link_invite_parse(const char *invite, size_t invite_len, uint8_t psk_out[32])
{
    if (!invite || !psk_out || invite_len != LINK_NOISE_INVITE_STR_LEN ||
        memcmp(invite, LINK_NOISE_INVITE_PREFIX, 4) != 0) {
        return LINK_SEAL_ERR_BAD_INVITE;
    }
    size_t n = 0;
    if (!link_b64url_decode(invite + 4, LINK_NOISE_INVITE_B64_LEN, psk_out, 32, &n) || n != 32) {
        link_zeroize(psk_out, 32);
        return LINK_SEAL_ERR_BAD_INVITE;
    }
    return LINK_SEAL_OK;
}

link_seal_err_t link_invite_derive_id(const uint8_t psk[32], uint8_t id_out[LINK_NOISE_INVITE_ID_BYTES])
{
    if (!psk || !id_out) return LINK_SEAL_ERR_BAD_INVITE;
    uint8_t hash[32];
    const uint8_t *parts[2] = { (const uint8_t *)"molty/1 invite", psk };
    size_t lens[2] = { 14, 32 };
    if (!link_sha256_parts(parts, lens, 2, hash)) return LINK_SEAL_ERR_BAD_INVITE;
    memcpy(id_out, hash, LINK_NOISE_INVITE_ID_BYTES);
    link_zeroize(hash, sizeof(hash));
    return LINK_SEAL_OK;
}

HOST_VIS link_seal_err_t link_noise_build_prologue(const char *device_id, size_t device_id_len,
                                                   const uint8_t invite_id[LINK_NOISE_INVITE_ID_BYTES],
                                                   uint8_t *out, size_t out_cap, size_t *out_len)
{
    if (out_len) *out_len = 0;
    if (!link_validate_ascii(device_id, device_id_len) || !invite_id || !out) {
        return LINK_SEAL_ERR_BAD_INVITE;
    }
    size_t need = 12u + 1u + device_id_len + 1u + LINK_NOISE_INVITE_ID_BYTES;
    if (out_cap < need) return LINK_SEAL_ERR_NO_SPACE;
    size_t p = 0;
    memcpy(out + p, "molty-pair/1", 12); p += 12;
    out[p++] = 0x00u;
    memcpy(out + p, device_id, device_id_len); p += device_id_len;
    out[p++] = 0x00u;
    memcpy(out + p, invite_id, LINK_NOISE_INVITE_ID_BYTES);
    if (out_len) *out_len = need;
    return LINK_SEAL_OK;
}

/* ---- Noise NNpsk0 internal helpers ---- */

static bool noise_hkdf(const uint8_t ck[32], const uint8_t *ikm, size_t ikm_len,
                       uint8_t out1[32], uint8_t out2[32], uint8_t *out3)
{
    uint8_t temp_key[32];
    bool ok = link_hmac_sha256_parts(ck, 32, &ikm, &ikm_len, 1, temp_key);
    if (ok) {
        uint8_t b1 = 0x01u;
        const uint8_t *p1 = &b1;
        size_t l1 = 1;
        ok = link_hmac_sha256_parts(temp_key, 32, &p1, &l1, 1, out1);
    }
    if (ok) {
        uint8_t b2 = 0x02u;
        const uint8_t *p2[2] = { out1, &b2 };
        size_t l2[2] = { 32, 1 };
        ok = link_hmac_sha256_parts(temp_key, 32, p2, l2, 2, out2);
    }
    if (ok && out3) {
        uint8_t b3 = 0x03u;
        const uint8_t *p3[2] = { out2, &b3 };
        size_t l3[2] = { 32, 1 };
        ok = link_hmac_sha256_parts(temp_key, 32, p3, l3, 2, out3);
    }
    link_zeroize(temp_key, sizeof(temp_key));
    if (!ok) {
        link_zeroize(out1, 32);
        link_zeroize(out2, 32);
        if (out3) link_zeroize(out3, 32);
    }
    return ok;
}

static void noise_make_nonce(uint64_t n, uint8_t nonce[12])
{
    memset(nonce, 0, 4);
    for (int i = 0; i < 8; i++) nonce[11 - i] = (uint8_t)(n >> (i * 8));
}

HOST_VIS link_seal_err_t link_noise_aead_encrypt(const uint8_t key[32], uint64_t nonce,
                                                 const uint8_t *ad, size_t ad_len,
                                                 const uint8_t *pt, size_t pt_len,
                                                 uint8_t *out_ct_tag)
{
    uint8_t iv[12];
    noise_make_nonce(nonce, iv);
    link_seal_err_t err = link_aes_gcm_encrypt(key, iv, ad, ad_len, pt, pt_len,
                                               out_ct_tag, out_ct_tag + pt_len);
    return err == LINK_SEAL_OK ? LINK_SEAL_OK : LINK_SEAL_ERR_BAD_INVITE;
}

static bool noise_mix_hash(uint8_t h[32], const uint8_t *data, size_t len)
{
    uint8_t next[32];
    const uint8_t *parts[2] = { h, data };
    size_t lens[2] = { 32, len };
    bool ok = link_sha256_parts(parts, lens, 2, next);
    if (ok) memcpy(h, next, 32);
    link_zeroize(next, sizeof(next));
    return ok;
}

static bool noise_mix_key(uint8_t ck[32], uint8_t k[32], uint64_t *n,
                          const uint8_t *ikm, size_t ikm_len)
{
    uint8_t nck[32], nk[32];
    bool ok = noise_hkdf(ck, ikm, ikm_len, nck, nk, NULL);
    if (ok) {
        memcpy(ck, nck, 32);
        memcpy(k, nk, 32);
        *n = 0;
    }
    link_zeroize(nck, sizeof(nck));
    link_zeroize(nk, sizeof(nk));
    return ok;
}

static bool noise_mix_key_and_hash(uint8_t ck[32], uint8_t h[32], uint8_t k[32], uint64_t *n,
                                   const uint8_t *ikm, size_t ikm_len)
{
    uint8_t nck[32], temph[32], nk[32];
    bool ok = noise_hkdf(ck, ikm, ikm_len, nck, temph, nk);
    if (ok) ok = noise_mix_hash(h, temph, 32);
    if (ok) {
        memcpy(ck, nck, 32);
        memcpy(k, nk, 32);
        *n = 0;
    }
    link_zeroize(nck, sizeof(nck));
    link_zeroize(temph, sizeof(temph));
    link_zeroize(nk, sizeof(nk));
    return ok;
}

typedef struct {
    uint8_t h[32];
    uint8_t ck[32];
    uint8_t k[32];
    uint8_t re_pub[32];
    uint64_t n;
} noise_hs_t;

static link_seal_err_t noise_resp_read_m1(noise_hs_t *hs,
                                          const uint8_t psk[32],
                                          const uint8_t *prologue, size_t prologue_len,
                                          const uint8_t *m1, size_t m1_len,
                                          uint8_t *m1_pt_out, size_t m1_pt_cap, size_t *m1_pt_len)
{
    if (m1_pt_len) *m1_pt_len = 0;
    if (!hs || !psk || !m1 || m1_len < 48u || m1_len > LINK_SCHEMA_MAX_PAIR_M1_BYTES) {
        return LINK_SEAL_ERR_BAD_INVITE;
    }
    size_t ct1_len = m1_len - 32u;
    size_t pt1_len = ct1_len - 16u;
    if (pt1_len > m1_pt_cap || (pt1_len > 0 && !m1_pt_out)) return LINK_SEAL_ERR_NO_SPACE;

    memset(hs, 0, sizeof(*hs));
    memcpy(hs->h, LINK_NOISE_PROTOCOL_NAME, 32);
    memcpy(hs->ck, hs->h, 32);
    if (!noise_mix_hash(hs->h, prologue, prologue_len)) goto fail;

    /* <- psk, e */
    if (!noise_mix_key_and_hash(hs->ck, hs->h, hs->k, &hs->n, psk, 32)) goto fail;
    memcpy(hs->re_pub, m1, 32);
    if (!noise_mix_hash(hs->h, hs->re_pub, 32)) goto fail;
    if (!noise_mix_key(hs->ck, hs->k, &hs->n, hs->re_pub, 32)) goto fail;

    uint8_t iv[12];
    noise_make_nonce(hs->n++, iv);
    if (link_aes_gcm_decrypt(hs->k, iv, hs->h, 32, m1 + 32, pt1_len,
                             m1 + 32 + pt1_len, m1_pt_out) != LINK_SEAL_OK) {
        goto fail;
    }
    if (!noise_mix_hash(hs->h, m1 + 32, ct1_len)) goto fail;
    if (m1_pt_len) *m1_pt_len = pt1_len;
    return LINK_SEAL_OK;

fail:
    link_zeroize(hs, sizeof(*hs));
    if (m1_pt_out && pt1_len > 0) link_zeroize(m1_pt_out, pt1_len);
    return LINK_SEAL_ERR_BAD_INVITE;
}

static link_seal_err_t noise_resp_write_m2(noise_hs_t *hs,
                                           const uint8_t *m2_pt, size_t m2_pt_len,
                                           const uint8_t *e_priv_opt,
                                           uint8_t *m2_out, size_t m2_cap, size_t *m2_len,
                                           uint8_t h_out[32], uint8_t k1_out[32], uint8_t k2_out[32])
{
    if (m2_len) *m2_len = 0;
    if (!hs || !m2_out || !h_out || !k1_out || !k2_out || (m2_pt_len > 0 && !m2_pt)) {
        if (hs) link_zeroize(hs, sizeof(*hs));
        return LINK_SEAL_ERR_BAD_INVITE;
    }
    if (m2_cap < 48u || m2_pt_len > m2_cap - 48u) {
        link_zeroize(hs, sizeof(*hs));
        return LINK_SEAL_ERR_NO_SPACE;
    }

    uint8_t e_priv[32], e_pub[32], dh[32];
    bool m2_written = false;
    link_seal_err_t err = LINK_SEAL_ERR_BAD_INVITE;

    /* -> e, ee */
    if (e_priv_opt) {
        memcpy(e_priv, e_priv_opt, 32);
    } else if (!link_rand_fill(e_priv, 32)) {
        err = LINK_SEAL_ERR_NO_ENTROPY;
        goto cleanup;
    }
    if (link_x25519_public_key(e_priv, e_pub) != LINK_SEAL_OK) goto cleanup;
    if (!noise_mix_hash(hs->h, e_pub, 32)) goto cleanup;
    if (!noise_mix_key(hs->ck, hs->k, &hs->n, e_pub, 32)) goto cleanup;

    if (link_x25519_dh(e_priv, hs->re_pub, dh) != LINK_SEAL_OK) goto cleanup;
    if (!noise_mix_key(hs->ck, hs->k, &hs->n, dh, 32)) goto cleanup;
    link_zeroize(dh, sizeof(dh));

    memcpy(m2_out, e_pub, 32);
    m2_written = true;
    if (link_noise_aead_encrypt(hs->k, hs->n++, hs->h, 32, m2_pt, m2_pt_len, m2_out + 32) != LINK_SEAL_OK) {
        goto cleanup;
    }
    if (!noise_mix_hash(hs->h, m2_out + 32, m2_pt_len + 16u)) goto cleanup;
    if (!noise_hkdf(hs->ck, NULL, 0, k1_out, k2_out, NULL)) goto cleanup;

    memcpy(h_out, hs->h, 32);
    if (m2_len) *m2_len = 48u + m2_pt_len;
    err = LINK_SEAL_OK;

cleanup:
    link_zeroize(hs, sizeof(*hs));
    link_zeroize(e_priv, sizeof(e_priv));
    link_zeroize(dh, sizeof(dh));
    if (err != LINK_SEAL_OK) {
        link_zeroize(h_out, 32);
        link_zeroize(k1_out, 32);
        link_zeroize(k2_out, 32);
        if (m2_written) link_zeroize(m2_out, 48u + m2_pt_len);
    }
    return err;
}

#ifdef LINK_SEAL_HOST_TEST
link_seal_err_t link_noise_resp_handshake_raw(const uint8_t psk[32],
                                              const uint8_t *prologue, size_t prologue_len,
                                              const uint8_t *m1, size_t m1_len,
                                              uint8_t *m1_pt_out, size_t m1_pt_cap, size_t *m1_pt_len,
                                              const uint8_t *m2_pt, size_t m2_pt_len,
                                              const uint8_t *e_priv_opt,
                                              uint8_t *m2_out, size_t m2_cap, size_t *m2_len,
                                              uint8_t h_out[32], uint8_t k1_out[32], uint8_t k2_out[32])
{
    noise_hs_t hs;
    link_seal_err_t err = noise_resp_read_m1(&hs, psk, prologue, prologue_len,
                                             m1, m1_len, m1_pt_out, m1_pt_cap, m1_pt_len);
    if (err != LINK_SEAL_OK) return err;
    return noise_resp_write_m2(&hs, m2_pt, m2_pt_len, e_priv_opt,
                               m2_out, m2_cap, m2_len, h_out, k1_out, k2_out);
}
#endif

/* ---- Key derivations ---- */

static bool derive_root_core(const uint8_t h[32], const uint8_t k1[32], const uint8_t k2[32],
                             uint8_t root_out[32], uint8_t kid_out[8], char kid_hex_out[17],
                             uint8_t k_conf_out[32], uint8_t k_rcpt_out[32],
                             uint8_t *k_sc_opt, uint8_t *k_notes_opt)
{
    uint8_t ikm[64], kid_hash[32];
    memcpy(ikm, k1, 32);
    memcpy(ikm + 32, k2, 32);

    bool ok = link_hkdf_sha256(h, 32, ikm, 64, (const uint8_t *)"molty/1 root", 12, root_out);
    link_zeroize(ikm, sizeof(ikm));
    if (ok) {
        const uint8_t *kp[2] = { (const uint8_t *)"molty/1 kid", h };
        size_t kl[2] = { 11, 32 };
        ok = link_sha256_parts(kp, kl, 2, kid_hash);
    }
    if (ok) {
        memcpy(kid_out, kid_hash, 8);
        ok = link_hex_encode(kid_out, 8, kid_hex_out, 17) &&
             link_hkdf_sha256(NULL, 0, root_out, 32, (const uint8_t *)"molty/1 confirm", 15, k_conf_out) &&
             link_hkdf_sha256(NULL, 0, root_out, 32, (const uint8_t *)"molty/1 receipt", 15, k_rcpt_out);
        if (ok && k_sc_opt) {
            ok = link_hkdf_sha256(NULL, 0, root_out, 32, (const uint8_t *)"molty/1 sc", 10, k_sc_opt);
        }
        if (ok && k_notes_opt) {
            ok = link_hkdf_sha256(NULL, 0, root_out, 32, (const uint8_t *)"molty/1 notes", 13, k_notes_opt);
        }
    }
    link_zeroize(kid_hash, sizeof(kid_hash));
    if (!ok) {
        link_zeroize(root_out, 32);
        link_zeroize(kid_out, 8);
        link_zeroize(kid_hex_out, 17);
        link_zeroize(k_conf_out, 32);
        link_zeroize(k_rcpt_out, 32);
        if (k_sc_opt) link_zeroize(k_sc_opt, 32);
        if (k_notes_opt) link_zeroize(k_notes_opt, 32);
    }
    return ok;
}

#ifdef LINK_SEAL_HOST_TEST
link_seal_err_t link_seal_derive_root(const uint8_t h[32], const uint8_t k1[32],
                                      const uint8_t k2[32], link_derived_keys_t *out)
{
    if (!h || !k1 || !k2 || !out) return LINK_SEAL_ERR_BAD_INVITE;
    return derive_root_core(h, k1, k2, out->root, out->kid, out->kid_hex,
                            out->k_conf, out->k_rcpt, out->k_sc, out->k_notes)
               ? LINK_SEAL_OK
               : LINK_SEAL_ERR_BAD_INVITE;
}
#endif

#ifdef LINK_SEAL_HOST_TEST
static bool s_fail_hkdf = false;
void link_noise_set_fail_hkdf(bool fail) { s_fail_hkdf = fail; }
#endif

link_seal_err_t link_seal_derive_session_keys(const uint8_t root[32], const uint8_t sc[16],
                                              uint8_t k_a2d[32], uint8_t k_d2a[32])
{
    if (!root || !sc || !k_a2d || !k_d2a) return LINK_SEAL_ERR_BAD_SEAL;
#ifdef LINK_SEAL_HOST_TEST
    if (s_fail_hkdf) {
        link_zeroize(k_a2d, 32);
        link_zeroize(k_d2a, 32);
        return LINK_SEAL_ERR_BAD_SEAL;
    }
#endif
    if (!link_hkdf_sha256(sc, 16, root, 32, (const uint8_t *)"molty/1 a2d", 11, k_a2d) ||
        !link_hkdf_sha256(sc, 16, root, 32, (const uint8_t *)"molty/1 d2a", 11, k_d2a)) {
        link_zeroize(k_a2d, 32);
        link_zeroize(k_d2a, 32);
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    return LINK_SEAL_OK;
}

link_seal_err_t link_seal_derive_msg_key(const uint8_t k_dir[32], const uint8_t n[16],
                                         uint8_t k_msg[32])
{
    if (!k_dir || !n || !k_msg) return LINK_SEAL_ERR_BAD_SEAL;
    if (!link_hkdf_sha256(n, 16, k_dir, 32, (const uint8_t *)"molty/1 msg", 11, k_msg)) {
        link_zeroize(k_msg, 32);
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    return LINK_SEAL_OK;
}

link_seal_err_t link_seal_derive_sc_key(const uint8_t root[32], uint8_t k_sc[32])
{
    if (!root || !k_sc) return LINK_SEAL_ERR_BAD_SEAL;
    if (!link_hkdf_sha256(NULL, 0, root, 32, (const uint8_t *)"molty/1 sc", 10, k_sc)) {
        link_zeroize(k_sc, 32);
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    return LINK_SEAL_OK;
}

/* ---- High-level board responder pairing ---- */

static bool compute_confirm_tag(const uint8_t k_conf[32], const uint8_t h[32],
                                const uint8_t crid[16], uint8_t tag_out[32])
{
    const uint8_t *parts[3] = { (const uint8_t *)"molty/1 confirm", h, crid };
    size_t lens[3] = { 15, 32, 16 };
    return link_hmac_sha256_parts(k_conf, 32, parts, lens, 3, tag_out);
}

static bool compute_receipt_tag(const uint8_t k_rcpt[32], const uint8_t h[32],
                                const uint8_t crid[16], uint8_t decision,
                                const uint8_t kid[8], uint8_t tag_out[32])
{
    const uint8_t *parts[5] = { (const uint8_t *)"molty/1 receipt", h, crid, &decision, kid };
    size_t lens[5] = { 15, 32, 16, 1, 8 };
    return link_hmac_sha256_parts(k_rcpt, 32, parts, lens, 5, tag_out);
}

/* Parse strict {"name": "<1..32 printable ASCII>"} using caller's JSON workspace. */
static bool parse_m1_agent_name(const uint8_t *pt, size_t pt_len,
                                void *json_ws, size_t json_ws_cap,
                                char name_out[LINK_NOISE_AGENT_NAME_MAX + 1],
                                size_t *name_len_out)
{
    lj_doc_t doc;
    if (lj_parse_ex(pt, pt_len, json_ws, json_ws_cap, LINK_SCHEMA_MAX_JSON_VALUES, true, &doc) != LJ_OK) {
        return false;
    }
    bool ok = false;
    const lj_val_t *root = lj_val(&doc, doc.root);
    if (root && root->u.list.count == 1) {
        uint32_t n_idx = lj_obj_get(&doc, doc.root, "name", 4);
        const lj_val_t *nv = lj_val(&doc, n_idx);
        if (nv && nv->type == LJ_STRING) {
            const char *np = (const char *)lj_str_ptr(&doc, nv->u.str.off);
            if (link_validate_agent_name(np, nv->u.str.len)) {
                memcpy(name_out, np, nv->u.str.len);
                name_out[nv->u.str.len] = '\0';
                *name_len_out = nv->u.str.len;
                ok = true;
            }
        }
    }
    lj_doc_release(&doc);
    return ok;
}

static link_seal_err_t resp_accept_impl(link_noise_resp_t *resp,
                                        const char *invite, size_t invite_len,
                                        const char *device_id, size_t device_id_len,
                                        const char *m1_b64, size_t m1_b64_len,
                                        const uint8_t sc[LINK_SEAL_SC_BYTES],
                                        const uint8_t *e_priv_opt,
                                        link_seal_scratch_t *scratch,
                                        char *out_m2_b64, size_t out_m2_cap, size_t *out_m2_len)
{
    if (out_m2_len) *out_m2_len = 0;
    if (!resp || !sc || !scratch || !scratch->json_ws || !out_m2_b64) {
        return LINK_SEAL_ERR_BAD_INVITE;
    }
    link_noise_resp_abort(resp);

    /* Enforce shared pairing m1 size limit before any invite/base64/Noise work. */
    if (!m1_b64 || m1_b64_len == 0 || m1_b64_len > LINK_SCHEMA_MAX_PAIR_M1_B64) {
        return LINK_SEAL_ERR_BAD_INVITE;
    }

    uint8_t psk[32], inv_id[8];
    uint8_t m2_raw[LINK_NOISE_M2_RAW_LEN];
    uint8_t h[32], k1[32], k2[32];
    char sc_b64[23];
    uint8_t m2_pt[31]; /* {"sc":"<22 chars>"} */
    char agent_name[LINK_NOISE_AGENT_NAME_MAX + 1] = {0};
    size_t agent_name_len = 0;
    noise_hs_t hs;
    size_t m1_pt_len = 0, m2_len = 0;
    memset(&hs, 0, sizeof(hs));

    link_seal_err_t err = link_invite_parse(invite, invite_len, psk);
    if (err != LINK_SEAL_OK) goto cleanup;

    size_t prologue_len = 0;
    err = link_invite_derive_id(psk, inv_id);
    if (err != LINK_SEAL_OK) goto cleanup;
    err = link_noise_build_prologue(device_id, device_id_len, inv_id,
                                    scratch->ad_buf, sizeof(scratch->ad_buf), &prologue_len);
    if (err != LINK_SEAL_OK) goto cleanup;

    size_t m1_len = 0;
    size_t m1_cap = LINK_SCHEMA_MAX_PAIR_M1_BYTES < sizeof(scratch->raw_buf)
                        ? LINK_SCHEMA_MAX_PAIR_M1_BYTES
                        : sizeof(scratch->raw_buf);
    if (!link_b64url_decode(m1_b64, m1_b64_len, scratch->raw_buf, m1_cap, &m1_len)) {
        err = LINK_SEAL_ERR_BAD_INVITE;
        goto cleanup;
    }

    err = noise_resp_read_m1(&hs, psk, scratch->ad_buf, prologue_len,
                             scratch->raw_buf, m1_len,
                             scratch->pt_buf, sizeof(scratch->pt_buf), &m1_pt_len);
    if (err != LINK_SEAL_OK) goto cleanup;

    if (!parse_m1_agent_name(scratch->pt_buf, m1_pt_len, scratch->json_ws,
                             scratch->json_ws_cap, agent_name, &agent_name_len)) {
        err = LINK_SEAL_ERR_BAD_INVITE;
        goto cleanup;
    }

    size_t sc_b64_len = 0;
    if (!link_b64url_encode(sc, 16, sc_b64, sizeof(sc_b64), &sc_b64_len) || sc_b64_len != 22) {
        err = LINK_SEAL_ERR_BAD_INVITE;
        goto cleanup;
    }
    memcpy(m2_pt, "{\"sc\":\"", 7);
    memcpy(m2_pt + 7, sc_b64, 22);
    memcpy(m2_pt + 29, "\"}", 2);

    err = noise_resp_write_m2(&hs, m2_pt, sizeof(m2_pt), e_priv_opt,
                              m2_raw, sizeof(m2_raw), &m2_len, h, k1, k2);
    if (err != LINK_SEAL_OK) goto cleanup;

    if (!derive_root_core(h, k1, k2, resp->root, resp->kid, resp->kid_hex,
                          resp->k_conf, resp->k_rcpt, NULL, NULL)) {
        link_noise_resp_abort(resp);
        err = LINK_SEAL_ERR_BAD_INVITE;
        goto cleanup;
    }

    size_t m2_b64_len = 0;
    if (!link_b64url_encode(m2_raw, m2_len, out_m2_b64, out_m2_cap, &m2_b64_len)) {
        link_noise_resp_abort(resp);
        err = LINK_SEAL_ERR_NO_SPACE;
        goto cleanup;
    }
    if (out_m2_len) *out_m2_len = m2_b64_len;

    resp->stage = LINK_RESP_OFFERED;
    memcpy(resp->name, agent_name, agent_name_len + 1u);
    memcpy(resp->h, h, 32);
    err = LINK_SEAL_OK;

cleanup:
    link_zeroize(&hs, sizeof(hs));
    link_zeroize(psk, sizeof(psk));
    link_zeroize(agent_name, sizeof(agent_name));
    link_zeroize(m2_pt, sizeof(m2_pt));
    link_zeroize(m2_raw, sizeof(m2_raw));
    size_t wipe_len = m1_pt_len <= sizeof(scratch->pt_buf) ? m1_pt_len : sizeof(scratch->pt_buf);
    link_zeroize(scratch->pt_buf, wipe_len);
    link_zeroize(h, sizeof(h));
    link_zeroize(k1, sizeof(k1));
    link_zeroize(k2, sizeof(k2));
    return err;
}

link_seal_err_t link_noise_resp_accept(link_noise_resp_t *resp,
                                       const char *invite, size_t invite_len,
                                       const char *device_id, size_t device_id_len,
                                       const char *m1_b64, size_t m1_b64_len,
                                       const uint8_t sc[LINK_SEAL_SC_BYTES],
                                       link_seal_scratch_t *scratch,
                                       char *out_m2_b64, size_t out_m2_cap, size_t *out_m2_len)
{
    return resp_accept_impl(resp, invite, invite_len, device_id, device_id_len,
                            m1_b64, m1_b64_len, sc, NULL, scratch,
                            out_m2_b64, out_m2_cap, out_m2_len);
}

#ifdef LINK_SEAL_HOST_TEST
link_seal_err_t link_noise_resp_accept_det(link_noise_resp_t *resp,
                                           const char *invite, size_t invite_len,
                                           const char *device_id, size_t device_id_len,
                                           const char *m1_b64, size_t m1_b64_len,
                                           const uint8_t sc[LINK_SEAL_SC_BYTES],
                                           const uint8_t *e_priv_opt,
                                           link_seal_scratch_t *scratch,
                                           char *out_m2_b64, size_t out_m2_cap, size_t *out_m2_len)
{
    return resp_accept_impl(resp, invite, invite_len, device_id, device_id_len,
                            m1_b64, m1_b64_len, sc, e_priv_opt, scratch,
                            out_m2_b64, out_m2_cap, out_m2_len);
}
#endif

link_seal_err_t link_noise_resp_verify_confirm(link_noise_resp_t *resp,
                                               const char *confirm_b64, size_t confirm_len)
{
    if (!resp || resp->stage != LINK_RESP_OFFERED) return LINK_SEAL_ERR_BAD_SEAL;
    uint8_t raw[LINK_NOISE_CONFIRM_BYTES];
    size_t dec_len = 0;
    if (!link_b64url_decode(confirm_b64, confirm_len, raw, sizeof(raw), &dec_len) ||
        dec_len != LINK_NOISE_CONFIRM_BYTES) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    uint8_t expected[32];
    bool ok = compute_confirm_tag(resp->k_conf, resp->h, raw, expected) &&
              link_ct_equal(raw + 16, expected, 32);
    link_zeroize(expected, sizeof(expected));
    if (!ok) {
        link_zeroize(raw, sizeof(raw));
        return LINK_SEAL_ERR_BAD_SEAL;
    }

    memcpy(resp->crid, raw, 16);
    link_zeroize(raw, sizeof(raw));
    link_zeroize(resp->k_conf, sizeof(resp->k_conf));
    resp->stage = LINK_RESP_CONFIRMED;
    return LINK_SEAL_OK;
}

link_seal_err_t link_noise_resp_receipt(link_noise_resp_t *resp, bool approved,
                                        char out_rcpt_b64[LINK_NOISE_RECEIPT_B64_LEN + 1])
{
    if (!resp || resp->stage != LINK_RESP_CONFIRMED || !out_rcpt_b64) {
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    uint8_t raw[LINK_NOISE_RECEIPT_BYTES];
    raw[0] = approved ? 0x01u : 0x00u;
    size_t n = 0;
    if (!compute_receipt_tag(resp->k_rcpt, resp->h, resp->crid, raw[0], resp->kid, raw + 1) ||
        !link_b64url_encode(raw, sizeof(raw), out_rcpt_b64, LINK_NOISE_RECEIPT_B64_LEN + 1, &n) ||
        n != LINK_NOISE_RECEIPT_B64_LEN) {
        link_zeroize(raw, sizeof(raw));
        return LINK_SEAL_ERR_BAD_SEAL;
    }
    out_rcpt_b64[LINK_NOISE_RECEIPT_B64_LEN] = '\0';
    link_zeroize(raw, sizeof(raw));

    link_zeroize(resp->k_rcpt, sizeof(resp->k_rcpt));
    link_zeroize(resp->h, sizeof(resp->h));
    link_zeroize(resp->crid, sizeof(resp->crid));
    if (!approved) link_zeroize(resp->root, sizeof(resp->root));
    resp->stage = LINK_RESP_DONE;
    return LINK_SEAL_OK;
}

void link_noise_resp_abort(link_noise_resp_t *resp)
{
    if (!resp) return;
    link_zeroize(resp, sizeof(*resp));
    resp->stage = LINK_RESP_NONE;
}
