#include "link_cmd.h"
#include "link_identity.h"
#include "link_e2e.h"
#include "link_protocol.h"
#include "link_audio.h"
#include "link_pair.h"
#include "link_ask.h"
#include "self_update.h"
#include "pkg_cmd.h"
#include "haptic.h"
#include "rhythm_dev.h"
#include "mole_creature.h"
#include "molty_board.h"
#include "sdkconfig.h"
#include "mole_fluid.h"
#include "cute_act.h"
#include "mole_diag.h"
#include "esp_heap_caps.h"
#include <string.h>
#include <stdlib.h>
#include <stdatomic.h>
#include "esp_app_desc.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#define LINK_CMD_MAX 48
static struct { const char *name; link_cmd_handler_t handler; } s_registry[LINK_CMD_MAX];
static size_t s_count;
static char s_mood[16] = "idle";
/* Bumped by every explicit mood (the link's `mood` command, a local POST with a mood)
 * that the creature accepted, and by every screen claim (the self-update's progress). Audio jobs snapshot it so their completion only falls
 * back to idle when nobody chose a mood meanwhile. Not bumped by the moods the device
 * sets for itself (listening / speaking / idle). */
static atomic_uint s_mood_gen;

/* Applying an explicit mood + counting it, and a job's end checking the count +
 * writing idle, run on different tasks (local HTTP server, link task). One lock over
 * both pairs, so idle can never land between an explicit mood and its count. Created
 * on first use: the HTTP API works even when the link never started. */
static _Atomic(SemaphoreHandle_t) s_mood_lock;

static void mood_lock(void)
{
    SemaphoreHandle_t m = atomic_load(&s_mood_lock);
    if (!m) {
        SemaphoreHandle_t fresh = xSemaphoreCreateMutex(), none = NULL;
        configASSERT(fresh);
        if (atomic_compare_exchange_strong(&s_mood_lock, &none, fresh)) m = fresh;
        else { vSemaphoreDelete(fresh); m = none; }
    }
    xSemaphoreTake(m, portMAX_DELAY);
}
static void mood_unlock(void) { xSemaphoreGive(atomic_load(&s_mood_lock)); }

unsigned link_cmd_mood_gen(void) { return atomic_load(&s_mood_gen); }

cJSON *link_cmd_creature_frame(unsigned *gen)
{
    char *info = mole_fluid_creature_info(gen);
    cJSON *f = link_evt_creature_frame(info);
    free(info);
    return f;
}

/* The same lookup the creature's setter uses (case-insensitive, escapes decoded), so
 * every body that sets a mood counts. */
static void note_state_body(const char *body)
{
    cJSON *j = body ? cJSON_Parse(body) : NULL;
    if (cJSON_IsString(cJSON_GetObjectItem(j, "mood"))) atomic_fetch_add(&s_mood_gen, 1);
    cJSON_Delete(j);
}

esp_err_t link_cmd_state_set_explicit(const char *body)
{
    mood_lock();
    esp_err_t e = mole_creature_state_set(body);
    if (e == ESP_OK) note_state_body(body);
    mood_unlock();
    return e;
}

esp_err_t link_cmd_screen_claim(const char *body)
{
    mood_lock();
    esp_err_t e = mole_creature_state_set(body);
    if (e == ESP_OK) atomic_fetch_add(&s_mood_gen, 1);
    mood_unlock();
    return e;
}

void link_cmd_mood_unless(unsigned gen0, const char *mood, double hold_s)
{
    mood_lock();
    if (atomic_load(&s_mood_gen) == gen0) link_cmd_mood(mood, hold_s);
    mood_unlock();
}

void link_cmd_mood_idle_unless(unsigned gen0) { link_cmd_mood_unless(gen0, "idle", -1); }

