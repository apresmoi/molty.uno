/* SPDX-License-Identifier: MIT
 * link_e2e.h - board-side E2E state, one blob writer, private pairing,
 * per-boot sessions, private dispatcher allowlist, and sealed event router. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "cJSON.h"
#include "esp_err.h"
#include "link_noise.h"
#include "link_protocol.h"
#include "link_seal.h"

#define LINK_E2E_NVS_NS            "link_e2e"
#define LINK_E2E_NVS_KEY           "state"
#define LINK_E2E_MIGRATED_KEY      "e2e_migrated"
#define LINK_E2E_BLOB_MAX          700u
#define LINK_E2E_INVITE_TTL_US     (15LL * 60LL * 1000000LL)
#define LINK_E2E_REVEAL_TTL_US     (60LL * 1000000LL)
#define LINK_E2E_SESSION_ROLL_US   (5LL * 60LL * 1000000LL)
#define LINK_E2E_PAIR_TIMEOUT_US   (110LL * 1000000LL)

typedef enum {
    LINK_E2E_MODE_LEGACY = 0,
    LINK_E2E_MODE_PRIVATE = 1,
} link_e2e_mode_t;

typedef struct {
    uint8_t kid[LINK_SEAL_KID_BYTES];
    uint8_t root[LINK_SEAL_KEY_BYTES];
    char    name[LINK_NOISE_AGENT_NAME_MAX + 1];
    int64_t paired_at;
    bool    relay_revoked;
} link_e2e_slot_t;

typedef struct {
    link_e2e_mode_t mode;
    size_t          count;
    link_e2e_slot_t slots[LINK_SEAL_MAX_SLOTS];
} link_e2e_state_t;

typedef struct {
    uint8_t kid[LINK_SEAL_KID_BYTES];
    uint8_t rid[LINK_SEAL_RID_BYTES];
    char    job[129];
    char    title[41];
    char    labels[5][15];
    int32_t colors[5];
    int     n_options;
    unsigned timeout_ms;
} link_e2e_ask_req_t;

typedef struct {
    esp_err_t (*send_json)(const cJSON *j);
    bool      (*is_connected)(void);
    bool      (*image_valid)(void);
    const char *(*device_id)(void);
    int64_t   (*now_us)(void);
    bool      (*can_accept_pair)(void);
    bool      (*has_touch)(void);
    void      (*on_enter_private)(void);
    esp_err_t (*on_show_pair_prompt)(const char *name, bool switching_to_private);
    void      (*on_close_pair_prompt)(int pick);
    void      (*on_uncertain_restart)(void);
    esp_err_t (*on_show_cmd)(const char *text, size_t len, int wpm, const link_mark_t *marks, int nmarks);
    esp_err_t (*on_open_private_ask)(const link_e2e_ask_req_t *req);
    void      (*on_cancel_ask_for_kid)(const uint8_t kid[LINK_SEAL_KID_BYTES]);
    esp_err_t (*on_private_status)(cJSON **out);
    esp_err_t (*on_dispatch_cmd)(const char *name, const cJSON *args, cJSON **result);
    void      (*on_diag)(bool important, const char *msg);
} link_e2e_ops_t;

/* Pure blob encode/decode (versioned, CRC-32 checked, < 1 KiB). */
bool link_e2e_blob_encode(const link_e2e_state_t *st, uint8_t *out, size_t cap, size_t *out_len);
bool link_e2e_blob_decode(const uint8_t *in, size_t len, link_e2e_state_t *out);

/* Lifecycle. had_existing_link must be checked BEFORE link_identity_init() creates a new key. */
esp_err_t link_e2e_init(bool had_existing_link, const link_e2e_ops_t *ops);
void      link_e2e_deinit(void);

/* Special mood id for "working" (matches CUTE_N_MOODS). */
#define LINK_MOOD_WORKING 7

