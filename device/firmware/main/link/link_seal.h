/* SPDX-License-Identifier: MIT
 * link_seal.h - board-side E2E encryption module for Molty.
 *
 * Implements the board's role: wire format constants, error codes, per-boot
 * session keys, sc.get responder, sealed request open, sealed reply/event seal,
 * replay window, and outbound event sequence counters. Zero heap on hot path. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "link_cjson.h"

#define LINK_SEAL_BLOB_VERSION    0x01u
#define LINK_SEAL_DIR_A2D         0x01u
#define LINK_SEAL_DIR_D2A         0x02u

#define LINK_SEAL_KIND_REQUEST    0x01u
#define LINK_SEAL_KIND_ACK        0x02u
#define LINK_SEAL_KIND_RESULT     0x03u
#define LINK_SEAL_KIND_EVENT      0x04u
#define LINK_SEAL_KIND_FINAL      0x05u

#define LINK_SEAL_PAD_BLOCK       64u
#define LINK_SEAL_HEADER_BYTES    42u
#define LINK_SEAL_GCM_TAG_BYTES   16u
#define LINK_SEAL_BLOB_OVERHEAD   (LINK_SEAL_HEADER_BYTES + LINK_SEAL_GCM_TAG_BYTES) /* 58 */
#define LINK_SEAL_MAX_PLAINTEXT   33792u /* 528 * 64 */
#define LINK_SEAL_MAX_BLOB        (LINK_SEAL_MAX_PLAINTEXT + LINK_SEAL_BLOB_OVERHEAD) /* 33850 */
#define LINK_SEAL_MAX_BLOB_B64    45134u /* ceil(33850 * 4 / 3) */

#define LINK_SEAL_KEY_BYTES       32u
#define LINK_SEAL_KID_BYTES       8u
#define LINK_SEAL_SC_BYTES        16u
#define LINK_SEAL_NONCE_BYTES     16u
#define LINK_SEAL_RID_BYTES       16u
#define LINK_SEAL_REPLAY_SET_MAX  128u
#define LINK_SEAL_MAX_SLOTS       8u

typedef enum {
    LINK_SEAL_OK = 0,
    LINK_SEAL_ERR_BAD_SEAL,
    LINK_SEAL_ERR_BAD_INVITE,
    LINK_SEAL_ERR_TOO_LARGE,
    LINK_SEAL_ERR_REPLAY,
    LINK_SEAL_ERR_STALE_SESSION,
    LINK_SEAL_ERR_BUSY,
    LINK_SEAL_ERR_PRIVATE_MODE,
    LINK_SEAL_ERR_NOT_CONFIRMED,
    LINK_SEAL_ERR_NO_ENTROPY,
    LINK_SEAL_ERR_NO_SPACE,
} link_seal_err_t;

/* Canonical wire error code string ("bad_seal", "replay", ...). */
const char *link_seal_err_str(link_seal_err_t err);

/* ---- Caller-owned reusable workspace (zero heap churn on hot path) ---- */

typedef struct {
    uint8_t raw_buf[LINK_SEAL_MAX_BLOB];      /* decoded blob or padded/encrypted work buffer */
    uint8_t pt_buf[LINK_SEAL_MAX_PLAINTEXT];  /* decrypted or canonicalized plaintext */
    uint8_t ad_buf[584];                      /* associated data or Noise prologue */
    void   *json_ws;                          /* caller-provided JSON parse workspace */
    size_t  json_ws_cap;
} link_seal_scratch_t;

/* Exact worst-case JSON workspace bytes needed for any sealed request/reply within shared limits. */
size_t link_seal_json_ws_bytes(void);

/* ---- Board slot descriptor (in-RAM view of a paired slot) ---- */

typedef struct {
    uint8_t kid[LINK_SEAL_KID_BYTES];
    uint8_t root[LINK_SEAL_KEY_BYTES];
} link_seal_slot_t;

/* ---- Per-boot session state (current + previous sc and cached per-slot traffic keys) ---- */

typedef struct {
    uint8_t sc[LINK_SEAL_SC_BYTES];
    uint8_t k_a2d[LINK_SEAL_MAX_SLOTS][LINK_SEAL_KEY_BYTES];
    uint8_t k_d2a[LINK_SEAL_MAX_SLOTS][LINK_SEAL_KEY_BYTES];
    uint8_t slot_valid[LINK_SEAL_MAX_SLOTS];
} link_seal_sess_epoch_t;

