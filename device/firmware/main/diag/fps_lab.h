/*
 * SPDX-License-Identifier: MIT
 *
 * fps_lab.h: the frame rate lab (FPS-LAB.md). Named integer knobs, set at run time (GET / POST /api/lab, fps_lab_dev.c),
 * back to their defaults at boot (cells 3 and strokes 4 are the drawer's way, 0 their reference; every other default is
 * the firmware as before the lab). While `rec` is on, a record a frame goes into a ring in PSRAM (the sim's side at the
 * handoff, the drawer's when it is done), summarised outside the frame (the lab's task, the HTTP task): each stage's
 * mean and percentiles, the intervals in tearing pulses, and the tracked item's distinct completed positions a second
 * and its longest hold. While `pose` is on, the creature's pose key a frame goes
 * into a second ring: how often a pose repeats, idle and in gestures, and what a cache of N poses would hit.
 *
 * The rings are made and freed by fps_lab_reconcile (the lab's task), never by the frame's tasks; those only write.
 * Plain C (host-testable); the ESP side (HTTP, the task, the creature's glue) is fps_lab_dev.c.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "fluid_sim.h"   /* fluid_draw_opts_t, fluid_shape_t */
#include "creature_dots.h"   /* cd_reuse_t */

#ifdef __cplusplus
extern "C" {
#endif

/* the knobs: rec (the frame records), track (the tracked item: -1 the scene's whole drawing, i its shape i), pose (the
 * creature's pose repeats), skip (experiment 1: an unchanged pose's cells kept), cache and cache_n (experiment 2: the
 * creature's cells of its last cache_n distinct poses kept, PSRAM), cells (the sparse cells pass, fluid_rows.c: 0 the
 * full pass, 1 sparse, 2 the check: every cell looked at, the misses counted; 3, the default, the producers' flags with a
 * row a frame swept; 4 their check), runs (the wave outline's stretches a frame: 0 one, as ever), band (a rigged
 * creature's rows on the fluid task's core, percent, 30..100; 100: none on the drawer's core; 0 the fluid's own balance,
 * as ever; -1 the lab's balance: fps_lab_band), life_hz (a rigged creature's idle life stepped this many times a second,
 * cpk_life_hz; skip implied; 0 continuous, as ever), strokes (the drawing's cache's cells made the fast way,
 * fluid_strokes.c: 0 the reference, 1 fast, 2 the check: both, the pixels that differ counted; 3 as 1 with no spans kept;
 * 4, the default, as 1 with only the pixels of the shapes that came or went made again), calm (the default 1: while a wave scope holds
 * its dust: its water's last hum, |h| at most 16 in Q10, set to rest, and no wave steps while it rests), group (the
 * cache's changed cells of a row made together: fluid_strokes.c strokes_run), aprio (the speaker's task's priority while
 * a tone or beat plays, rhythm_dev.c; it runs on the sim's core: 1 below the sim, 0 its own 4) */
enum { FL_REC, FL_TRACK, FL_POSE, FL_SKIP, FL_CACHE, FL_CACHE_N, FL_CELLS, FL_RUNS, FL_BAND, FL_LIFE_HZ, FL_STROKES, FL_CALM, FL_GROUP, FL_APRIO, FL_N };
/** The drawer's knobs for its frame (its task): the sparse pass (`cells`), its split (`rec`), the cache's cells (`strokes`). */
void fps_lab_knobs(fluid_draw_t *d);
/** Knob k's value now (any task: a word read). */
int  fps_lab(int k);
const char *fps_lab_name(int k);
int  fps_lab_default(int k);
/** Set knob `name` to v: 0, -1 for no such knob, -2 for a value out of its range. */
int  fps_lab_set(const char *name, int v);
/** ... only whether it would: the knob's index, else -1 or -2 as fps_lab_set. */
int  fps_lab_check(const char *name, int v);
void fps_lab_reset(void);
/** Any knob off its default (the 10 s log line runs then). */
bool fps_lab_nondefault(void);

/* ── the frame records ───────────────────────────────────────────────────── */

#define FL_FRAMES 1024           /* the ring, frames (34 s at 30 fps)                                                  */
enum { FL_OTHER, FL_CREATURE, FL_SCENE };
/** The sim's side at the handoff (fluid_task, mole_fluid.c, just before the drawer is told): c1 its stages (sim, dust
 *  ahead, the dust's build, a change's reading job, us), pace_us its wait for the pulse, idle_us its wait for the
 *  drawer, te the pulse it woke on, o what goes to the drawer (the tracked item's signature), N its cells. */
void fps_lab_handoff(const int c1[4], int pace_us, int idle_us, uint32_t te, const fluid_draw_opts_t *o, int N, bool crisp);
/** After a rigged creature's frame (fluid_task): its pose and reuse counters to the lab (the next handoff's signature,
 *  the poses' ring), the knobs to it for its next frame. */
struct cpk;
void fps_lab_cpk(struct cpk *k);
/** Its reuse counters as of its last frame (NULL: none yet). */
const cd_reuse_t *fps_lab_creature(void);
typedef struct {
    uint32_t cells_us, send_us, wait_us;    /* the drawer's cells, its send, its wait for the last transfer           */
    uint32_t wins, px, changed, owed;       /* windows and pixels sent, cells changed, cells owed to the next frame   */
    uint32_t looked;                        /* the cells the cells pass looked at (fluid_draw_t.nlook)                 */
    uint32_t misses;                        /* its check (cells 2): cells it would have passed over, not settled (all along) */
    uint32_t pre_us;                        /* the cells stage before fluid_draw_cells (its setup, the touch's turn)     */
    const uint32_t *ct;                     /* fluid_draw_t.ct (FLUID_CT_N parts of fluid_draw_cells, us), or NULL        */
    /* the send stage's parts (us): the dust moved alone, the changed cells' shapes rasterised into the cache, those cells
     * drawn into the kept glass, the windows composed in all (with those three), handed over or sent; the creature's band
     * on this core in the stage; the other core's sender busy for this frame's windows */
    uint32_t s_move, s_cache, s_draw, s_cmp, s_push, s_band, s_tx;
    uint32_t te_pres;                       /* the pulse at the frame's first window (pres: 0 if none)                */
    bool pres, failed;                      /* a window went out; a window failed (all repainted next)                */
} fl_drawn_t;
/** The drawer's side, when its frame is done (fluid_draw, before it is idle again). */
void fps_lab_drawn(const fl_drawn_t *d);

typedef struct { float mean; uint32_t p50, p95, p99, max; } fl_stat_t;
/* the cells stage split (rec on): FM_C_PRE before fluid_draw_cells, FM_C_CHANGE .. FM_C_BAND its parts in the order
 * of fluid_sim.h FLUID_CT_*, FM_C_OTHER the stage less all of those (it adds up to FM_CELLS) */
enum { FM_SIM, FM_DUST, FM_JOB, FM_PACE, FM_IDLE, FM_CELLS, FM_SEND, FM_WAIT, FM_WINS, FM_PX, FM_CHANGED, FM_OWED, FM_LOOKED,
       FM_C_PRE, FM_C_CHANGE, FM_C_CLEAR, FM_C_SHAPES, FM_C_HALO, FM_C_DUST, FM_C_DIFF, FM_C_LETTERS, FM_C_CHECK, FM_C_LOOP,
       FM_C_AFTER, FM_C_BAND, FM_C_OTHER,
       FM_S_MOVE, FM_S_CACHE, FM_S_DRAW, FM_S_CUT, FM_S_PUSH, FM_S_WAIT, FM_S_OTHER, FM_S_BAND, FM_S_TX, FM_S_CELLS, FM_S_KEPT, FM_S_INDEX, FM_S_NEAR, FM_S_SPAN, FM_S_PX, FM_S_MARK, FM_S_PIXELS,
       FM_K_DRAW, FM_K_WAIT, FM_K_BAND, FM_K_PROJ, FM_K_SOLID, FM_K_LINES, FM_K_FEAT, FM_K_HALO, FM_K_CELLS, FM_K_MOVED,
       FM_W_TRACE, FM_W_SIMP, FM_W_ITEMS, FM_W_FILL, FM_W_DUST, FM_W_NOW, FM_W_WATER, FM_W_REST, FM_W_AUDIO,
       FM_FRAME, FM_LAB, FM_N };
extern const char *const FL_METRIC_NAMES[FM_N];
typedef struct {
    int n;                                  /* frames summarised (drawn, newest first, at most FL_FRAMES - 2)         */
    float span_s;                           /* ... their time                                                         */
    fl_stat_t m[FM_N];                      /* us, but wins px changed owed looked s_cells s_kept s_pixels k_moved (counts) */
    uint32_t wake[4], pres[4];              /* intervals in pulses (1 or less, 2, 3, 4 or more): handoffs, first windows */
    uint32_t late, late_pres, repeats;      /* handoffs past their target pulse (2 on); first windows over 2 apart;
                                             * frames that sent nothing (the same picture shown again)                */
    int kind;                               /* what showed in the newest: FL_OTHER, FL_CREATURE, FL_SCENE             */
    uint32_t moves, done, hold;             /* the tracked item: handoffs it moved in; distinct positions completed
                                             * (all its cells sent, none owed); the longest a completed one held, pulses */
    float moves_s, done_s;                  /* ... a second                                                           */
} fl_sum_t;
/** The lab's balance of a rigged creature's rows (`band` -1): the share (30..100) that evens the two cores' critical
 *  paths as measured (the sim's core: its frame less the raster's, plus the raster's share; the drawer's: cells and send
 *  less the band's, plus the band's share), held unless another beats it by FL_BAND_GAIN_US; cur the share now. The
 *  frame it predicts at that share, us (fps_lab_band_frame). Called once a frame on the fluid task. */
#define FL_BAND_GAIN_US 500
int  fps_lab_band(int cur);
uint32_t fps_lab_band_frame(void);
/** The newest scene frame's shapes, a letter a shape by kind (s segment, r ring, d disc, m mask, c char; at most
 *  FL_KINDS): the index to give `track`. */
#define FL_KINDS 64
const char *fps_lab_shapes(void);
/** The sparse cells pass's check, as of the newest frame (cells 2: none may). */
uint32_t fps_lab_misses(void);
/** The drawing's cache's check (strokes 2): its pixels (and cells' black or drawn) the fast way made otherwise, since boot;
 *  the cache's cells made and kept since boot into made, kept (either may be NULL). */
uint32_t fps_lab_stroke_misses(uint32_t *made, uint32_t *kept);
/** A scene's parts of the sim's frame (us, rec on, for the next handoff): the wave scope's trace, its outline's
 *  simplification, its other items, the tone player's state read (wave_now: its lock waits for the speaker's fill)
 *  (scene_wheel.c); any scene's fill (its shapes, dots and rings), its fine dust's calm set, and the water (its
 *  background, steps, colour and view) (mole_fluid.c). The rest of the sim's frame is w_rest. */
enum { FL_W_TRACE, FL_W_SIMP, FL_W_ITEMS, FL_W_FILL, FL_W_DUST, FL_W_NOW, FL_W_WATER, FL_W_N };
/** The speaker's blocks' making so far (us, wraps; NULL: none): w_audio, a frame's share of it, made on the sim's core
 *  above the sim (fps_lab_dev.c sets it). */
extern volatile const uint32_t *fps_lab_audio_us;
void fps_lab_wave(int part, uint32_t us);
/** The ring's summary (false: no ring). Allowed on any task but the frame's (it sorts). */
bool fps_lab_summary(fl_sum_t *s);
/** The newest n records as CSV into out (at most len bytes, a header first): the bytes written. */
int  fps_lab_csv(char *out, int len, int n);

/* ── the creature's poses (measurement 1) ─────────────────────────────────── */

#define FL_POSES 2048            /* the ring of pose keys (68 s at 30 fps)                                             */
#define FL_TOP   8
#define FL_LRU_N 4
extern const int FL_LRU[FL_LRU_N];   /* the cache sizes simulated over the minute: 1 (the skip), 4, 16, 64 */
/** The creature's pose this frame: its key (creature_dots.h cd_pose_key), whether it played more than its mood, now ms. */
void fps_lab_pose(uint64_t key, bool gesture, uint32_t t_ms);
typedef struct {
    float span_s;                           /* the window: the last minute's keys (less till a minute is in)          */
    int n, ng;                              /* frames in it; ... in a gesture                                         */
    int same, same_g;                       /* ... whose pose was the frame before's (and in a gesture)                */
    int distinct, distinct_i, distinct_g;   /* distinct poses: all, idle, in gestures                                 */
    int ntop; struct { uint32_t n; bool g; } top[FL_TOP];   /* the poses seen most, how often, in a gesture        */
    float lru[FL_LRU_N];                    /* the share of its frames a cache of FL_LRU[i] poses would have hit       */
    uint32_t total, total_same;             /* since `pose` came on: frames, and those the same as the frame before    */
} fl_pose_sum_t;
bool fps_lab_pose_summary(fl_pose_sum_t *s);

/** Make or free the rings the knobs ask for (the lab's task, every few hundred ms and when a knob changed). A ring is
 *  taken away first and freed after FL_QUIET_MS, so a frame's task never writes into freed memory. */
void fps_lab_reconcile(void);
/** The rings' PSRAM now, bytes. */
uint32_t fps_lab_bytes(void);

#ifdef __cplusplus
}
#endif
