/*
 * SPDX-License-Identifier: MIT
 *
 * creature_pkg.h: a creature package alive in the fluid: its own mood engine, the player
 * (creature_player.h) and the body (creature_body.h), one frame at a time. What the fluid
 * (mole_fluid.c) and the host test drive. Plain C, host-testable.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "creature_body.h"
#include "creature_player.h"
#include "mood_engine.h"
#include "fluid_director.h"   /* fd_moment_t */
#include "creature_dots.h"    /* cd_reuse_t */

#ifdef __cplusplus
extern "C" {
#endif

typedef struct cpk cpk_t;

/** Parse the package and build its body. NULL with *err (static). */
cpk_t *cpk_create(const char *json, size_t len, uint32_t seed, const char **err);
/** What a rigged creature's first frame would make (its dots and its rings: tables that take a few hundred ms on the
 *  device), made ahead, on whichever task made it. grid: W, H, xs, ys and mask as the sim's it will play on (only those
 *  are read: a copy will do). */
void   cpk_prepare(cpk_t *k, const fluid_sim_t *grid);
void   cpk_destroy(cpk_t *k);
/** Moods and actions go to its engine (me_set_mood, me_act, ...; its own gestures are already given to it). */
mood_engine_t *cpk_engine(cpk_t *k);
const cp_t    *cpk_player(const cpk_t *k);
/** The agent is working (mood `working`): the package's `work` input, for its own life while it waits. */
void   cpk_set_work(cpk_t *k, bool on);
/** What its life (cp_life) reads of the world: seconds since anyone did anything, and the owner's idle-life setting
 *  (1 lively, 0.5 calm, 0 off). */
void   cpk_set_idle(cpk_t *k, float idle_s, float life);
const cb_t    *cpk_body(const cpk_t *k);
/** One frame: the engine, the player, the body into the cells, the ambient over them (its
 *  splashes and currents into s), then s's target. */
void   cpk_frame(cpk_t *k, fluid_sim_t *s, float dt, float swell);
int    cpk_tris(const cpk_t *k);
/** A rigged creature (docs/CREATURE-PACKAGES.md section 12): drawn straight on the braille dots, not through the fluid's ink. */
bool   cpk_crisp(const cpk_t *k);
/** A tap or a shake: a rigged creature plays first (a shake: "shaken"), then comes to the front of the frame facing the
 *  viewer, attending (cc_come). */
void   cpk_come(cpk_t *k, const char *first);
/** The sky behind a rigged creature (sky.h: s->moon_c, s->star_c as its last sky_frame made them), drawn into its world
 *  from its next frame; NULL: none. s must live as long as k uses it. */
struct sky;
void   cpk_sky(cpk_t *k, const struct sky *s);
/** The weather on a rigged creature's glass (weather.h, as its last weather_frame made it), drawn into its world from
 *  its next frame with the water's height pushing the wet floor's mirror; NULL: none. w must live as long as k uses it. */
struct weather;
void   cpk_weather(cpk_t *k, const struct weather *w);
/** Its dots of the weather in the last frame (cd_weather_dots: mirrored, behind, in front, on the glass). */
void   cpk_weather_dots(const cpk_t *k, int out[4]);
/** The floor it stands on (0 the ground, 1 the water: creature_clip.h CC_GROUND, CC_WATER; docs/MOLTY-FOLDER.md, "Another
 *  floor"): its moods, gestures and habits that floor's, the water drawn while it is in it. A creature without that floor's
 *  tables stays on the ground (the cat). Returns the floor it is on; cpk_floor_home_water: it says it lives on the water. */
int    cpk_floor(cpk_t *k, int floor);
bool   cpk_floor_home_water(const cpk_t *k);
/** A rigged creature plays a gesture of its own by name now, only if nothing but its mood plays (cc_free): true if it
 *  started. */
bool   cpk_gesture(cpk_t *k, const char *name);
/** It plays nothing but its mood (a channel creature: always). */
bool   cpk_free(const cpk_t *k);
/** Its moments (life.moments, docs/CREATURE-PACKAGES.md section 12) for the director (fd_set_moments): how many, at most max. */
int    cpk_moments(const cpk_t *k, fd_moment_t *out, int max);
/** Play moment m's pick (the director's fd_take_moment): never a sound, never the motor. False when it has none such. */
bool   cpk_moment(cpk_t *k, int m, int pick);
/** Cut the moment playing short (fd_take_stop): it goes home to its mood through its ways between poses. An agent's
 *  gesture or a call playing instead is left alone. */
void   cpk_moment_stop(cpk_t *k);
/** A rigged creature's dots: the share of their rows' work on the calling core (cd_set_share), the rest on the other. */
void   cpk_set_share(cpk_t *k, int pct);
/** The listen ring over a rigged creature, given directly (creature_ring.h cr_listen): its colour (0xRRGGBB, -1: the
 *  fluid ring's own) and its ink (fluid_ring_t.ink). */
void   cpk_listen(cpk_t *k, int32_t rgb, float ink);
/** Per cell of the last frame: 1 where the creature's own dots are (cd_creature). */
const uint8_t *cpk_cells_creature(const cpk_t *k);
/** The drawer's fluid_draw_opts_t.frame for its cells (cpk_paint's frame and the rings' interlace: FLUID_FRAME). */
uint32_t cpk_draw_frame(const cpk_t *k);
/** A listen's voice, 0..1 (the mic's level): ripples from the listen ring's rim (cr_voice). */
void   cpk_voice(cpk_t *k, float level);
const struct cc *cpk_clip(const cpk_t *k);
/** Its last frame's cells: a braille byte (the rings over them, after cpk_paint) and a colour (0xRRGGBB) each; NULL before
 *  the first frame or for a channel creature. */
void   cpk_cells(const cpk_t *k, const uint8_t **dots, const uint32_t **rgb);
/** Write those colours into the sim's carried colour (after its colour step), so each cell shows its own at once; and the
 *  rings the target holds this frame (listen, question, progress: fluid_target_ring and the rest) over them. */
void   cpk_paint(cpk_t *k, fluid_sim_t *s);
/** The frame rate lab's reuse for a rigged creature's dots from its next frame (cd_reuse: the pose key, the same pose's
 *  cells kept, a cache of n poses); its counters (NULL: none, a channel creature or before its first frame). */
void   cpk_reuse(cpk_t *k, bool key, bool skip, int n);
const cd_reuse_t *cpk_reuse_stats(const cpk_t *k);
/** A rigged creature's last cd_draw, cycles (ESP; 0 on the host): on the calling core, of those its wait for the other
 *  core's band, and the band's own there; then its stages on the calling core (cd_prof: projection, solid, lines,
 *  features, halo, cells), then the shapes that moved (a count, cd_moved); NULL: none yet. */
const uint32_t *cpk_draw_cyc(const cpk_t *k);
/** The cells its last frame may have changed, after cpk_paint (cd_changed); NULL (every cell) before its first frame,
 *  while a ring shows and the frame after. */
const uint64_t *cpk_changed(const cpk_t *k);
/** The frame rate lab's stepped idle life (`life_hz`): hz > 0, while nothing but its mood plays (no gesture, call,
 *  moment, way between moods or walk: cc_free) its life layers and its mood's clip play their time hz times a second,
 *  all of it at once, the pose the same to the bit between; everything else on every frame, the held time played first
 *  (a gesture starts when it would have). 0: every frame, as ever. */
void cpk_life_hz(cpk_t *k, int hz);

#ifdef __cplusplus
}
#endif
