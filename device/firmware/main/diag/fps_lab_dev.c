/*
 * SPDX-License-Identifier: MIT
 *
 * fps_lab_dev.c: the frame rate lab on the device (fps_lab_dev.h): its HTTP routes and its task. Its task handle is in
 * PSRAM (EXT_RAM_BSS_ATTR), its stack and control block too: no internal RAM.
 */
#include "fps_lab_dev.h"
#include "fps_lab.h"
#include "mole_diag.h"
#include "rhythm_dev.h"   /* rhythm_busy_us (w_audio), rhythm_prio (aprio) */
#include "http.h"

#include <stdlib.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_private/esp_clk.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/idf_additions.h"

#define LAB_LOG_US   10000000      /* a knob off its default: the `lab` lines this often                         */
#define LAB_CSV_MAX  (FL_FRAMES - 2)

#define LAB_STACK    6144          /* the lab's task (PSRAM): its deepest is a log line's printf of floats, ~2 KB      */
#define LAB_STACK_MIN 512          /* its stack's low water under this: the lab turns itself off (lab_guard)          */
static EXT_RAM_BSS_ATTR TaskHandle_t s_task;
static EXT_RAM_BSS_ATTR bool s_off;                /* the lab turned itself off (its stack ran low): no knob until a restart */
/* the summaries, off the stacks (they grow with the metrics): one pair for the lab's task, one for the HTTP task */
static EXT_RAM_BSS_ATTR fl_sum_t s_sum[2];
static EXT_RAM_BSS_ATTR fl_pose_sum_t s_psum[2];

static float cyc_ms(uint64_t cyc, uint32_t n) { return n ? (float)((double)cyc / n / (esp_clk_cpu_freq() / 1000)) : 0.f; }

cJSON *fps_lab_knobs_json(void) {
    cJSON *o = cJSON_CreateObject();
    if (!o) return NULL;
    for (int k = 0; k < FL_N; k++) cJSON_AddNumberToObject(o, fps_lab_name(k), fps_lab(k));
    cJSON_AddBoolToObject(o, "nondefault", fps_lab_nondefault());
    return o;
}

static const char *const HOW[3] = { "raster", "same", "cached" };

