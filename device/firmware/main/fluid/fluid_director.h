/*
 * SPDX-License-Identifier: MIT
 *
 * fluid_director.h — what the fluid shows, and what the creature does when nobody
 * drives it.
 *
 * Plain C, no FreeRTOS / ESP-IDF: the fluid task (mole_fluid.c) owns one director, feeds
 * it requests, events and time, and executes the transitions it hands out (fd_take);
 * test/host/director_test.c runs the same code.
 *
 *   presence     boot lands on the creature (the boot word stands in while none is
 *                loaded). Re-requesting the shown state is a no-op, so a repeated mood
 *                or state never changes the picture; moods blend inside the creature.
 *   idle life    the creature's own idle (blinks, glances, breathing: cute_rig.c) plus,
 *                every 10–40 s ("lively", the default) or 20–60 s ("calm"), one small
 *                action from a weighted library (cute_act.h: glances, a blink, look up;
 *                lively adds a wobble and a stretch), never the same one twice in a row.
 *                Only while the creature is on screen, idle, and nothing owns the screen
 *                (no question, listen or say, no agent mood, not asleep) — never a sound.
 *                After 5 min without touch or agent activity it yawns, then dozes off
 *                (sleepy); a touch, button, shake or command wakes it. A say that played
 *                to its end, the creature back and idle within 8 s: one happy flash (at
 *                most one a minute). "off": none of it (it still dozes off, unyawning).
 *   moments      a creature whose package lists moments (its habits, docs/CREATURE-PACKAGES.md section 12) lives
 *                its own idle life instead of the library: each moment waits a random time from its
 *                range (calm: twice as long; off: never), counted only while the library could play
 *                and the creature plays nothing else, then plays one of its gestures (weighted, never
 *                the same twice running). A touch, a shake, an agent's command or anything taking the
 *                screen cuts it at once (fd_take_stop) and every clock waits at least moment_rest_s
 *                again. Never a sound, never the motor.
 *   actions      an agent's `act` (or a say's action mark) plays once on the creature as
 *                soon as it is on screen, uncovered — waiting up to 3 s, then dropped.
 *   agent moods  quick moods (happy, surprised) revert to idle after a hold; the others
 *                persist until the next command. hold_s overrides either.
 *   working      the agent is off doing something (mood `working`): the creature on screen
 *                keeps busy, one work action (cute_act.h) after another, short gaps, never
 *                the same twice in a row, no dozing off. A creature package lives it its own
 *                way instead (fd_set_own_work: its `work` input, small expressions of its own). It ends with any mood (a say's
 *                speaking too), when a listen, say or question takes the screen, or by itself
 *                after work_ttl_s: an agent that died cannot leave it on.
 *   reader       "text" returns to the creature 1.5 s after its last word, unless the
 *                request held it (the pairing code, the Improv "hi").
 *   scene        a package's layout (scene_player.h) on screen: requested like any state;
 *                when the player has nothing left (its ttl or dur ended, the queue is empty,
 *                scene.clear) it goes back to the creature. Never idle life over it.
 *   status       Wi-Fi / relay / auth trouble as a debounced indicator code for the
 *                screen's edge: never a state or mood change.
 *   boot screen  at power on only (fd_boot; without it boot lands on the creature as above):
 *                the word "molty.uno" gathers on the empty glass (mole_fluid.c), holds, and
 *                after boot_word_s dissolves into the human's creature: later if it is not
 *                loaded by then (the word stays till it is; for good if it never loads, and
 *                it comes back after a say or a scene). Anything that wants the screen
 *                ends it at once (any request, a mood, work, an act, a
 *                listen, a say, a question); with no creature yet only what shows another
 *                picture does.
 *
 *            request(st)            last word + 1.5 s
 *   boot ──▶ CREATURE ──────────▶ TEXT ─────────────────┐
 *            ▲   │ mood: blend,        (hold: stays)     │
 *            │   │ flash 20–60 s, sleepy after 5 min     │
 *            └───┴───────────────────────────────────────┘
 *   fd_boot: "molty.uno" (TEXT) ─ boot_word_s ─▶ CREATURE; anything wanting the screen ends
 *            it on the spot.
 *   fd_bye:  "bye!" (TEXT, by the dissolve) ─ bye_word_s ─▶ dark (fd_bye_dark: the glass dissolves to empty, then
 *            the power goes off). Nothing ends it: every request is ignored.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Idle life levels (the console's setting, NVS "fluid"/"idle_life"). */
