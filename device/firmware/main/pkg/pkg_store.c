/*
 * SPDX-License-Identifier: MIT
 *
 * pkg_store.c: installed packages on flash (pkg_store.h).
 * Plain C: built into the firmware and by test/host/pkg_test.c.
 */
#include "pkg_store.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <dirent.h>

#include <errno.h>

#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_spiffs.h"
/* SPIFFS reports deleted pages as free but can only write into them after a GC: make room first */
#define STORE_MAKE_ROOM(n) do { esp_err_t g_ = esp_spiffs_gc("spiffs", (n)); if (g_ != ESP_OK) STORE_WARN("gc for %u bytes: %s", (unsigned)(n), esp_err_to_name(g_)); } while (0)
#define STORE_WARN(...) ESP_LOGW("pkg_store", __VA_ARGS__)
#define STORE_MALLOC(n) heap_caps_malloc((n), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define STORE_FREE(p)   heap_caps_free(p)
#else
#define STORE_WARN(...) ((void)0)
#define STORE_MAKE_ROOM(n) ((void)0)
#define STORE_MALLOC(n) malloc(n)
#define STORE_FREE(p)   free(p)
#endif

static const char *const KINDS[] = { "scenes", "creature" };

/* ── the request ───────────────────────────────────────────────────────────── */

bool pkg_hex32(const char *hex, uint8_t out[32]) {
    if (!hex || strlen(hex) != 64) return false;
    for (int i = 0; i < 64; i++) {
        char c = hex[i];
        int v = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
        if (v < 0) return false;
        out[i / 2] = (uint8_t)(i & 1 ? out[i / 2] | v : v << 4);
    }
    return true;
}

bool pkg_url_ok(const char *url) {
    const size_t pre = strlen(PKG_URL_PREFIX), n = url ? strlen(url) : 0;
    if (n <= pre + 5 || n >= PKG_URL_MAX || strncmp(url, PKG_URL_PREFIX, pre) ||
        strcmp(url + n - 5, ".json") || strstr(url + pre, "..")) return false;
    const char *segment = url + pre;
    int slashes = 0;
    for (const char *c = segment; *c; c++) {
        if (*c == '/') {
            if (c == segment || (c == segment + 1 && *segment == '.')) return false;
            segment = c + 1;
            slashes++;
        } else if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') ||
                     (*c >= '0' && *c <= '9') || *c == '.' || *c == '_' || *c == '-')) {
            return false;
        }
    }
    return slashes >= 3;
}

void pkg_install_detail(const pkg_req_t *r, char *out, size_t cap) {
    static const char official[] = "apresmoi/molty.uno/";
    const char *owner = r->url + sizeof(PKG_URL_PREFIX) - 1;
    if (cap < 10) { if (cap) out[0] = 0; return; }
    if (!strncmp(owner, official, sizeof(official) - 1)) {
        snprintf(out, cap, "a new package for molty");
        return;
    }
    const char *repo = strchr(owner, '/') + 1;
    const size_t owner_len = (size_t)(repo - owner - 1);
    const size_t repo_len = (size_t)(strchr(repo, '/') - repo);
    const size_t room = cap - 2;  /* slash and terminator */
    const size_t half = room / 2;
    const size_t owner_cap = room - (repo_len < half ? repo_len : half);
    const size_t repo_cap = room - (owner_len < owner_cap ? owner_len : owner_cap);
    const bool cut_owner = owner_len > owner_cap, cut_repo = repo_len > repo_cap;
    snprintf(out, cap, "%.*s%s/%.*s%s", (int)(cut_owner ? owner_cap - 3 : owner_len), owner, cut_owner ? "..." : "",
             (int)(cut_repo ? repo_cap - 3 : repo_len), repo, cut_repo ? "..." : "");
}

const char *pkg_req_parse(const cJSON *args, pkg_req_t *r) {
    memset(r, 0, sizeof(*r));
    const cJSON *id = cJSON_GetObjectItemCaseSensitive(args, "id"), *url = cJSON_GetObjectItemCaseSensitive(args, "url");
    const cJSON *sha = cJSON_GetObjectItemCaseSensitive(args, "sha256"), *size = cJSON_GetObjectItemCaseSensitive(args, "size");
    const cJSON *name = cJSON_GetObjectItemCaseSensitive(args, "name"), *job = cJSON_GetObjectItemCaseSensitive(args, "job");
    const cJSON *to = cJSON_GetObjectItemCaseSensitive(args, "timeout_ms");
    if (!cJSON_IsString(id) || !pkg_id_ok(id->valuestring) || !cJSON_IsString(url) || !pkg_hex32(cJSON_GetStringValue(sha), r->sha256) ||
        !cJSON_IsString(name) || !pkg_text_ok(name->valuestring, PKG_TEXT_MAX) ||
        !cJSON_IsNumber(size) || size->valuedouble < 1 || size->valuedouble > 1e9 || size->valuedouble != (double)(uint32_t)size->valuedouble ||
        (job && (!cJSON_IsString(job) || !job->valuestring[0] || strlen(job->valuestring) >= PKG_JOB_MAX)) ||
        (to && (!cJSON_IsNumber(to) || to->valuedouble < 1000 || to->valuedouble > 120000)))
        return "invalid_args";
    if (!pkg_url_ok(url->valuestring)) return "bad_url";
    r->size = (uint32_t)size->valuedouble;
    if (r->size > PKG_FILE_MAX) return "too_big";
    strcpy(r->id, id->valuestring); strcpy(r->name, name->valuestring); strcpy(r->url, url->valuestring);
    if (job) strcpy(r->job, job->valuestring);
    r->timeout_ms = to ? (unsigned)to->valuedouble : PKG_ASK_MS;
    return NULL;
}

