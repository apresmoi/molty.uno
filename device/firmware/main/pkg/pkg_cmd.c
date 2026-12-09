/*
 * SPDX-License-Identifier: MIT
 *
 * pkg_cmd.c: packages and scenes on the link and the local API (pkg_cmd.h).
 */
#include "pkg_cmd.h"
#include "pkg_store.h"
#include "pkg_cache.h"
#include "pkg_creature.h"
#include "creature_player.h"
#include "scene_player.h"
#include "link_ask.h"
#include "link_cmd.h"
#include "link_client.h"
#include "mole_creature.h"
#include "mole_fluid.h"
#include "mole_diag.h"
#include "molty_board.h"
#include "http.h"
#include "esp_timer.h"

#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_spiffs.h"
#include "esp_tls_errors.h"
#include "mbedtls/sha256.h"

#define DL_STACK  8192                 /* the TLS handshake runs on this task, its stack in PSRAM (internal RAM is the
                                        * scarce one: an 8 KB internal stack failed on fragmentation) */
#define SAVE_STACK 4096                /* the store's write: internal (a PSRAM stack must not run while the flash is written) */
#define SPARE     16384                /* SPIFFS bytes left free beside a package */
#define COLOR_YES 0x3ccf96             /* green, as the self-update's question */
#define COLOR_NO  0xf1f3f5

/* One writer of the store at a time, and the parsed-package cache. Created on first use. */
static _Atomic(SemaphoreHandle_t) s_lock_h;
static pkg_cache_t s_cache;            /* the parsed scene packages (pkg_cache.h) */
static atomic_bool s_installing;       /* from the question until the install ends */
static pkg_req_t s_req;                /* that install (link task, then its download task) */

static void lock(void)
{
    SemaphoreHandle_t m = atomic_load(&s_lock_h);
    if (!m) {
        SemaphoreHandle_t fresh = xSemaphoreCreateMutex(), none = NULL;
        configASSERT(fresh);
        if (atomic_compare_exchange_strong(&s_lock_h, &none, fresh)) m = fresh;
        else { vSemaphoreDelete(fresh); m = none; }
    }
    xSemaphoreTake(m, portMAX_DELAY);
}
static void unlock(void) { xSemaphoreGive(atomic_load(&s_lock_h)); }

/* id's (NULL: any): the store changed under it */
static void drop_cache(const char *id)
{
    lock();
    pkg_cache_drop(&s_cache, id);
    unlock();
}

static esp_err_t refuse(const char *e) { return !strcmp(e, "invalid_args") ? ESP_ERR_INVALID_ARG : link_cmd_refuse(e); }

/* {"t":"evt","name":"pkg","data":{job?, id, state, <key>: <val>}} while the link is up */
static void send_evt(const char *state, const char *key, const char *val)
{
    cJSON *j = cJSON_CreateObject(), *d = cJSON_CreateObject();
    if (!j || !d) { cJSON_Delete(j); cJSON_Delete(d); return; }
    cJSON_AddStringToObject(j, "t", "evt"); cJSON_AddStringToObject(j, "name", "pkg");
    if (s_req.job[0]) cJSON_AddStringToObject(d, "job", s_req.job);
    cJSON_AddStringToObject(d, "id", s_req.id); cJSON_AddStringToObject(d, "state", state);
    if (key) cJSON_AddStringToObject(d, key, val);
    cJSON_AddItemToObject(j, "data", d);
    if (link_client_connected()) link_send_json(j);
    cJSON_Delete(j);
    mole_diag_event(strcmp(state, "installed") != 0, "pkg.%s %s %s", state, s_req.id, val ? val : "");
}

/* ── the download: esp_http_client over verified TLS, mbedtls SHA-256 ──────── */

typedef struct { esp_http_client_handle_t http; mbedtls_sha256_context sha; char err[16]; uint32_t got; } dl_t;
/* the download fills the ring to this much; saving it, the rest (pkg_store_put) */
#define DL_RING_PCT 90.f