esp_err_t link_cmd_register(const char *name, link_cmd_handler_t handler)
{
    if (!name || !handler) return ESP_ERR_INVALID_ARG;
    for (size_t i = 0; i < s_count; i++) {
        if (!strcmp(name, s_registry[i].name)) { s_registry[i].handler = handler; return ESP_OK; }
    }
    if (s_count == LINK_CMD_MAX) return ESP_ERR_NO_MEM;
    s_registry[s_count].name = name; s_registry[s_count++].handler = handler;
    return ESP_OK;
}

const char *link_cmd_current_mood(void) { return s_mood; }

esp_err_t link_cmd_mood(const char *mood, double hold_s)
{
    const char *state;
    if (!link_mood_map(mood, &state)) return ESP_ERR_INVALID_ARG;
    esp_err_t e = mole_creature_select("fluid");
    if (e != ESP_OK) return e;
    if (state) {
        cJSON *j = cJSON_CreateObject();
        if (!j) return ESP_ERR_NO_MEM;
        cJSON_AddStringToObject(j, "state", state);
        cJSON_AddStringToObject(j, "mood", mood);
        if (hold_s >= 0) cJSON_AddNumberToObject(j, "hold_s", hold_s);
        char *body = cJSON_PrintUnformatted(j); cJSON_Delete(j);
        if (!body) return ESP_ERR_NO_MEM;
        e = mole_creature_state_set(body); free(body);
    }
    if (e == ESP_OK) strcpy(s_mood, mood);
    return e;
}

esp_err_t link_ui_set_text(const char *text, int len)
{
    return mole_fluid_set_text(text, len);   /* the fluid's speed reader owns text */
}

static esp_err_t state_get(cJSON **out)
{
    char *body = NULL;
    esp_err_t e = mole_creature_state_get(&body);
    if (e != ESP_OK) return e;
    *out = cJSON_Parse(body); free(body);
    return *out ? ESP_OK : ESP_ERR_NO_MEM;
}

static esp_err_t cmd_status(const cJSON *args, cJSON **out)
{
    (void)args;
    esp_err_t e = state_get(out);
    if (e != ESP_OK) return e;
    cJSON *j = *out;
    cJSON_AddStringToObject(j, "fw", esp_app_get_description()->version);
    cJSON_AddNumberToObject(j, "uptime", esp_timer_get_time() / 1000000);
    /* the mood on screen (a quick mood may have reverted, the creature may doze off);
     * the last commanded one when the fluid reports none */
    cJSON *shown = cJSON_GetObjectItemCaseSensitive(j, "mood");
    if (!cJSON_IsString(shown) || !shown->valuestring[0]) {
        cJSON_DeleteItemFromObjectCaseSensitive(j, "mood");
        cJSON_AddStringToObject(j, "mood", s_mood);
    }
    if (!cJSON_HasObjectItem(j, "creature")) cJSON_AddStringToObject(j, "creature", mole_creature_current());
    if (!cJSON_HasObjectItem(j, "state")) cJSON_AddStringToObject(j, "state", "unknown");
    if (!cJSON_HasObjectItem(j, "fps")) cJSON_AddNumberToObject(j, "fps", 0);
    wifi_ap_record_t ap;
    cJSON_AddNumberToObject(j, "rssi", esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.rssi : 0);
    cJSON_AddItemToObject(j, "caps", link_identity_caps());   /* as the hello says: the phone has no hello by the direct link */
    return ESP_OK;
}

esp_err_t link_cmd_private_status(cJSON **out)
{
    if (!out) return ESP_ERR_INVALID_ARG;
    cJSON *j = cJSON_CreateObject();
    if (!j) return ESP_ERR_NO_MEM;
    cJSON_AddStringToObject(j, "fw", esp_app_get_description()->version);
    cJSON_AddNumberToObject(j, "uptime", esp_timer_get_time() / 1000000);
    cJSON_AddStringToObject(j, "mood", s_mood);
    cJSON_AddStringToObject(j, "creature", mole_creature_current());
    cJSON_AddNumberToObject(j, "fps", 0);
    wifi_ap_record_t ap;
    cJSON_AddNumberToObject(j, "rssi", esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.rssi : 0);
    cJSON_AddStringToObject(j, "mode", "private");
    *out = j;
    return ESP_OK;
}

