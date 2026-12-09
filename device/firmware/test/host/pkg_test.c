/*
 * SPDX-License-Identifier: MIT
 *
 * pkg_test.c: host test for main/pkg: the strict parser (pkg_parse.c) and the store
 * (pkg_store.c) against a temporary directory and a fake download.
 *
 * Checks: the sample package (fixtures/shapes.json) parses with its assets, layouts, params
 * and bindings; malformed, oversized, unknown-key, unknown-kind, unresolved-asset and
 * bad-binding files are refused; pkg.install's arguments (the URL allowlist above all);
 * install verifies the size and SHA-256 before anything is written, keeps the quota, refuses
 * a file that is not the package asked for, survives a "reboot" (a fresh read of the index),
 * replaces an older version, and remove / a vanished file mean not installed.
 *
 * Build + run: test/host/pkg_build.sh
 */
#define _POSIX_C_SOURCE 200809L
#include "pkg_parse.h"
#include "pkg_store.h"
#include "pkg_cache.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int s_fail = 0, s_pass = 0;
#define CHECK(cond, ...) do { if (cond) s_pass++; else { s_fail++; printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

/* ── SHA-256 (FIPS 180-4), for the fake download's digest ──────────────────── */
typedef struct { uint32_t h[8]; uint8_t buf[64]; uint64_t len; } sha_t;
static const uint32_t K[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
    0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
    0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
    0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
    0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
    0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2 };
#define ROR(x, n) ((x) >> (n) | (x) << (32 - (n)))
static void sha_block(sha_t *s, const uint8_t *p) {
    uint32_t w[64], a[8];
    for (int i = 0; i < 16; i++) w[i] = (uint32_t)p[4 * i] << 24 | p[4 * i + 1] << 16 | p[4 * i + 2] << 8 | p[4 * i + 3];
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = ROR(w[i - 15], 7) ^ ROR(w[i - 15], 18) ^ w[i - 15] >> 3, s1 = ROR(w[i - 2], 17) ^ ROR(w[i - 2], 19) ^ w[i - 2] >> 10;
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    memcpy(a, s->h, sizeof(a));
    for (int i = 0; i < 64; i++) {
        uint32_t t1 = a[7] + (ROR(a[4], 6) ^ ROR(a[4], 11) ^ ROR(a[4], 25)) + ((a[4] & a[5]) ^ (~a[4] & a[6])) + K[i] + w[i];
        uint32_t t2 = (ROR(a[0], 2) ^ ROR(a[0], 13) ^ ROR(a[0], 22)) + ((a[0] & a[1]) ^ (a[0] & a[2]) ^ (a[1] & a[2]));
        memmove(a + 1, a, 7 * sizeof(uint32_t));
        a[4] += t1; a[0] = t1 + t2;
    }
    for (int i = 0; i < 8; i++) s->h[i] += a[i];
}
static void sha_init(sha_t *s) {
    static const uint32_t H[8] = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 };
    memcpy(s->h, H, sizeof(H)); s->len = 0;
}
static void sha_update(sha_t *s, const uint8_t *p, size_t n) {
    for (size_t i = 0; i < n; i++) { s->buf[s->len++ % 64] = p[i]; if (s->len % 64 == 0) sha_block(s, s->buf); }
}
static void sha_final(sha_t *s, uint8_t out[32]) {
    uint64_t bits = s->len * 8; uint8_t one = 0x80, zero = 0;
    sha_update(s, &one, 1);
    while (s->len % 64 != 56) sha_update(s, &zero, 1);
    for (int i = 7; i >= 0; i--) { uint8_t b = (uint8_t)(bits >> (8 * i)); sha_update(s, &b, 1); }
    for (int i = 0; i < 32; i++) out[i] = (uint8_t)(s->h[i / 4] >> (24 - 8 * (i % 4)));
}
static void sha_hex(const uint8_t *p, size_t n, char hex[65]) {
    sha_t s; uint8_t d[32]; sha_init(&s); sha_update(&s, p, n); sha_final(&s, d);
    for (int i = 0; i < 32; i++) sprintf(hex + 2 * i, "%02x", d[i]);
}

