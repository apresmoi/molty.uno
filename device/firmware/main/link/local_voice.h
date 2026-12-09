/*
 * SPDX-License-Identifier: MIT
 *
 * local_voice.h - the direct voice link to the phone app's voice box on the same network
 * (docs/AGENT-LINK.md "Direct voice link"; the wire: local_voice_proto.h).
 *
 * When the phone answers on this network and proves the voice key, it can run whole turns over this
 * link: it says {"t":"hello","turns":true}, then Molty's shake goes to it instead of the relay, and its
 * commands (listen adopt, listen_stop, say with its audio, mood, scenes) come back here and are
 * answered here. Those jobs never touch the relay, so a turn works with no internet at all. Until the
 * phone takes turns (or once the link drops), the relay runs them, and Molty still tees each mic
 * frame here so the phone hears it sooner; the phone keeps whichever copy of a frame comes first.
 */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "cJSON.h"

/** Starts the link's task (after link_identity_init and the network). No mic: does nothing. */
esp_err_t local_voice_init(void);
/** Audio task: a 100 ms chunk of listen `job` (at most; the end may be shorter or empty), as it fills. Never blocks
 *  on the network: dropped when the link is down or behind (the relay's copy covers it). */
void local_voice_frame(const char *job, const int16_t *pcm, size_t n, bool end);
/** The phone proved the key and the link is up now. Any task. */
bool local_voice_connected(void);
/** The link is up and the phone runs turns over it (its hello said so). Any task. */
bool local_voice_takes_turns(void);
/** One JSON message to the phone (a command's answer, an event). Any task; ESP_ERR_INVALID_STATE when down. */
esp_err_t local_voice_send_json(const cJSON *j);
/** Adds {"direct":{"connected","turns","peer"?,"stack_free"}} to the local console's link state. */
void local_voice_status(cJSON *j);