static const char *io_open(void *ctx, const char *url, int64_t *len)
{
    dl_t *d = ctx;
    esp_http_client_config_t cfg = {
        .url = url,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .timeout_ms = 15000,
        .buffer_size = 2048,
        .user_agent = "molty-firmware",
        .keep_alive_enable = false,
        .disable_auto_redirect = true,   /* the bytes come from the allowlisted URL, or not at all */
    };
    if (!(d->http = esp_http_client_init(&cfg))) return "oom";
    if (esp_http_client_open(d->http, 0) != ESP_OK) {
        int code = 0, flags = 0;
        esp_http_client_get_and_clear_last_tls_error(d->http, &code, &flags);
        return flags || code >= ESP_ERR_MBEDTLS_CERT_PARTLY_OK ? "tls" : "download";
    }
    if (esp_http_client_fetch_headers(d->http) < 0) return "download";
    int st = esp_http_client_get_status_code(d->http);
    if (st != 200) { snprintf(d->err, sizeof(d->err), "http_%d", st); return d->err; }
    int64_t cl = esp_http_client_is_chunked_response(d->http) ? -1 : esp_http_client_get_content_length(d->http);
    *len = cl > 0 ? cl : -1;
    return NULL;
}
/* 0 before the body is complete is a stall (a read that timed out on a weak signal, errno
 * EAGAIN), not the end: wait and read on, a few times, then call it a failed download */