/* ── the fake download: serves `body`, counts what was asked ───────────────── */
typedef struct { const char *body; size_t len, off; int64_t cl; const char *open_err; int opens; sha_t sha; } fake_t;
static const char *f_open(void *c, const char *url, int64_t *len) { fake_t *f = c; (void)url; f->opens++; f->off = 0; *len = f->cl; return f->open_err; }
static int f_read(void *c, uint8_t *buf, int cap) {
    fake_t *f = c; size_t n = f->len - f->off; if (n > 700) n = 700; if ((int)n > cap) n = (size_t)cap;   /* short reads */
    memcpy(buf, f->body + f->off, n); f->off += n; return (int)n;
}
static void f_close(void *c) { (void)c; }
static void f_sha_start(void *c) { sha_init(&((fake_t *)c)->sha); }
static void f_sha_update(void *c, const uint8_t *b, size_t n) { sha_update(&((fake_t *)c)->sha, b, n); }
static void f_sha_finish(void *c, uint8_t out[32]) { sha_final(&((fake_t *)c)->sha, out); }

static char *read_file(const char *p, size_t *len) {
    FILE *f = fopen(p, "rb"); if (!f) return NULL;
    fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET);
    char *b = malloc((size_t)n + 1); *len = fread(b, 1, (size_t)n, f); b[*len] = 0; fclose(f);
    return b;
}

static char *s_fix; static size_t s_fix_len;
#define IS(e, code) ((e) && !strcmp((e), (code)))

/* the fixture with one substring replaced */
static const char *parse_with(const char *from, const char *to) {
    const char *at = strstr(s_fix, from);
    if (!at) { printf("fixture has no '%s'\n", from); s_fail++; return "?"; }
    size_t a = (size_t)(at - s_fix), fl = strlen(from), tl = strlen(to);
    char *b = malloc(s_fix_len - fl + tl + 1);
    memcpy(b, s_fix, a); memcpy(b + a, to, tl); memcpy(b + a + tl, at + fl, s_fix_len - a - fl + 1);
    const char *err;
    pkg_t *p = pkg_parse(b, strlen(b), &err);
    free(b);
    if (p) { pkg_unref(p); return NULL; }
    return err;
}

static void test_json_limits(void) {
    const char prefix[] = "{\"v\":\"molty-pkg/1\",\"id\":\"shapes\",\"name\":\"Shapes\","
                          "\"version\":\"1.0.0\",\"kind\":\"creature\",\"creature\":{\"extra\":";
    char *buf = malloc(PKG_FILE_MAX);
    const char *err;
    size_t n = sizeof(prefix) - 1;
    memcpy(buf, prefix, n);
    memset(buf + n, '[', PKG_JSON_DEPTH); n += PKG_JSON_DEPTH;
    memset(buf + n, ']', PKG_JSON_DEPTH); n += PKG_JSON_DEPTH;
    memcpy(buf + n, "}}", 2);
    pkg_t *p = pkg_parse(buf, n + 2, &err);
    CHECK(!p && IS(err, "package: JSON limits"), "nested JSON is stopped before cJSON");
    pkg_unref(p);

    n = sizeof(prefix) - 1;
    buf[n++] = '[';
    for (int i = 0; i < PKG_JSON_NODES; i++) { buf[n++] = '0'; buf[n++] = ','; }
    memcpy(buf + n, "0]}}", 4);
    p = pkg_parse(buf, n + 4, &err);
    CHECK(!p && IS(err, "package: JSON limits"), "wide JSON is stopped before cJSON");
    pkg_unref(p);
    free(buf);
}

