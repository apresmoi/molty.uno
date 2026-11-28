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
/** The speaker's blocks' making so far, us (wraps): the frame rate lab's w_audio (its task runs on the sim's core, above
 *  it). */
extern volatile uint32_t rhythm_busy_us;
/** The frame rate lab's `aprio` (fps_lab_dev.c): the speaker's task's priority while it plays (0: its own, 4). */
extern volatile int rhythm_prio;
/* the link's commands (cap "rhythm": boards with a speaker) */
esp_err_t rhythm_cmd_play(const cJSON *args, cJSON **out);
esp_err_t rhythm_cmd_set(const cJSON *args, cJSON **out);
esp_err_t rhythm_cmd_stop(const cJSON *args, cJSON **out);
/* the tone player's (wave.h; cap "wave": boards with a speaker), on the same speaker */
esp_err_t wave_cmd_play(const cJSON *args, cJSON **out);
esp_err_t wave_cmd_set(const cJSON *args, cJSON **out);
esp_err_t wave_cmd_stop(const cJSON *args, cJSON **out);
