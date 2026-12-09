/*
 * SPDX-License-Identifier: MIT
 *
 * local_voice_proto.h - the direct link between Molty and the phone app's voice box on the same
 * network (docs/AGENT-LINK.md "Direct voice link"). Plain C over link_noise.h's primitives, no
 * ESP-IDF: test/host/local_voice_test.c drives both ends of it.
 *
 * Molty dials the phone (TCP, LV_PORT). Every record is a 2-byte big-endian length, then its bytes.
 *   Molty -> phone  hello    "MLV1" | nm (16 random bytes)
 *   phone -> Molty  reply    np (16 random bytes) | HMAC(K, LV_LABEL " phone" | nm | np)
 *   Molty -> phone  confirm  HMAC(K, LV_LABEL " molty" | nm | np)
 * K is the 32-byte voice key Molty keeps in NVS and shows only on its local console (/api/link
 * voice_key). Each side proves K before the other sends anything: Molty never streams to a phone
 * that did not, the phone never takes audio from a Molty that did not.
 * Then every record is sealed: AES-256-GCM under HKDF(salt nm | np, K, LV_LABEL " m2p" / " p2m"),
 * nonce = 4 zero bytes | a 64-bit big-endian counter per direction from 0, no associated data.
 * A sealed record's plaintext is one type byte then its body: LV_TEXT (a JSON message) or
 * LV_AUDIO (an audio frame in the device framing: JSON header, '\n', PCM16 @16 kHz).
 */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define LV_PORT          47811
#define LV_LABEL         "molty-local-voice/1"
#define LV_KEY_BYTES     32
#define LV_NONCE_BYTES   16
#define LV_TAG_BYTES     32
#define LV_GCM_TAG       16
#define LV_HELLO_BYTES   (4 + LV_NONCE_BYTES)
#define LV_REPLY_BYTES   (LV_NONCE_BYTES + LV_TAG_BYTES)
#define LV_RECORD_MAX    (16384 + 600)          /* one audio frame (16 KB of PCM, its header) sealed */
#define LV_RECORD_IN_MAX 0xFFFF                 /* a record at most (its 2-byte length): a long command, an atlas.load */
#define LV_TEXT          'T'
#define LV_AUDIO         'A'

typedef struct {
    uint8_t k_tx[32], k_rx[32];
    uint64_t n_tx, n_rx;
} lv_session_t;

/** Molty's first record. */
void lv_hello(const uint8_t nm[LV_NONCE_BYTES], uint8_t out[LV_HELLO_BYTES]);
/** The phone: checks the hello and writes its reply. False: not a hello. */
bool lv_reply(const uint8_t key[LV_KEY_BYTES], const uint8_t *hello, size_t n,
              const uint8_t np[LV_NONCE_BYTES], uint8_t out[LV_REPLY_BYTES]);
/** Molty: checks the phone's reply (it knows K), writes the confirm, opens the session. */
bool lv_client_accept(const uint8_t key[LV_KEY_BYTES], const uint8_t nm[LV_NONCE_BYTES],
                      const uint8_t *reply, size_t n, uint8_t confirm[LV_TAG_BYTES], lv_session_t *s);
/** The phone: checks Molty's confirm, opens the session. */
bool lv_server_accept(const uint8_t key[LV_KEY_BYTES], const uint8_t nm[LV_NONCE_BYTES],
                      const uint8_t np[LV_NONCE_BYTES], const uint8_t *confirm, size_t n, lv_session_t *s);
/** Seals type | body into out (body length + 1 + LV_GCM_TAG bytes). Returns its length, 0 on error. */
size_t lv_seal(lv_session_t *s, uint8_t type, const uint8_t *body, size_t n, uint8_t *out, size_t cap);
/** Opens a sealed record in place: *type and *body (into rec), returns the body length, -1 when forged / replayed. */
int lv_open(lv_session_t *s, uint8_t *rec, size_t n, uint8_t *type, const uint8_t **body);
/** Parses the voice key's 64 lowercase hex characters. */
bool lv_key_parse(const char *hex, uint8_t key[LV_KEY_BYTES]);