/* Only a command the device accepted takes the screen from a pending question: the
 * screen ones below apply first and cancel the question once that succeeded (the fluid
 * then goes to what they asked for, mole_fluid_ask_end). A refused one leaves it up. */
static esp_err_t cmd_state(const cJSON *args, cJSON **out)
{
    if (!args->child) return state_get(out);
    char *body = cJSON_PrintUnformatted(args);
    if (!body) return ESP_ERR_NO_MEM;
    esp_err_t e = link_cmd_state_set_explicit(body); free(body);   /* may carry a mood */
    if (e != ESP_OK) return e;
    link_ask_cancel();
    return state_get(out);
}

/* `react:true` (cap "react"): an agent's reaction while the human is still talking (the relay
 * sends it only during an open shake turn, then `listening` again after ~1.5 s). It shows the mood
 * but is NOT an explicit one: the listen's end still acknowledges the turn (chirp + thinking,
 * link_ack_decide) and still falls back to idle, and a pending question stays up. */
static esp_err_t cmd_mood(const cJSON *args, cJSON **out)
{
    (void)out;
    const char *mood; double hold_s;
    if (!link_mood_args(args, &mood, &hold_s)) return ESP_ERR_INVALID_ARG;
    const cJSON *react = cJSON_GetObjectItemCaseSensitive(args, "react");
    if (react && !cJSON_IsBool(react)) return ESP_ERR_INVALID_ARG;
    bool explicit_mood = !cJSON_IsTrue(react);
    mood_lock();
    esp_err_t e = link_cmd_mood(mood, hold_s);
    if (e == ESP_OK && explicit_mood) atomic_fetch_add(&s_mood_gen, 1);
    mood_unlock();
    if (e == ESP_OK && explicit_mood) link_ask_cancel();
    /* a react mood over the listening (not the relay's return to it): Molty's own nods wait */
    if (e == ESP_OK && !explicit_mood && strcmp(mood, "listening")) link_audio_external_react(LINK_REACT_SHOW_MS);
    return e;
}

/* progress {pct?, done?} (cap "progress"): how the agent's work goes, as a line filling the ring
 * (mole_fluid_progress; no pct: a comet circles) while the creature works (mood working, kept up by
 * each progress; never over Molty speaking or listening). done: the ring flashes and melts, and a
 * creature that was working is happy. */
static esp_err_t cmd_progress(const cJSON *args, cJSON **out)
{
    (void)out;
    const cJSON *pct = cJSON_GetObjectItemCaseSensitive(args, "pct"), *done = cJSON_GetObjectItemCaseSensitive(args, "done");
    if ((pct && (!cJSON_IsNumber(pct) || !(pct->valuedouble >= 0 && pct->valuedouble <= 100))) || (done && !cJSON_IsBool(done)))
        return ESP_ERR_INVALID_ARG;
    const bool fin = cJSON_IsTrue(done);
    esp_err_t e = ESP_OK;
    mood_lock();
    const bool busy = !strcmp(s_mood, "speaking") || !strcmp(s_mood, "listening");
    if (fin ? !strcmp(s_mood, "working") : !busy) {
        e = link_cmd_mood(fin ? "happy" : "working", -1);
        if (e == ESP_OK) atomic_fetch_add(&s_mood_gen, 1);
    }
    mood_unlock();
    mole_fluid_progress(pct ? (float)pct->valuedouble : -1.f, fin);
    return e;
}

/* act {action}: a one-shot gesture on the creature (cute_act.h's shared ones, or its package's
 * own; unknown_gesture for a name it lacks). It never takes the screen: no mood change, no
 * question cancelled, not counted as an explicit mood; while the words or a question cover the
 * creature it waits up to 3 s (fluid_director.h), then is dropped. */