enum { FD_IDLE_OFF, FD_IDLE_CALM, FD_IDLE_LIVELY, FD_IDLE_COUNT };
extern const char *const FD_IDLE_NAMES[FD_IDLE_COUNT];   /* "off" "calm" "lively" */
#define FD_IDLE_DEFAULT FD_IDLE_LIVELY

/* States (mole_fluid.c indexes its relax rates by them). Their numbers are kept from when the demo states (the blob,
 * "thinking", the effects) came between: the device log's `st=` and the tools that read it go on meaning the same. */
enum { FD_ST_TEXT = 2, FD_ST_CREATURE = 4, FD_ST_SCENE = 5, FD_ST_COUNT = 6 };

/* Status indicator codes (fd_status), worst first in fd_status_from. */
enum { FD_STATUS_OK, FD_STATUS_WIFI, FD_STATUS_RELAY, FD_STATUS_AUTH, FD_STATUS_COUNT };
extern const char *const FD_STATUS_NAMES[FD_STATUS_COUNT];   /* "ok" "wifi" "relay" "auth" */

/* Tunables (seconds). FD_CFG_DEFAULT holds the shipped values. */
typedef struct {
    float lively_min_s, lively_max_s; /* idle gap between two idle actions: 10..40     */
    float calm_min_s, calm_max_s;     /* ...when calm: 20..60                          */
    float yawn_lead_s;                /* the yawn starts this long before dozing off   */
    float act_ttl_s;                  /* an agent's action waits this long for the creature */
    float convo_window_s;             /* a say ended: the happy flash may come within  */
    float convo_gap_s;                /* ...at most one per this long                  */
    float sleep_after_s;              /* no touch / agent activity this long: sleepy   */
    float text_return_s;              /* reader: last word → back to the creature      */
    float status_after_s;             /* trouble must last this long before it shows   */
    float work_ttl_s;                 /* working ends by itself after this long: 120   */
    float work_gap_min_s, work_gap_max_s; /* between two work actions: 0.5..1.6        */
    float boot_word_s;                /* boot screen: the word condenses, holds, melts: 2.8 */
    float bye_word_s;                 /* power off: "bye!" comes and holds: 1.5, then dark */
    float moment_rest_s;              /* after anything cut in, no moment for this long: 10 */
    float moment_calm;                /* calm: a moment's wait times this: 2                */
    float moment_scale;               /* every moment's wait times this: 1 (a preview speeds it up) */
} fd_cfg_t;

/* A creature's moment (fd_set_moments): its wait, a random time in [lo, hi] s, and its picks' weights. */
#define FD_MOMENTS_MAX 16
#define FD_PICKS_MAX   16
typedef struct { float lo, hi; int n; float w[FD_PICKS_MAX]; } fd_moment_t;
extern const fd_cfg_t FD_CFG_DEFAULT;

