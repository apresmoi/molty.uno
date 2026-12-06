/* SPDX-License-Identifier: MIT
 * link_noise.h - Noise_NNpsk0_25519_AESGCM_SHA256 responder, mbedTLS crypto
 * primitives, canonical base64url, invites, and Molty E2E key derivations. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "link_seal.h"

#define LINK_NOISE_PROTOCOL_NAME "Noise_NNpsk0_25519_AESGCM_SHA256"
#define LINK_NOISE_INVITE_PREFIX "mi1."
#define LINK_NOISE_INVITE_B64_LEN 43u
#define LINK_NOISE_INVITE_STR_LEN (4u + LINK_NOISE_INVITE_B64_LEN) /* 47 */
#define LINK_NOISE_INVITE_ID_BYTES 8u
#define LINK_NOISE_PROLOGUE_MAX (12u + 1u + 255u + 1u + 8u) /* 277 */
#define LINK_NOISE_AGENT_NAME_MAX 32u
#define LINK_NOISE_CONFIRM_BYTES 48u
#define LINK_NOISE_RECEIPT_BYTES 33u
#define LINK_NOISE_RECEIPT_B64_LEN 44u
#define LINK_NOISE_M2_RAW_LEN (32u + 31u + 16u) /* 79 bytes for {"sc":"<22>"} */
#define LINK_NOISE_M2_B64_LEN 106u

/* ---- Low-level mbedTLS primitives (zero heap on hot path) ---- */

void link_zeroize(void *buf, size_t len);
bool link_ct_equal(const uint8_t *a, const uint8_t *b, size_t len);
bool link_is_all_zero(const uint8_t *buf, size_t len);

bool link_sha256_parts(const uint8_t *const *parts, const size_t *lens, size_t nparts,
                       uint8_t out[32]);
bool link_hmac_sha256_parts(const uint8_t *key, size_t key_len,
                            const uint8_t *const *parts, const size_t *lens, size_t nparts,
                            uint8_t out[32]);
bool link_hkdf_sha256(const uint8_t *salt, size_t salt_len,
                      const uint8_t *ikm, size_t ikm_len,
                      const uint8_t *info, size_t info_len,
                      uint8_t out[32]);

link_seal_err_t link_aes_gcm_encrypt(const uint8_t key[32], const uint8_t nonce[12],
                                     const uint8_t *ad, size_t ad_len,
                                     const uint8_t *pt, size_t pt_len,
                                     uint8_t *ct_out, uint8_t tag_out[16]);

link_seal_err_t link_aes_gcm_decrypt(const uint8_t key[32], const uint8_t nonce[12],
                                     const uint8_t *ad, size_t ad_len,
                                     const uint8_t *ct, size_t ct_len,
                                     const uint8_t tag[16], uint8_t *pt_out);

/* ---- Canonical Base64URL and lowercase hex (zero heap) ---- */

bool link_b64url_encode(const uint8_t *in, size_t in_len, char *out, size_t out_cap, size_t *out_len);
bool link_b64url_decode(const char *in, size_t in_len, uint8_t *out, size_t out_cap, size_t *out_len);

bool link_hex_encode(const uint8_t *in, size_t in_len, char *out, size_t out_cap);
bool link_hex_decode_lower(const char *in, size_t in_len, uint8_t *out, size_t out_cap, size_t *out_len);

bool link_validate_ascii(const char *s, size_t len);
bool link_validate_agent_name(const char *s, size_t len);

/* ---- Invite & key derivation helpers ---- */

link_seal_err_t link_invite_format(const uint8_t psk[32], char out[LINK_NOISE_INVITE_STR_LEN + 1]);
link_seal_err_t link_invite_derive_id(const uint8_t psk[32], uint8_t id_out[LINK_NOISE_INVITE_ID_BYTES]);

link_seal_err_t link_seal_derive_session_keys(const uint8_t root[32], const uint8_t sc[16],
                                              uint8_t k_a2d[32], uint8_t k_d2a[32]);
link_seal_err_t link_seal_derive_msg_key(const uint8_t k_dir[32], const uint8_t n[16],
                                         uint8_t k_msg[32]);
link_seal_err_t link_seal_derive_sc_key(const uint8_t root[32], uint8_t k_sc[32]);

/* ---- High-level board responder pairing state machine ---- */

typedef enum {
    LINK_RESP_NONE = 0,
    LINK_RESP_OFFERED = 1,
    LINK_RESP_CONFIRMED = 2,
    LINK_RESP_DONE = 3,
} link_resp_stage_t;