static esp_err_t cmd_act(const cJSON *args, cJSON **out)
{
    const char *name; float dur = 0;
    if (!link_act_args(args, &name)) return ESP_ERR_INVALID_ARG;
    const int act = mole_fluid_gesture(name, &dur);
    if (act < 0) return link_cmd_refuse("unknown_gesture");
    esp_err_t e = mole_creature_select("fluid");
    if (e != ESP_OK) return e;
    mole_fluid_act(act);
    link_audio_external_react((uint32_t)(dur * 1000.f));   /* during a listen: ours wait */
    cJSON *j = cJSON_CreateObject();
    if (!j) return ESP_ERR_NO_MEM;
    cJSON_AddStringToObject(j, "action", name);
    *out = j;
    return ESP_OK;
}

/* Scheduled marks for private show {text, marks?, wpm?} (link_task only). */
static link_mark_t s_show_marks[LINK_MARKS_MAX];
static int         s_show_nmarks;
static uint32_t    s_show_fired;
static unsigned    s_show_ver;
static int         s_show_words;

static int count_text_words(const char *text, size_t len)
{
    int n = 0;
    size_t i = 0;
    while (i < len) {
        while (i < len && (text[i] == ' ' || text[i] == '\t' || text[i] == '\n' || text[i] == '\r')) i++;
        if (i < len) {
            n++;
            while (i < len && text[i] != ' ' && text[i] != '\t' && text[i] != '\n' && text[i] != '\r') i++;
        }
    }
    return n;
}

void link_cmd_marks_clear(void)
{
    s_show_nmarks = 0;
    s_show_fired = 0;
    s_show_ver = 0;
    s_show_words = 0;
}

void link_cmd_marks_tick(void)
{
    if (s_show_nmarks <= 0) return;
    if (mole_fluid_text_ver() != s_show_ver || link_ask_pending() || link_pair_active() || self_update_busy()) {
        link_cmd_marks_clear();
        return;
    }
    if (!mole_fluid_screen_on()) return;
    for (int i = 0; i < s_show_nmarks; i++) {
        if ((s_show_fired >> i) & 1u) continue;
        int target = (int)s_show_marks[i].word;
        if (s_show_words > 0 && target >= s_show_words) target = s_show_words - 1;
        if (!mole_fluid_text_shown(s_show_ver, target)) continue;
        s_show_fired |= 1u << i;
        if (s_show_marks[i].act) {
            mole_fluid_act(s_show_marks[i].id);
        } else if (s_show_marks[i].id == LINK_MOOD_WORKING) {
            mood_lock();
            if (link_cmd_mood("working", -1) == ESP_OK) atomic_fetch_add(&s_mood_gen, 1);
            mood_unlock();
        } else {
            mole_fluid_cue_mood(s_show_marks[i].id, s_show_ver);
        }
    }
    uint32_t all_mask = s_show_nmarks >= 32 ? UINT32_MAX : ((1u << s_show_nmarks) - 1u);
    if ((s_show_fired & all_mask) == all_mask) link_cmd_marks_clear();
}

esp_err_t link_cmd_show_text_marks(const char *text, size_t len, int wpm, const link_mark_t *marks, int nmarks)
{
    if (!text || len > 16384 || (wpm > 0 && (wpm < 100 || wpm > 800))) return ESP_ERR_INVALID_ARG;
    if (nmarks < 0 || nmarks > LINK_MARKS_MAX || (nmarks > 0 && !marks)) return ESP_ERR_INVALID_ARG;
    esp_err_t e = mole_creature_select("fluid");
    if (e != ESP_OK) return e;
    e = link_ui_set_text(text, (int)len);
    if (e != ESP_OK) return e;
    unsigned ver = mole_fluid_text_ver();
    cJSON *j = cJSON_CreateObject();
    if (!j) return ESP_ERR_NO_MEM;
    cJSON_AddStringToObject(j, "state", "text");
    if (wpm > 0) cJSON_AddNumberToObject(j, "wpm", wpm);
    char *body = cJSON_PrintUnformatted(j); cJSON_Delete(j);
    if (!body) return ESP_ERR_NO_MEM;
    e = mole_creature_state_set(body); free(body);
    if (e == ESP_OK) {
        link_ask_cancel();
        if (nmarks > 0) {
            memcpy(s_show_marks, marks, sizeof(marks[0]) * (size_t)nmarks);
            s_show_nmarks = nmarks;
            s_show_fired = 0;
            s_show_ver = ver;
            s_show_words = count_text_words(text, len);
        } else {
            link_cmd_marks_clear();
        }
    }
    return e;
}