typedef struct {
    fd_cfg_t cfg;
    uint32_t rng;                     /* xorshift32, seeded: host tests are repeatable */
    bool  has_creature;
    int   cur;                        /* the state on screen                           */
    bool  pending;                    /* a transition to next awaits fd_take           */
    int   next;
    bool  want_creature;              /* asked for the creature while none was loaded  */
    float state_t;                    /* s since cur was entered: the shape's solidity */
    bool  text_hold;                  /* text: hold the last word (no return)          */
    float text_done_t;                /* s the reader has held its last word           */
    int   held;                       /* the agent's mood (CM_*)                       */
    float held_left;                  /* s until it reverts to idle; < 0: until the next command */
    int   flash;                      /* short overlay mood, -1 = none                 */
    float flash_left;
    int   idle_life;                  /* FD_IDLE_*                                     */
    bool  busy, covered;              /* a question / listen / say owns the screen; a question covers it */
    float next_idle;                  /* s of idle life until the next idle action     */
    int   last_idle;                  /* the last idle action (no immediate repeat)    */
    int   act_req;                    /* an agent's action waiting for the creature, -1 */
    float act_req_ttl, act_req_dur;
    int   act_start;                  /* the action to start now (fd_take_act), -1     */
    float acting_left;                /* s the action handed out still plays           */
    bool  yawned;                     /* this quiet spell's yawn was played            */
    float convo_left, convo_delay;    /* a say ended: window for its happy flash, its delay */
    float since_convo;                /* s since the last such flash                   */
    float quiet;                      /* s since the last touch / agent activity       */
    bool  asleep;
    float work_left;                  /* s of `working` left, 0 = not working          */
    float work_gap;                   /* s until the next work action                  */
    int   work_last;                  /* the last work action (no immediate repeat)    */
    bool  own_work;                   /* the creature lives its own working life: no work actions */
    bool  scene_on;                   /* the scene player has a scene (fd_set_scene)    */
    int   status, shown;              /* reported / on screen                          */
    float status_t;                   /* s the reported status has differed from shown */
    bool  boot;                       /* fd_boot: the word is up (also while it waits for the creature) */
    float boot_t;                     /* s into it                                     */
    bool  bye;                        /* fd_bye: saying goodbye, the power goes off after */
    float bye_t;                      /* s into it                                     */
    /* moments (fd_set_moments): none = the idle library */
    int   nmom;
    fd_moment_t mom[FD_MOMENTS_MAX];
    float mom_left[FD_MOMENTS_MAX];   /* s each waits still (counted only while it may) */
    int   mom_last[FD_MOMENTS_MAX];   /* its last pick (no immediate repeat)           */
    int   mom_on;                     /* 1 handed out, 2 seen playing, 0 none          */
    float mom_on_t;                   /* s since handed out                            */
    int   mom_m, mom_j;               /* the one to start now (fd_take_moment), -1     */
    int   mom_req_m, mom_req_j;       /* asked for now (fd_moment_now), -1             */
    float mom_req_ttl;
    bool  mom_stop;                   /* one was cut: stop it (fd_take_stop)           */
    bool  cr_free;                    /* the creature plays nothing but its mood (fd_set_creature_free) */
} fluid_director_t;

/** Boot: the creature wanted (shown once fd_set_creature(true), the boot word till then). cfg NULL =
 *  FD_CFG_DEFAULT. */
void  fd_init(fluid_director_t *d, const fd_cfg_t *cfg, uint32_t seed);
/** Power on: the boot screen (the header's "boot screen") instead of landing on the creature. */
void  fd_boot(fluid_director_t *d);
bool  fd_boot_word(const fluid_director_t *d);   /* the text state shows the boot word */
/** Power off: the goodbye (the header's "fd_bye"). Ends the boot screen, moods and
 *  acts; from here every request is ignored. */
void  fd_bye(fluid_director_t *d);
bool  fd_bye_word(const fluid_director_t *d);    /* the text state shows the goodbye word */
bool  fd_bye_dark(const fluid_director_t *d);    /* the word's time is over: the glass goes dark, then off */
/** A creature (.molty) is (not) loaded. Loading one while the creature was wanted but the
 *  boot word stood in for it moves to the creature. */
void  fd_set_creature(fluid_director_t *d, bool loaded);
/** An explicit state (HTTP / link): FD_ST_TEXT, _CREATURE or _SCENE (any other is ignored). Re-requesting the shown
 *  (or already pending) state is a no-op; "text" always restarts the reader. text_hold: text only. */
void  fd_request_state(fluid_director_t *d, int st, bool text_hold);
/** The agent's mood. hold_s < 0: the mood's default (fd_default_hold), 0: until the next
 *  command, > 0: that many seconds, then idle. Counts as agent activity. */
void  fd_agent_mood(fluid_director_t *d, int mood, float hold_s);
/** Agent activity without a mood (show, state, ...): wakes, restarts the quiet timers. */
void  fd_activity(fluid_director_t *d);
/** A touch or a button: wakes, restarts the sleep timer. */
void  fd_user(fluid_director_t *d);
/** The board was shaken: wakes, a brief surprised flash (over any mood). */
void  fd_shake(fluid_director_t *d);
/** The idle life level (FD_IDLE_*): the console's setting. */
void  fd_set_idle_life(fluid_director_t *d, int level);
/** Who owns the screen this frame: busy = a question, a listen or a say (no idle life);
 *  covered = a question's labels are over the creature (no action plays). */