static void test_parse(void) {
    const char *err;
    pkg_t *p = pkg_parse(s_fix, s_fix_len, &err);
    CHECK(p != NULL, "the sample package parses (%s)", err ? err : "");
    if (!p) return;
    CHECK(!strcmp(p->id, "shapes") && !strcmp(p->name, "Shapes") && !strcmp(p->version, "1.0.0") && p->kind == PKG_SCENES, "header");
    CHECK(p->nassets == 2 && p->assets[0].kind == PA_MASK && p->assets[1].kind == PA_IMAGE && p->assets[1].npal == 3 &&
          p->assets[1].pal[1] == 0xff8040, "assets");
    CHECK(p->assets[0].data[0] == 0x18 && p->assets[0].data[3] == 0xff, "the mask's bits, MSB first");
    CHECK(p->assets[1].data[0] == 0x01 && p->assets[1].data[1] == 0x11 && p->assets[1].data[2] == 0x22, "the image's pixels, high nibble first");
    const pkg_layout_t *l = pkg_layout(p, "dial");
    CHECK(l && l->nitems == 9 && l->nparams == 3 && l->dur == 6.f, "the dial layout");
    if (l) {
        const pkg_item_t *g = &l->items[3];
        CHECK(g->k == PK_GLYPH && g->each == 1 && g->polar && g->f[PF_PA].src == PV_ELEM && !strcmp(g->f[PF_PA].s, "a") &&
              g->f[PF_PR].src == PV_NUM && g->f[PF_ASSET].src == PV_ELEM, "each / polar / @field");
        CHECK(l->items[4].f[PF_LIT].src == PV_PARAM && l->items[4].f[PF_LIT].idx == 2 && l->items[4].f[PF_ASSET].src == PV_ASSET, "$param");
        CHECK(l->items[7].k == PK_CURVE && l->items[7].npts == 3, "curve points");
    }
    CHECK(!pkg_layout(p, "nope"), "an unknown layout");
    pkg_ref(p); pkg_unref(p); pkg_unref(p);

    /* malformed / oversized */
    CHECK(!pkg_parse(s_fix, s_fix_len / 2, &err) && err, "truncated JSON");
    CHECK(!pkg_parse("[]", 2, &err) && err, "not an object");
    CHECK(!parse_with("\"Shapes\"", "\"Shapes [ ] \\\"quoted\\\" {} , :\""), "punctuation in a string does not affect nesting");
    CHECK(IS(parse_with("\"Shapes\"", "\"Shapes\\u0000hidden\""), "package: JSON limits"), "a decoded NUL cannot truncate a value");
    char *big = malloc(PKG_FILE_MAX + 2); memset(big, ' ', PKG_FILE_MAX + 1); memcpy(big, s_fix, s_fix_len);
    CHECK(!pkg_parse(big, PKG_FILE_MAX + 1, &err) && !strcmp(err, "package: size"), "oversized");
    free(big);
    CHECK(IS(parse_with("\"molty-pkg/1\"", "\"molty-pkg/3\""), "package: v"), "an unknown format version");
    CHECK(!parse_with("\"molty-pkg/1\"", "\"molty-pkg/2\""), "molty-pkg/2: a rig that packs its clips");
    CHECK(parse_with("\"id\": \"shapes\"", "\"id\": \"Shapes!\""), "a bad id");
    CHECK(parse_with("\"kind\": \"scenes\"", "\"kind\": \"code\""), "an unknown package kind");
    /* unknown anything */
    CHECK(IS(parse_with("\"v\":", "\"run\": 1, \"v\":"), "package: unknown key"), "an unknown top-level key");
    CHECK(IS(parse_with("{\"k\": \"ring\"", "{\"k\": \"star\""), "item: unknown kind"), "an unknown item kind");
    CHECK(IS(parse_with("{\"k\": \"ring\"", "{\"k\": \"ring\", \"eval\": 1"), "item: unknown key"), "an unknown item key");
    CHECK(IS(parse_with("{\"k\": \"ring\"", "{\"k\": \"ring\", \"rot\": 1"), "item: unknown key"), "a key of another kind");
    CHECK(IS(parse_with("\"kind\": \"mask\"", "\"kind\": \"svg\""), "asset: unknown kind"), "an unknown asset kind");
    /* a highlight: group / when on a drawing, lights and a segment on a spot */
    CHECK(!parse_with("{\"k\": \"ring\"", "{\"k\": \"ring\", \"group\": \"a\", \"when\": \"lit\", \"x\": 0.1"), "a ring in a group, shown when lit, off the centre");
    CHECK(IS(parse_with("{\"k\": \"ring\"", "{\"k\": \"ring\", \"when\": \"later\""), "item: when is \"lit\""), "when is lit or nothing");
    CHECK(IS(parse_with("{\"k\": \"line\"", "{\"k\": \"line\", \"lights\": \"a\""), "item: unknown key"), "only a spot lights");
    CHECK(parse_with("\"dur\": 6", "\"dur\": 6, \"script\": \"x\""), "an unknown layout key");
    CHECK(!parse_with("\"dur\": 6", "\"dur\": 6, \"dust\": false") && IS(parse_with("\"dur\": 6", "\"dur\": 6, \"dust\": 0"), "layout: dust"), "a layout's dust: true or false");
    /* assets */
    CHECK(IS(parse_with("\"img\": \"halves\"", "\"img\": \"nothing\""), "item: unresolved asset"), "an unresolved asset");
    CHECK(IS(parse_with("\"asset\": \"plus\"", "\"asset\": \"pluss\""), "item: unresolved asset"), "an unresolved glyph asset");
    CHECK(IS(parse_with("\"img\": \"halves\"", "\"img\": \"plus\""), "item: img must be an image"), "a mask on a ball");
    CHECK(IS(parse_with("\"w\": 8, \"h\": 8, \"bits\"", "\"w\": 9, \"h\": 8, \"bits\""), "asset: data length"), "bits of the wrong length");
    CHECK(IS(parse_with("\"#4080ff\"]", "\"#4080ff\", \"red\"]"), "asset: palette colour"), "a bad palette colour");
    CHECK(IS(parse_with("\"#000000\", \"#ff8040\", \"#4080ff\"", "\"#000000\", \"#ff8040\""), "asset: index past the palette"), "a pixel past the palette");
    /* bindings */
    CHECK(IS(parse_with("\"str\": \"$title\"", "\"str\": \"$titel\""), "binding: undeclared param"), "an undeclared param");
    CHECK(IS(parse_with("\"lit\": \"$lit\"", "\"lit\": \"$title\""), "binding: param of the wrong type"), "a text param in a number");
    CHECK(IS(parse_with("\"str\": \"$title\"", "\"str\": \"$lit\""), "binding: param of the wrong type"), "a number param in a text");
    CHECK(IS(parse_with("\"str\": \"$title\"", "\"str\": \"@title\""), "binding: @field outside each"), "@field outside each");
    CHECK(IS(parse_with("\"each\": \"$marks\"", "\"each\": \"$title\""), "binding: each needs a list param"), "each over a text param");
    CHECK(IS(parse_with("\"each\": \"$marks\"", "\"each\": \"marks\""), "binding: each needs a declared $param"), "each without $");
    CHECK(IS(parse_with("\"lit\": \"number\"", "\"lit\": \"code\""), "layout: param type"), "an unknown param type");
    /* shapes and ranges */
    CHECK(parse_with("\"polar\": [\"@a\", 0.72]", "\"polar\": [\"@a\", 0.72], \"x\": 0"), "polar and x");
    CHECK(parse_with("\"polar\": [\"@a\", 0.72]", "\"polar\": [\"@a\"]"), "a one-number polar");
    CHECK(parse_with("\"n\": 12", "\"n\": 12.5"), "ticks n not whole");
    CHECK(parse_with("\"n\": 12", "\"n\": 1000"), "ticks n too many");
    CHECK(parse_with("\"r\": 0.9, \"w\": 0.03, \"color\"", "\"r\": 1e30, \"w\": 0.03, \"color\""), "a huge radius");
    CHECK(parse_with("\"color\": \"#ffffff\"", "\"color\": \"white\""), "a colour that is not #rrggbb");
    CHECK(parse_with("{\"k\": \"ring\", \"r\": 0.9,", "{\"k\": \"ring\","), "a ring without r");
    CHECK(parse_with("\"pts\": [[-0.6, 0.6], [0.6, 0.6]]", "\"pts\": [[-0.6, 0.6]]"), "a one-point line");
}