static cJSON *lab_json(void) {
    cJSON *j = cJSON_CreateObject();
    if (!j) return NULL;
    cJSON_AddTrueToObject(j, "ok");
    cJSON_AddItemToObject(j, "knobs", fps_lab_knobs_json());
    cJSON *def = cJSON_AddObjectToObject(j, "defaults");
    for (int k = 0; k < FL_N; k++) cJSON_AddNumberToObject(def, fps_lab_name(k), fps_lab_default(k));
    const cd_reuse_t *c = fps_lab_creature();
    cJSON_AddNumberToObject(j, "psram", fps_lab_bytes() + (c ? c->bytes : 0));
    cJSON_AddNumberToObject(j, "stack_free", s_task ? (double)uxTaskGetStackHighWaterMark(s_task) : -1.);   /* (the lab's task, bytes) */
    if (s_off) cJSON_AddTrueToObject(j, "off");
    fl_sum_t *sp = &s_sum[1];
    if (fps_lab_summary(sp)) {   /* (us, but wins px changed owed: counts) */
        static const char *const KIND[3] = { "other", "creature", "scene" };
        cJSON *f = cJSON_AddObjectToObject(j, "frames");
        cJSON_AddNumberToObject(f, "n", sp->n); cJSON_AddNumberToObject(f, "span_s", sp->span_s); cJSON_AddStringToObject(f, "kind", KIND[sp->kind]);
        for (int m = 0; m < FM_N; m++) {
            cJSON *o = cJSON_AddObjectToObject(f, FL_METRIC_NAMES[m]);
            cJSON_AddNumberToObject(o, "mean", sp->m[m].mean); cJSON_AddNumberToObject(o, "p50", sp->m[m].p50); cJSON_AddNumberToObject(o, "p95", sp->m[m].p95);
            cJSON_AddNumberToObject(o, "p99", sp->m[m].p99); cJSON_AddNumberToObject(o, "max", sp->m[m].max);
        }
        const int wake[4] = { (int)sp->wake[0], (int)sp->wake[1], (int)sp->wake[2], (int)sp->wake[3] }, pres[4] = { (int)sp->pres[0], (int)sp->pres[1], (int)sp->pres[2], (int)sp->pres[3] };
        cJSON_AddItemToObject(f, "wake_pulses", cJSON_CreateIntArray(wake, 4));   /* 1 or less, 2, 3, 4 or more */
        cJSON_AddItemToObject(f, "pres_pulses", cJSON_CreateIntArray(pres, 4));
        cJSON_AddNumberToObject(f, "cells_misses", fps_lab_misses());
        uint32_t made, kept;
        cJSON_AddNumberToObject(f, "strokes_misses", fps_lab_stroke_misses(&made, &kept));   /* (strokes 2: the cache's check, none may) */
        cJSON_AddNumberToObject(f, "strokes_made", made); cJSON_AddNumberToObject(f, "strokes_kept", kept);   /* (since boot) */
        if (fps_lab(FL_BAND) < 0) cJSON_AddNumberToObject(f, "band_frame_us", fps_lab_band_frame());   /* (the balance's prediction) */   /* (cells 2: the sparse pass's check, none may) */
        cJSON_AddNumberToObject(f, "late", sp->late); cJSON_AddNumberToObject(f, "late_pres", sp->late_pres); cJSON_AddNumberToObject(f, "repeats", sp->repeats);
        cJSON *t = cJSON_AddObjectToObject(f, "tracked");
        cJSON_AddNumberToObject(t, "track", fps_lab(FL_TRACK));
        cJSON_AddStringToObject(t, "shapes", fps_lab_shapes());   /* (a letter a shape: the index for track) */
        cJSON_AddNumberToObject(t, "moves", sp->moves); cJSON_AddNumberToObject(t, "moves_s", sp->moves_s);
        cJSON_AddNumberToObject(t, "done", sp->done); cJSON_AddNumberToObject(t, "done_s", sp->done_s); cJSON_AddNumberToObject(t, "hold_pulses", sp->hold);
    }
    fl_pose_sum_t *pp = &s_psum[1];
    if (fps_lab_pose_summary(pp)) {
        cJSON *o = cJSON_AddObjectToObject(j, "pose");
        cJSON_AddNumberToObject(o, "span_s", pp->span_s); cJSON_AddNumberToObject(o, "n", pp->n); cJSON_AddNumberToObject(o, "n_gesture", pp->ng);
        cJSON_AddNumberToObject(o, "same", pp->same); cJSON_AddNumberToObject(o, "same_gesture", pp->same_g);
        cJSON_AddNumberToObject(o, "distinct", pp->distinct); cJSON_AddNumberToObject(o, "distinct_idle", pp->distinct_i); cJSON_AddNumberToObject(o, "distinct_gesture", pp->distinct_g);
        cJSON_AddNumberToObject(o, "distinct_per_min", pp->span_s > 0.f ? pp->distinct * 60.f / pp->span_s : 0.f);
        cJSON *top = cJSON_AddArrayToObject(o, "top");
        for (int i = 0; i < pp->ntop; i++) { cJSON *e = cJSON_CreateObject(); cJSON_AddNumberToObject(e, "n", pp->top[i].n); cJSON_AddBoolToObject(e, "gesture", pp->top[i].g); cJSON_AddItemToArray(top, e); }
        cJSON *lru = cJSON_AddObjectToObject(o, "lru_hit");
        for (int i = 0; i < FL_LRU_N; i++) { char k[8]; snprintf(k, sizeof(k), "%d", FL_LRU[i]); cJSON_AddNumberToObject(lru, k, pp->lru[i]); }
        cJSON_AddNumberToObject(o, "total", pp->total); cJSON_AddNumberToObject(o, "total_same", pp->total_same);
    }
    if (c) {
        cJSON *o = cJSON_AddObjectToObject(j, "creature");
        cJSON_AddStringToObject(o, "last", HOW[c->last < 3 ? c->last : 0]);
        cJSON_AddNumberToObject(o, "bytes", c->bytes);
        for (int h = 0; h < 3; h++) {
            cJSON *e = cJSON_AddObjectToObject(o, HOW[h]);
            cJSON_AddNumberToObject(e, "frames", c->frames[h]); cJSON_AddNumberToObject(e, "gesture_frames", c->gframes[h]);
            cJSON_AddNumberToObject(e, "core1_ms", cyc_ms(c->cyc[h], c->frames[h])); cJSON_AddNumberToObject(e, "band_ms", cyc_ms(c->band[h], c->frames[h]));
        }
        const uint32_t n = c->frames[0] + c->frames[1] + c->frames[2];
        const float raster = cyc_ms(c->cyc[0] + c->band[0], c->frames[0]);
        cJSON_AddNumberToObject(o, "saved_ms_same", c->frames[1] ? raster - cyc_ms(c->cyc[1] + c->band[1], c->frames[1]) : 0.f);
        cJSON_AddNumberToObject(o, "saved_ms_cached", c->frames[2] ? raster - cyc_ms(c->cyc[2] + c->band[2], c->frames[2]) : 0.f);
        cJSON_AddNumberToObject(o, "upkeep_us", cyc_ms(c->upkeep, n) * 1000.f);
    }
    return j;
}

