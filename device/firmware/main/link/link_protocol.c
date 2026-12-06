#include "link_protocol.h"
#include "cute_act.h"   /* the actions: act, say marks */
#include <ctype.h>
#include <limits.h>
#include <math.h>
#include <string.h>
#include "cJSON.h"

bool link_code_char(uint8_t random, char *out)
{
    static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZ23456789";
    if (!out || random >= 238) return false; /* 7 * 34 */
    *out = alphabet[random % 34];
    return true;
}

void link_code_generate(char out[9], uint32_t (*random)(void *), void *ctx)
{
    for (int i = 0; i < 8;) {
        if (link_code_char((uint8_t)random(ctx), &out[i])) i++;
    }
    out[8] = 0;
}

void link_id_from_hash(char out[LINK_ID_LEN + 1], const uint8_t hash[32])
{
    static const char hex[] = "0123456789abcdef";
    memcpy(out, "molty-", 6);
    for (int i = 0; i < 16; i++) {
        out[6 + 2 * i] = hex[hash[i] >> 4];
        out[7 + 2 * i] = hex[hash[i] & 15];
    }
    out[LINK_ID_LEN] = 0;
}

bool link_id_valid(const char *id)
{
    if (!id || strncmp(id, "molty-", 6)) return false;
    size_t len = strlen(id + 6);
    return (len == 10 && strspn(id + 6, "abcdefghijklmnopqrstuvwxyz23456789") == len) ||
           (len == 32 && strspn(id + 6, "0123456789abcdef") == len);
}

bool link_url_valid(const char *url)
{
    if (!url || strlen(url) >= LINK_URL_MAX) return false;
    const char *host = !strncmp(url, "wss://", 6) ? url + 6
                     : !strncmp(url, "ws://", 5) ? url + 5 : NULL;
    return host && host[0] && !strpbrk(host, "/?#@ \t\r\n");
}

unsigned link_retry_seconds(unsigned close_code, unsigned backoff)
{
    return close_code == LINK_CLOSE_AUTH_FAILED ? 300 : backoff;
}

static cJSON *frame(const char *type)
{
    cJSON *j = cJSON_CreateObject();
    if (j) cJSON_AddStringToObject(j, "t", type);
    return j;
}

cJSON *link_code_frame(const char *code)
{
    cJSON *j = frame("link_code");
    if (j) {
        cJSON_AddStringToObject(j, "code", code);
        /* Built relay room.ts reads link_code; retain its spelling as an alias. */
        cJSON_AddStringToObject(j, "link_code", code);
    }
    return j;
}

cJSON *link_pair_frame(const char *req, bool ok, const char *reason)
{
    cJSON *j = frame("pair.result");
    if (j) {
        cJSON_AddStringToObject(j, "req", req);
        cJSON_AddBoolToObject(j, "ok", ok);
        if (!ok) cJSON_AddStringToObject(j, "reason", reason);
    }
    return j;
}

cJSON *link_say_done_frame(const char *job)
{
    cJSON *j = frame("evt");
    if (j) {
        cJSON_AddStringToObject(j, "name", "say.done");
        cJSON *data = cJSON_AddObjectToObject(j, "data");
        cJSON_AddStringToObject(data, "job", job);
    }
    return j;
}

cJSON *link_forget_frame(void) { return frame("forget"); }

bool link_mood_map(const char *mood, const char **state)
{
    /* Every mood is a mood of the .molty creature (fluid "creature" state, which
     * shows the boot word while no creature is loaded); names match CUTE_MOOD_NAMES. */
    static const struct { const char *mood, *state; } map[] = {
        {"idle", "creature"}, {"listening", "creature"}, {"thinking", "creature"},
        {"speaking", "creature"}, {"happy", "creature"}, {"sleepy", "creature"},
        {"surprised", "creature"}, {"working", "creature"},
    };
    if (!mood || !state) return false;
    for (size_t i = 0; i < sizeof(map) / sizeof(map[0]); i++) {
        if (!strcmp(mood, map[i].mood)) { *state = map[i].state; return true; }
    }
    return false;
}

/* the mood's index in the creature's order (cute_spec.h CUTE_MOOD_NAMES / link_mood_map) */
const char *link_mood_name(int id);
static int mood_index(const char *m)
{
    for (int i = 0; link_mood_name(i)[0]; i++) if (!strcmp(m, link_mood_name(i))) return i;
    return -1;
}