static int io_read(void *ctx, uint8_t *buf, int cap)
{
    dl_t *d = ctx;
    for (int tries = 0;; tries++) {
        const int n = esp_http_client_read(d->http, (char *)buf, cap);
        if (n > 0 && s_req.size) { d->got += (uint32_t)n; mole_fluid_progress(DL_RING_PCT * fminf(1.f, (float)d->got / (float)s_req.size), false); }
        if (n != 0 || esp_http_client_is_complete_data_received(d->http)) return n;
        if (tries >= 4) return -1;
        mole_diag_event(false, "pkg.stall retry %d", tries + 1);
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}
static void io_close(void *ctx)
{
    dl_t *d = ctx;
    if (!d->http) return;
    esp_http_client_close(d->http);
    esp_http_client_cleanup(d->http);
    d->http = NULL;
}
static void io_sha_start(void *ctx) { dl_t *d = ctx; mbedtls_sha256_init(&d->sha); mbedtls_sha256_starts(&d->sha, 0); }
static void io_sha_update(void *ctx, const uint8_t *b, size_t n) { mbedtls_sha256_update(&((dl_t *)ctx)->sha, b, n); }
static void io_sha_finish(void *ctx, uint8_t out[32]) { dl_t *d = ctx; mbedtls_sha256_finish(&d->sha, out); mbedtls_sha256_free(&d->sha); }

/* the store's write (internal stack: it writes SPIFFS), the download task waiting: the file and its index, the cache */
static struct { TaskHandle_t dl; uint8_t *buf; const char *e; pkg_entry_t ent; } s_save;
static void save_task(void *arg)
{
    (void)arg;
    lock();
    s_save.e = pkg_store_put(PKG_ROOT, &s_req, s_save.buf, &s_save.ent);
    unlock();
    drop_cache(s_req.id);
    if (!s_save.e) {   /* parsed here (this task runs under the screen's), so the first scene of it starts at once */
        const char *pe;
        pkg_t *p = pkg_parse((const char *)s_save.buf, s_req.size, &pe);
        if (p) { lock(); pkg_cache_put(&s_cache, p); unlock(); }
    }
    mole_diag_event(false, "pkg.save stack left %u", (unsigned)uxTaskGetStackHighWaterMark(NULL));
    xTaskNotifyGive(s_save.dl);
    vTaskDelete(NULL);
}

/* the download (PSRAM stack: TLS, PSRAM buffers and the events, never the flash; the write is save_task's) */
static void download_task(void *arg)
{
    (void)arg;
    static dl_t d;
    const pkg_io_t io = { &d, io_open, io_read, io_close, io_sha_start, io_sha_update, io_sha_finish };
    s_save.dl = xTaskGetCurrentTaskHandle();
    s_save.buf = heap_caps_malloc(s_req.size + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    d.got = 0;
    mole_fluid_progress(0.f, false);                   /* the ring forms as the question blows away */
    const char *e = s_save.buf ? pkg_fetch(&s_req, &io, s_save.buf) : "oom";
    if (!e) {
        if (xTaskCreate(save_task, "pkg_save", SAVE_STACK, NULL, 1, NULL) == pdPASS) { ulTaskNotifyTake(pdTRUE, portMAX_DELAY); e = s_save.e; }
        else e = "oom";
    }
    heap_caps_free(s_save.buf);
    if (e) mole_fluid_progress_stop();                 /* it lets go where it got to */
    else mole_fluid_progress(100.f, true);             /* full, then into the water */
    if (e) send_evt("failed", "error", e);
    else send_evt("installed", "version", s_save.ent.version);
    atomic_store(&s_installing, false);
    vTaskDeleteWithCaps(NULL);
}

/* the question ended (link task): yes downloads, anything else declines */
static void on_answer(int index, const char *reason)
{
    if (index == 0 && xTaskCreatePinnedToCoreWithCaps(download_task, "pkg_install", DL_STACK, NULL, 1, NULL, tskNO_AFFINITY,
                                                      MALLOC_CAP_SPIRAM) == pdPASS) return;
    if (index == 0) send_evt("failed", "error", "oom");
    else send_evt("declined", "reason", index == 1 ? "declined" : reason);
    atomic_store(&s_installing, false);
}

/* SPIFFS itself must hold it too (the console page, the creature and the log share it). An update replaces the
 * installed file, so its bytes count as free; when the bytes are there but only as deleted pages, SPIFFS collects
 * them first. */
static const char *room(const pkg_req_t *r)
{
    size_t total = 0, used = 0;
    pkg_store_sweep(PKG_ROOT);                         /* nothing the store does not list */
    const size_t freed = pkg_store_installed_size(PKG_ROOT, r->id);
    if (esp_spiffs_info("spiffs", &total, &used) != ESP_OK) return "no_space";
    if (used + r->size + SPARE > total + freed) {
        esp_spiffs_gc("spiffs", r->size + SPARE);
        if (esp_spiffs_info("spiffs", &total, &used) != ESP_OK || used + r->size + SPARE > total + freed) {
            mole_diag_event(true, "pkg.no_space spiffs %u of %u used, need %u (frees %u)", (unsigned)used, (unsigned)total,
                            (unsigned)(r->size + SPARE), (unsigned)freed);
            return "no_space";
        }
    }
    const char *e = pkg_store_room(PKG_ROOT, r->id, r->size);
    drop_cache(NULL);                                  /* (the room made may have taken the cached one) */
    return e;
}

esp_err_t pkg_cmd_install(const cJSON *args, cJSON **out)
{
    if (!molty_board_has(MOLTY_CAP_TOUCH)) return ESP_ERR_NOT_SUPPORTED;   /* nobody could say yes */
    pkg_req_t r;
    const char *e = pkg_req_parse(args, &r);
    if (!e) e = room(&r);
    bool idle = false;
    if (!e && !atomic_compare_exchange_strong(&s_installing, &idle, true)) e = "busy";
    if (e) { mole_diag_event(true, "pkg.refused %s", e); return refuse(e); }
    s_req = r;
    /* the question names what is installed, in full: "INSTALL ASTROLOGY?" */
    const char *name = r.name;
    int len = (int)strlen(name);
    while (len > 0 && name[len - 1] == ' ') len--;
    if (!len) { name = r.id; len = (int)strlen(name); }
    if (len > FLUID_ASK_TITLE_MAX - 9) len = FLUID_ASK_TITLE_MAX - 9;   /* "install " + it + "?" */
    char title[64];
    snprintf(title, sizeof(title), "install %.*s?", len, name);
    char detail[FLUID_ASK_DETAIL_MAX + 1];
    pkg_install_detail(&r, detail, sizeof(detail));
    const char *labels[2] = { "install", "not now" };
    const int32_t colors[2] = { COLOR_YES, COLOR_NO };
    cJSON *j = cJSON_CreateObject();
    esp_err_t err = j ? link_ask_open(r.job[0] ? r.job : r.id, title, detail, labels, colors, 2, r.timeout_ms, on_answer) : ESP_ERR_NO_MEM;
    if (err != ESP_OK) { atomic_store(&s_installing, false); cJSON_Delete(j); return err; }
    if (r.job[0]) cJSON_AddStringToObject(j, "job", r.job);
    cJSON_AddStringToObject(j, "id", r.id);
    *out = j;
    return ESP_OK;
}

static const char *id_arg(const cJSON *args)
{
    const char *id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(args, "id"));
    return pkg_id_ok(id) ? id : NULL;
}

static const char *remove_pkg(const char *id)
{
    lock();
    const char *e = pkg_store_remove(PKG_ROOT, id);
    unlock();
    drop_cache(id);
    return e;
}

esp_err_t pkg_cmd_remove(const cJSON *args, cJSON **out)
{
    const char *id = id_arg(args);
    if (!id) return ESP_ERR_INVALID_ARG;
    const char *e = remove_pkg(id);
    if (e) return refuse(e);
    if (!(*out = cJSON_CreateObject())) return ESP_ERR_NO_MEM;
    cJSON_AddStringToObject(*out, "removed", id);
    return ESP_OK;
}

static cJSON *list_json(void)
{
    pkg_entry_t *e = heap_caps_malloc(sizeof(pkg_entry_t) * PKG_INSTALLED_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    cJSON *j = cJSON_CreateObject(), *a = cJSON_AddArrayToObject(j, "packages");
    int n = e ? pkg_store_list(PKG_ROOT, e, PKG_INSTALLED_MAX) : 0;
    for (int i = 0; a && i < n; i++) cJSON_AddItemToArray(a, pkg_entry_json(&e[i]));
    heap_caps_free(e);
    return j;
}

esp_err_t pkg_cmd_list(const cJSON *args, cJSON **out)
{
    (void)args;
    return (*out = list_json()) ? ESP_OK : ESP_ERR_NO_MEM;
}

/* ── scenes ────────────────────────────────────────────────────────────────── */

/* the installed package, parsed (one reference for the caller): the cache, else the file */
static const char *load(const char *id, pkg_t **out, uint32_t *read_ms, uint32_t *parse_ms)
{
    lock();
    *read_ms = *parse_ms = 0;
    /* (the cache is dropped wherever the store changes: no look at the store here, whose by-name lookup reads every
     * block's index, ~0.5 MB of flash in ~130 ms of cache-off slivers, a hitch in whatever moves on screen) */
    pkg_t *p = pkg_cache_get(&s_cache, id);
    if (!p) {
        /* reading and parsing a package takes ~0.4 s: under the screen's tasks (priority 2), so it takes their spare
         * time instead of stalling their frames (the caller waits a little longer) */
        const UBaseType_t prio = uxTaskPriorityGet(NULL);
        if (prio > 1) vTaskPrioritySet(NULL, 1);
        size_t len = 0;
        const int64_t t0 = esp_timer_get_time();
        char *buf = pkg_store_read(PKG_ROOT, id, &len);
        const int64_t t1 = esp_timer_get_time();
        const bool stored = buf != NULL;
        const char *err;
        p = stored ? pkg_parse(buf, len, &err) : NULL;
        *read_ms = (uint32_t)((t1 - t0) / 1000); *parse_ms = (uint32_t)((esp_timer_get_time() - t1) / 1000);
        pkg_store_free(buf);
        if (prio > 1) vTaskPrioritySet(NULL, prio);
        if (!p) { unlock(); return stored ? "bad_package" : "not_installed"; }
        pkg_cache_put(&s_cache, p);
    }
    pkg_ref(p);
    *out = p;
    unlock();
    return NULL;
}

/* every installed scene package parsed into the cache, once after boot (under the screen's tasks), so the first
 * scene of each starts at once */
static void warm_task(void *arg)
{
    (void)arg;
    pkg_entry_t *e = heap_caps_malloc(sizeof(pkg_entry_t) * PKG_INSTALLED_MAX, MALLOC_CAP_SPIRAM);
    const int n = e ? pkg_store_list(PKG_ROOT, e, PKG_INSTALLED_MAX) : 0;
    int warm = 0;
    for (int i = 0; i < n && warm < PKG_CACHE_N; i++) {
        if (e[i].kind != PKG_SCENES) continue;
        pkg_t *p; uint32_t r, q;
        if (!load(e[i].id, &p, &r, &q)) { pkg_unref(p); warm++; }
    }
    heap_caps_free(e);
    mole_diag_event(false, "pkg.warm %d scene packages, stack left %u", warm, (unsigned)uxTaskGetStackHighWaterMark(NULL));
    vTaskDelete(NULL);
}
void pkg_cmd_warm(void)
{
    if (xTaskCreate(warm_task, "pkg_warm", SAVE_STACK, NULL, 1, NULL) != pdPASS)   /* (internal stack: it reads SPIFFS) */
        mole_diag_event(true, "pkg.warm no task");
}

static const char *scene_start(const cJSON *args, mole_scene_op_t op, cJSON **out)
{
    const char *id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(args, "pkg"));
    const char *layout = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(args, "layout"));
    const cJSON *params = cJSON_GetObjectItemCaseSensitive(args, "params"), *ttl = cJSON_GetObjectItemCaseSensitive(args, "ttl_s");
    if (!pkg_id_ok(id) || !layout || !layout[0] || strlen(layout) > PKG_KEY_MAX || (params && !cJSON_IsObject(params)) ||
        (ttl && (!cJSON_IsNumber(ttl) || ttl->valuedouble < 1 || ttl->valuedouble > SCENE_TTL_MAX)))
        return "invalid_args";
    pkg_t *p;
    uint32_t read_ms, parse_ms;
    const char *e = load(id, &p, &read_ms, &parse_ms);
    if (e) return e;
    const int64_t t0 = esp_timer_get_time();
    scene_t *sc = scene_build(p, layout, params, ttl ? (float)ttl->valuedouble : 0.f, &e);
    pkg_unref(p);
    if (!sc) return e;
    const float ttl_s = sc->ttl;
    const int64_t t1 = esp_timer_get_time();
    if (mole_creature_select("fluid") != ESP_OK || mole_fluid_scene(op, sc) != ESP_OK) { scene_free(sc); return "busy"; }
    mole_diag_event(false, "scene.cmd %s %s: read %ums parse %ums build %ums hand %ums", id, layout, (unsigned)read_ms, (unsigned)parse_ms,
                    (unsigned)((t1 - t0) / 1000), (unsigned)((esp_timer_get_time() - t1) / 1000));
    if (op == MOLE_SCENE_PLAY) link_ask_cancel();   /* it took the screen (a queued one waits its turn) */
    cJSON *j = cJSON_CreateObject();
    if (!j) return "oom";
    cJSON_AddStringToObject(j, "pkg", id); cJSON_AddStringToObject(j, "layout", layout);
    cJSON_AddNumberToObject(j, "ttl_s", ttl_s);
    *out = j;
    return NULL;
}