static const char *ROOT;
static const char *pkg_install(const char *root, const pkg_req_t *r, const pkg_io_t *io, uint8_t *buf, pkg_entry_t *out) {
    const char *e = pkg_fetch(r, io, buf);
    return e ? e : pkg_store_put(root, r, buf, out);
}
static char s_sha[65];

#define SAMPLE_URL PKG_URL_PREFIX "sample-owner/sample.repo/main/skills/shapes/build/shapes.json"

static pkg_req_t req(const char *id, const char *body_sha, uint32_t size) {
    char args[1024];
    snprintf(args, sizeof(args), "{\"job\":\"j1\",\"id\":\"%s\",\"name\":\"Shapes\",\"url\":\"%spackages/%s/%s.json\",\"sha256\":\"%s\",\"size\":%u}",
             id, PKG_URL_PREFIX "sample-owner/sample.repo/main/", id, id, body_sha, size);
    cJSON *a = cJSON_Parse(args);
    pkg_req_t r; const char *e = pkg_req_parse(a, &r);
    cJSON_Delete(a);
    if (e) { printf("req %s\n", e); s_fail++; }
    return r;
}

static const char *req_err(const char *key, const char *json_value) {
    char args[1024];
    snprintf(args, sizeof(args), "{\"id\":\"shapes\",\"name\":\"Shapes\",\"url\":\"" SAMPLE_URL "\",\"sha256\":\"%s\",\"size\":%u,\"timeout_ms\":30000}",
             s_sha, (unsigned)s_fix_len);
    cJSON *a = cJSON_Parse(args);
    cJSON_DeleteItemFromObject(a, key);
    if (json_value) cJSON_AddItemToObject(a, key, cJSON_Parse(json_value));
    pkg_req_t r; const char *e = pkg_req_parse(a, &r);
    cJSON_Delete(a);
    return e;
}

