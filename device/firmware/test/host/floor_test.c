/*
 * SPDX-License-Identifier: MIT
 *
 * floor_test.c: the water floor (docs/MOLTY-FOLDER.md, "Another floor") on the firmware's own screen (the web module's
 * native build: web_molty.c included whole, its statics are this file's), with packages/duck, duckling and cat.
 *   switch     told "floor": "water", the duckling walks into the water and floats (a clip of its water's); its habits
 *              are the water's; told "ground", it walks out and stands; the cat, told the same, stays on the ground
 *   settings   the owner's floor_home (water, ground, auto: the creature's own), a telling over it, GET reports both
 *   drawn      on the water the floor is the water's ripples (no ground lines), none inside the creature's own cells, its
 *              cells under the water line dimmed and cooled; back on the ground, the ground's floor again
 *   glass      device mode (only the windows the device sends reach the panel): afloat and walking in and out, no pixel
 *              of the glass wrong more than FLOOR_GLASS_LAG frames running
 *   cost       the 1.75C's frame model afloat, walking in, and swimming: 30 frames a second at least
 *   renders    with a second argument, a few screens as PPM there
 *
 *   floor_test <repo root> [render dir]
 */
#include "../../web/web_molty.c"

static int s_pass, s_fail;
#define FLOOR_GLASS_LAG 3              /* frames (a tenth of a second) */
#define CHECK(cond, ...) do { if (cond) s_pass++; else { s_fail++; printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)
#define DT 33333u
#define S 466
static void frames(int n) { for (int i = 0; i < n; i++) wm_frame(DT); }
static char *slurp(const char *path, size_t *len) {
    FILE *f = fopen(path, "rb");
    if (!f) { fprintf(stderr, "floor_test: cannot read %s\n", path); exit(2); }
    fseek(f, 0, SEEK_END);
    const long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *b = malloc((size_t)n + 1);
    if (!b || fread(b, 1, (size_t)n, f) != (size_t)n) exit(2);
    b[n] = 0; *len = (size_t)n;
    fclose(f);
    return b;
}
static const char *s_root, *s_render;
static void load(const char *id) {
    char path[1024]; size_t len;
    snprintf(path, sizeof path, "%s/packages/%s/%s.json", s_root, id, id);
    char *j = slurp(path, &len);
    if (wm_creature(id, j, len) != 0) { fprintf(stderr, "floor_test: %s refused\n", id); exit(2); }
    free(j);
}
static bool s_on;
static void power_on(const char *id) { load(id); if (!s_on && wm_start(S, 20261128, 0) != 0) exit(2); s_on = true; frames(240); }
static const char *fam_now(void) { const cc_t *c = cpk_clip(s_cpk); float t; return cc_family_name(c, cc_clip_to(c, cc_clip(c, &t))); }
static char s_got[64];
static const char *get(const char *key) {
    char *s = wm_state_json();
    cJSON *j = s ? cJSON_Parse(s) : NULL;
    const char *v = cJSON_GetStringValue(cJSON_GetObjectItem(j, key));
    snprintf(s_got, sizeof s_got, "%s", v ? v : "");
    cJSON_Delete(j); free(s);
    return s_got;
}
static void render(const char *name) {
    if (!s_render) return;
    char path[1024]; snprintf(path, sizeof path, "%s/%s.ppm", s_render, name);
    FILE *f = fopen(path, "wb"); if (!f) return;
    fprintf(f, "P6\n%d %d\n255\n", S, S);
    for (int q = 0; q < S * S; q++) { const uint32_t v = s_rgba[q]; fputc(v & 255, f); fputc(v >> 8 & 255, f); fputc(v >> 16 & 255, f); }
    fclose(f);
}

/* the drawn picture's floor: dots below the horizon off the creature, bluish (the water's) or the ground's lilac */
static void floor_dots(int *water, int *ground) {
    const uint8_t *cat = cpk_cells_creature(s_cpk);
    const int W = s_sim->W, H = s_sim->H;
    *water = *ground = 0;
    for (int j = (int)(CD_HORIZON_AT * H) + 2; j < H; j++) for (int i = 0; i < W; i++) {
        if (cat && cat[j * W + i]) continue;
        const uint32_t v = s_rgba[(size_t)((j * S / H) + S / H / 2) * S + (i * S / W) + S / W / 2];
        const int r = v & 255, g = v >> 8 & 255, b = v >> 16 & 255;
        if (r + g + b < 60) continue;
        if (b > r + 40 && g > r) (*water)++; else if (r > g && b > g) (*ground)++;
    }
}