/* ── the index ─────────────────────────────────────────────────────────────── */

/* false when root/name does not fit in out: the cut path would name another file */
static bool path(char *out, size_t n, const char *root, const char *name) { return (size_t)snprintf(out, n, "%s/%s", root, name) < n; }

static bool exists(const char *root, const char *name) {
    char p[96]; struct stat st;
    path(p, sizeof(p), root, name);
    return stat(p, &st) == 0;
}

static char *slurp(const char *p, size_t max, size_t *len) {
    FILE *f = fopen(p, "rb");
    if (!f) return NULL;
    char *buf = STORE_MALLOC(max + 1);
    size_t n = buf ? fread(buf, 1, max + 1, f) : 0;
    fclose(f);
    if (!buf || n > max) { STORE_FREE(buf); return NULL; }
    buf[n] = 0;
    *len = n;
    return buf;
}

static bool entry_from(const cJSON *j, pkg_entry_t *e) {
    const char *id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(j, "id")), *name = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(j, "name"));
    const char *ver = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(j, "version")), *kind = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(j, "kind"));
    const char *sha = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(j, "sha256")), *file = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(j, "file"));
    const cJSON *size = cJSON_GetObjectItemCaseSensitive(j, "size");
    uint8_t tmp[32];
    if (!pkg_id_ok(id) || !pkg_text_ok(name, PKG_TEXT_MAX) || !pkg_text_ok(ver, PKG_VERSION_MAX) || !kind || !pkg_hex32(sha, tmp) ||
        !pkg_text_ok(file, sizeof(e->file) - 1) || strchr(file, '/') || !cJSON_IsNumber(size) || size->valuedouble < 1 || size->valuedouble > PKG_FILE_MAX)
        return false;
    memset(e, 0, sizeof(*e));
    strcpy(e->id, id); strcpy(e->name, name); strcpy(e->version, ver); strcpy(e->sha256, sha); strcpy(e->file, file);
    e->kind = !strcmp(kind, KINDS[PKG_CREATURE]) ? PKG_CREATURE : PKG_SCENES;
    e->size = (uint32_t)size->valuedouble;
    return true;
}

/* the root known to have no index yet (nothing ever installed): SPIFFS scans the whole
 * partition to miss a file, and the flash reads stall the screen for ~300 ms. Only save() writes one */
static char s_no_index[96];

/* every entry of the index (files present or not); a lost index (or index.tmp left by a
 * reset mid-write) is read back */
static int load(const char *root, pkg_entry_t *out, int max) {
    if (!strcmp(s_no_index, root)) return 0;
    char p[96]; size_t len = 0;
    path(p, sizeof(p), root, "index.json");
    char *buf = slurp(p, 16384, &len);
    if (!buf) { path(p, sizeof(p), root, "index.tmp"); buf = slurp(p, 16384, &len); }
    if (!buf) { snprintf(s_no_index, sizeof(s_no_index), "%s", root); return 0; }
    cJSON *j = buf ? cJSON_ParseWithLength(buf, len) : NULL;
    STORE_FREE(buf);
    int n = 0;
    for (const cJSON *c = cJSON_IsArray(j) ? j->child : NULL; c && n < max; c = c->next) if (entry_from(c, &out[n])) n++;
    cJSON_Delete(j);
    return n;
}

cJSON *pkg_entry_json(const pkg_entry_t *e) {
    cJSON *j = cJSON_CreateObject();
    if (!j) return NULL;
    cJSON_AddStringToObject(j, "id", e->id); cJSON_AddStringToObject(j, "name", e->name);
    cJSON_AddStringToObject(j, "version", e->version); cJSON_AddStringToObject(j, "kind", KINDS[e->kind]);
    cJSON_AddNumberToObject(j, "size", e->size);
    return j;
}

