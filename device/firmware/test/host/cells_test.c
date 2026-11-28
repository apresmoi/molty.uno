/*
 * SPDX-License-Identifier: MIT
 *
 * cells_test.c: the sparse cells pass (main/fluid/fluid_rows.c, the frame rate lab's knob `cells`) and the drawing's
 * cache made the fast way (main/fluid/fluid_strokes.c, the knob `strokes`) against the reference, on the firmware's own
 * screen (the web module's native build in device mode: only the windows the device sends reach the panel; its clock
 * stands still in a task, so a run's pixels are the same on any machine and any load). One run plays: the idle cat, two
 * gestures, the rhythm clock, the waves scope (one voice slow, a fifth, a slow major chord, one voice at 1 and 16 a
 * second, a still note, a say over it, turned by the rim), the sky atlas's cards turned, a say's words, a question, the
 * cat in the rain, the install question, the screen dark and awake, the duck on the water floor and back, and changes
 * of picture between them (and the atlas's where face). It prints the panel's hash every frame and, at the end, the
 * cells looked at a frame, (cells 2) the cells it would have passed over that were not settled and (strokes 2) the
 * cache's pixels the fast way made otherwise. cells_build.sh runs it with each value of the knobs and wants the same
 * panel on every frame, and no miss.
 *
 *   cells_test <repo root> <chords.json> <lib.json> <atlas.jsonl> <cells 0..4> [strokes 0..4] [group 0..1]
 */
#include "../../web/web_molty.c"

#define S  466
#define DT 33333u

static long s_frames, s_looked, s_seen[4];   /* frames of the cat, the clock, the scope, the atlas */
static uint32_t panel_hash(void) {
    const uint32_t *p = (const uint32_t *)wm_pixels();
    uint32_t h = 2166136261u;
    for (int q = 0; q < S * S; q++) h = (h ^ p[q]) * 16777619u;
    return h;
}
static void frames(int n) {
    for (int i = 0; i < n; i++) {
        wm_frame(DT);
        printf("%08x\n", panel_hash());
        s_frames++; s_looked += s_draw ? s_draw->nlook : 0;
        const char *l = s_cur == ST_SCENE && s_sp.cur ? s_sp.cur->layout : "";
        s_seen[0] += s_cur == ST_CREATURE && s_crisp; s_seen[1] += !strcmp(l, "clock"); s_seen[2] += !strcmp(l, "scope"); s_seen[3] += !strcmp(l, "atlas");
    }
}
static char *slurp(const char *path, size_t *len) {
    FILE *f = fopen(path, "rb");
    if (!f) { fprintf(stderr, "cells_test: cannot read %s\n", path); exit(2); }
    fseek(f, 0, SEEK_END); const long n = ftell(f); fseek(f, 0, SEEK_SET);
    char *b = malloc((size_t)n + 1);
    if (!b || fread(b, 1, (size_t)n, f) != (size_t)n) exit(2);
    b[n] = 0; *len = (size_t)n; fclose(f);
    while (*len && (b[*len - 1] == '\n' || b[*len - 1] == ' ')) b[--*len] = 0;
    return b;
}
static void package(const char *root, const char *id) {
    char path[1024]; size_t len;
    snprintf(path, sizeof path, "%s/packages/%s/%s.json", root, id, id);
    char *p = slurp(path, &len);
    if (wm_package(p, len)) { fprintf(stderr, "cells_test: no package %s\n", id); exit(2); }
    free(p);
}
/* a say's words, a word at a time (its cues), done */
static void say(const char *text, int nw) {
    mole_fluid_text_cue(-1);                           /* (following its voice: over a scene, its subtitle) */
    mole_fluid_set_text(text, (int)strlen(text));
    wm_state("{\"state\":\"text\"}");
    for (int k = 0; k < nw; k++) { mole_fluid_text_cue(k); frames(20); }
    mole_fluid_text_cue_end(); frames(30);
}
static void creature(const char *root, const char *id) {
    char path[1024]; size_t len;
    snprintf(path, sizeof path, "%s/packages/%s/%s.json", root, id, id);
    char *j = slurp(path, &len);
    if (wm_creature(id, j, len)) { fprintf(stderr, "cells_test: no creature %s\n", id); exit(2); }
    free(j);
}
static void touch_at(int down, float x, float y) { wm_touch(down, (int)lrintf((x + 1.f) * 0.5f * S), (int)lrintf((1.f - y) * 0.5f * S)); }
static void turn(float from, int deg, int per) {   /* a finger round the rim, clockwise, then lifted */
    touch_at(1, 0.93f * cosf(from * 0.017453293f), 0.93f * sinf(from * 0.017453293f)); frames(1);
    for (int q = 1; q <= deg; q++) { const float an = (from - q) * 0.017453293f; touch_at(1, 0.93f * cosf(an), 0.93f * sinf(an)); frames(per); }
    touch_at(0, 0.f, 0.f); frames(2);
}