static void test_switch(void) {
    power_on("duckling");
    int w0, g0; floor_dots(&w0, &g0);
    CHECK(!strcmp(get("floor"), "ground") && (!strcmp(fam_now(), "stand") || !strcmp(fam_now(), "sit")), "the duckling starts on the ground (%s, %s)", get("floor"), fam_now());
    CHECK(wm_state("{\"floor\":\"water\"}") == 0, "told: water");
    frames(30 * 10);
    CHECK(!strcmp(get("floor"), "water") && !strcmp(fam_now(), "float"), "it walked into the water and floats (%s, %s)", get("floor"), fam_now());
    int w1, g1; floor_dots(&w1, &g1);
    render("duckling-afloat");
    CHECK(w1 > 30 && g1 < w1 / 4 && w0 < g0 / 10, "the floor is the water's afloat (%d water, %d ground dots), the ground's before (%d, %d)", w1, g1, w0, g0);
    {   /* its own cells under the water line: dimmed, bluish */
        const uint8_t *cat = cpk_cells_creature(s_cpk), *dots; const uint32_t *rgb;
        cpk_cells(s_cpk, &dots, &rgb);
        const int W = s_sim->W, H = s_sim->H, jl = (int)(CD_FLOOR_AT * H) + 1;
        int dim = 0, bright = 0;
        for (int j = jl; j < H; j++) for (int i = 0; i < W; i++) if (cat[j * W + i]) {
            const uint32_t v = rgb[j * W + i];
            if ((v >> 16 & 255) > 150) bright++; else dim++;
        }
        CHECK(dim > 0 && bright == 0, "its cells under the water line dimmed (%d dim, %d bright)", dim, bright);
    }
    CHECK(wm_state("{\"act\":\"dabble\"}") == 0, "afloat, a water gesture plays (dabble)");
    CHECK(wm_state("{\"act\":\"run\"}") != 0 || (frames(30), !strcmp(fam_now(), "float") || !strcmp(fam_now(), "fdoze")), "afloat, a ground gesture is not played (run)");
    wm_state("{\"floor\":\"ground\"}");
    frames(30 * 10);
    int w2, g2; floor_dots(&w2, &g2);
    CHECK(!strcmp(get("floor"), "ground") && !strcmp(fam_now(), "stand") && w2 < g2 / 10, "told ground: it walked out and stands, the ground's floor again (%s, %d water, %d ground)", fam_now(), w2, g2);
    printf("  switch  the duckling into the water and out, gestures of its floor only\n");

    power_on("cat");
    wm_state("{\"floor\":\"water\"}");
    frames(30 * 6);
    int w3, g3; floor_dots(&w3, &g3);
    CHECK(!strcmp(get("floor"), "ground") && w3 < g3 / 10, "the cat, told water, stays on the ground (%s; %d water, %d ground dots)", get("floor"), w3, g3);
    printf("  cat     told water: stays on the ground (it has no water's tables)\n");
}

static void test_settings(void) {
    power_on("duck");
    CHECK(!strcmp(get("floor_home"), "auto"), "the owner's setting: auto out of the box");
    wm_state("{\"floor_home\":\"water\"}"); frames(30 * 10);
    CHECK(!strcmp(get("floor"), "water") && !strcmp(get("floor_home"), "water") && !strcmp(fam_now(), "float"), "floor_home water: it goes into the water (%s)", fam_now());
    wm_state("{\"floor\":\"ground\"}"); frames(30 * 10);
    CHECK(!strcmp(get("floor"), "ground") && !strcmp(fam_now(), "stand"), "an agent's telling over it: ground (%s)", fam_now());
    wm_state("{\"floor_home\":\"auto\"}"); frames(30 * 3);
    CHECK(!strcmp(get("floor"), "ground"), "floor_home auto: the duck's own floor, the ground");
    CHECK(wm_state("{\"floor\":\"lava\"}") != 0 && wm_state("{\"floor_home\":\"sky\"}") != 0, "a floor it does not know is refused");
    printf("  setting floor_home (water, ground, auto) and a telling over it\n");
}