static void test_request(void) {
    CHECK(!req_err("job", NULL), "a valid request (job optional)");
    CHECK(!req_err("timeout_ms", NULL), "timeout optional");
    /* The raw GitHub host, four nonempty segments or more, and a literal JSON file path. */
    const char *bad[] = {
        "\"https://example.com/packages/shapes/shapes.json\"",
        "\"http://raw.githubusercontent.com/owner/repo/main/shapes.json\"",
        "\"https://raw.githubusercontent.com.example.org/owner/repo/main/shapes.json\"",
        "\"https://raw.githubusercontent.com:443/owner/repo/main/shapes.json\"",
        "\"https://raw.githubusercontent.com@evil.com/owner/repo/main/shapes.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/../shapes.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/s..hapes.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/./shapes.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/dir//shapes.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/shapes?x=.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/sh%61pes.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/shapes.bin\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/shapes#.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/shapes.json\\n\"",
        "\"" PKG_URL_PREFIX "/repo/main/shapes.json\"",
        "\"" PKG_URL_PREFIX "owner//main/shapes.json\"",
        "\"" PKG_URL_PREFIX "owner/repo//shapes.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/shapes.json\"",
        "\"" PKG_URL_PREFIX "owner/repo/main/\"",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) CHECK(IS(req_err("url", bad[i]), "bad_url"), "url %s refused", bad[i]);
    CHECK(!req_err("url", "\"https://raw.githubusercontent.com/apresmoi/molty.uno/main/packages/shapes/shapes.json\""), "the repo's raw url");
    CHECK(!req_err("url", "\"" SAMPLE_URL "\""), "package from another repo");
    CHECK(!req_err("url", "\"" PKG_URL_PREFIX "owner/repo/release/v1.0/shapes.json\""), "slash in a ref");
    char url[PKG_URL_MAX + 1] = PKG_URL_PREFIX "owner/repo/main/";
    size_t start = strlen(url);
    memset(url + start, 'a', PKG_URL_MAX - start - 6);
    strcpy(url + PKG_URL_MAX - 6, ".json");
    CHECK(pkg_url_ok(url), "URL at the byte cap");
    strcpy(url + PKG_URL_MAX - 6, "a.json");
    CHECK(!pkg_url_ok(url), "URL beyond the byte cap");

    pkg_req_t origin = req("shapes", s_sha, (uint32_t)s_fix_len);
    char detail[37];
    pkg_install_detail(&origin, detail, sizeof(detail));
    CHECK(!strcmp(detail, "sample-owner/sample.repo"), "question shows the package source");
    strcpy(origin.url, PKG_URL_PREFIX "abcdefghijklmnopqrstuvwxyz/abcdefghijklmnopqrstuvwxyz/main/shapes.json");
    pkg_install_detail(&origin, detail, sizeof(detail));
    CHECK(!strcmp(detail, "abcdefghijklmno.../abcdefghijklmn..."), "long source shows both names with visible cuts");
    CHECK(IS(req_err("size", "262145"), "too_big"), "over 256 KB");
    CHECK(!req_err("size", "262144"), "256 KB exactly");
    CHECK(IS(req_err("size", "0"), "invalid_args") && IS(req_err("size", "1.5"), "invalid_args") && IS(req_err("size", "\"9\""), "invalid_args"), "size");
    CHECK(IS(req_err("sha256", "\"abc\""), "invalid_args") && IS(req_err("sha256", NULL), "invalid_args"), "sha256");
    CHECK(IS(req_err("id", "\"../x\""), "invalid_args") && IS(req_err("id", "\"\""), "invalid_args"), "id");
    CHECK(IS(req_err("name", "\"\""), "invalid_args") && IS(req_err("name", "\"a name far longer than thirty-two\""), "invalid_args"), "name");
    CHECK(IS(req_err("timeout_ms", "10"), "invalid_args"), "timeout");
}