int main(int argc, char **argv) {
    if (argc < 6) { fprintf(stderr, "usage: cells_test <repo root> <chords.json> <lib.json> <atlas.jsonl> <cells>\n"); return 2; }
    const char *root = argv[1];
    size_t cl, ll, al;
    char *chords = slurp(argv[2], &cl), *lib = slurp(argv[3], &ll), *atlas = slurp(argv[4], &al);
    char path[1024]; size_t len;
    snprintf(path, sizeof path, "%s/packages/cat/cat.json", root);
    char *cat = slurp(path, &len);
    if (wm_creature("cat", cat, len) || wm_start(S, 7, 0)) { fprintf(stderr, "cells_test: no start\n"); return 2; }
    wm_sense(1);
    wm_device(1);
    web_sdk_cpu(0.);                                   /* (its clock stands still in a task: the same pixels every run) */
    fps_lab_set("cells", atoi(argv[5]));
    fps_lab_set("strokes", argc > 6 ? atoi(argv[6]) : 0);
    fps_lab_set("group", argc > 7 ? atoi(argv[7]) : 0);
    frames(240);                                       /* the boot word, then the idle cat */
    wm_state("{\"act\":\"nod\"}"); frames(120);
    wm_state("{\"act\":\"stretch\"}"); frames(150);
    static char args[200000];
    package(root, "rhythm");                           /* the rhythm clock */
    wm_scene_op("clock", "{\"tick_ms\":0,\"tick\":0}", 600, 0);
    lib[strlen(lib) - 1] = 0;
    snprintf(args, sizeof args, "%s,\"pick\":0,\"bpm\":100}", lib);
    wm_rhythm("rhythm.play", args);
    frames(240);
    wm_rhythm("rhythm.stop", NULL);
    package(root, "waves");                            /* the scope: a slow chord, a still note, turned */
    wm_scene_op("scope", "{}", 600, 0);
    snprintf(args, sizeof args, "{\"chords\":%s,\"pick\":0,\"hz\":2}", chords); wm_rhythm("wave.play", args); frames(200);
    static const struct { int pick; const char *more; int n; } PLAY[] = {   /* (picks: chords.mjs, 2 a fifth, 7 major) */
        { 2, "\"hz\":2", 150 }, { 7, "\"hz\":2", 200 }, { 0, "\"hz\":1", 120 }, { 0, "\"hz\":16", 120 },
    };
    for (size_t q = 0; q < sizeof PLAY / sizeof PLAY[0]; q++) {
        snprintf(args, sizeof args, "{\"chords\":%s,\"pick\":%d,%s}", chords, PLAY[q].pick, PLAY[q].more);
        wm_rhythm("wave.play", args); frames(PLAY[q].n);
    }
    wm_rhythm("wave.set", "{\"midi\":60}"); frames(120);
    say("the scope keeps the time", 5); frames(60);   /* (over a scene: its subtitle) */
    turn(80.f, 60, 2); frames(60);
    wm_rhythm("wave.stop", NULL); frames(60);
    package(root, "atlas");                            /* the atlas's cards, turned */
    for (char *line = atlas, *nl; line && *line; line = nl ? nl + 1 : NULL) {
        nl = strchr(line, '\n');
        if (nl) *nl = 0;
        cJSON *c = cJSON_Parse(line);
        const char *name = cJSON_GetStringValue(cJSON_GetObjectItem(c, "name"));
        char *a = cJSON_PrintUnformatted(cJSON_GetObjectItem(c, "args"));
        if (name && !strncmp(name, "atlas.", 6)) wm_atlas(name, a);
        else if (name && !strcmp(name, "scene.play")) wm_scene_op("atlas", "{}", 600, 0);
        free(a); cJSON_Delete(c);
    }
    frames(120);
    turn(90.f, 45, 2); frames(90);
    wm_atlas("atlas.show", "{\"kind\":\"constellation\",\"index\":0,\"level\":\"objects\",\"face\":\"where\"}"); frames(90);   /* (its where face) */
    wm_scene_clear(); frames(150);                     /* back to the cat: a change of picture */
    say("a cat on the glass says hello", 7); wm_state("{\"state\":\"creature\"}"); frames(90);
    wm_question("{\"kind\":\"ask\",\"job\":\"j1\",\"title\":\"feed the cat?\",\"options\":[\"yes\",\"no\"]}"); frames(90);
    wm_question_end("cancelled"); frames(60);
    wm_state("{\"weather\":\"rain\"}"); frames(150);
    wm_state("{\"weather\":\"clear\"}"); frames(60);
    wm_question("{\"kind\":\"install\",\"job\":\"j2\",\"id\":\"waves\",\"version\":\"1.2.0\",\"title\":\"install waves 1.2.0?\",\"options\":[\"install\",\"not now\"]}"); frames(90);   /* the install question */
    wm_question_end("cancelled"); frames(60);
    wm_screen(0); frames(60); wm_screen(1); frames(90);   /* the screen dark, and awake */
    creature(root, "duck"); frames(150);                /* another creature, and the water floor */
    wm_state("{\"floor\":\"water\"}"); frames(240);
    wm_state("{\"floor\":\"ground\"}"); frames(150);
    creature(root, "cat"); frames(120);
    fprintf(stderr, "cells %s: %ld frames, %.1f cells looked at a frame of %d, misses %u\n", argv[5], s_frames,
            (double)s_looked / (double)s_frames, s_sim ? s_sim->N : 0, (unsigned)fluid_draw_misses(s_draw));
    uint32_t made, kept;
    const uint32_t smiss = fps_lab_stroke_misses(&made, &kept);
    fprintf(stderr, "strokes %s: the cache's cells made %u, kept %u; its pixels the fast way made otherwise %u\n", argc > 6 ? argv[6] : "0",
            (unsigned)made, (unsigned)kept, (unsigned)smiss);
    fprintf(stderr, "cells %s: frames shown: cat %ld, clock %ld, scope %ld, atlas %ld\n", argv[5], s_seen[0], s_seen[1], s_seen[2], s_seen[3]);
    free(chords); free(lib); free(atlas); free(cat);
    return s_seen[0] < 400 || s_seen[1] < 150 || s_seen[2] < 300 || s_seen[3] < 150;   /* (each part shown, past its change in) */
}