typedef struct {
    link_seal_sess_epoch_t cur;
    link_seal_sess_epoch_t prev;
    bool has_prev;
    int64_t seq_out[LINK_SEAL_MAX_SLOTS]; /* per-slot outbound event seq in current session */
} link_seal_session_t;

/* Initialize session with a fresh random sc from link_rand_fill. */
link_seal_err_t link_seal_session_init(link_seal_session_t *sess);

/* Derive and atomically install traffic keys for slot_idx under cur (and prev, if present). */
link_seal_err_t link_seal_session_bind_slot(link_seal_session_t *sess, size_t slot_idx,
                                            const uint8_t root[LINK_SEAL_KEY_BYTES]);

/* Clear and zeroize cached keys and sequence counter for a revoked/removed slot. */
void link_seal_session_drop_slot(link_seal_session_t *sess, size_t slot_idx);

/* Move already-derived session keys and sequence counter from src_idx to dst_idx, zeroizing src_idx. */
void link_seal_session_move_slot(link_seal_session_t *sess, size_t dst_idx, size_t src_idx);

/* Atomically roll session: derive all active slots for a fresh sc before installing cur -> prev. */
link_seal_err_t link_seal_session_roll(link_seal_session_t *sess,
                                       const uint8_t roots[][LINK_SEAL_KEY_BYTES],
                                       const bool slot_active[], size_t slot_count);

/* Lookup cached k_a2d for (slot_idx, sc) in cur or prev epoch. Returns NULL if stale/unbound. */
const uint8_t *link_seal_session_k_a2d(const link_seal_session_t *sess, size_t slot_idx,
                                       const uint8_t sc[LINK_SEAL_SC_BYTES]);

/* Lookup cached k_d2a for slot_idx under the current session sc. */
const uint8_t *link_seal_session_k_d2a(const link_seal_session_t *sess, size_t slot_idx);

/* Allocate next outbound event seq (1, 2, 3, ...) for slot_idx in current session. */
link_seal_err_t link_seal_session_next_seq(link_seal_session_t *sess, size_t slot_idx, int64_t *out_seq);

/* Zeroize all keys inside session state. */
void link_seal_session_zeroize(link_seal_session_t *sess);

/* ---- sc.get responder ---- */

/* Strictly decode sc.get JSON {"kid": "...", "q": "..."} (exact two string keys).
 * Output pointers borrow from out_doc (inside json_ws); caller releases out_doc with lj_doc_release. */
link_seal_err_t link_seal_decode_sc_query(const uint8_t *raw, size_t raw_len,
                                          void *json_ws, size_t json_ws_cap,
                                          lj_doc_t *out_doc,
                                          const uint8_t **out_kid, size_t *out_kid_len,
                                          const uint8_t **out_q, size_t *out_q_len);

/* Compute authenticated sc.get answer {sc, t} for a slot.
 * q_b64[0..q_b64_len-1] must be canonical 16-byte base64url; out_sc_b64/out_t_b64 are 22 chars + NUL. */
link_seal_err_t link_seal_sc_answer(const char *device_id, size_t device_id_len,
                                    const uint8_t kid[LINK_SEAL_KID_BYTES],
                                    const uint8_t root[LINK_SEAL_KEY_BYTES],
                                    const char *q_b64, size_t q_b64_len,
                                    const uint8_t sc[LINK_SEAL_SC_BYTES],
                                    char out_sc_b64[23], char out_t_b64[23]);

/* ---- Sealed traffic blobs (board role: open requests, seal replies/events) ---- */

typedef struct {
    uint8_t  kind_byte;
    uint8_t  sc[LINK_SEAL_SC_BYTES];
    uint8_t  rid[LINK_SEAL_RID_BYTES];
    char     sc_b64[23];
    char     rid_b64[23];
    lj_doc_t doc;       /* parsed JSON object {"args": {...}, "rid": "..."} inside scratch->json_ws */
    uint32_t args_idx;  /* node index of "args" object within doc */
} link_seal_opened_req_t;

/* Peek header fields from a base64url request blob without decrypting (for slot/session lookup). */
link_seal_err_t link_seal_peek_header(const char *blob_b64, size_t blob_b64_len,
                                      uint8_t *out_kind,
                                      uint8_t out_kid[LINK_SEAL_KID_BYTES],
                                      uint8_t out_sc[LINK_SEAL_SC_BYTES]);

/* Hot-path open using pre-derived live-session k_a2d (1 HKDF + 1 GCM per message).
 * Caller must call link_seal_opened_req_release(out) after consuming out->doc. */