static esp_err_t scene_cmd(const cJSON *args, cJSON **out, mole_scene_op_t op)
{
    const char *e = scene_start(args, op, out);
    return !e ? ESP_OK : !strcmp(e, "oom") ? ESP_ERR_NO_MEM : refuse(e);
}
esp_err_t pkg_cmd_scene_play(const cJSON *args, cJSON **out) { return scene_cmd(args, out, MOLE_SCENE_PLAY); }
esp_err_t pkg_cmd_scene_queue(const cJSON *args, cJSON **out) { return scene_cmd(args, out, MOLE_SCENE_QUEUE); }

esp_err_t pkg_cmd_scene_clear(const cJSON *args, cJSON **out)
{
    (void)args; (void)out;
    esp_err_t e = mole_creature_select("fluid");
    return e != ESP_OK ? e : mole_fluid_scene(MOLE_SCENE_CLEAR, NULL);
}

/* ── creatures: the built-in and installed creature packages (pkg_creature.h) ── */

/* {current, creatures: [{id, name, version, source}]} */
static cJSON *creature_list_json(void)
{
    pkgc_entry_t *e = heap_caps_malloc(sizeof(pkgc_entry_t) * (PKG_INSTALLED_MAX + 8), MALLOC_CAP_SPIRAM);
    cJSON *j = cJSON_CreateObject(), *a = cJSON_CreateArray();
    if (!e || !j || !a) { heap_caps_free(e); cJSON_Delete(j); cJSON_Delete(a); return NULL; }
    char cur[PKG_ID_MAX + 1];
    mole_fluid_creature_id(cur, sizeof(cur));
    cJSON_AddStringToObject(j, "current", cur);
    const int n = pkgc_list(e, PKG_INSTALLED_MAX + 8);
    for (int i = 0; i < n; i++) {
        cJSON *o = cJSON_CreateObject();
        if (!o) break;
        cJSON_AddStringToObject(o, "id", e[i].id); cJSON_AddStringToObject(o, "name", e[i].name);
        cJSON_AddStringToObject(o, "version", e[i].version); cJSON_AddStringToObject(o, "source", e[i].builtin ? "builtin" : "installed");
        cJSON_AddItemToArray(a, o);
    }
    cJSON_AddItemToObject(j, "creatures", a);
    heap_caps_free(e);
    return j;
}