/* ── the glass ──────────────────────────────────────────────────────────────────────────────────────────────────── */
static int glass_lag(int nframes, void (*each)(int f)) {
    static uint16_t ref[S * S], age[S * S];
    memset(age, 0, sizeof age);
    int oldest = 0;
    for (int f = 0; f < nframes; f++) {
        if (each) each(f);
        frames(1);
        if (fluid_draw_morphing(s_draw)) continue;
        const fluid_rect_t t = { ref, S, 0, 0, S, S };
        fluid_draw_rect(s_draw, &s_dopts, &t, true);
        fluid_draw_overlay(s_draw, &t, s_dopts.palette, &s_kept.ov);
        for (int q = 0; q < S * S; q++) { age[q] = s_rgba_of[ref[q]] != s_rgba[q] ? age[q] + 1 : 0; if (age[q] > oldest) oldest = age[q]; }
    }
    return oldest;
}
static void into_water(int f) { if (f == 0) wm_state("{\"floor\":\"water\"}"); }
static void out_of_water(int f) { if (f == 0) wm_state("{\"floor\":\"ground\"}"); }
static void swim(int f) { if (f % 120 == 0) wm_state("{\"act\":\"walk\"}"); }
static void test_glass(void) {
    power_on("duckling");
    wm_device(1);
    const int a = glass_lag(300, into_water);
    const int b = glass_lag(240, swim);
    const int c = glass_lag(300, out_of_water);
    wm_device(0);
    power_on("duck");
    wm_device(1);
    const int d = glass_lag(300, into_water);
    wm_device(0);
    const int worst = a > b ? a : b, w2 = c > d ? c : d, all = worst > w2 ? worst : w2;
    if (all > FLOOR_GLASS_LAG) { const int *at = wm_glass_off_at(); printf("    worst %d frames (in %d, swimming %d, out %d, the duck in %d), at %d,%d %d,%d\n", all, a, b, c, d, at[0], at[1], at[2], at[3]); }
    CHECK(all <= FLOOR_GLASS_LAG, "walking in, swimming, walking out, in device mode: no pixel wrong more than %d frames running (at most %d)", FLOOR_GLASS_LAG, all);
    printf("  glass   in, swimming, out (duckling) and in (duck), device mode: the panel at most %d frames behind\n", all);
}

/* ── cost ───────────────────────────────────────────────────────────────────────────────────────────────────────── */
static double device_ms(int n, void (*each)(int f), double *worst) {
    wm_device(1);
    double sum = 0.;
    int k = 0;
    *worst = 0.;
    for (int q = 0; q < n; q++) {
        if (each) each(q);
        wm_frame(DT);
        const float ms = wm_frame_info()[FI_FRAME_MS];
        if (q >= 15) { sum += ms; k++; if (ms > *worst) *worst = ms; }
    }
    wm_device(0);
    return sum / k;
}
static void test_cost(void) {
    double w0, w1, w2, w3, w4;
    power_on("duckling");
    const double land = device_ms(240, NULL, &w0);
    const double in = device_ms(300, into_water, &w1);
    const double afloat = device_ms(240, NULL, &w2);
    const double swimming = device_ms(240, swim, &w3);
    power_on("duck");
    wm_state("{\"floor\":\"water\"}"); frames(300);
    const double duck = device_ms(240, NULL, &w4);
    printf("  device  the 1.75C's model, ms a frame (worst): duckling on land %.1f (%.1f), walking in %.1f (%.1f), afloat %.1f (%.1f), swimming %.1f (%.1f); the duck afloat %.1f (%.1f)\n",
           land, w0, in, w1, afloat, w2, swimming, w3, duck, w4);
    const double floor_ms = 1000. / 30.;
    CHECK(in <= floor_ms && afloat <= floor_ms && swimming <= floor_ms && duck <= floor_ms, "30 frames a second at least on the water: %.1f, %.1f, %.1f, %.1f ms", in, afloat, swimming, duck);
}

int main(int argc, char **argv) {
    if (argc < 2) { printf("usage: floor_test <repo root> [render dir]\n"); return 2; }
    s_root = argv[1]; s_render = argc > 2 ? argv[2] : NULL;
    printf("water floor host test\n");
    test_switch();
    test_settings();
    test_glass();
    test_cost();
    printf("%d passed, %d failed\n", s_pass, s_fail);
    return s_fail ? 1 : 0;
}