esp_err_t link_cmd_show_text(const char *text, size_t len, int wpm)
{
    return link_cmd_show_text_marks(text, len, wpm, NULL, 0);
}

static esp_err_t cmd_show(const cJSON *args, cJSON **out)
{
    (void)out;
    cJSON *text = cJSON_GetObjectItemCaseSensitive(args, "text");
    cJSON *wpm = cJSON_GetObjectItemCaseSensitive(args, "wpm");
    if (!cJSON_IsString(text) || strlen(text->valuestring) > 16384 ||
        (wpm && (!cJSON_IsNumber(wpm) || wpm->valuedouble < 100 || wpm->valuedouble > 800))) return ESP_ERR_INVALID_ARG;
    return link_cmd_show_text(text->valuestring, strlen(text->valuestring), wpm ? (int)wpm->valuedouble : 0);
}

static esp_err_t cmd_volume(const cJSON *args, cJSON **out)
{
    (void)out;
    cJSON *v = cJSON_GetObjectItemCaseSensitive(args, "volume");
    if (!cJSON_IsNumber(v) || v->valuedouble < 0 || v->valuedouble > 21 || v->valuedouble != v->valueint) return ESP_ERR_INVALID_ARG;
    return molty_speaker_set_volume((uint8_t)v->valueint);   /* unsupported without a speaker */
}

static esp_err_t cmd_imu(const cJSON *args, cJSON **out)
{
    (void)args;
    molty_imu_sample_t s;
    if (!molty_imu_get(&s)) return ESP_ERR_NOT_SUPPORTED;
    cJSON *j = cJSON_CreateObject();
    if (!j) return ESP_ERR_NO_MEM;
    cJSON_AddNumberToObject(j, "ax", s.ax); cJSON_AddNumberToObject(j, "ay", s.ay);
    cJSON_AddNumberToObject(j, "az", s.az); cJSON_AddNumberToObject(j, "gx", s.gx);
    cJSON_AddNumberToObject(j, "gy", s.gy); cJSON_AddNumberToObject(j, "gz", s.gz);
    cJSON_AddNumberToObject(j, "ms", s.ms); *out = j;
    return ESP_OK;
}

static esp_err_t cmd_diag(const cJSON *args, cJSON **out)
{
    cJSON *tl = cJSON_GetObjectItemCaseSensitive(args, "timeline");
    if (tl && (!cJSON_IsNumber(tl) || tl->valuedouble < 0 || tl->valuedouble > 180)) return ESP_ERR_INVALID_ARG;
    *out = mole_diag_json(tl ? tl->valueint : 0);
    return *out ? ESP_OK : ESP_ERR_NO_MEM;
}

/* Text frames are capped at 64 KiB on the wire; keep the log reply well under. */
static esp_err_t cmd_log(const cJSON *args, cJSON **out)
{
    cJSON *since = cJSON_GetObjectItemCaseSensitive(args, "since");
    cJSON *max = cJSON_GetObjectItemCaseSensitive(args, "max");
    if ((since && (!cJSON_IsNumber(since) || since->valuedouble < 0)) ||
        (max && (!cJSON_IsNumber(max) || max->valuedouble < 1024 || max->valuedouble > 32768))) return ESP_ERR_INVALID_ARG;
    uint32_t next = 0;
    char *text = mole_diag_log_text(since ? (uint32_t)since->valuedouble : 0, max ? (size_t)max->valueint : 12288, &next, false);
    if (!text) return ESP_ERR_NO_MEM;
    cJSON *j = cJSON_CreateObject();
    if (!j) { heap_caps_free(text); return ESP_ERR_NO_MEM; }
    cJSON_AddNumberToObject(j, "next", next);
    cJSON_AddStringToObject(j, "text", text);
    heap_caps_free(text);
    *out = j;
    return ESP_OK;
}

