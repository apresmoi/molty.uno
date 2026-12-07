/*
 * SPDX-License-Identifier: MIT
 *
 * local_voice.h - the direct voice link to the phone app's voice box on the same network
 * (docs/AGENT-LINK.md "Direct voice link"; the wire: local_voice_proto.h).
 *
 * The relay stays in charge of every turn: it starts the listen, tells the box, and gets every mic
 * frame as before. When the phone answers on this network and proves the voice key, Molty also
 * sends it each mic frame straight away, and the phone's end of turn comes back straight to Molty.
 * The phone keeps whichever copy of a frame comes first, so a dead direct link loses nothing: the
 * relay's copy is already on its way.
 */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "cJSON.h"

/** Starts the link's task (after link_identity_init and the network). No mic: does nothing. */
esp_err_t local_voice_init(void);
/** Audio task: one mic frame of listen `job`, as it goes into the relay's uplink. Never blocks
 *  on the network: dropped when the link is down or behind (the relay's copy covers it). */
void local_voice_frame(const char *job, const int16_t *pcm, size_t n, bool end);
/** The phone proved the key and the link is up now. Any task. */
bool local_voice_connected(void);
/** Adds {"direct":{"connected","peer"?}} to the local console's link state. */
void local_voice_status(cJSON *j);