const char *link_mood_name(int id)
{
    static const char *const order[] = { "idle", "listening", "thinking", "speaking", "happy", "sleepy", "surprised" };
    return id >= 0 && id < (int)(sizeof(order) / sizeof(order[0])) ? order[id] : "";
}

bool link_marks_parse(const cJSON *args, link_mark_t marks[LINK_MARKS_MAX], int *n)
{
    if (!n || !marks) return false;
    *n = 0;
    const cJSON *m = cJSON_GetObjectItemCaseSensitive(args, "marks");
    if (!m) return true;
    if (!cJSON_IsArray(m) || cJSON_GetArraySize(m) > LINK_MARKS_MAX) return false;
    const cJSON *e;
    cJSON_ArrayForEach(e, m) {
        const cJSON *w = cJSON_GetArrayItem(e, 0), *name = cJSON_GetArrayItem(e, 1);
        if (!cJSON_IsArray(e) || cJSON_GetArraySize(e) != 2 || !cJSON_IsNumber(w) || !cJSON_IsString(name) ||
            !(w->valuedouble >= 0 && w->valuedouble <= LINK_MARK_WORD_MAX) || w->valuedouble != floor(w->valuedouble))
            { *n = 0; return false; }
        int mood = mood_index(name->valuestring), act = cute_act_lookup(name->valuestring);
        if (mood < 0 && act < 0) { *n = 0; return false; }
        marks[*n] = (link_mark_t){ .word = (uint16_t)w->valuedouble, .act = mood < 0, .id = (int8_t)(mood < 0 ? act : mood) };
        (*n)++;
    }
    return true;
}

bool link_act_args(const cJSON *args, const char **name)
{
    const cJSON *a = cJSON_GetObjectItemCaseSensitive(args, "action");
    if (!name || !cJSON_IsString(a)) return false;
    const char *s = a->valuestring;
    size_t n = strlen(s);
    if (n < 1 || n > LINK_GESTURE_MAX || s[0] < 'a' || s[0] > 'z') return false;
    for (size_t i = 0; i < n; i++) if (!((s[i] >= 'a' && s[i] <= 'z') || (s[i] >= '0' && s[i] <= '9') || s[i] == '_')) return false;
    *name = s;
    return true;
}

bool link_mood_args(const cJSON *args, const char **mood, double *hold_s)
{
    const cJSON *m = cJSON_GetObjectItemCaseSensitive(args, "mood");
    const cJSON *h = cJSON_GetObjectItemCaseSensitive(args, "hold_s");
    const char *state;
    if (!mood || !hold_s || !cJSON_IsString(m) || !link_mood_map(m->valuestring, &state)) return false;
    if (h && (!cJSON_IsNumber(h) || !(h->valuedouble >= 0 && h->valuedouble <= 3600))) return false;
    *mood = m->valuestring;
    *hold_s = h ? h->valuedouble : -1;
    return true;
}

static bool ms_arg(const cJSON *args, const char *key, unsigned lo, unsigned hi, unsigned *out)
{
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(args, key);
    if (!v) return true;
    if (!cJSON_IsNumber(v) || !(v->valuedouble >= lo && v->valuedouble <= hi) ||
        v->valuedouble != floor(v->valuedouble)) return false;
    *out = (unsigned)v->valuedouble;
    return true;
}

bool link_listen_args(const cJSON *args, bool *vad, unsigned *end_silence_ms, unsigned *no_speech_ms)
{
    if (!vad || !end_silence_ms || !no_speech_ms) return false;
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(args, "vad");
    if (v && !cJSON_IsBool(v)) return false;
    unsigned es = *end_silence_ms, ns = *no_speech_ms;
    if (!ms_arg(args, "end_silence_ms", 300, 3000, &es) || !ms_arg(args, "no_speech_ms", 1000, 10000, &ns))
        return false;
    if (v) *vad = cJSON_IsTrue(v);
    *end_silence_ms = es; *no_speech_ms = ns;
    return true;
}

bool link_listen_setting_ok(double v)
{
    return v == floor(v) && (v == LINK_LISTEN_UNLIMITED || (v >= LINK_LISTEN_SET_MIN && v <= LINK_LISTEN_MAX_MS));
}