/* Iterative JSON nesting pre-check before recursive cJSON_ParseWithOpts on link_task. */
#define LINK_JSON_PARSE_MAX_DEPTH 24u
static inline bool link_json_nesting_ok(const char *data, size_t len, unsigned max_depth)
{
    if (!data || max_depth == 0) return false;
    unsigned depth = 0;
    bool in_str = false;
    bool esc = false;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)data[i];
        if (c == 0) return false;
        if (in_str) {
            if (esc) { esc = false; continue; }
            if (c == '\\') { esc = true; continue; }
            if (c == '"') { in_str = false; }
            continue;
        }
        if (c == '"') { in_str = true; continue; }
        if (c == '{' || c == '[') {
            if (++depth > max_depth) return false;
        } else if (c == '}' || c == ']') {
            if (depth == 0) return false;
            depth--;
        }
    }
    return !in_str && depth == 0;
}

/* Resolve a cue name (mood including "working", or shared action) to (act, id). */
bool link_cue_resolve(const char *name, size_t len, bool *out_act, int8_t *out_id);

/* Mode & health queries (safe from any task). */
bool            link_e2e_is_private(void);
link_e2e_mode_t link_e2e_mode(void);
bool            link_e2e_storage_ok(void);
bool            link_e2e_uncertain(void);
uint32_t        link_e2e_display_gen(void);
size_t          link_e2e_slot_count(void);
bool            link_e2e_slot_exists(const uint8_t kid[LINK_SEAL_KID_BYTES]);
const char     *link_e2e_invite_id(void); /* 16 hex chars, or "" if none */

/* Periodic tick on link_task: session roll (5 min), invite TTL (15 min), pairing timeout (110 s). */
void link_e2e_tick(void);

/* Invite management & 60 s owner reveal window. */
esp_err_t link_e2e_invite_rotate(void);
void      link_e2e_invite_reveal_grant(void);
esp_err_t link_e2e_invite_get(char out_invite[LINK_NOISE_INVITE_STR_LEN + 1],
                              char out_id[17], int *out_expires_in_s);
void      link_e2e_invite_burn(const char *invite_id_hex);

/* Private pairing responder (link_task). */
bool link_e2e_pair_active(void);
bool link_e2e_pair_prompt_shown(void);
void link_e2e_pair_request(const cJSON *frame);
void link_e2e_pair_confirm(const cJSON *frame);
void link_e2e_pair_decide(bool accept, const char *reason);
void link_e2e_pair_cancel(void);

/* Private command handling (link_task). Returns true if handled (private mode, sealed, or sc.get). */
bool link_e2e_handle_cmd(const cJSON *frame);

/* Sealed ask answer & private event emission (link_task). */
void link_e2e_emit_ask_answer(const uint8_t kid[LINK_SEAL_KID_BYTES],
                              const uint8_t rid[LINK_SEAL_RID_BYTES],
                              const char *relay_job,
                              int index, const char *label, const char *reason);
void link_e2e_emit_sealed_event(const uint8_t kid[LINK_SEAL_KID_BYTES],
                                const uint8_t rid[LINK_SEAL_RID_BYTES],
                                const char *event_name, const cJSON *data);

/* Local owner actions (serialized through the one blob writer). */
esp_err_t link_e2e_revoke_kid(const char *kid_hex);
esp_err_t link_e2e_forget_local(void);
esp_err_t link_e2e_set_legacy(void);

/* Populate local GET /api/link fields: mode, image_valid, agents (never roots, never invite). */
void link_e2e_status_json(cJSON *j);

/* Exact PSRAM workspace bytes allocated by link_e2e_init. */
size_t link_e2e_workspace_bytes(void);

#ifdef LINK_SEAL_HOST_TEST
/* Host-test helpers for deterministic session roll and queued writer testing. */
esp_err_t link_e2e_force_session_roll(const uint8_t *new_sc_opt);
void      link_e2e_current_sc(uint8_t out_sc[LINK_SEAL_SC_BYTES]);
esp_err_t link_e2e_enqueue_revoke_async(const char *kid_hex);
void      link_e2e_drain_writer(void);
#endif