static esp_err_t send_lab(httpd_req_t *r) {
    cJSON *j = lab_json();
    char *out = j ? cJSON_PrintUnformatted(j) : NULL;
    cJSON_Delete(j);
    if (!out) return http_send_json(r, "{\"ok\":false,\"error\":\"no_mem\"}");
    const esp_err_t e = http_send_json(r, out);
    cJSON_free(out);
    return e;
}

static void lab_log(void) {
    static EXT_RAM_BSS_ATTR char line[136];
    int o = snprintf(line, sizeof(line), "lab knobs");
    for (int k = 0; k < FL_N && o < (int)sizeof(line); k++) o += snprintf(line + o, sizeof(line) - (size_t)o, " %s=%d", fps_lab_name(k), fps_lab(k));
    const cd_reuse_t *c = fps_lab_creature();
    mole_diag_event(false, "%s psram=%luKB", line, (unsigned long)((fps_lab_bytes() + (c ? c->bytes : 0)) / 1024));
    fl_sum_t *sp = &s_sum[0];
    if (fps_lab_summary(sp)) {
        #define MS(x) sp->m[x].p50 / 1000.f, sp->m[x].p95 / 1000.f
        mole_diag_event(false, "lab f n=%d sim=%.1f/%.1f dust=%.1f/%.1f cells=%.1f/%.1f send=%.1f/%.1f wait=%.1f/%.1f frame=%.1f/%.1f ms p50/p95",
                        sp->n, MS(FM_SIM), MS(FM_DUST), MS(FM_CELLS), MS(FM_SEND), MS(FM_WAIT), MS(FM_FRAME));
        #undef MS
        #define CM(x) sp->m[x].mean / 1000.f
        mole_diag_event(false, "lab c pre=%.1f chg=%.1f clr=%.1f shp=%.1f halo=%.1f dust=%.1f diff=%.1f let=%.1f chk=%.1f loop=%.1f aft=%.1f band=%.1f oth=%.1f ms",
                        CM(FM_C_PRE), CM(FM_C_CHANGE), CM(FM_C_CLEAR), CM(FM_C_SHAPES), CM(FM_C_HALO), CM(FM_C_DUST), CM(FM_C_DIFF),
                        CM(FM_C_LETTERS), CM(FM_C_CHECK), CM(FM_C_LOOP), CM(FM_C_AFTER), CM(FM_C_BAND), CM(FM_C_OTHER));
        mole_diag_event(false, "lab s move=%.1f cache=%.1f draw=%.1f cut=%.1f push=%.1f wait=%.1f oth=%.1f band=%.1f tx=%.1f k draw=%.1f wait=%.1f band=%.1f ms",
                        CM(FM_S_MOVE), CM(FM_S_CACHE), CM(FM_S_DRAW), CM(FM_S_CUT), CM(FM_S_PUSH), CM(FM_S_WAIT), CM(FM_S_OTHER), CM(FM_S_BAND),
                        CM(FM_S_TX), CM(FM_K_DRAW), CM(FM_K_WAIT), CM(FM_K_BAND));
        mole_diag_event(false, "lab w trace=%.1f simp=%.1f items=%.1f fill=%.1f dust=%.1f now=%.1f water=%.1f rest=%.1f audio=%.1f ms",
                        CM(FM_W_TRACE), CM(FM_W_SIMP), CM(FM_W_ITEMS), CM(FM_W_FILL), CM(FM_W_DUST), CM(FM_W_NOW), CM(FM_W_WATER), CM(FM_W_REST), CM(FM_W_AUDIO));
        mole_diag_event(false, "lab k cells=%.1f kept=%.1f px=%.0f miss=%lu index=%.2f near=%.2f span=%.2f px=%.2f mark=%.2f ms",
                        sp->m[FM_S_CELLS].mean, sp->m[FM_S_KEPT].mean, sp->m[FM_S_PIXELS].mean, (unsigned long)fps_lab_stroke_misses(NULL, NULL),
                        CM(FM_S_INDEX), CM(FM_S_NEAR), CM(FM_S_SPAN), CM(FM_S_PX), CM(FM_S_MARK));
        #undef CM
        mole_diag_event(false, "lab t wake=%lu/%lu/%lu/%lu pres=%lu/%lu/%lu/%lu late=%lu/%lu rep=%lu pos=%.1f/s moves=%.1f/s hold=%lu lab=%.3f/%.3fms",
                        (unsigned long)sp->wake[0], (unsigned long)sp->wake[1], (unsigned long)sp->wake[2], (unsigned long)sp->wake[3],
                        (unsigned long)sp->pres[0], (unsigned long)sp->pres[1], (unsigned long)sp->pres[2], (unsigned long)sp->pres[3],
                        (unsigned long)sp->late, (unsigned long)sp->late_pres, (unsigned long)sp->repeats, sp->done_s, sp->moves_s, (unsigned long)sp->hold,
                        sp->m[FM_LAB].mean / 1000.f, sp->m[FM_LAB].max / 1000.f);
    }
    fl_pose_sum_t *pp = &s_psum[0];
    if (fps_lab_pose_summary(pp))
        mole_diag_event(false, "lab pose n=%d/%d same=%d/%d distinct=%d (idle %d, gesture %d) in %.0fs top=%lu lru=%.0f/%.0f/%.0f/%.0f%%",
                        pp->n, pp->ng, pp->same, pp->same_g, pp->distinct, pp->distinct_i, pp->distinct_g, pp->span_s, (unsigned long)(pp->ntop ? pp->top[0].n : 0),
                        100.f * pp->lru[0], 100.f * pp->lru[1], 100.f * pp->lru[2], 100.f * pp->lru[3]);
    if (c && (fps_lab(FL_SKIP) || fps_lab(FL_CACHE))) {
        const float raster = cyc_ms(c->cyc[0] + c->band[0], c->frames[0]);
        mole_diag_event(false, "lab reuse raster=%lu same=%lu cached=%lu (gesture %lu/%lu) raster=%.1fms hit=%.1fms upkeep=%.0fus bytes=%lu",
                        (unsigned long)c->frames[0], (unsigned long)c->frames[1], (unsigned long)c->frames[2], (unsigned long)c->gframes[1], (unsigned long)c->gframes[2],
                        raster, cyc_ms(c->cyc[1] + c->band[1] + c->cyc[2] + c->band[2], c->frames[1] + c->frames[2]),
                        cyc_ms(c->upkeep, c->frames[0] + c->frames[1] + c->frames[2]) * 1000.f, (unsigned long)c->bytes);
    }
}

