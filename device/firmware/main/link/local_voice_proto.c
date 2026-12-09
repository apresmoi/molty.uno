/* SPDX-License-Identifier: MIT
 * local_voice_proto.c - the direct voice link's handshake and sealed records (local_voice_proto.h). */
#include "local_voice_proto.h"
#include "link_noise.h"
#include <string.h>

static bool tag(const uint8_t key[LV_KEY_BYTES], const char *who, const uint8_t nm[LV_NONCE_BYTES],
                const uint8_t np[LV_NONCE_BYTES], uint8_t out[LV_TAG_BYTES])
{
    static const char label[] = LV_LABEL " ";
    const uint8_t *parts[4] = {(const uint8_t *)label, (const uint8_t *)who, nm, np};
    const size_t lens[4] = {sizeof(label) - 1, strlen(who), LV_NONCE_BYTES, LV_NONCE_BYTES};
    return link_hmac_sha256_parts(key, LV_KEY_BYTES, parts, lens, 4, out);
}

static bool keys(const uint8_t key[LV_KEY_BYTES], const uint8_t nm[LV_NONCE_BYTES],
                 const uint8_t np[LV_NONCE_BYTES], bool molty, lv_session_t *s)
{
    static const char m2p[] = LV_LABEL " m2p", p2m[] = LV_LABEL " p2m";
    uint8_t salt[2 * LV_NONCE_BYTES];
    memcpy(salt, nm, LV_NONCE_BYTES);
    memcpy(salt + LV_NONCE_BYTES, np, LV_NONCE_BYTES);
    memset(s, 0, sizeof(*s));
    const bool ok = link_hkdf_sha256(salt, sizeof(salt), key, LV_KEY_BYTES, (const uint8_t *)m2p, sizeof(m2p) - 1,
                                     molty ? s->k_tx : s->k_rx) &&
                    link_hkdf_sha256(salt, sizeof(salt), key, LV_KEY_BYTES, (const uint8_t *)p2m, sizeof(p2m) - 1,
                                     molty ? s->k_rx : s->k_tx);
    if (!ok) link_zeroize(s, sizeof(*s));
    return ok;
}

void lv_hello(const uint8_t nm[LV_NONCE_BYTES], uint8_t out[LV_HELLO_BYTES])
{
    memcpy(out, "MLV1", 4);
    memcpy(out + 4, nm, LV_NONCE_BYTES);
}

bool lv_reply(const uint8_t key[LV_KEY_BYTES], const uint8_t *hello, size_t n,
              const uint8_t np[LV_NONCE_BYTES], uint8_t out[LV_REPLY_BYTES])
{
    if (n != LV_HELLO_BYTES || memcmp(hello, "MLV1", 4)) return false;
    memcpy(out, np, LV_NONCE_BYTES);
    return tag(key, "phone", hello + 4, np, out + LV_NONCE_BYTES);
}

bool lv_client_accept(const uint8_t key[LV_KEY_BYTES], const uint8_t nm[LV_NONCE_BYTES],
                      const uint8_t *reply, size_t n, uint8_t confirm[LV_TAG_BYTES], lv_session_t *s)
{
    uint8_t want[LV_TAG_BYTES];
    if (n != LV_REPLY_BYTES || !tag(key, "phone", nm, reply, want)) return false;
    const bool ok = link_ct_equal(want, reply + LV_NONCE_BYTES, LV_TAG_BYTES) &&
                    tag(key, "molty", nm, reply, confirm) && keys(key, nm, reply, true, s);
    link_zeroize(want, sizeof(want));
    return ok;
}

bool lv_server_accept(const uint8_t key[LV_KEY_BYTES], const uint8_t nm[LV_NONCE_BYTES],
                      const uint8_t np[LV_NONCE_BYTES], const uint8_t *confirm, size_t n, lv_session_t *s)
{
    uint8_t want[LV_TAG_BYTES];
    const bool ok = n == LV_TAG_BYTES && tag(key, "molty", nm, np, want) &&
                    link_ct_equal(want, confirm, LV_TAG_BYTES) && keys(key, nm, np, false, s);
    link_zeroize(want, sizeof(want));
    return ok;
}

static void nonce(uint64_t n, uint8_t out[12])
{
    memset(out, 0, 4);
    for (int i = 0; i < 8; i++) out[4 + i] = (uint8_t)(n >> (56 - 8 * i));
}

size_t lv_seal(lv_session_t *s, uint8_t type, const uint8_t *body, size_t n, uint8_t *out, size_t cap)
{
    if (n + 1 + LV_GCM_TAG > cap || n + 1 + LV_GCM_TAG > LV_RECORD_IN_MAX || s->n_tx == UINT64_MAX) return 0;
    uint8_t iv[12];
    nonce(s->n_tx, iv);
    out[0] = type;
    memmove(out + 1, body, n);
    if (link_aes_gcm_encrypt(s->k_tx, iv, NULL, 0, out, n + 1, out, out + n + 1) != LINK_SEAL_OK) return 0;
    s->n_tx++;
    return n + 1 + LV_GCM_TAG;
}

int lv_open(lv_session_t *s, uint8_t *rec, size_t n, uint8_t *type, const uint8_t **body)
{
    if (n < 1 + LV_GCM_TAG || n > LV_RECORD_IN_MAX || s->n_rx == UINT64_MAX) return -1;
    uint8_t iv[12];
    nonce(s->n_rx, iv);
    const size_t pt = n - LV_GCM_TAG;
    if (link_aes_gcm_decrypt(s->k_rx, iv, NULL, 0, rec, pt, rec + pt, rec) != LINK_SEAL_OK) return -1;
    s->n_rx++;
    *type = rec[0];
    *body = rec + 1;
    return (int)(pt - 1);
}

bool lv_key_parse(const char *hex, uint8_t key[LV_KEY_BYTES])
{
    size_t got = 0;
    return hex && strlen(hex) == 2 * LV_KEY_BYTES &&
           link_hex_decode_lower(hex, 2 * LV_KEY_BYTES, key, LV_KEY_BYTES, &got) && got == LV_KEY_BYTES;
}