/* creature `id` becomes the creature (checked here: the answer is the outcome) and the choice */
static const char *creature_select(const char *id, cJSON **out)
{
    if (!pkg_id_ok(id)) return "invalid_args";
    size_t len = 0;
    char *json = pkgc_bytes(id, &len);
    if (!json) return "not_installed";
    const char *err = NULL;
    cp_t *c = cp_create(json, len, &err);
    if (!c) { heap_caps_free(json); mole_diag_event(true, "creature.select %s: %s", id, err); return "bad_package"; }
    cJSON *j = cJSON_CreateObject();
    if (j) { cJSON_AddStringToObject(j, "id", id); cJSON_AddStringToObject(j, "name", cp_name(c)); }
    cp_destroy(c);
    if (!j) { heap_caps_free(json); return "oom"; }
    if (mole_creature_select("fluid") != ESP_OK || mole_fluid_creature_package(id, json, len) != ESP_OK) { cJSON_Delete(j); return "busy"; }
    pkgc_choose(id);
    *out = j;
    return NULL;
}

esp_err_t pkg_cmd_creature_select(const cJSON *args, cJSON **out)
{
    const cJSON *id = cJSON_GetObjectItemCaseSensitive(args, "id");
    if (!cJSON_IsObject(args) || cJSON_GetArraySize(args) != 1 || !cJSON_IsString(id)) return ESP_ERR_INVALID_ARG;
    const char *e = creature_select(id->valuestring, out);
    return e ? refuse(e) : ESP_OK;
}