link_seal_err_t link_seal_open_request_kdir(const char *device_id, size_t device_id_len,
                                            const uint8_t kid[LINK_SEAL_KID_BYTES],
                                            const uint8_t k_a2d[LINK_SEAL_KEY_BYTES],
                                            const uint8_t expected_sc[LINK_SEAL_SC_BYTES],
                                            const char *name, size_t name_len,
                                            const char *blob_b64, size_t blob_b64_len,
                                            link_seal_scratch_t *scratch,
                                            link_seal_opened_req_t *out);

/* Wipe decoded request text from workspace and clear opened request struct. */
void link_seal_opened_req_release(link_seal_opened_req_t *req);

/* Hot-path board->agent reply/event seal using pre-derived session k_d2a.
 * Draws fresh 16-byte message salt from link_rand_fill and wipes JSON workspace before return. */
link_seal_err_t link_seal_reply_kdir(const char *device_id, size_t device_id_len,
                                     const uint8_t kid[LINK_SEAL_KID_BYTES],
                                     const uint8_t k_d2a[LINK_SEAL_KEY_BYTES],
                                     const uint8_t sc[LINK_SEAL_SC_BYTES],
                                     uint8_t kind_byte,
                                     const char *name, size_t name_len,
                                     const uint8_t rid[LINK_SEAL_RID_BYTES],
                                     const uint8_t *data_json, size_t data_json_len,
                                     link_seal_scratch_t *scratch,
                                     char *out_blob_b64, size_t out_cap, size_t *out_len);

/* ---- Replay window (per slot: current + previous session, 128 rids each = 4 KiB/slot) ---- */

typedef struct {
    uint8_t sc[LINK_SEAL_SC_BYTES];
    uint8_t rids[LINK_SEAL_REPLAY_SET_MAX][LINK_SEAL_RID_BYTES];
    uint16_t count;
} link_replay_set_t;

typedef struct {
    link_replay_set_t cur;
    link_replay_set_t prev;
    bool has_prev;
} link_replay_window_t;

void link_replay_init(link_replay_window_t *w, const uint8_t initial_sc[LINK_SEAL_SC_BYTES]);
link_seal_err_t link_replay_roll(link_replay_window_t *w, const uint8_t new_sc[LINK_SEAL_SC_BYTES]);
link_seal_err_t link_replay_check_and_reserve(link_replay_window_t *w,
                                              const uint8_t sc[LINK_SEAL_SC_BYTES],
                                              const uint8_t rid[LINK_SEAL_RID_BYTES]);

#ifdef LINK_SEAL_HOST_TEST
/* ---- Host fixture & differential-test-only entry points ---- */

uint8_t link_seal_reply_kind_from_name(const char *kind_name, size_t kind_len);

void link_seal_build_header(uint8_t kind_byte, const uint8_t kid[LINK_SEAL_KID_BYTES],
                            const uint8_t sc[LINK_SEAL_SC_BYTES],
                            const uint8_t n[LINK_SEAL_NONCE_BYTES],
                            uint8_t out[LINK_SEAL_HEADER_BYTES]);

bool link_seal_build_ad(uint8_t dir_byte,
                        const uint8_t *device_id, size_t device_id_len,
                        const uint8_t *name, size_t name_len,
                        const uint8_t bind[LINK_SEAL_RID_BYTES],
                        const uint8_t header[LINK_SEAL_HEADER_BYTES],
                        uint8_t *out, size_t out_cap, size_t *out_len);

link_seal_err_t link_seal_session_init_det(link_seal_session_t *sess, const uint8_t *sc_opt);
link_seal_err_t link_seal_session_roll_det(link_seal_session_t *sess, const uint8_t *new_sc_opt,
                                           const uint8_t roots[][LINK_SEAL_KEY_BYTES],
                                           const bool slot_active[], size_t slot_count);

link_seal_err_t link_seal_open_request(const char *device_id, size_t device_id_len,
                                       const uint8_t kid[LINK_SEAL_KID_BYTES],
                                       const uint8_t root[LINK_SEAL_KEY_BYTES],
                                       const char *name, size_t name_len,
                                       const char *blob_b64, size_t blob_b64_len,
                                       link_seal_scratch_t *scratch,
                                       link_seal_opened_req_t *out);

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
                                char *out_blob_b64, size_t out_cap, size_t *out_len);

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
                                         char *out_blob_b64, size_t out_cap, size_t *out_len);
#endif