static bool save(const char *root, const pkg_entry_t *e, int n) {
    cJSON *a = cJSON_CreateArray();
    for (int i = 0; a && i < n; i++) {
        cJSON *j = pkg_entry_json(&e[i]);
        if (!j) break;
        cJSON_AddStringToObject(j, "sha256", e[i].sha256); cJSON_AddStringToObject(j, "file", e[i].file);
        cJSON_AddItemToArray(a, j);
    }
    char *txt = a && cJSON_GetArraySize(a) == n ? cJSON_PrintUnformatted(a) : NULL;
    cJSON_Delete(a);
    if (!txt) return false;
    char tmp[96], dst[96];
    path(tmp, sizeof(tmp), root, "index.tmp"); path(dst, sizeof(dst), root, "index.json");
    s_no_index[0] = 0;
    FILE *f = fopen(tmp, "wb");
    size_t len = strlen(txt);
    bool ok = f && fwrite(txt, 1, len, f) == len;
    if (f && fclose(f) != 0) ok = false;
    cJSON_free(txt);
    if (!ok) { STORE_WARN("index write %s failed: errno %d", tmp, errno); remove(tmp); return false; }
    remove(dst);                                   /* SPIFFS cannot rename over a file */
    if (rename(tmp, dst) == 0) return true;
    STORE_WARN("index rename failed: errno %d", errno);
    return false;
}

static int find(const pkg_entry_t *e, int n, const char *id) {
    for (int i = 0; i < n; i++) if (!strcmp(e[i].id, id)) return i;
    return -1;
}

/* drop entry i's file unless another entry shares it (the same bytes under two ids) */
static void drop_file(const char *root, const pkg_entry_t *e, int n, int i) {
    for (int q = 0; q < n; q++) if (q != i && !strcmp(e[q].file, e[i].file)) return;
    char p[96];
    path(p, sizeof(p), root, e[i].file);
    remove(p);
}

/* ── install / remove / list ───────────────────────────────────────────────── */

/* the index's entries, on the heap (link, httpd and download stacks stay small) */
static pkg_entry_t *entries(void) { return STORE_MALLOC(sizeof(pkg_entry_t) * (PKG_INSTALLED_MAX + 1)); }

const char *pkg_store_room(const char *root, const char *id, uint32_t size) {
    pkg_entry_t *e = entries();
    if (!e) return "no_space";
    int n = load(root, e, PKG_INSTALLED_MAX);
    uint32_t used = 0;
    for (int i = 0; i < n; i++) if (strcmp(e[i].id, id)) used += e[i].size;
    const bool full = find(e, n, id) < 0 && n >= PKG_INSTALLED_MAX;
    STORE_FREE(e);
    return full || used + size > PKG_QUOTA ? "no_space" : NULL;
}

uint32_t pkg_store_installed_size(const char *root, const char *id) {
    pkg_entry_t e;
    char p[96]; struct stat st;
    if (!pkg_store_find(root, id, &e)) return 0;
    path(p, sizeof(p), root, e.file);
    return stat(p, &st) == 0 ? (uint32_t)st.st_size : 0;
}

int pkg_store_sweep(const char *root) {
    pkg_entry_t *e = entries();
    if (!e) return 0;
    const int n = load(root, e, PKG_INSTALLED_MAX);
    const bool have_index = exists(root, "index.json");
    DIR *d = opendir(root);
    int gone = 0;
    for (struct dirent *de = d ? readdir(d) : NULL; de; de = readdir(d)) {
        const char *name = de->d_name;
        if (name[0] == '.' || !strcmp(name, "index.json") || (!have_index && !strcmp(name, "index.tmp"))) continue;
        bool named = false;
        for (int i = 0; i < n && !named; i++) named = !strcmp(e[i].file, name);
        if (named) continue;
        char p[96];
        if (path(p, sizeof(p), root, name) && remove(p) == 0) gone++;
    }
    if (d) closedir(d);
    STORE_FREE(e);
    return gone;
}

/* at most r->size bytes into buf, hashed as they come */
const char *pkg_fetch(const pkg_req_t *r, const pkg_io_t *io, uint8_t *buf) {
    int64_t cl = -1;
    const char *e = io->open(io->ctx, r->url, &cl);
    if (e) { io->close(io->ctx); return e; }
    if (cl > (int64_t)r->size) { io->close(io->ctx); return "too_big"; }
    io->sha_start(io->ctx);
    uint32_t got = 0;
    for (;;) {
        int n = io->read(io->ctx, buf + got, (int)(r->size + 1 - got));   /* one byte past: a longer file shows */
        if (n < 0) { e = "download"; break; }
        if (n == 0) break;
        io->sha_update(io->ctx, buf + got, (size_t)n);
        if ((got += (uint32_t)n) > r->size) { e = "too_big"; break; }
    }
    uint8_t d[32];
    io->sha_finish(io->ctx, d);
    io->close(io->ctx);
    if (e) return e;
    return got != r->size || memcmp(d, r->sha256, 32) ? "hash_mismatch" : NULL;
}