/* cmd gestures {bindings?: {input: action, ...}}: changes those inputs (kept on the device),
 * answers every binding. Refused whole if anything is unknown. */
static esp_err_t cmd_gestures(const cJSON *args, cJSON **out)
{
    const cJSON *b = cJSON_GetObjectItemCaseSensitive(args, "bindings");
    if (b) {
        esp_err_t e = mole_fluid_gestures_apply(b);
        if (e != ESP_OK) return e;
    }
    cJSON *j = cJSON_CreateObject();
    if (!j) return ESP_ERR_NO_MEM;
    cJSON_AddItemToObject(j, "bindings", mole_fluid_gestures_json());
    *out = j;
    return ESP_OK;
}

void link_cmd_init(void)
{
    link_cmd_register("diag", cmd_diag); link_cmd_register("log", cmd_log);
    link_cmd_register("status", cmd_status); link_cmd_register("state", cmd_state);
    link_cmd_register("mood", cmd_mood); link_cmd_register("show", cmd_show);
    link_cmd_register("act", cmd_act); link_cmd_register("progress", cmd_progress);
    link_cmd_register("say", link_audio_say); link_cmd_register("listen", link_audio_listen);
    link_cmd_register("listen_stop", link_audio_listen_stop);
    link_cmd_register("say_cancel", link_audio_say_cancel);
    link_cmd_register("say_text", link_audio_say_text);
    link_cmd_register("gestures", cmd_gestures);
    link_cmd_register("volume", cmd_volume); link_cmd_register("imu", cmd_imu);
    link_cmd_register("buzz", haptic_cmd);
    link_cmd_register("ask", link_ask_cmd);
    link_cmd_register("update", self_update_cmd);
    link_cmd_register("pkg.install", pkg_cmd_install); link_cmd_register("pkg.remove", pkg_cmd_remove);
    link_cmd_register("pkg.list", pkg_cmd_list);
    link_cmd_register("scene.play", pkg_cmd_scene_play); link_cmd_register("scene.queue", pkg_cmd_scene_queue);
    link_cmd_register("scene.clear", pkg_cmd_scene_clear);
    link_cmd_register("rhythm.play", rhythm_cmd_play); link_cmd_register("rhythm.set", rhythm_cmd_set);
    link_cmd_register("rhythm.stop", rhythm_cmd_stop);
    link_cmd_register("wave.play", wave_cmd_play); link_cmd_register("wave.set", wave_cmd_set);
    link_cmd_register("wave.stop", wave_cmd_stop);
    link_cmd_register("atlas.load", atlas_cmd_load); link_cmd_register("atlas.show", atlas_cmd_show);
    link_cmd_register("creature.select", pkg_cmd_creature_select); link_cmd_register("creature.list", pkg_cmd_creature_list);
}

static const char *s_refusal = "device_error";
esp_err_t link_cmd_refuse(const char *code) { s_refusal = code ? code : "device_error"; return LINK_CMD_REFUSED; }
const char *link_cmd_refusal(void) { return s_refusal; }

esp_err_t link_cmd_run(const char *name, const cJSON *args, cJSON **result)
{
    *result = NULL;
    if (!name || !cJSON_IsObject(args)) return ESP_ERR_INVALID_ARG;
    if (link_pair_active()) return ESP_ERR_INVALID_STATE;
    for (size_t i = 0; i < s_count; i++)
        if (!strcmp(name, s_registry[i].name)) return s_registry[i].handler(args, result);
    return ESP_ERR_NOT_FOUND;   /* "unknown_command"; ESP_ERR_NOT_SUPPORTED is "unsupported" (no such hardware) */
}