bool link_filler_setting_ok(double v)
{
    return v == floor(v) && (v == LINK_FILLER_OFF || (v >= LINK_FILLER_MIN_MS && v <= LINK_FILLER_MAX_MS));
}

bool link_listen_window(const cJSON *args, uint32_t dflt, uint32_t *window, uint32_t *record_ms)
{
    if (!window || !record_ms) return false;
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(args, "ms");
    uint32_t w;
    if (!v) w = link_listen_setting_ok(dflt) ? dflt : LINK_LISTEN_DEFAULT_MS;
    else if (!cJSON_IsNumber(v) || !(v->valuedouble >= 0 && v->valuedouble <= LINK_LISTEN_MAX_MS) ||
             v->valuedouble != floor(v->valuedouble)) return false;
    else w = (uint32_t)v->valuedouble;
    *window = w;
    *record_ms = w == LINK_LISTEN_UNLIMITED ? LINK_LISTEN_CEILING_MS : w;
    return true;
}

static const char *const ACK_NAMES[] = {"off", "thinking", "chirp"};

const char *link_ack_name(link_ack_t mode)
{
    return mode >= LINK_ACK_OFF && mode <= LINK_ACK_CHIRP ? ACK_NAMES[mode] : ACK_NAMES[LINK_ACK_DEFAULT];
}

bool link_ack_parse(const char *name, link_ack_t *mode)
{
    if (!name || !mode) return false;
    for (int i = LINK_ACK_OFF; i <= LINK_ACK_CHIRP; i++)
        if (!strcmp(name, ACK_NAMES[i])) { *mode = (link_ack_t)i; return true; }
    return false;
}

bool link_ack_arg(const cJSON *args, link_ack_t setting, link_ack_t *mode)
{
    if (!mode) return false;
    if (setting < LINK_ACK_OFF || setting > LINK_ACK_CHIRP) setting = LINK_ACK_DEFAULT;
    const cJSON *a = cJSON_GetObjectItemCaseSensitive(args, "ack");
    if (!a || cJSON_IsTrue(a)) *mode = setting;
    else if (cJSON_IsFalse(a)) *mode = LINK_ACK_OFF;
    else if (cJSON_IsString(a) && !strcmp(a->valuestring, "silent"))
        *mode = setting == LINK_ACK_OFF ? LINK_ACK_OFF : LINK_ACK_THINKING;
    else return false;
    return true;
}

link_ack_t link_ack_decide(link_ack_t mode, const char *reason, bool speech_known, uint32_t speech_ms,
                           bool screen_taken, bool has_speaker)
{
    if (mode <= LINK_ACK_OFF || mode > LINK_ACK_CHIRP || screen_taken || !reason) return LINK_ACK_OFF;
    bool heard = !strcmp(reason, "turn_end") ||
                 (!strcmp(reason, "silence") && (!speech_known || speech_ms > 0)) ||
                 ((!strcmp(reason, "max") || !strcmp(reason, "tap")) && speech_known && speech_ms >= LINK_ACK_MIN_SPEECH_MS);
    if (!heard) return LINK_ACK_OFF;
    return mode == LINK_ACK_CHIRP && !has_speaker ? LINK_ACK_THINKING : mode;
}

static cJSON *evt(const char *name, cJSON **data)
{
    cJSON *j = frame("evt");
    if (!j) return NULL;
    cJSON_AddStringToObject(j, "name", name);
    if (!(*data = cJSON_AddObjectToObject(j, "data"))) { cJSON_Delete(j); return NULL; }
    return j;
}