void  fd_set_busy(fluid_director_t *d, bool busy, bool covered);
/** An agent's one-shot action (cute_act.h CA_*, or the creature's own gesture) that plays dur s: plays once
 *  the creature is on screen and uncovered (fd_take_act), or is dropped after act_ttl_s. Counts as agent
 *  activity. */
void  fd_agent_act(fluid_director_t *d, int act, float dur);
/** The agent is working (mood `working`): held idle, work actions in a loop. hold_s <= 0 or
 *  beyond work_ttl_s: work_ttl_s. Asking again restarts the clock. Counts as agent activity. */
void  fd_agent_work(fluid_director_t *d, float hold_s);
bool  fd_working(const fluid_director_t *d);
/** The creature on screen lives its own working life (a creature package: its `work` input, docs/CREATURE-PACKAGES.md):
 *  working hands out no work actions, the creature does it its own, calmer way. */
void  fd_set_own_work(fluid_director_t *d, bool own);
/** A say played to its end: a happy flash if the creature is back, idle, within
 *  convo_window_s (idle life on, at most one per convo_gap_s). */
void  fd_turn_spoken(fluid_director_t *d);
/** The action to start on the creature now (an agent's, or idle life's), -1 = none. */
int   fd_take_act(fluid_director_t *d);
/** The creature's moments (its package's life.moments; n 0: none, the idle library plays). Their clocks start over. */
void  fd_set_moments(fluid_director_t *d, const fd_moment_t *m, int n);
/** Each frame: the creature plays nothing but its mood (a rigged one: no gesture, call, way between poses or walk). */
void  fd_set_creature_free(fluid_director_t *d, bool free);
/** The moment to start now, and which of its picks: false = none. Never a sound, never the motor. */
bool  fd_take_moment(fluid_director_t *d, int *m, int *pick);
/** The moment playing was cut short (a touch, a shake, a command, the screen taken): stop it now. Once. */
bool  fd_take_stop(fluid_director_t *d);
/** Play moment m's pick now (a preview's button): cuts the one playing, starts once the creature is free (or dropped
 *  after act_ttl_s * 4 if idle life cannot play). */
void  fd_moment_now(fluid_director_t *d, int m, int pick);
/** A moment plays (handed out and not yet over). */
bool  fd_moment_on(const fluid_director_t *d);
/** Whether the scene player has a scene, once per frame: the scene state with none left
 *  goes back to the creature on the next fd_tick. */
void  fd_set_scene(fluid_director_t *d, bool playing);
/** The state shown or on its way is the scene (a scene not wanted is dropped). */
bool  fd_scene_wanted(const fluid_director_t *d);
/** Report the link status (FD_STATUS_*); shown after status_after_s, hidden at once. */
void  fd_set_status(fluid_director_t *d, int status);
/** Advance by dt seconds. text_done: the reader is holding its last word. */
void  fd_tick(fluid_director_t *d, float dt, bool text_done);
/** The shown state was covered (a question's labels) and forms again: its clock restarts,
 *  so it flows back in before it crystallises. */
void  fd_replay(fluid_director_t *d);
/** The state just entered is brought by a change of picture: its shape is whole at once (fd_solidity 1). */
void  fd_settled(fluid_director_t *d);
/** The transition to execute now, if any (resets the state clock). */
bool  fd_take(fluid_director_t *d, int *st);

/** The mood the creature shows: a flash, else sleepy while asleep, else the held mood. */
int   fd_mood(const fluid_director_t *d);
/** 0..1: how settled (crystallised) the shown shape is; speed = the fluid's speed. */
float fd_solidity(const fluid_director_t *d, float speed);
int   fd_status(const fluid_director_t *d);
bool  fd_asleep(const fluid_director_t *d);
/** Default hold of an agent mood: happy / surprised revert, the rest persist (< 0). */
float fd_default_hold(int mood);
/** The indicator for a link state: no Wi-Fi > auth failed > relay offline > ok. */
int   fd_status_from(bool wifi, bool relay, bool auth_failed);

#ifdef __cplusplus
}
#endif