static void test_store(void) {
    uint8_t *buf = malloc(PKG_FILE_MAX + 1);
    fake_t f = { .body = s_fix, .len = s_fix_len, .cl = (int64_t)s_fix_len };
    const pkg_io_t io = { &f, f_open, f_read, f_close, f_sha_start, f_sha_update, f_sha_finish };
    pkg_entry_t e, list[PKG_INSTALLED_MAX];
    CHECK(pkg_store_list(ROOT, list, PKG_INSTALLED_MAX) == 0, "nothing installed at first");

    /* refusals leave nothing behind */
    char wrong[65]; memcpy(wrong, s_sha, 65); wrong[0] = wrong[0] == '0' ? '1' : '0';
    pkg_req_t r = req("shapes", wrong, (uint32_t)s_fix_len);
    CHECK(IS(pkg_install(ROOT, &r, &io, buf, &e), "hash_mismatch"), "a hash mismatch");
    r = req("shapes", s_sha, (uint32_t)s_fix_len - 1);
    f.cl = -1;
    CHECK(IS(pkg_install(ROOT, &r, &io, buf, &e), "too_big"), "more bytes than declared (chunked)");
    f.cl = (int64_t)s_fix_len;
    CHECK(IS(pkg_install(ROOT, &r, &io, buf, &e), "too_big"), "a Content-Length over the declared size");
    r = req("shapes", s_sha, (uint32_t)s_fix_len + 1);
    CHECK(IS(pkg_install(ROOT, &r, &io, buf, &e), "hash_mismatch"), "fewer bytes than declared");
    f.open_err = "tls";
    r = req("shapes", s_sha, (uint32_t)s_fix_len);
    CHECK(IS(pkg_install(ROOT, &r, &io, buf, &e), "tls"), "a connection failure");
    f.open_err = NULL;
    r = req("other", s_sha, (uint32_t)s_fix_len);
    CHECK(IS(pkg_install(ROOT, &r, &io, buf, &e), "bad_package"), "a file that is another package");
    const char *junk = "{\"v\":\"molty-pkg/1\"}";
    char jsha[65]; sha_hex((const uint8_t *)junk, strlen(junk), jsha);
    fake_t fj = { .body = junk, .len = strlen(junk), .cl = -1 };
    const pkg_io_t ioj = { &fj, f_open, f_read, f_close, f_sha_start, f_sha_update, f_sha_finish };
    r = req("shapes", jsha, (uint32_t)strlen(junk));
    CHECK(IS(pkg_install(ROOT, &r, &ioj, buf, &e), "bad_package"), "a file that is not a valid package");
    CHECK(pkg_store_list(ROOT, list, PKG_INSTALLED_MAX) == 0, "no refusal left anything");

    /* install, then a "reboot": everything is read back from the directory */
    r = req("shapes", s_sha, (uint32_t)s_fix_len);
    CHECK(!pkg_install(ROOT, &r, &io, buf, &e) && !strcmp(e.id, "shapes") && !strcmp(e.version, "1.0.0") && e.size == s_fix_len, "installed");
    CHECK(pkg_store_list(ROOT, list, PKG_INSTALLED_MAX) == 1 && !strcmp(list[0].name, "Shapes") && list[0].kind == PKG_SCENES, "listed");
    size_t len = 0;
    char *back = pkg_store_read(ROOT, "shapes", &len);
    CHECK(back && len == s_fix_len && !memcmp(back, s_fix, len), "the stored bytes are the downloaded ones");
    pkg_store_free(back);
    CHECK(!pkg_store_read(ROOT, "nope", &len), "an unknown id reads nothing");
    char p[256]; snprintf(p, sizeof(p), "%s/%.8s.json", ROOT, s_sha);
    CHECK(access(p, F_OK) == 0, "the file is named by its hash");

    /* Simulate a verified update whose digest shares the installed file's short name. */
    pkg_req_t collision = r;
    collision.sha256[31] ^= 1;
    CHECK(IS(pkg_store_put(ROOT, &collision, buf, &e), "no_space"), "a short filename collision is refused");
    CHECK(pkg_store_find(ROOT, "shapes", &e) && !strcmp(e.sha256, s_sha), "the existing package keeps its digest");

    /* the quota: another 1 MB does not fit beside it; replacing it with the same size does */
    CHECK(IS(pkg_store_room(ROOT, "big", PKG_QUOTA - (uint32_t)s_fix_len + 1), "no_space"), "over the quota");
    CHECK(!pkg_store_room(ROOT, "big", PKG_QUOTA - (uint32_t)s_fix_len), "up to the quota");
    CHECK(!pkg_store_room(ROOT, "shapes", PKG_QUOTA), "a reinstall replaces its own bytes");

    /* an update's room counts its own file as free; stray files (a download or an index write cut short, a package
     * whose entry went) are swept, what the index lists stays */
    CHECK(pkg_store_installed_size(ROOT, "shapes") == s_fix_len && pkg_store_installed_size(ROOT, "nope") == 0, "the installed size an update frees");
    {
        char sp[256];
        const char *const strays[] = { "deadbeef.json", "download.part", "index.tmp" };
        for (int q = 0; q < 3; q++) { snprintf(sp, sizeof(sp), "%s/%s", ROOT, strays[q]); FILE *fs = fopen(sp, "wb"); if (fs) { fputs("x", fs); fclose(fs); } }
        const int gone = pkg_store_sweep(ROOT);
        int left = 0;
        for (int q = 0; q < 3; q++) { snprintf(sp, sizeof(sp), "%s/%s", ROOT, strays[q]); left += access(sp, F_OK) == 0; }
        CHECK(gone == 3 && left == 0 && access(p, F_OK) == 0 && pkg_store_find(ROOT, "shapes", NULL), "swept %d strays (%d left), the package kept", gone, left);
        CHECK(pkg_store_sweep(ROOT) == 0, "nothing more to sweep");
        char lp[256], ln[121]; memset(ln, 'a', 120); ln[120] = 0;
        snprintf(lp, sizeof(lp), "%s/%s", ROOT, ln); FILE *fl = fopen(lp, "wb"); if (fl) fclose(fl);
        CHECK(pkg_store_sweep(ROOT) == 0 && access(lp, F_OK) == 0, "a name too long for the path is left alone, not cut to another");
        remove(lp);
    }

    /* a new version replaces the old one and its file */
    char *v2 = strdup(s_fix); char *at = strstr(v2, "\"1.0.0\""); memcpy(at, "\"1.0.1\"", 7);
    char v2sha[65]; sha_hex((const uint8_t *)v2, s_fix_len, v2sha);
    fake_t f2 = { .body = v2, .len = s_fix_len, .cl = (int64_t)s_fix_len };
    const pkg_io_t io2 = { &f2, f_open, f_read, f_close, f_sha_start, f_sha_update, f_sha_finish };
    r = req("shapes", v2sha, (uint32_t)s_fix_len);
    CHECK(!pkg_install(ROOT, &r, &io2, buf, &e) && !strcmp(e.version, "1.0.1"), "upgraded");
    CHECK(pkg_store_list(ROOT, list, PKG_INSTALLED_MAX) == 1 && !strcmp(list[0].version, "1.0.1"), "one entry, the new version");
    CHECK(access(p, F_OK) != 0, "the old file is gone");
    free(v2);

    /* the index lost mid-rewrite: index.tmp is read back */
    char ip[256], tp[256]; snprintf(ip, sizeof(ip), "%s/index.json", ROOT); snprintf(tp, sizeof(tp), "%s/index.tmp", ROOT);
    rename(ip, tp);
    CHECK(pkg_store_find(ROOT, "shapes", &e), "found through index.tmp");
    rename(tp, ip);

    /* remove; then a vanished file (SPIFFS rewritten) is not installed either */
    CHECK(IS(pkg_store_remove(ROOT, "nope"), "not_installed"), "remove an unknown id");
    CHECK(!pkg_store_remove(ROOT, "shapes") && pkg_store_list(ROOT, list, PKG_INSTALLED_MAX) == 0, "removed");
    CHECK(IS(pkg_store_remove(ROOT, "shapes"), "not_installed"), "removed twice");
    r = req("shapes", s_sha, (uint32_t)s_fix_len);
    CHECK(!pkg_install(ROOT, &r, &io, buf, &e), "reinstalled");
    remove(p);
    CHECK(!pkg_store_find(ROOT, "shapes", NULL) && pkg_store_list(ROOT, list, PKG_INSTALLED_MAX) == 0, "a vanished file is not installed");
    CHECK(IS(pkg_store_remove(ROOT, "shapes"), "not_installed"), "...and removing it says so");
    cJSON *j = pkg_entry_json(&e); char *t = cJSON_PrintUnformatted(j);
    char want[160]; snprintf(want, sizeof(want), "{\"id\":\"shapes\",\"name\":\"Shapes\",\"version\":\"1.0.0\",\"kind\":\"scenes\",\"size\":%u}", (unsigned)s_fix_len);
    CHECK(!strcmp(t, want), "list entry json: %s", t);
    free(t); cJSON_Delete(j);
    free(buf);
}