esp_err_t pkg_cmd_creature_list(const cJSON *args, cJSON **out)
{
    (void)args;
    return (*out = creature_list_json()) ? ESP_OK : ESP_ERR_NO_MEM;
}

/* ── the local API (the console) ───────────────────────────────────────────── */

static esp_err_t send_err(httpd_req_t *r, const char *e)
{
    char b[64];
    snprintf(b, sizeof(b), "{\"ok\":false,\"error\":\"%s\"}", e);
    return http_send_json(r, b);
}

static esp_err_t send_obj(httpd_req_t *r, cJSON *j)
{
    if (!j) return send_err(r, "oom");
    cJSON_AddBoolToObject(j, "ok", true);
    char *body = cJSON_PrintUnformatted(j);
    cJSON_Delete(j);
    if (!body) return send_err(r, "oom");
    esp_err_t e = http_send_json(r, body);
    cJSON_free(body);
    return e;
}

static esp_err_t http_list(httpd_req_t *r) { return send_obj(r, list_json()); }

static esp_err_t http_remove(httpd_req_t *r)
{
    char q[64] = "", id[PKG_ID_MAX + 2] = "";
    if (httpd_req_get_url_query_str(r, q, sizeof(q)) != ESP_OK || httpd_query_key_value(q, "id", id, sizeof(id)) != ESP_OK || !pkg_id_ok(id))
        return send_err(r, "invalid_args");
    const char *e = remove_pkg(id);
    if (e) return send_err(r, e);
    cJSON *j = cJSON_CreateObject();
    if (j) cJSON_AddStringToObject(j, "removed", id);
    return send_obj(r, j);
}

static esp_err_t http_scene(httpd_req_t *r)
{
    if (r->content_len <= 0 || r->content_len > 16384) return send_err(r, "invalid_args");
    char *body = heap_caps_malloc((size_t)r->content_len + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!body) return send_err(r, "oom");
    int got = http_recv_full(r, body, r->content_len);
    body[got > 0 ? got : 0] = 0;
    cJSON *args = got == r->content_len ? cJSON_Parse(body) : NULL;
    heap_caps_free(body);
    cJSON *out = NULL;
    const char *e = cJSON_IsObject(args) ? scene_start(args, MOLE_SCENE_PLAY, &out) : "invalid_args";
    cJSON_Delete(args);
    return e ? send_err(r, e) : send_obj(r, out);
}

static esp_err_t http_creature_list(httpd_req_t *r) { return send_obj(r, creature_list_json()); }

static esp_err_t http_creature_select(httpd_req_t *r)
{
    char q[64] = "", id[PKG_ID_MAX + 2] = "";
    if (httpd_req_get_url_query_str(r, q, sizeof(q)) != ESP_OK || httpd_query_key_value(q, "id", id, sizeof(id)) != ESP_OK)
        return send_err(r, "invalid_args");
    cJSON *out = NULL;
    const char *e = creature_select(id, &out);
    return e ? send_err(r, e) : send_obj(r, out);
}

esp_err_t pkg_http_register(httpd_handle_t server)
{
    const httpd_uri_t routes[] = {
        {.uri = "/api/pkg",   .method = HTTP_GET,    .handler = http_list},
        {.uri = "/api/pkg",   .method = HTTP_DELETE, .handler = http_remove},
        {.uri = "/api/scene", .method = HTTP_POST,   .handler = http_scene},
        {.uri = "/api/creature/list",   .method = HTTP_GET,  .handler = http_creature_list},
        {.uri = "/api/creature/select", .method = HTTP_POST, .handler = http_creature_select},
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(routes[0]); i++) {
        esp_err_t e = httpd_register_uri_handler(server, &routes[i]);
        if (e != ESP_OK) return e;
    }
    return ESP_OK;
}