const char *pkg_store_put(const char *root, const pkg_req_t *r, const uint8_t *buf, pkg_entry_t *out) {
    const char *e;
    pkg_t *p = pkg_parse((const char *)buf, r->size, &e);
    if (!p) return "bad_package";
    pkg_entry_t ent = { .kind = p->kind, .size = r->size };
    bool same = !strcmp(p->id, r->id);
    strcpy(ent.id, p->id); strcpy(ent.name, p->name); strcpy(ent.version, p->version);
    pkg_unref(p);
    if (!same) return "bad_package";
    for (int i = 0; i < 32; i++) snprintf(ent.sha256 + 2 * i, 3, "%02x", r->sha256[i]);   /* = the bytes' (pkg_fetch) */
    snprintf(ent.file, sizeof(ent.file), "%.8s.json", ent.sha256);
    if ((e = pkg_store_room(root, r->id, r->size))) return e;

    pkg_entry_t *all = entries();
    if (!all) return "no_space";
    int n = load(root, all, PKG_INSTALLED_MAX), i = find(all, n, r->id);
    for (int q = 0; q < n; q++) {
        /* A short filename collision must never overwrite another package's bytes. */
        if (!strcmp(all[q].file, ent.file) && strcmp(all[q].sha256, ent.sha256)) {
            STORE_FREE(all);
            return "no_space";
        }
    }

    char fp[96];
    path(fp, sizeof(fp), root, ent.file);
    STORE_MAKE_ROOM(r->size);
    FILE *f = fopen(fp, "wb");
    if (!f) STORE_WARN("open %s failed: errno %d", fp, errno);
    bool ok = f && fwrite(buf, 1, r->size, f) == r->size;
    if (f && !ok) STORE_WARN("write %s failed: errno %d", fp, errno);
    if (f && fclose(f) != 0) { STORE_WARN("close %s failed: errno %d", fp, errno); ok = false; }
    pkg_entry_t old = i >= 0 ? all[i] : (pkg_entry_t){ 0 };
    if (ok) {
        if (i < 0) i = n++;
        all[i] = ent;
        ok = save(root, all, n);
        if (ok && old.file[0] && strcmp(old.file, ent.file)) { all[i] = old; drop_file(root, all, n, i); }
    }
    STORE_FREE(all);
    if (!ok) { remove(fp); return "no_space"; }
    *out = ent;
    return NULL;
}

int pkg_store_list(const char *root, pkg_entry_t *out, int max) {
    pkg_entry_t *e = entries();
    int n = e ? load(root, e, PKG_INSTALLED_MAX) : 0, k = 0;
    for (int i = 0; i < n && k < max; i++) if (exists(root, e[i].file)) out[k++] = e[i];
    STORE_FREE(e);
    return k;
}

bool pkg_store_find(const char *root, const char *id, pkg_entry_t *out) {
    pkg_entry_t *e = entries();
    int n = e ? pkg_store_list(root, e, PKG_INSTALLED_MAX) : 0, i = find(e, n, id);
    if (i >= 0 && out) *out = e[i];
    STORE_FREE(e);
    return i >= 0;
}

const char *pkg_store_remove(const char *root, const char *id) {
    pkg_entry_t *e = entries();
    int n = e ? load(root, e, PKG_INSTALLED_MAX) : 0, i = find(e, n, id);
    const bool present = i >= 0 && exists(root, e[i].file);
    if (i >= 0) {
        drop_file(root, e, n, i);
        e[i] = e[--n];
        save(root, e, n);
    }
    STORE_FREE(e);
    return present ? NULL : "not_installed";   /* a vanished file: its entry goes too */
}

/* Its bytes: the index and the file, two opens. Not through pkg_store_find, whose list checks every package's file is
 * there: on SPIFFS each open or stat scans the partition's lookup pages (~0.5 MB of flash), so a scene.play read about
 * 4 MB and held the link's commands 5 s (2026-12-08). A missing file reads nothing all the same. */
char *pkg_store_read(const char *root, const char *id, size_t *len) {
    pkg_entry_t *all = entries(), e;
    const int n = all ? load(root, all, PKG_INSTALLED_MAX) : 0, i = find(all, n, id);
    if (i >= 0) e = all[i];
    STORE_FREE(all);
    if (i < 0) return NULL;
    char p[96];
    path(p, sizeof(p), root, e.file);
    return slurp(p, PKG_FILE_MAX, len);
}

void pkg_store_free(char *buf) { STORE_FREE(buf); }