static double clamp01(double v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

cJSON *link_evt_creature_frame(const char *info)
{
    cJSON *data = info ? cJSON_Parse(info) : NULL, *j = cJSON_IsObject(data) ? frame("evt") : NULL;
    if (!j) { cJSON_Delete(data); return NULL; }
    cJSON_AddStringToObject(j, "name", "creature");
    cJSON_AddItemToObject(j, "data", data);
    return j;
}

cJSON *link_evt_shake_frame(double peak_g, int reversals, unsigned ms, const char *listen, const char *input, bool hold)
{
    cJSON *data, *j = evt("shake", &data);
    if (j) {
        cJSON_AddNumberToObject(data, "peak_g", round(peak_g * 100) / 100);
        cJSON_AddNumberToObject(data, "reversals", reversals);
        cJSON_AddNumberToObject(data, "ms", ms);
        if (listen) cJSON_AddStringToObject(data, "listen", listen);
        if (input) cJSON_AddStringToObject(data, "input", input);
        if (hold) cJSON_AddBoolToObject(data, "hold", true);
    }
    return j;
}

bool link_welcome_has(const cJSON *welcome, const char *name)
{
    const cJSON *f = cJSON_GetObjectItemCaseSensitive(welcome, "features"), *it;
    if (!name || !cJSON_IsArray(f)) return false;
    cJSON_ArrayForEach(it, f) if (cJSON_IsString(it) && !strcmp(it->valuestring, name)) return true;
    return false;
}

cJSON *link_evt_scene_frame(const char *pkg, const char *layout, const char *why, const char *spot)
{
    cJSON *data, *j = evt("scene", &data);
    if (j) {
        cJSON_AddStringToObject(data, "why", why);
        if (pkg && pkg[0]) cJSON_AddStringToObject(data, "pkg", pkg);
        if (layout && layout[0]) cJSON_AddStringToObject(data, "layout", layout);
        if (spot && spot[0]) cJSON_AddStringToObject(data, "spot", spot);
    }
    return j;
}

cJSON *link_evt_ring_frame(const char *spot, double value, int index, const char *label, const char *id)
{
    cJSON *data, *j = evt("ring", &data);
    if (j) {
        cJSON_AddStringToObject(data, "spot", spot);
        if (index < 0) cJSON_AddNumberToObject(data, "value", round(value * 1000) / 1000);
        else { cJSON_AddNumberToObject(data, "index", index); if (label && label[0]) cJSON_AddStringToObject(data, "label", label); }
        if (id && id[0]) cJSON_AddStringToObject(data, "id", id);
    }
    return j;
}

cJSON *link_evt_rhythm_frame(const char *state, const char *rhythm, int bpm)
{
    cJSON *data, *j = evt("rhythm", &data);
    if (j) {
        cJSON_AddStringToObject(data, "state", state);
        if (rhythm && rhythm[0]) cJSON_AddStringToObject(data, "rhythm", rhythm);
        cJSON_AddNumberToObject(data, "bpm", bpm);
    }
    return j;
}

cJSON *link_evt_wave_frame(const char *state, const char *chord, const char *note, double hz)
{
    cJSON *data, *j = evt("wave", &data);
    if (j) {
        cJSON_AddStringToObject(data, "state", state);
        if (chord && chord[0]) cJSON_AddStringToObject(data, "chord", chord);
        if (note && note[0]) cJSON_AddStringToObject(data, "note", note);
        cJSON_AddNumberToObject(data, "hz", round(hz * 100) / 100);
    }
    return j;
}

cJSON *link_evt_tap_frame(double x, double y)
{
    cJSON *data, *j = evt("tap", &data);
    if (j) {
        cJSON_AddNumberToObject(data, "x", round(clamp01(x) * 1000) / 1000);
        cJSON_AddNumberToObject(data, "y", round(clamp01(y) * 1000) / 1000);
    }
    return j;
}

cJSON *link_evt_double_tap_frame(double x, double y)
{
    cJSON *data, *j = evt("double_tap", &data);
    if (j) {
        cJSON_AddNumberToObject(data, "x", round(clamp01(x) * 1000) / 1000);
        cJSON_AddNumberToObject(data, "y", round(clamp01(y) * 1000) / 1000);
    }
    return j;
}

bool link_say_stalled(uint32_t dry_ms, bool started, bool heard)
{
    return dry_ms >= (!started ? LINK_SAY_FIRST_AUDIO_MS : heard ? LINK_SAY_LIVE_MS : LINK_SAY_DRY_MS);
}

cJSON *link_evt_button_frame(bool accept)
{
    cJSON *data, *j = evt("button", &data);
    if (j) cJSON_AddStringToObject(data, "id", accept ? "accept" : "reject");
    return j;
}

cJSON *link_evt_dnd_frame(bool on)
{
    cJSON *data, *j = evt("dnd", &data);
    if (j) cJSON_AddBoolToObject(data, "on", on);
    return j;
}

char *link_restore_body(const char *saved_state_json)
{
    cJSON *saved = saved_state_json ? cJSON_Parse(saved_state_json) : NULL;
    const cJSON *st = cJSON_GetObjectItemCaseSensitive(saved, "state");
    const char *name = cJSON_IsString(st) ? st->valuestring : "creature";
    if (strcmp(name, "scene")) name = "creature";   /* (text, and the states before the demo ones went, are the creature) */
    cJSON *j = cJSON_CreateObject();
    char *body = NULL;
    if (j && cJSON_AddStringToObject(j, "state", name)) body = cJSON_PrintUnformatted(j);
    cJSON_Delete(j); cJSON_Delete(saved);
    return body;
}

static bool valid_stream(const char *s)
{
    return s && s[0] && strlen(s) < LINK_STREAM_MAX;
}

bool link_frame_parse(const void *data, size_t len, link_frame_t *h,
                      const uint8_t **pcm, size_t *pcm_len)
{
    if (!data || !h || !pcm || !pcm_len || len > LINK_MESSAGE_MAX) return false;
    const uint8_t *p = data;
    const uint8_t *nl = memchr(p, '\n', len);
    size_t n = nl ? (size_t)(nl - p) : len, payload = nl ? len - n - 1 : 0;
    if (!n || n > LINK_HEADER_MAX) return false;
    if (payload > LINK_PCM_MAX || (payload & 1) || memchr(p, 0, n)) return false;
    char json[LINK_HEADER_MAX + 1];
    memcpy(json, p, n); json[n] = 0;
    cJSON *j = cJSON_ParseWithOpts(json, NULL, true);
    if (!j) return false;
    cJSON *s = cJSON_GetObjectItemCaseSensitive(j, "s");
    cJSON *seq = cJSON_GetObjectItemCaseSensitive(j, "seq");
    cJSON *kind = cJSON_GetObjectItemCaseSensitive(j, "kind");
    cJSON *rate = cJSON_GetObjectItemCaseSensitive(j, "rate");
    cJSON *end = cJSON_GetObjectItemCaseSensitive(j, "end");
    cJSON *w = cJSON_GetObjectItemCaseSensitive(j, "w");
    bool ok = cJSON_IsObject(j) && cJSON_IsString(s) && valid_stream(s->valuestring)
        && cJSON_IsNumber(seq) && isfinite(seq->valuedouble) && seq->valuedouble >= 0
        && seq->valuedouble <= UINT32_MAX && floor(seq->valuedouble) == seq->valuedouble
        && cJSON_IsString(kind) && !strcmp(kind->valuestring, "pcm16")
        && cJSON_IsNumber(rate) && rate->valuedouble == 16000 && (!end || cJSON_IsBool(end))
        && (!w || (cJSON_IsArray(w) && cJSON_GetArraySize(w) <= LINK_CUES_MAX));
    h->ncues = 0;
    if (ok && w) {                       /* word cues: [[word, sample], ...] */
        const cJSON *c;
        cJSON_ArrayForEach(c, w) {
            const cJSON *a = cJSON_GetArrayItem(c, 0), *b = cJSON_GetArrayItem(c, 1);
            if (!cJSON_IsArray(c) || cJSON_GetArraySize(c) != 2 || !cJSON_IsNumber(a) || !cJSON_IsNumber(b)
                || !(a->valuedouble >= 0 && a->valuedouble < LINK_CUE_WORDS) || floor(a->valuedouble) != a->valuedouble
                || !(b->valuedouble >= 0 && b->valuedouble <= UINT32_MAX) || floor(b->valuedouble) != b->valuedouble) { ok = false; break; }
            h->cue_word[h->ncues] = (uint16_t)a->valuedouble; h->cue_sample[h->ncues] = (uint32_t)b->valuedouble; h->ncues++;
        }
        if (!ok) h->ncues = 0;
    }
    if (ok) {
        strcpy(h->stream, s->valuestring); h->seq = (uint32_t)seq->valuedouble;
        h->end = cJSON_IsTrue(end); h->reason = NULL; h->speech_ms = 0; h->speech_known = false; *pcm = nl ? nl + 1 : p + len; *pcm_len = payload;
    }
    cJSON_Delete(j);
    return ok;
}

uint8_t link_level_byte(double sum_sq, uint32_t n)
{
    if (!n || !(sum_sq > 0)) return 0;
    const double db = 20.0 * log10(sqrt(sum_sq / n) / 32768.0);
    const double b = floor(2.0 * (db + 100.0) + 0.5);
    return b <= 0 ? 0 : b >= 200 ? 200 : (uint8_t)b;
}

/* the header JSON; level 0: everything, 1: without "tr", 2: without "tr" and "lv" */
static char *frame_json(const link_frame_t *h, int level)
{
    cJSON *j = cJSON_CreateObject();
    if (!j) return NULL;
    cJSON_AddStringToObject(j, "s", h->stream);
    cJSON_AddNumberToObject(j, "seq", h->seq);
    cJSON_AddStringToObject(j, "kind", "pcm16");
    cJSON_AddNumberToObject(j, "rate", 16000);
    cJSON_AddBoolToObject(j, "end", h->end);
    if (h->reason) {
        cJSON_AddStringToObject(j, "reason", h->reason);
        if (h->speech_known) cJSON_AddNumberToObject(j, "speech_ms", h->speech_ms);
    }
    if (h->trace) {
        cJSON_AddNumberToObject(j, "ct", h->ct);
        if (level < 2 && h->nlv) {
            char lv[2 * 4 + 1]; static const char hex[] = "0123456789abcdef";
            int n = h->nlv > 4 ? 4 : h->nlv;
            for (int i = 0; i < n; i++) { lv[2 * i] = hex[h->lv[i] >> 4]; lv[2 * i + 1] = hex[h->lv[i] & 15]; }
            lv[2 * n] = 0;
            cJSON_AddStringToObject(j, "lv", lv);
        }
        if (h->cl) cJSON_AddNumberToObject(j, "cl", h->cl);
        if (h->rt) cJSON_AddNumberToObject(j, "rt", h->rt);
        cJSON_AddNumberToObject(j, "wq", h->wq);
        if (level < 1 && h->tr) {
            const link_trace_end_t *t = h->tr;
            cJSON *o = cJSON_AddObjectToObject(j, "tr");
            if (o) {
                cJSON_AddNumberToObject(o, "wall", t->wall);
                cJSON_AddNumberToObject(o, "cap", t->cap);
                cJSON_AddNumberToObject(o, "sent", t->sent);
                cJSON_AddNumberToObject(o, "fail", t->fail);
                cJSON_AddNumberToObject(o, "drop", t->drop);
                cJSON_AddNumberToObject(o, "dropms", t->dropms);
                if (t->has_rssi0) cJSON_AddNumberToObject(o, "r0", t->r0);
                if (t->has_rssi1) cJSON_AddNumberToObject(o, "r1", t->r1);
                cJSON_AddNumberToObject(o, "gain", t->gain);
                cJSON_AddNumberToObject(o, "pk", t->pk);
                if (t->shake) { cJSON_AddNumberToObject(o, "set", t->set); cJSON_AddNumberToObject(o, "setc", t->setc ? 1 : 0); }
            }
        }
    }
    char *json = cJSON_PrintUnformatted(j);
    cJSON_Delete(j);
    return json;
}

int link_frame_header(char *out, size_t cap, const link_frame_t *h)
{
    if (!out || !h || !valid_stream(h->stream)) return -1;
    for (int level = 0; level < 3; level++) {
        char *json = frame_json(h, level);
        if (!json) return -1;
        size_t n = strlen(json);
        if (n > LINK_HEADER_MAX) { cJSON_free(json); continue; }   /* the trace gives way, never the frame */
        if (cap < n + 2) { cJSON_free(json); return -1; }
        memcpy(out, json, n); out[n] = '\n'; out[n + 1] = 0;
        cJSON_free(json);
        return (int)n + 1;
    }
    return -1;
}

bool link_color_parse(const char *s, uint32_t *rgb)
{
    if (!s || s[0] != '#' || strlen(s) != 7) return false;
    uint32_t v = 0;
    for (int i = 1; i < 7; i++) {
        int c = (unsigned char)s[i], d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10
                                       : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
        if (d < 0) return false;
        v = v << 4 | (uint32_t)d;
    }
    *rgb = v;
    return true;
}

bool link_color_arg(const cJSON *args, const char *key, int32_t *rgb)
{
    const cJSON *c = cJSON_GetObjectItemCaseSensitive(args, key);
    uint32_t v;
    if (!c) { *rgb = -1; return true; }
    if (!cJSON_IsString(c) || !link_color_parse(c->valuestring, &v)) return false;
    *rgb = (int32_t)v;
    return true;
}

int link_ask_label_max(int n) { return n <= 2 ? 14 : n == 3 ? 10 : 8; }

/* 1..max printable ASCII chars, not all spaces */
static bool printable(const char *v, size_t max)
{
    size_t len = strlen(v);
    if (len < 1 || len > max) return false;
    bool ink = false;
    for (size_t k = 0; k < len; k++) {
        unsigned char c = (unsigned char)v[k];
        if (c < 0x20 || c > 0x7E) return false;
        if (c != ' ') ink = true;
    }
    return ink;
}

bool link_ask_args(const cJSON *args, char job[LINK_STREAM_MAX], char labels[LINK_ASK_MAX][LINK_ASK_LABEL_MAX + 1],
                   int32_t colors[LINK_ASK_MAX], int *n, unsigned *timeout_ms, char title[LINK_ASK_TITLE_MAX + 1])
{
    const cJSON *j = cJSON_GetObjectItemCaseSensitive(args, "job");
    const cJSON *opts = cJSON_GetObjectItemCaseSensitive(args, "options");
    const cJSON *to = cJSON_GetObjectItemCaseSensitive(args, "timeout_ms");
    if (!cJSON_IsString(j) || !valid_stream(j->valuestring)) return false;
    if (!cJSON_IsNumber(to) || !isfinite(to->valuedouble) || floor(to->valuedouble) != to->valuedouble ||
        to->valuedouble < LINK_ASK_TIMEOUT_MIN || to->valuedouble > LINK_ASK_TIMEOUT_MAX) return false;
    int count = cJSON_IsArray(opts) ? cJSON_GetArraySize(opts) : 0;
    if (count < 1 || count > LINK_ASK_MAX) return false;
    for (int i = 0; i < count; i++) {
        const cJSON *o = cJSON_GetArrayItem(opts, i);
        if (!cJSON_IsString(o)) return false;
        const char *v = o->valuestring;
        size_t len = strlen(v);
        if (!printable(v, (size_t)link_ask_label_max(count))) return false;
        for (int p = 0; p < i; p++) {                 /* unique, ignoring case */
            const char *a = labels[p];
            size_t q = 0;
            while (a[q] && v[q] && tolower((unsigned char)a[q]) == tolower((unsigned char)v[q])) q++;
            if (!a[q] && !v[q]) return false;
        }
        memcpy(labels[i], v, len + 1);
    }
    const cJSON *cols = cJSON_GetObjectItemCaseSensitive(args, "colors");
    for (int i = 0; i < LINK_ASK_MAX; i++) colors[i] = -1;
    if (cols) {
        if (!cJSON_IsArray(cols) || cJSON_GetArraySize(cols) != count) return false;
        for (int i = 0; i < count; i++) {
            const cJSON *c = cJSON_GetArrayItem(cols, i);
            uint32_t v;
            if (!cJSON_IsString(c) || !link_color_parse(c->valuestring, &v)) return false;
            colors[i] = (int32_t)v;
        }
    }
    const cJSON *t = cJSON_GetObjectItemCaseSensitive(args, "title");
    if (t && (!cJSON_IsString(t) || !printable(t->valuestring, LINK_ASK_TITLE_MAX))) return false;
    strcpy(title, t ? t->valuestring : "");
    strcpy(job, j->valuestring);
    *n = count; *timeout_ms = (unsigned)to->valuedouble;
    return true;
}

cJSON *link_evt_answer_frame(const char *job, int index, const char *label, const char *reason)
{
    cJSON *data, *j = evt("answer", &data);
    if (!j) return NULL;
    cJSON_AddStringToObject(data, "job", job ? job : "");
    if (index >= 0) {
        cJSON_AddNumberToObject(data, "index", index);
        cJSON_AddStringToObject(data, "label", label ? label : "");
    } else {
        cJSON_AddNullToObject(data, "index");
        cJSON_AddStringToObject(data, "reason", reason ? reason : "cancelled");
    }
    return j;
}
