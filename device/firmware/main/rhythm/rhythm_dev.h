/*
 * SPDX-License-Identifier: MIT
 *
 * rhythm_dev.h: the beat player's device side (rhythm_dev.c; the shared part is rhythm.h).
 */
#pragma once
#include <stdbool.h>
#include "cJSON.h"
#include "esp_err.h"

esp_err_t rhythm_dev_init(void);
/** The audio task, between its jobs, while rhythm_wants_speaker(): plays until it ends or job_waiting() says a job
 *  wants the speaker (it fades and gives way). */
void rhythm_dev_play(bool (*job_waiting)(void));
/** The frame rate lab's `fill` (fps_lab_dev.c): the speaker's block made in parts of this many samples, the player's
 *  lock let go between them; 0 the block whole. */
extern volatile int rhythm_fill_part;
/* the link's commands (cap "rhythm": boards with a speaker) */
esp_err_t rhythm_cmd_play(const cJSON *args, cJSON **out);
esp_err_t rhythm_cmd_set(const cJSON *args, cJSON **out);
esp_err_t rhythm_cmd_stop(const cJSON *args, cJSON **out);
/* the tone player's (wave.h; cap "wave": boards with a speaker), on the same speaker */
esp_err_t wave_cmd_play(const cJSON *args, cJSON **out);
esp_err_t wave_cmd_set(const cJSON *args, cJSON **out);
esp_err_t wave_cmd_stop(const cJSON *args, cJSON **out);