/* a knob must never take the device down: its stack's low water under LAB_STACK_MIN and the lab turns itself off (every
 * knob back to its default, its rings freed) until a restart, and says so */
static bool lab_guard(void) {
    if (s_off) return false;
    const UBaseType_t left = uxTaskGetStackHighWaterMark(NULL);
    if (left >= LAB_STACK_MIN) return true;
    s_off = true;
    fps_lab_reset(); fps_lab_reconcile();
    mole_diag_event(true, "lab off: its task's stack ran low (%u bytes left): every knob back to its default", (unsigned)left);
    return false;
}

static void lab_task(void *arg) {
    (void)arg;
    int64_t logged = 0;
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
        if (!lab_guard()) continue;
        fps_lab_reconcile();
        rhythm_prio = fps_lab(FL_APRIO);
        const int64_t now = esp_timer_get_time();
        if (!fps_lab_nondefault()) { logged = 0; continue; }
        if (!logged) logged = now;                  /* (the first line 10 s after a knob moved: something to summarise) */
        else if (now - logged >= LAB_LOG_US) { logged = now; lab_log(); lab_guard(); }
    }
}

static esp_err_t http_get(httpd_req_t *r) {
    char q[24], v[8];
    const int raw = httpd_req_get_url_query_str(r, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, "raw", v, sizeof(v)) == ESP_OK ? atoi(v) : 0;
    if (raw <= 0) return send_lab(r);
    const int n = raw < LAB_CSV_MAX ? raw : LAB_CSV_MAX, len = 12 * (FM_N + 10) * (n + 1);   /* (a line: at most 11 digits a field) */
    char *out = heap_caps_malloc((size_t)len, MALLOC_CAP_SPIRAM);
    if (!out) return http_send_json(r, "{\"ok\":false,\"error\":\"no_mem\"}");
    const int w = fps_lab_csv(out, len, n);
    httpd_resp_set_type(r, "text/csv");
    httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    const esp_err_t e = httpd_resp_send(r, out, w);
    heap_caps_free(out);
    return e;
}