/* the parsed scene packages kept (pkg_cache.h): most recent first, PKG_CACHE_N and PKG_CACHE_BYTES at most, the
 * least recent going first, an id's newer parse in its place, dropped by id or whole; each reference given back */
static pkg_t *cache_pkg(const char *id, size_t cap) {
    const char *err;
    pkg_t *p = pkg_parse(s_fix, s_fix_len, &err);
    if (!p) return NULL;
    snprintf(p->id, sizeof(p->id), "%s", id);
    if (cap) p->cap = cap;   /* (as big an arena as the case needs) */
    return p;
}
static int cache_ids(const pkg_cache_t *c, char *out) {
    int n = 0; out[0] = 0;
    for (int i = 0; i < PKG_CACHE_N && c->p[i]; i++, n++) { strcat(out, c->p[i]->id); strcat(out, " "); }
    return n;
}
static void test_cache(void) {
    pkg_cache_t c = { 0 };
    char ids[200];
    pkg_t *a = cache_pkg("a", 0), *b = cache_pkg("b", 0);
    pkg_ref(a);                                         /* (the test's own: it outlives the cache's) */
    pkg_cache_put(&c, a); pkg_cache_put(&c, b);
    CHECK(cache_ids(&c, ids) == 2 && !strcmp(ids, "b a "), "cache: most recent first (%s)", ids);
    CHECK(pkg_cache_get(&c, "a") == a && cache_ids(&c, ids) == 2 && !strcmp(ids, "a b "), "cache: a hit moves to the front (%s)", ids);
    CHECK(!pkg_cache_get(&c, "zz"), "cache: a miss is NULL");
    pkg_cache_put(&c, cache_pkg("c", 0)); pkg_cache_put(&c, cache_pkg("d", 0)); pkg_cache_put(&c, cache_pkg("e", 0));
    CHECK(cache_ids(&c, ids) == PKG_CACHE_N && !strcmp(ids, "e d c a "), "cache: %d at most, the least recent gone (%s)", PKG_CACHE_N, ids);
    pkg_cache_put(&c, cache_pkg("c", 0));
    CHECK(cache_ids(&c, ids) == PKG_CACHE_N && !strcmp(ids, "c e d a "), "cache: an id's newer parse in its place (%s)", ids);
    pkg_cache_put(&c, cache_pkg("big", PKG_CACHE_BYTES - 1000));
    CHECK(cache_ids(&c, ids) == 1 && !strcmp(ids, "big "), "cache: past %d bytes the least recent go (%s)", PKG_CACHE_BYTES, ids);
    CHECK(a->refs == 1, "cache: a package gone from it is given back (%d references left)", a->refs);
    pkg_cache_put(&c, cache_pkg("huge", 2 * PKG_CACHE_BYTES));
    CHECK(cache_ids(&c, ids) == 1 && !strcmp(ids, "huge "), "cache: the newest stays, even past the bytes (%s)", ids);
    pkg_cache_put(&c, cache_pkg("f", 0)); pkg_cache_drop(&c, "huge");
    CHECK(cache_ids(&c, ids) == 1 && !strcmp(ids, "f "), "cache: dropped by id (%s)", ids);
    pkg_cache_put(&c, a); pkg_cache_drop(&c, NULL);
    CHECK(cache_ids(&c, ids) == 0, "cache: dropped whole (%s)", ids);
}

int main(int argc, char **argv) {
    if (argc < 2 || !(s_fix = read_file(argv[1], &s_fix_len))) { printf("usage: pkg_test fixtures/shapes.json\n"); return 2; }
    sha_hex((const uint8_t *)s_fix, s_fix_len, s_sha);
    static char root[200];
    snprintf(root, sizeof(root), "%s/molty-pkg-%d", getenv("TMPDIR") ? getenv("TMPDIR") : "/tmp", (int)getpid());
    if (mkdir(root, 0700) != 0) { printf("cannot create %s\n", root); return 2; }
    ROOT = root;
    test_parse();
    test_json_limits();
    test_request();
    test_store();
    test_cache();
    char cmd[300]; snprintf(cmd, sizeof(cmd), "rm -rf %s", ROOT); if (system(cmd)) {}
    free(s_fix);
    printf("pkg_test: %d passed, %d failed\n", s_pass, s_fail);
    return s_fail ? 1 : 0;
}
