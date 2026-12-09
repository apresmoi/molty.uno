#pragma once
#include <stdbool.h>
#include "cJSON.h"
#include "esp_err.h"
#include <stddef.h>
#include <stdint.h>
esp_err_t link_audio_init(void);
esp_err_t link_audio_say(const cJSON *args, cJSON **result);
esp_err_t link_audio_listen(const cJSON *args, cJSON **result);
esp_err_t link_audio_listen_stop(const cJSON *args, cJSON **result);
/* Link task: the phone's {"t":"stt.turn_end","id","reason"?} by the direct voice link (local_voice.h):
 * ends that listen as the relay's listen_stop would (the relay's own, later, finds it ended), never a
 * held listen nor a shake's listen still waiting to be adopted. */
void link_audio_direct_turn_end(const cJSON *msg);
/* Link task: a say's audio frame, from the relay or (local) the phone; a job takes frames only from
 * the side that started it. */
esp_err_t link_audio_receive(const void *data, size_t len, bool local);
/* Link task: the direct voice link went down: the phone's own job (if one runs) is cancelled; the
 * relay's jobs carry on. The next turn goes by the relay. */
void link_audio_direct_down(void);
void link_audio_tick(void);
void link_audio_cancel(void);
/* Synchronously cancel audio, clear gesture holds, and discard all queued mic PCM for private mode. */
void link_audio_enter_private(void);
bool link_audio_busy(void);
/* Shake to talk (link_protocol.h): the sense task hands a shake over. False = not taken (no mic,
 * or the console's setting is off): the caller sends the plain shake event itself. Taken: the
 * link task starts the shake's listen when nothing else owns the device, and sends the shake
 * event (naming the listen, or plain). */
bool link_audio_shake(double peak_g, int reversals, unsigned ms);
/* A bound gesture's `talk` (gesture.h): the same listen as a shake's, whatever the shake
 * setting says; input names it on the shake event (gesture.h GESTURE_INPUT_NAMES). Any task.
 * False = no mic. */
bool link_audio_gesture_talk(const char *input);
/* A button bound to `hold` (gesture.h): pressed (down), the gesture's listen with no silence
 * end; let go, it stops and sends (as a tap's stop). Let go before the listen began: none.
 * Any task. */
void link_audio_hold(bool down, const char *input);
/* A recording is running (and for how long). Any task. */
bool link_audio_listening(uint32_t *age_ms);
/* A say is running with no audio received yet. Any task. */
bool link_audio_say_waiting(void);
/* Ends the running listen; what was recorded goes up, reason "tap". Any task. */
typedef enum { LINK_AUDIO_REQ_STOP = 0, LINK_AUDIO_REQ_CANCEL = 1 } link_audio_req_t;
/** The running job's name: read it BEFORE looking at the job's state, then hand it to _request. */
uint32_t link_audio_job_gen(void);
/** Stop and send (a listen) or cancel THAT job; ignored if it has already ended. */
void link_audio_request(uint32_t gen, link_audio_req_t what);
/* A bound `stop`: ends the listen (or drops it with the link down), or cuts the say. Any task. */
void link_audio_stop_any(void);
/** The link went (link task, before it reads as down): a job the relay can pick up is held, any other cancelled. */
void link_audio_link_down(void);
/** A job is waiting for the link: a tap may still end a listen, it goes up on reconnect. */
bool link_audio_held(void);
/** Add what the device holds to the hello (`resume`). */
void link_audio_resume_hello(cJSON *hello);
/** The relay's welcome: pick up or drop what was held, and learn whether it can hold at all. */
void link_audio_resume_welcome(const cJSON *welcome);
esp_err_t link_audio_say_cancel(const cJSON *args, cJSON **result);
esp_err_t link_audio_say_text(const cJSON *args, cJSON **result);
/* Link task: a say's speaker went dry and asks whether the relay hears it (true once: send a ping); its pong came. */
bool link_audio_probe(void);
void link_audio_pong(void);
/* Link task: the relay's welcome listed listen_adopt (true), or the link went down (false). */
void link_audio_relay_adopts(bool on);
/* Shake to talk: the sense task's IMU samples (g, esp_timer ms), every one. While a shake's
 * listen waits for the shake to settle (shake_settle.h) they decide where its audio begins;
 * otherwise a no-op. Any task. */
void link_audio_imu(float ax, float ay, float az, uint32_t ms);
/* Link task: the relay's hint {"t":"hint","job","k":"pause"|"question"} (cap "hints"): the
 * voice box heard a pause / a question in the running listen — Molty may react (a nod, a
 * glance: listen_react.h). Ignored unless `job` is the running listen. */
void link_audio_hint(const char *job, const char *kind);
/* Link task: the relay just showed a reaction on the creature during the running listen (an
 * `act`, or a `mood {react:true}`) that plays for hold_ms: Molty's own listener reactions
 * (listen_react.h) wait for it instead of cutting it short. No-op outside a listen. */
void link_audio_external_react(uint32_t hold_ms);