static esp_err_t http_post(httpd_req_t *r) {
    if (s_off) return http_send_json(r, "{\"ok\":false,\"error\":\"lab_off\"}");   /* (its stack ran low: off until a restart) */
    if (r->content_len <= 0 || r->content_len > 512) return http_send_json(r, "{\"ok\":false,\"error\":\"bad_request\"}");
    char body[513];
    const int n = http_recv_full(r, body, r->content_len);
    if (n <= 0) return http_send_json(r, "{\"ok\":false,\"error\":\"recv_failed\"}");
    body[n] = '\0';
    cJSON *j = cJSON_Parse(body);
    if (!cJSON_IsObject(j)) { cJSON_Delete(j); return http_send_json(r, "{\"ok\":false,\"error\":\"bad_json\"}"); }
    const cJSON *it;
    cJSON_ArrayForEach(it, j) {   /* (all checked before any is set: a bad one sets none) */
        if (!strcmp(it->string, "reset")) continue;
        const int e = !cJSON_IsNumber(it) ? -3 : fps_lab_check(it->string, it->valueint);
        if (e < 0) {
            char err[96];
            snprintf(err, sizeof(err), "{\"ok\":false,\"error\":\"%s\",\"knob\":\"%.32s\"}", e == -1 ? "unknown_knob" : e == -2 ? "out_of_range" : "not_a_number", it->string);
            cJSON_Delete(j);
            return http_send_json(r, err);
        }
    }
    const cJSON *rs = cJSON_GetObjectItemCaseSensitive(j, "reset");
    if (cJSON_IsTrue(rs) || (cJSON_IsNumber(rs) && rs->valueint)) fps_lab_reset();
    cJSON_ArrayForEach(it, j) if (strcmp(it->string, "reset")) fps_lab_set(it->string, it->valueint);
    cJSON_Delete(j);
    if (!s_task && xTaskCreatePinnedToCoreWithCaps(lab_task, "fps_lab", LAB_STACK, NULL, 1, &s_task, tskNO_AFFINITY, MALLOC_CAP_SPIRAM) != pdPASS) s_task = NULL;
    if (s_task) { xTaskNotifyGive(s_task); vTaskDelay(pdMS_TO_TICKS(150)); }   /* (its rings made before the answer) */
    else fps_lab_reconcile();
    mole_diag_event(false, "lab set: %s", fps_lab_nondefault() ? "knobs off their defaults" : "all at their defaults");
    return send_lab(r);
}

esp_err_t fps_lab_http_register(httpd_handle_t server) {
    fps_lab_audio_us = &rhythm_busy_us;
    const httpd_uri_t routes[] = {
        { .uri = "/api/lab", .method = HTTP_GET, .handler = http_get },
        { .uri = "/api/lab", .method = HTTP_POST, .handler = http_post },
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(routes[0]); i++) {
        const esp_err_t e = httpd_register_uri_handler(server, &routes[i]);
        if (e != ESP_OK) return e;
    }
    return ESP_OK;
}