typedef struct {
    link_resp_stage_t stage;
    char    name[LINK_NOISE_AGENT_NAME_MAX + 1];
    uint8_t h[32];
    uint8_t kid[8];
    char    kid_hex[17];
    uint8_t root[32];
    uint8_t k_conf[32];
    uint8_t k_rcpt[32];
    uint8_t crid[16];
} link_noise_resp_t;

/* Accept m1, validate agent name, produce m2, derive pairing keys.
 * Draws a fresh 32-byte ephemeral key from link_rand_fill.
 * Caller must reject a second pending offer before calling this; it clears resp first. */
link_seal_err_t link_noise_resp_accept(link_noise_resp_t *resp,
                                       const char *invite, size_t invite_len,
                                       const char *device_id, size_t device_id_len,
                                       const char *m1_b64, size_t m1_b64_len,
                                       const uint8_t sc[LINK_SEAL_SC_BYTES],
                                       link_seal_scratch_t *scratch,
                                       char *out_m2_b64, size_t out_m2_cap, size_t *out_m2_len);

/* Verify confirm message (crid || HMAC_K_conf). Bad tag leaves resp untouched. */
link_seal_err_t link_noise_resp_verify_confirm(link_noise_resp_t *resp,
                                               const char *confirm_b64, size_t confirm_len);

/* Sign receipt (0x01 or 0x00 || HMAC_K_rcpt). Erases k_rcpt/h/crid (and root if !approved). */
link_seal_err_t link_noise_resp_receipt(link_noise_resp_t *resp, bool approved,
                                        char out_rcpt_b64[LINK_NOISE_RECEIPT_B64_LEN + 1]);

/* Abort pending pairing and zeroize all secrets. */
void link_noise_resp_abort(link_noise_resp_t *resp);

#ifdef LINK_SEAL_HOST_TEST
/* ---- Host fixture & differential-test-only entry points ---- */

/* Fault-injection hook for testing HKDF/session-derivation failure paths. */
void link_noise_set_fail_hkdf(bool fail);

typedef struct {
    uint8_t root[32];
    uint8_t kid[8];
    char    kid_hex[17];
    uint8_t k_conf[32];
    uint8_t k_rcpt[32];
    uint8_t k_sc[32];
    uint8_t k_notes[32];
} link_derived_keys_t;

link_seal_err_t link_x25519_public_key(const uint8_t priv[32], uint8_t pub_out[32]);
link_seal_err_t link_x25519_dh(const uint8_t priv[32], const uint8_t pub[32],
                               uint8_t shared_out[32]);
link_seal_err_t link_invite_parse(const char *invite, size_t invite_len, uint8_t psk_out[32]);
link_seal_err_t link_noise_build_prologue(const char *device_id, size_t device_id_len,
                                          const uint8_t invite_id[LINK_NOISE_INVITE_ID_BYTES],
                                          uint8_t *out, size_t out_cap, size_t *out_len);
link_seal_err_t link_seal_derive_root(const uint8_t h[32], const uint8_t k1[32],
                                      const uint8_t k2[32], link_derived_keys_t *out);
link_seal_err_t link_noise_aead_encrypt(const uint8_t key[32], uint64_t nonce,
                                        const uint8_t *ad, size_t ad_len,
                                        const uint8_t *pt, size_t pt_len,
                                        uint8_t *out_ct_tag);
link_seal_err_t link_noise_resp_handshake_raw(const uint8_t psk[32],
                                              const uint8_t *prologue, size_t prologue_len,
                                              const uint8_t *m1, size_t m1_len,
                                              uint8_t *m1_pt_out, size_t m1_pt_cap, size_t *m1_pt_len,
                                              const uint8_t *m2_pt, size_t m2_pt_len,
                                              const uint8_t *e_priv_opt,
                                              uint8_t *m2_out, size_t m2_cap, size_t *m2_len,
                                              uint8_t h_out[32], uint8_t k1_out[32], uint8_t k2_out[32]);
link_seal_err_t link_noise_resp_accept_det(link_noise_resp_t *resp,
                                           const char *invite, size_t invite_len,
                                           const char *device_id, size_t device_id_len,
                                           const char *m1_b64, size_t m1_b64_len,
                                           const uint8_t sc[LINK_SEAL_SC_BYTES],
                                           const uint8_t *e_priv_opt,
                                           link_seal_scratch_t *scratch,
                                           char *out_m2_b64, size_t out_m2_cap, size_t *out_m2_len);

/* Inject HMAC failure after n successful calls (-1 disables injection). */
void link_noise_set_hmac_fail_after(int n);
#endif
