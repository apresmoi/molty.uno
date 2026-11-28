# The frame rate lab

One firmware with run-time knobs and per-frame counters, so each candidate way to a faster Molty is measured on the
device one knob at a time. Stage 1 (built) is the knobs, the counters, measurement 1 and experiments 1 and 2. Stage 2
(designed here, not built) is the sparse cells pass, the hand lane and the baked gesture deltas.

Sources: `research/fps/plan.md` (the order), `research/fps/diagnosis.md` (where a frame goes),
`research/fps/council/out/codex.md` (the outside review and its gates).

## Stage 1: what is in the firmware

### Knobs

Every knob is back at its default on boot, and every default is today's behaviour.

| knob | values | default | what it does |
|---|---|---|---|
| `rec` | 0, 1 | 0 | a record a frame into a ring of 1,024 frames in PSRAM (90 KB) |
| `track` | -1 .. 255 | -1 | the tracked item: -1 every shape and dot the scene hands the drawer, `i` the scene's shape `i` |
| `pose` | 0, 1 | 0 | measurement 1: the creature's pose key a frame into a ring of 2,048 (43 KB) |
| `skip` | 0, 1 | 0 | experiment 1: a pose equal to the frame before's keeps that frame's creature cells, no raster |
| `cache` | 0, 1 | 0 | experiment 2: the creature cells of the last `cache_n` distinct poses kept (LRU) |
| `cache_n` | 1 .. 128 | 16 | the cache's size, 14.9 KB a pose |

HTTP (no reflash): `GET /api/lab` (knobs, defaults, summaries), `GET /api/lab?raw=N` (the newest N frame records as
CSV), `POST /api/lab` with `{"knob": value, ...}` or `{"reset": 1}`. `GET /api/diag` lists the knobs under `lab`.
While any knob is off its default, the ring log gets `lab knobs`, `lab f`, `lab t`, `lab pose` and `lab reuse` lines
every 10 s.

### What a frame record holds

The sim's side at the handoff (fluid_task), the drawer's when it is done (fluid_draw):

- the pulse it woke on, its target pulse (the last one + 2), the pulse of its first window;
- core 1: `sim` (sim_frame), `dust` (the dust's frame ahead and its build), `job` (a change's reading job), `pace`
  (its wait for the pulse), `idle` (its wait for the drawer);
- core 0: `cells`, `send`, `wait` (the last transfer);
- windows and pixels sent, cells changed, cells owed;
- what showed (creature, scene, other) and the tracked item's signature (the creature: its pose key);
- `lab`: the lab's own time in that frame.

The summary (GET, and the 10 s lines; on the lab's task or the HTTP task, never in a frame): mean, p50, p95, p99 and
max of every stage, the handoff interval (`frame`) and `lab`; handoff and first-window intervals in pulses (1, 2, 3, 4
or more); late handoffs, first windows more than 2 pulses apart, frames that sent nothing; and for the tracked item:
handoffs it moved in, distinct positions completed (all of its cells sent, none owed, a window out) a second, and its
longest hold in pulses.

### Measurement 1: does the cat's pose repeat?

The pose key (`cd_pose_key`, creature_dots.c) is a 64-bit hash of everything the raster reads: every node's world
matrix (12 floats a node; the clip, its frame, the blend between poses, breathing, heading, eyes, tail, the life layers
and the scale all end up there) and the camera (x, z, yaw). The shapes and the palette are the clip's own and never
change. The world (floor, dust, sky, weather) is not in it: it is drawn every frame anyway.

The summary over the last minute: frames (and those in a gesture), frames equal to the frame before, distinct poses
(idle, in gestures, a minute), the 8 poses seen most, and the hit rate an LRU cache of 1, 4, 16 and 64 poses would get
on that very sequence (1 is experiment 1).

Host result (the cat package, 1,500 frames: 20 s idle with its life on, nod, idle, stretch, idle): no frame's pose
equals any other frame's; every simulated cache hits 0 percent. The breathing phase and the clips run on continuous
time (the life's `nz @t` noise included), so no two frames have the same world matrices bit for bit.

### Experiments 1 and 2: the creature's cells kept

The raster now writes the creature's own cells into a layer before the world goes round them: per cell its dots, its
halo's dots, a flag where its eyes are, its colour (7 bytes a cell). The world's pass (floor, dust, sky, weather) reads
only that layer, never the dots. With `skip`, a pose equal to the last one keeps the layer; with `cache`, a pose in the
cache uses the cached layer; either way the world is made over it as ever.

- Identity: host test `lab_test.c` compares, every frame, the cells, colours and creature mask of a raster-only cat with
  a `skip` cat and a `cache` cat in step (idle life and two gestures), and with poses forced to repeat (a second clip 20
  frames behind the first drawn into the same cache: 900 hits, 0 differences; a pose drawn twice, the second kept: 900
  kept, 0 differences). The layer refactor itself was checked against the old raster bit for bit over 9,000 frames with
  sky, rain, a wet floor and its mirror (0 cells differ).
- Host cost: a hit costs 0.07 of a raster (the world's part stays); a miss with both on costs 1.00 to 1.01 of a raster
  (the key, 0.6 us here, and the copy of 14.9 KB into the cache). The default path is 0.98 of what it was.
- Since the cat's poses never repeat (above), neither experiment can save anything on the device as the cat is built
  today. The device run says so for certain (`lab pose`, `lab reuse`).

### Costs

- Internal RAM: 12 bytes (the rings' pointers and the summaries' lock). Everything else is in PSRAM.
- PSRAM: 208 bytes always (the lab's state), plus 4.2 KB in every rigged creature (its layer is 14.9 KB, the scratch it
  replaced was 10.6 KB); `rec` 90 KB, `pose` 43 KB, `cache` 14.9 KB a pose, each only while its knob is on. The lab's
  task (made at the first POST) has its stack (3.5 KB) and control block in PSRAM.
- HTTP routes: 51 of 56 (52 with DIAG_RING).
- Per frame with every knob at default: two function calls that return at once and one that compares four values.
  With `rec`: the record (a few dozen stores) and the signature (FNV over the shapes and the 2,124 dots, about 1,000
  words); with `pose`, `skip` or `cache`: the pose key (about 520 words). Host: 1.7 us a frame for a scene with 64
  shapes, 0.6 us for the key; expected well under 0.2 ms on the device, where the `lab` column measures it.

## Stage 2: what was built (2026-11-28)

| knob | values | default | what it does |
|---|---|---|---|
| `cells` | 0, 1, 2 | 0 | the sparse cells pass: 0 the full pass, 1 sparse, 2 the check (every cell looked at; cells it would have passed over that were not settled counted in `frames.cells_misses`, none may) |
| `runs` | 0 .. 8 | 0 | the wave outline's stretches moved a frame (0 and 1: one, as ever) |

### A. The sparse cells pass (built)

`main/fluid/fluid_rows.c`, included by fluid_draw.c (its size cap). A cell is passed over when its last look left it
settled (it took the calm cell's first way out, nothing written but dirty 0, or lies outside the glass and stayed empty)
and nothing it reads has changed: the mask, its key (every writer of a stale cell writes it), its dots and its four
neighbours' (a scene), its dust's signature (a scene), its colour (crisp dots), no letter or halo change on it, and the
water calm under it (each slope at most 0.35 of the half sub-dot hd_still and crisp_flat allow). A row the same as
before is one memcmp of each input; a row that differs finds its changed cells. Anything global (a change of picture,
a full repaint, the dust experiments, haze riding the water) and every cell is looked at. It is exact by construction:
a settled cell with the same inputs takes the same way out again.

- Identity: `test/host/cells_build.sh` plays the idle cat, nod, stretch, the rhythm clock, the scope (slow chord, a
  still note, turned by the rim), the atlas's cards turned, and changes of picture between them, 1,766 frames in device
  mode with the module's clock standing still in a task (no wall clock, the same pixels on any load), with `cells` 0, 1
  and 2: the same panel hash on every frame, and no miss in the check.
- Cells looked at a frame (of 2,124), host model: idle cat 119, waves still note 175, waves slow chord 223, rhythm
  clock 262; over the identity run 422 (changes of picture look at all).
- Host time of `fluid_draw_cells` in a slow chord: 0.57 of the full pass (the pre-loop work stays: the halo field, the
  shapes' diff, the memsets; the check itself is a third of what is left, half of that the water's slopes). The device
  pays more per cell than the host (the diagnosis: about 680 times for this pass), so the loop's share there is larger;
  expected 3 to 7 ms from 11.7, to be measured.
- The per-shape setup is already hoisted for the cached drawing (`shape_prep_t`, the waves work); not duplicated.
- Off: one branch a row and a bit set a cell. Internal RAM: 0. PSRAM while on: 42.5 KB. Stack: under 100 bytes on the
  drawer (no arrays), none on the fluid task.

### C. The outline's stretches (knob built)

`runs` moves that many of the outline's 15-point stretches a frame (the ones that moved most). What holds the outline
(`wave.frames held`) is the drawer's raster of changed cells (a frame that owes cells or whose cache took more than
WAVE_HEAVY_US), not the cells pass; the time the sparse pass frees on core 0 is what more stretches can use. The host
model's budgets run on a modelled clock that does not reproduce the device's raster cost (held 2 percent there against
30 on the device), so the answer is the device's: run `{"rec":1,"cells":1,"runs":N}` for N = 1, 2, 3, 4 in a slow
major chord and keep the largest N whose `wave.frames held` stays under 5 percent of n and whose `frames.send` p95
stays under the gate.

### B. The 60 lane (not built: the design, and why)

- The rhythm clock's hand does not sweep: it jumps to its step's angle (`scene_beat`, `beat_spoke(angle[step])`), 6 to
  10 positions a second at 100 bpm. Presenting it every pulse brings each step up to 16.7 ms sooner, not 59 positions
  a second. The wave scope's hand is the one that sweeps (`deg = 90 - 360 * w->hand`, continuous); start there.
- Presenting a whole scene frame every pulse (the pace knob) cannot hold for waves: the device's sim p95 is 21.2 ms,
  over a 14 ms gate on its own. It has to be a lane: the hand alone on the odd pulses.
- What the lane needs: the hand taken out of the scene's shapes while the lane runs (the lead spoke, scene_wave), its
  angle extrapolated to the odd pulse's scanout from the clock that drives it (`hand + fc * dt`, the tone player's
  turns), and drawn as a sprite over the kept glass (`d->m.snap`, the panel as sent, without the hand): per pulse, the
  union of its old and new place cut into thin windows along the line, each copied from the snap with the spoke
  composited (`fluid_shapes_row_dim` on one shape), sent after the frame's own windows. The drawer waits for the odd
  pulse after its frame (the fluid task keeps its two-pulse handoff, so animation time and audio phase stay as they
  are). A governor counts consecutive eligible frames (critical path under `lane_gate_us`, nothing owed, no change of
  picture) and enters after 30, leaves at once on a predicted overrun or anything owed, with the reason counted.
- Why it is not in this build: the hand must leave the kept glass and the cells pass (otherwise every frame redraws its
  cells twice), every send path that copies from the snap must composite it (or a window erases it until the lane's
  own goes out: a refresh without the hand), and the odd-pulse wait must be legal on the drawer task. None of that can
  be checked against tearing off the device: the web model has no tearing pulse (`molty_display_te` returns nothing).
  It needs its own session, with a host pixel check (the panel after every pulse equals the scene drawn whole with the
  hand at that pulse's angle) and then the device.

## Stage 2: the first designs

Each hangs off a knob, default today's behaviour, and is judged by the Stage 1 counters plus its own.

### 1. The sparse cells pass

Goal: the drawer stops visiting all 2,124 cells (`fluid_draw_cells`, fluid_draw.c, about 11 ms calm) and visits only
rows a producer says may have changed. Target: calm cells p95 at most 4.5 ms.

- Knob `sparse`: 0 the full pass (default), 1 rows from the producers, 2 check (both passes; the full one's result
  used; every cell where they disagree counted).
- Producers, each a 64-bit row mask (36 rows) in `fluid_draw_opts_t`, ORed:
  - the scene's shapes: the boxes `stale_shape` already marks (hch), old and new, a halo cell wider;
  - the scene's dots: a row whose 59 bytes differ from the frame before's (memcmp in the handoff copy, mole_fluid.c);
  - the fine dust: the rows where `ff->sig` moved (fluid_fine.c knows them as it writes them);
  - the water: a row where any cell is not `hd_still`, and for 2 frames after it calms (the sim's height step can
    mark rows whose slope passes half a dot, with hysteresis);
  - the letters, the caption box, the hold ring, overlays and the owed cells (their rows);
  - anything global (force, a palette change, a change of picture, the experimental dust kinds): all rows.
- Files: fluid_draw.c (the row loop skips clean rows; `span` and `why` cleared for them), fluid_sim.c (water rows),
  fluid_fine.c (dust rows), mole_fluid.c (dots rows, the knob). New: a host test that plays the scene scripts with
  `sparse` 2 and wants zero disagreements.
- Counters: rows visited a frame, cells visited, disagreements (mode 2), the `cells` stage.
- Risk: a producer missed leaves a cell stale for good (the worst kind of bug: a picture that looks almost right).
  Mode 2 on the device and in the host scripts is the guard; ship mode 1 only after zero disagreements.
- Gate (review): exact reference pixels across enter, interrupt, resume and erase; calm cells p95 at most 4.5 ms; for a
  60 candidate, each core's critical path p99 at most 14 ms on even and odd refreshes.

### 2. The hand lane

Goal: a scene's hand (the rhythm clock's) on every tearing pulse, 59.65 positions a second, over a background that
stays at 29.83.

- Knob `hand`: 0 off (default), 1 the lane with its governor, 2 the lane forced on (to measure its failures).
- How: the fluid task wakes on every pulse. Even pulses are today's frame, drawn without the hand. Odd pulses evaluate
  only the hand, from the beat clock at the time its rows will be scanned (the next pulse plus its rows' share of the
  period plus the measured picture delay), and send it: the union of its old and new box, cut into thin windows along
  the line, copied from the kept glass (which holds the background without the hand) with the hand composited into the
  window buffer. The cells pass is not run on an odd pulse.
- Files: new fluid/hand_lane.c (evaluate, cut windows, composite, governor); scene_player.c gets a call that gives the
  hand's shape at a time (the beat item's hand only, not the wave item); fluid_draw.c a hook that leaves the hand out of
  the glass and sends a hand-only frame; mole_fluid.c the every-pulse wake behind the knob and the picture delay
  (`frame_us` 33400 to 16700 while the lane runs).
- Governor: eligible when the scene has a hand and no change of picture runs. Enter 60 after 30 consecutive eligible
  samples whose predicted critical path (cells + send on core 0, sim + dust on core 1) is under 14 ms. Return to a
  clean 30 (even pulses only) at once on a predicted overrun or when an odd frame is not ready by its pulse; never
  judder between the two inside one second.
- Counters: lane state, entries and exits, odd and even critical paths apart, hand positions completed a second and the
  longest hold (the Stage 1 tracked item with `track` set to the hand's shape), three-pulse gaps, torn hands (a window
  written while the scan line is inside it, from the pulse's time and the row), debt (cells owed growing).
- Risk: tearing (a write racing the scan), the even frame's heavier background missing its pulse, and audio sync
  (the picture-delay estimator).
- Gate (review): at least 99 percent of eligible pulses show the correct new hand position; zero three-pulse gaps, torn
  hands or growing debt; enter after 30 samples under 14 ms, back to 30 on predicted overrun.

### 3. Baked gesture deltas

Goal: a gesture clip's creature cells made offline by the package build tool, so playing it reads run-length deltas
instead of rasterising. Measurement 1 says live poses never repeat, so this is the creature's remaining path to a
cheap frame; it only works where playback is deterministic.

- Knob `baked`: 0 the raster (default), 1 a baked clip plays from its deltas when its conditions hold, else the raster.
- Offline (packages/cat/build.mjs, the package's own builder): for each chosen gesture at a fixed camera and heading,
  play it at 30 fps with the life layers held at their gesture weights, render the creature layer per frame (the same
  7 bytes a cell as Stage 1's, from the firmware raster built natively or the JS reference), and write a keyframe every
  K frames plus run-length deltas of changed cells; a raw fallback frame when a delta grows past a raw one.
- Device: creature_dots.c reads the deltas into the live layer (the world pass as ever); a frame plays baked only when
  the clip, its frame index and the camera match what was baked, else the raster.
- Files: packages/cat/build.mjs (the baker), the package format (a new field per clip), creature_clip.c (frame index
  snapped to the baked grid while baked), creature_dots.c (the reader).
- Counters: baked frames, raster fallbacks and why, delta bytes read a frame, the reader's time, the Stage 1 creature
  stage times.
- Risk: the look (the gesture's life layers and breathing frozen to the baked grid, an EYE decision for the owner),
  depth, halo and outline shading where eyes or tail overlap the body must match the raster, and the package's size
  (estimate first: a delta of a few hundred cells is a few KB a frame).
- Gate (review): exact reference pixels across enter, interrupt, resume and erase; replay cost measured with audio and
  DMA active; worst case and hit streaks recorded; for a 60 candidate, critical path p99 at most 14 ms on both
  refreshes.

## Operator's procedures

Set the device's base URL once: `D=http://molty.local` (or `http://10.13.37.1` over the cable). Change one knob at a
time; reset between runs.

Baseline (every run starts here):

```sh
D=http://molty.local
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'
curl -fsS -X POST "$D/api/lab" -d '{"rec":1}'
# leave it 40 s in the state to measure (idle cat, a gesture, the waves scene, the clock)
curl -fsS "$D/api/lab" | jq '.frames'
curl -fsS "$D/api/lab?raw=1022" > frames.csv
curl -fsS "$D/api/log" | grep ' lab '
```

Measurement 1, the cat's poses:

```sh
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'
curl -fsS -X POST "$D/api/lab" -d '{"pose":1}'
# 2 minutes idle (no touch, no agent), then read
curl -fsS "$D/api/lab" | jq '.pose'
# gestures: one every 10 s for a minute, then read again
for g in nod stretch yawn wiggle bounce peek; do curl -fsS -X POST "$D/api/creature/state" -d "{\"act\":\"$g\"}" >/dev/null; sleep 10; done
curl -fsS "$D/api/lab" | jq '.pose'
```

Read `same`, `distinct_per_min`, `top` and `lru_hit`. A cell cache can only help if `lru_hit` for some size is well
above zero; the host says it will be 0.

Experiments 1 and 2 (only worth running if measurement 1 found repeats):

```sh
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'
curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"skip":1}'                 # experiment 1
curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"cache":1,"cache_n":32}'   # experiment 2 (after a reset)
# the same 2 minutes as the baseline, then
curl -fsS "$D/api/lab" | jq '.creature, .frames.sim, .frames.cells'
```

Better means: `creature.same.frames` or `creature.cached.frames` a large share of all, `saved_ms_*` positive, and
`frames.sim` p95 lower than the baseline's with the same `frames.wake_pulses`.

The tracked item in a scene (the clock's hand, the waves' outline): play the scene, `{"rec":1}`, read
`frames.tracked`; to follow one shape, set `track` to its index in `frames.tracked.shapes` (a letter a shape: s segment,
r ring, d disc, m mask, c char), e.g. `curl -fsS -X POST "$D/api/lab" -d '{"track":3}'`. Better means `done_s` near 29.8 (59.6 with the hand
lane) and `hold_pulses` 2 (1 with the lane).

The sparse cells pass (A):

```sh
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'
curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"cells":2}'   # the check first: every cell looked at, misses counted
# 2 minutes: idle cat, a gesture, the clock, a slow chord, a still note, the atlas turned, a change of picture
curl -fsS "$D/api/lab" | jq '.frames.cells_misses'        # must be 0
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'
curl -fsS -X POST "$D/api/lab" -d '{"rec":1}'             # baseline, 40 s in a calm scene (a still note)
curl -fsS "$D/api/lab" | jq '.frames.cells, .frames.looked'
curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"cells":1}'   # sparse, the same 40 s
curl -fsS "$D/api/lab" | jq '.frames.cells, .frames.looked'
```

Pass: `cells_misses` 0 everywhere; with `cells` 1 the calm scene's `frames.cells.p95` at most 4500 (us), `looked` a
small share of 2,124, and `frames.wake_pulses` no worse than the baseline.

The outline's stretches (C), in a slow major chord with `cells` 1:

```sh
for n in 1 2 3 4; do
  curl -fsS -X POST "$D/api/lab" -d "{\"rec\":1,\"cells\":1,\"runs\":$n}" >/dev/null; sleep 40
  curl -fsS "$D/api/lab" | jq -c '{runs: .knobs.runs, done_s: .frames.tracked.done_s, send95: .frames.send.p95}'
  curl -fsS "$D/api/log" | grep 'wave.frames' | tail -1
done
```

Keep the largest `runs` whose `wave.frames held` is under 5 percent of `n` (15 of 300) with `send` p95 under the gate.

## The cells stage split (2026-11-28, after the device's first sparse run)

With `rec` on, every frame's `cells` stage (the drawer's wall time from its frame's start to the end of
`fluid_draw_cells`) is split into parts that add up to it exactly, each in `GET /api/lab` under `frames.<name>` (mean,
p50, p95, p99, max, us), in the CSV, and as a `lab c` line (means, ms) every 10 s:

| name | what |
|---|---|
| `c_pre` | before `fluid_draw_cells`: the frame's setup (the overlay's cells, the change's budget, the touch task woken) |
| `c_change` | a change of picture's pass (only while one runs) |
| `c_clear` | the per-frame clears (the change's line copy, the cells' animation marks) |
| `c_shapes` | a scene: its halo clear, the dust's push, its shapes' boxes |
| `c_halo` | a scene: the halo field (each dot's distance to the drawing) |
| `c_dust` | a scene: the fine dust's frame when the drawer makes it, the caption and hold boxes, a repaint's cache clear |
| `c_diff` | a scene: which shapes came, went or changed (the cells they cover marked) |
| `c_letters` | the letters' cells, the dust experiments' count |
| `c_check` | the sparse pass's comparison of inputs (and its copy after the loop) |
| `c_loop` | the row loop itself |
| `c_after` | after the loop: letters' signatures, owed cells, spans, the animations' marks |
| `c_band` | inside all of the above: the creature's second band running on this core (it preempts the drawer) |
| `c_other` | the stage less all of these (other tasks preempting the drawer, and anything not covered) |

```sh
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'; curl -fsS -X POST "$D/api/lab" -d '{"rec":1}'
# 40 s in the state (idle cat, waves slow chord, the rhythm clock)
curl -fsS "$D/api/lab" | jq '.frames | with_entries(select(.key|startswith("c_"))) | map_values(.mean)'
curl -fsS "$D/api/lab" | jq '.frames.cells.mean'      # the sum of the means above
curl -fsS "$D/api/log" | grep ' lab c '
```

The knob `band` (0 the fluid's own balance, as ever; 30..100 a fixed share of a rigged creature's rows on the fluid
task's core; 100 none on the drawer's core) moves the creature's raster off the drawer's core, the expected biggest
part of the idle cat's `cells` (`c_band`, about the band's 7.7 ms). Identity: lab_test draws the cat at shares 30, 55,
90 and 100 against the default over four gestures: the same cells every frame.

```sh
curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"cells":1,"band":100}'   # idle cat, 40 s
curl -fsS "$D/api/lab" | jq '.frames.cells.p95, .frames.c_band.mean, .frames.sim.p95, .frames.pres_pulses'
```

Pass: `cells` p95 down by about `c_band`'s mean; the cost moves to core 1 (`sim` up by about as much): keep it only if
`pres_pulses` stays at 2 pulses (no 3-pulse frames). A share between (`band` 80, 90) trades the two.

## Round 3 (2026-11-28): producer flags, the send split, the band's balance

- `cells` 3: the producer's flags. A rigged creature's draw (creature_dots.c `cd_changed`) marks, a bit a cell, what
  it may have changed: the motes that twinkled (where they are written), the box round its box now and before, the
  sky's cells; every cell when the floor moved, with water, with weather, while a ring shows (cpk_changed) or a
  question, the dark or a change of picture is up. The drawer copies the mask at the handoff and visits only those
  cells and the unsettled ones; it still compares the key and the mask (stale marks), scans the letters' cells and
  checks the water's slopes. A scene uses the compare (as `cells` 1). Identity: cells_test, the same panel on all
  1,766 frames with `cells` 0, 1, 2 and 3. Host model, idle cat, cells looked and model us (check, loop, stage):
  cells 0 2,124 (7, 912, 1,015); cells 1 98 (275, 250, 629); cells 3 803 (179, 477, 762). The box is coarse (most of
  it does not change a frame), and what is left of the check is the water's slopes and the key and mask compares.
- The send stage split (`frames.s_*`, `lab s` line): `s_move` (the dust moved alone), `s_cache` (changed cells' shapes
  rasterised into the cache), `s_draw` (those cells drawn into the kept glass), `s_cut` (the windows composed, less the
  three above), `s_push` (handed over or sent), `s_wait` (the last transfer), `s_other` (the rest); they add up to
  `send`. Beside them: `s_band` (the creature's band on this core in the stage, inside the parts) and `s_tx` (the other
  core's sender busy for the frame's windows).
- The raster's own time on the sim's core (`frames.k_draw`, of it `k_wait` waiting for the band, and `k_band` the band's
  own on the other core), per frame.
- `band` -1: the lab's balance. Each frame it picks the share (30 to 100, steps of 5) that makes the larger of the two
  cores' predicted paths smallest: the sim's own work plus its share of the raster against the drawer's own (cells and
  send less the band) plus the rest, from averages of the measured times, and holds the share unless another wins by
  0.5 ms. The frame it predicts: `frames.band_frame_us`.

```sh
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'
curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"cells":3,"band":100}'       # idle cat, 40 s: the producer's flags
curl -fsS "$D/api/lab" | jq '.frames | {cells: .cells.mean, looked: .looked.mean, check: .c_check.mean, loop: .c_loop.mean}'
curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"cells":1,"band":-1}'        # idle cat, 40 s: the lab's balance
curl -fsS "$D/api/lab" | jq '.frames | {sim95: .sim.p95, cells95: .cells.p95, send95: .send.p95, pred: .band_frame_us, pres: .pres_pulses}'
curl -fsS "$D/api/lab" | jq '.frames | {k_draw: .k_draw.mean, k_wait: .k_wait.mean, k_band: .k_band.mean, sim: .sim.mean}'
curl -fsS "$D/api/lab" | jq '.frames | with_entries(select(.key|startswith("s_"))) | map_values(.mean)'   # waves: the send split
curl -fsS "$D/api/log" | grep -E ' lab (c|s) '
```

## Round 4 (2026-11-28): the lab's crash, the raster's parts

- The crash: the lab's task (3.5 KB of stack in PSRAM) overflowed with `rec` on as a scene came up. Its summaries sorted
  every metric's column with newlib's qsort (recursive, deep on columns of many equal values: a scene's window and
  pixel counts) and held two summaries (they grew with the metrics, about 1 KB) and a log line's buffer on its stack
  under a float printf. Now: the sorts are heapsorts (no recursion), the summaries and the line live in PSRAM, the task
  has 6 KB, and the lab guards itself: its task's stack low water under 512 bytes and every knob goes back to its
  default, its rings are freed, a log line says so, and POST /api/lab answers `lab_off` until a restart.
  `GET /api/lab` reports `stack_free` (the task's low water, bytes). A host check (lab_build.sh) compiles fps_lab.c
  with -fstack-usage and fails over 512 bytes a function (192 now).
- The raster's parts on the device (`frames.k_*`, us a frame on the fluid task's core, waits for the band included):
  `k_proj`, `k_solid`, `k_lines`, `k_feat`, `k_halo`, `k_cells`, and `k_moved`, the count of shapes whose place moved a
  quarter dot or more since the raster before. Host model, the idle cat: 3.8 of 109 shapes move that much a frame, 31.6
  in a gesture. Host shares of the raster (the diagnosis): the solid pass about half, the cells 17 percent, features
  10, lines 9, halo 7.
- The cut that this points to (next, not built): the dot records persist from frame to frame, and a dot's field,
  depth and owner depend only on the shapes over it. With the camera still, recompute the solid pass only inside the
  moved shapes' boxes (old and new, with their field's reach), the lines a dot round that, the halo two, the cells over
  those rows; the features' regions when theirs moved. Exact by construction (the same inputs, the same dots), checked
  frame by frame against the full raster and the goldens. For an idle cat that touches a few shapes' boxes a frame,
  not the cat's whole box.

```sh
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'; curl -fsS -X POST "$D/api/lab" -d '{"rec":1}'   # idle cat, 40 s; then a gesture
curl -fsS "$D/api/lab" | jq '.stack_free, (.frames | with_entries(select(.key|startswith("k_"))) | map_values(.mean))'
```

## Round 5 (2026-11-28): the stepped idle life

Knob `life_hz` (0 continuous, as ever; N: N steps a second; `skip` implied). What is stepped: while nothing but its
mood plays (cc_free: no gesture, call, moment, way between moods, walk), a rigged creature's life layers (breathing and
the rest, creature_player's signals) and its mood's own clip play their time N times a second, all of it at once
(creature_pkg.c `advance`), so between the steps the pose is the same to the bit and the raster is passed over. Not
stepped: the mood engine (every frame), and anything else: a gesture, a call, a moment, a way between moods; the time
held back is played first, the moment one starts (cpk_gesture, cpk_moment, cpk_come, a mood's change, an agent's act),
so it starts on its frame and plays as without the steps. The water floor's bob, where it comes from the idle clip, is
stepped with it.

Host, 900 frames (idle, a gesture at frame 455), idle frames whose pose repeats, us a frame (cpk_frame) and worst:

| creature | 0 | 15 | 10 | 8 |
|---|---|---|---|---|
| cat | 0%, 62 us | 50%, x0.58 | 67%, x0.44 | 75%, x0.36 |
| duck | 0%, 50 us | 50%, x0.59 | 67%, x0.46 | 75%, x0.40 |
| duckling | 0%, 45 us | 50%, x0.59 | 67%, x0.45 | 75%, x0.38 |

The worst frame does not move (a frame that rasterises costs what it did). Identity (lab_test): with `life_hz` on, every
frame equal to a raster of its pose every frame (skip off); a gesture started mid-step plays its clip at the same time as
without the steps, from the same frame.

Pacing: at 30 fps nothing changes but the CPU (a raster on one frame in 2, 3 or 4). A 60 fps cat that presents a passed
frame on one pulse and a rastered one on two would judder (16.7 / 33.5 ms frames mixed): the creature's frames would be
evenly spaced only if every frame fits one pulse. Recommended: keep the creature at 30 fps with `life_hz` 10, and use
the freed core time for the drawer and the scene items; a 60 fps creature needs the raster itself under a pulse.

```sh
for n in 0 15 10 8; do
  curl -fsS -X POST "$D/api/lab" -d "{\"reset\":1}" >/dev/null; curl -fsS -X POST "$D/api/lab" -d "{\"rec\":1,\"life_hz\":$n}" >/dev/null; sleep 40
  curl -fsS "$D/api/lab" | jq -c "{life_hz: $n, k_draw: .frames.k_draw.mean, k_band: .frames.k_band.mean, sim: .frames.sim.mean, sim95: .frames.sim.p95, same: .creature.same.frames, raster: .creature.raster.frames}"
done
```

## Round 6 (2026-11-28): the cache's cells made fast, the scenes' producer flags, the sim's split

### Knob `strokes`: the drawing's cache made with less (`s_cache`)

`main/fluid/fluid_strokes.c` (included by fluid_draw.c; the shapes' pixel code moved there whole, so fluid_draw.c
shrank from 261 to 248 KB). What `hdc_cell` cost, read in the code and counted on the host (slow major chord, a cell
made): it tried every shape's box (about 197), copied and prepared each near shape (colour, two divides, a root), and
on every pixel row worked out each near shape's span and, for any kind, a mask's (u, v): two divides a shape and a row
(about 39 shape rows, 145 pixel tests a cell). Divides are library calls on the device.

| strokes | what |
|---|---|
| 0 | as ever |
| 1 | (a) each cell row's shapes listed once a frame (the first time a cell of it is made); a shape's preparation once a frame; (b) a shape's span on a pixel row once a frame for all the cells of the row (the same floats), (u, v) only for masks; (c) a cell whose drawn shapes (their hashes in order, and the palette) are as when it was made keeps its pixels; glass_cache visits only the changed cells, in its own order |
| 2 | the check: the reference makes every cell; the fast way's pixels, its black or drawn, and glass_cache's order are compared, each difference counted (`frames.strokes_misses`, none may) |
| 3 | as 1 without the span store (b): each span made where it is used (8.6 KB of PSRAM a frame less, a few multiplies and roots more) |

- Identity: cells_test (now 3,106 frames: the idle cat, two gestures, the clock, the scope with one voice slow, a fifth, a
  slow major chord, one voice at 1 and 16 a second, a still note, a say as its subtitle and turned by the rim, the atlas's
  cards, a say's words, a question, the cat in the rain, changes of picture) gives the same panel on every frame with
  strokes 1, 2, 3 and cells 3 with strokes 1. strokes 2: 52,597 cells compared pixel for pixel, 4,061 kept cells
  checked, 0 differences; glass_cache's order checked in the device model with cells owed: 0.
- Host, slow major chord, best of 3, model ms (host x 100): `s_cache` 10.1 (0), 6.2 (1), 7.4 (3); a frame makes 40.1
  cells and keeps 7.7 of the 47.8 it made before. Per cell made (host): its shapes 0.09 us, near tests 0.10, preps and
  spans 0.12, the raster 1.3: the host's cost is the pixels; the device's has the divides cut here on top, so its ratio
  should be better than the host's 0.61. The target (under 3 ms on the device) is not shown by the host.
- Cost: internal RAM 0; PSRAM 78 KB while on (spans 32 KB, row lists 9 KB, their places 18 KB, preps 5 KB, per cell
  hash and value 10.6 KB, the rest small); stack (host estimate) the fast chain 624 bytes against the reference's 896;
  touched a frame in a slow chord about 13 KB (spans 8.6 KB, about 8 row lists, the preps of the shapes used); strokes 3
  about 4 KB.

### `cells` 3 for scenes, and 4: the producers' check (`c_loop`, `c_check`)

The producers now flag what they change, gathered until the drawer takes them (it clears what it takes), and a scene
uses them as the creature does; no compare of the inputs:

- the drawer's own (`fluid_draw_t.flag`): a shape's stale cells (old and new boxes), an overlay's, the halo's and the
  caption box's changes, a letter's cells;
- a scene's dots: the handoff's copy (`fluid_rows_copy`) ORs the cells whose dots changed (read by their four
  neighbours too); a rigged creature's draw as before (`cpk_changed`), now ORed, never overwritten;
- the fine dust: its build compares its new signatures with the ones out (`fluid_fine_t.schg`, on the sim's core when
  worked out ahead);
- the water: the snapshot keeps each row's largest |h| (`fluid_frame_t.hmax`); a row whose bound cannot make a slope past
  the calm one skips the slope test (exact, so cells 1 and 2 use it too);
- the glass's mask is the sim's own, fixed; whole-screen events stay "every cell".

`cells` 4 runs both and counts each settled cell the compare finds changed that no producer flagged
(`frames.cells_misses`, none may). Found on the way: a creature's last weather drops were left on screen in cells 3 (the
draw after the weather stops changed cells it did not flag); the draw after one that flagged every cell now flags every
cell too.

- Identity: cells_test with cells 0 to 4: the same panel on all 3,106 frames, cells 4 misses 0.
- Host, scope slow major chord: cells looked 71 a frame (as cells 1); `c_loop` 1.04 (0) to 0.14 (3); `c_check` 0.11
  (1) to 0.02 (3). If the device scales as the host, `c_loop` 6.3 goes to about 0.9 ms with `c_check` near 0.
- Cost: internal RAM 0; PSRAM 512 bytes (the drawer's flags), 1 KB (the dust's masks), 512 bytes (the gathered
  flags), 72 bytes (the rows' bounds); per frame the rows' bound on the sim's core (2,124 absolute values), always on.

### Together, and the outline's stretches

Host model (clock 100 times the host's, budgets on), slow major chord, 300 frames:

| knobs | cells | send | drawer | wave held |
|---|---|---|---|---|
| cells 0, strokes 0 | 1.52 | 8.20 | 9.72 | 64 (21%) |
| cells 3, strokes 1 | 0.68 | 6.84 | 7.52 | 10 (3.3%) |

`runs` with cells 3, strokes 1: held 3.3% (1), 5.7% (2), 8.7% (3), 12% (4). The model's largest under 5 percent is 1;
the model does not reproduce the device's raster cost (round 2), so the device decides.

### The sim's split for a scene (`w_`)

With `rec` on, a scene's frame splits `sim` into `w_trace` (the tone's state and its trace), `w_simp` (the outline's
simplification), `w_items` (the scope's other items), `w_fill` (the scene's fill and rings), `w_dust` (the dust's calm
set) and `w_rest` (the water, the colours, everything else); a `lab w` log line every 10 s. Host shares, slow major
chord: trace 28%, simplification 19%, items 8%, fill 12%, dust under 1%, rest 33%. The host's p95 is about 1.1 times its
mean, so the device's p95 (20.6 against 13.3) comes from what the host does not have (PSRAM and cache contention, the
tone player above the sim). At the host's shares the trace and the simplification are about 6 ms of the device's 13.3:
no knob here bounds a hit frame under 14 ms; the device's `w_*` p95 says which part spikes, and the outline simplified
only where it moved (diagnosis F3) is the first candidate.

### Operator's procedure

```sh
D=http://molty.local
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'
# the checks first, 2 minutes each over the scope (slow chord, a fifth, a note, the rim), the clock, the atlas, a say, the cat:
curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"strokes":2}'
curl -fsS "$D/api/lab" | jq '.frames | {strokes_misses, strokes_made, strokes_kept}'   # misses must stay 0
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'
curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"cells":4}'
curl -fsS "$D/api/lab" | jq '.frames.cells_misses'                                     # must stay 0
# then a slow major chord, 40 s each:
for k in '{"rec":1}' '{"rec":1,"strokes":1}' '{"rec":1,"strokes":3}' '{"rec":1,"cells":3}' '{"rec":1,"cells":3,"strokes":1}'; do
  curl -fsS -X POST "$D/api/lab" -d '{"reset":1}' >/dev/null; curl -fsS -X POST "$D/api/lab" -d "$k" >/dev/null; sleep 40
  curl -fsS "$D/api/lab" | jq -c "{k: $k, s_cache: .frames.s_cache.mean, made: .frames.s_cells.mean, kept: .frames.s_kept.mean, c_loop: .frames.c_loop.mean, c_check: .frames.c_check.mean, cells: .frames.cells.p95, send: .frames.send.p95, pres: .frames.pres_pulses}"
  curl -fsS "$D/api/log" | grep 'wave.frames' | tail -1
done
# the sim's split, and the stretches:
curl -fsS "$D/api/lab" | jq '.frames | with_entries(select(.key|startswith("w_"))) | map_values({mean, p95, max})'
for n in 1 2 3 4; do
  curl -fsS -X POST "$D/api/lab" -d "{\"rec\":1,\"cells\":3,\"strokes\":1,\"runs\":$n}" >/dev/null; sleep 40
  curl -fsS "$D/api/log" | grep 'wave.frames' | tail -1
done
```

Pass: both checks 0; `strokes` 1 `s_cache` under 3000 us in the slow chord (3 if it beats 1); cells 3 `c_loop` about
1300 us with `c_check` near 0; `pres_pulses` no worse; keep the largest `runs` whose `wave.frames held` is under 15 of
300.

## Round 7 (2026-11-28): the defaults, the cache's parts, the sim's waits

Device, slow major chord (step 71): cells 3 + strokes 1 took `c_loop` 6.2 to 1.35 ms, the outline 12.5 to 25.3 positions
a second, held frames 34 to 11 percent; `s_cache` only 7.75 to 6.5; sim p95 22.5 with `w_trace` p95 10 against a 3 to 5
mean.

### The defaults: cells 3, strokes 1

- `cells` 3 and `strokes` 1 are now the knobs' defaults (`{"reset":1}` gives them); `{"cells":0,"strokes":0}` restores
  the old paths, which stay the reference in every identity run.
- The sweep (the self-heal): with cells 3 or 4, one cell row a frame in turn is looked at whole, so every cell is looked
  at about once every 36 frames (1.2 s). A cell there that changed with no producer flag is drawn, counted in
  `frames.cells_misses`, and logged once (`cells: N changed cells no producer flagged`). Cost: one row's look a frame,
  about a 36th of the full pass (device: about 0.17 ms of the 6.2). Tried on the host: a frame's producer flags dropped
  on purpose left the panel off for one frame, then the same as the reference.
- The identity run now has 4,216 frames: everything before, plus the atlas's where face, the install question, the
  screen dark and awake, the duck onto the water floor and back to the ground, a change of creature (cat to duck to cat).
  The same panel on every frame with cells 0 to 4, strokes 1 to 4, and cells 3 with strokes 1 and 4. Found on the way: a
  cell made by the reference before the frame's boxes (a change of picture's first pass) is no base for strokes 4; it
  is remade whole next time.
- Every web-module host test (the waves test, the scenes, the flows) now runs on the new defaults: all pass.

### The cache's parts (`s_*`) and strokes 4

- New sub-timers inside `s_cache` (cycles, rec on): `s_index` (the row lists), `s_near` (near tests, hashes, the kept
  check), `s_span` (preps and spans), `s_px` (the pixels), and `s_mark` (strokes 4's marking, in the cells stage's
  `c_diff`); `s_pixels` the pixels made a frame; `lab k` log line. Host, slow chord: pixels 72 percent of `s_cache`,
  spans 8, near 6, index 3.
- The pixels now go a shape at a time over the cell's rows (each pixel still takes the shapes in order: the same pixels),
  which cut the per shape and row setup: host `s_cache` 4.94 to 3.89 (model ms) in `strokes` 1.
- The layer split asked for cannot be exact: a pixel's colour is its shapes blended in their order, and the hand and the
  moved stretch sit in the middle of the list (in remade cells the unchanged prefix is 1.1 of 5 shapes). The exact form
  is `strokes` 4: every shape that came or went marks the pixels its spans reach (`stale_shape`); a remade cell remakes
  only those pixels, from all its shapes in order, the rest as they were. Host: pixels made 3,329 to 1,422 a frame,
  `s_cache` 3.89 to 3.73, marking 0.5 in `c_diff`: no win on the host, where a pixel is cheap; the device decides. Cost:
  28 KB more PSRAM (a bit a glass pixel).

### The sim's waits (`w_now`, `w_water`, knob `fill`)

- `w_trace` was the tone player's state read (`wave_now`) and the trace together. Host: the trace is steady (its p95 1.1
  times its mean), so the device's spikes are not the trace's sums. `wave_now` takes the tone player's lock, which the
  speaker holds while it makes each 16 ms block (`rhythm_fill`, 5 voices at 16 kHz, a few ms): a frame that asks during
  a block waits for its end. Now `w_now` is that read and `w_trace` the trace alone; `w_water` the water's background,
  steps, colour and view; `w_rest` what is left (ticks, rings, wheels).
- Knob `fill` (0 as ever; 32 to 128): the speaker's block made in parts of that many samples, the lock let go between
  them, so a reader waits a part at most. The sound changes only in when a voice gone silent (envelope under 1e-6) stops
  being worked: per part instead of per block. Not a pixel change on the host (it has no speaker task).

### What the scope reaches

Device now (cells 3, strokes 1): drawer 5.5 + 10.6 = 16.1 ms, sim 16.5 (p95 22.5). With the shape-at-a-time pixels (host
-21 percent on `s_cache`) the drawer is about 14.7 if the device follows the host. A frame on every pulse (16.76 ms) needs
each core under about 14 ms at p95 with the handoff: neither core is there. Steady 30 is: 902 of 965 frames on two
pulses, the rest from the sim's p95. The every-pulse path stays the hand lane (round 2's B): the hand alone on the odd
pulse.

```sh
D=http://molty.local
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'                                  # the defaults: cells 3, strokes 1
curl -fsS -X POST "$D/api/lab" -d '{"rec":1}'                                    # slow major chord, 40 s
curl -fsS "$D/api/lab" | jq '.frames | {cells: .cells.mean, s_cache: .s_cache.mean, idx: .s_index.mean, near: .s_near.mean, span: .s_span.mean, px: .s_px.mean, pixels: .s_pixels.mean, made: .s_cells.mean, kept: .s_kept.mean, misses: .cells_misses, sim95: .sim.p95, pres: .pres_pulses}'
curl -fsS "$D/api/lab" | jq '.frames | with_entries(select(.key|startswith("w_"))) | map_values({mean, p95})'
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'; curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"strokes":4}'      # 40 s
curl -fsS "$D/api/lab" | jq '.frames | {s_cache: .s_cache.mean, px: .s_px.mean, pixels: .s_pixels.mean, diff: .c_diff.mean, mark: .s_mark.mean}'
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'; curl -fsS -X POST "$D/api/lab" -d '{"rec":1,"strokes":2}'      # the check, 2 min across scenes
curl -fsS "$D/api/lab" | jq '.frames.strokes_misses'                              # 0
for f in 128 64 32; do
  curl -fsS -X POST "$D/api/lab" -d '{"reset":1}' >/dev/null; curl -fsS -X POST "$D/api/lab" -d "{\"rec\":1,\"fill\":$f}" >/dev/null; sleep 40
  curl -fsS "$D/api/lab" | jq -c "{fill: $f, sim95: .frames.sim.p95, now95: .frames.w_now.p95, trace95: .frames.w_trace.p95, pres: .frames.pres_pulses}"
done
curl -fsS "$D/api/log" | grep -E ' lab (w|k) |cells: '
```

Pass: `cells_misses` stays 0 (and no `cells:` log line); `s_cache` below 6.5; with `fill` the `w_now` p95 near its mean
and `sim` p95 under 16 ms; listen for clicks at each `fill`.

## Round 8 (2026-11-28): strokes 4 by default, the cell's fixed cost, the still water, the sim's wall

Device (step 72): the defaults held (outline 19.5 positions a second against 12.9, held 49 against 93, 0 misses). Pixels
halved by strokes 4 barely moved `s_px` (3.98 to 3.60 ms): the cost is per cell remade (27 a frame, 0.24 ms each with
its spans and near tests), not per pixel. `fill` made no difference (`w_now` 0.5 ms, p95 0.9): removed.

### The knobs and their defaults (every one back to these at boot and on `{"reset":1}`)

| knob | default | values |
|---|---|---|
| `rec` | 0 | 1 records frames |
| `track` | -1 | the tracked shape |
| `pose`, `skip`, `cache`, `cache_n` | 0, 0, 0, 16 | the creature's pose experiments |
| `cells` | 3 | 0 full pass (reference), 1 compare, 2 its check, 3 producer flags with a swept row, 4 their check |
| `runs` | 0 | the outline's stretches a frame (0 and 1: one) |
| `band` | 0 | the creature's rows on the sim's core |
| `life_hz` | 0 | the creature's idle life stepped |
| `strokes` | 4 | 0 reference, 1 fast, 2 its check, 3 fast without the span store, 4 fast, only the changed shapes' pixels |
| `calm` | 1 | 0 off; 1 while a wave scope holds its dust, its water's last hum set to rest and its steps skipped while at rest |
| `group` | 0 | 1 the cache's changed cells of a row made together |
| `aprio` | 0 | the speaker task's priority while it plays (0 its own, 4; 1 below the sim) |

### The cell's fixed cost (`s_cache`)

- What a remade cell does besides its pixels: its row's list (once a row), the near tests over the row's shapes (a
  divide for each stroke), the preps and spans of its shapes, the cell's 13 pixel rows of the glass's cache (13 lines of
  PSRAM 932 bytes apart, read and written back), each shape's record (72 bytes), its prep and its spans (about 4 lines a
  shape). The compute is about 10 k cycles a cell; the device's 0.24 ms is about 58 k: the rest is waiting on PSRAM lines
  (about 60 a cell) with the other core streaming. The code that makes a cell (5.8 KB) is too big for internal RAM.
- `group` 1: a changed cell's changed neighbours in its row made with it, left to right: their shapes, spans and the
  cache lines they share (two cells' rows a line) still in the data cache. The same pixels (identity run), the cells made
  a few places sooner than their turn. The host cannot show it (no PSRAM): the device decides. A cell should cost what
  its compute does, about 0.05 ms; `s_px / s_cells` is the measure.
- `strokes` 4 is the default from the device's numbers (presents [17, 868, 16, 60] against [1, 734, 3, 141], held 33
  against 49): its marking (0.7 ms in `c_diff`) buys fewer frames past two pulses. The identity run agrees (4,216
  frames, cells 0 to 4, strokes 1 to 4, group on and off).

### The sim

- `w_water` was the scope's still water: under a scope (its dust held) the steps run the wave equation alone, on a hum
  that never dies (|h| at most 10 of 1,024 in a slow chord: a dot's shift of 0.06 of a sub-dot, rounded away
  everywhere). `calm` 1 (the default) sets that hum to rest once it is under 16 and skips the steps while every h is 0
  (exactly what a step of a field at rest makes); a ripple brings them back at once. Over the identity run's scope frames
  not a pixel differs; after the scope the water starts from rest instead of the hum, which tips a dot's rounding in some
  frames of the next screens (343 of 4,216 frames differ there). Host: the sim's mean 1.86 to 1.50 (model), the device's
  `w_water` 3.2 should go to about 0.2.
- `w_fill` (3.0 ms): scene_fill, every frame: every item painted into shapes again (the outline's 150 strokes, the hits,
  the hand, the texts), their dots from a canvas kept by the fixed items' key, the target and colours copied (3 x N).
  `w_items` (2.4 ms): scene_wave, every frame: the hand, the ring, the texts, the hits' dots and shapes, the outline's
  points. Both make all of it again when only the hand moved: an item's shapes kept by its own key would cut them, a
  change inside scene_player.c (not built this round).
- `w_trace` p95 9.6 against a mean of 4: on the host the trace's sums are steady (p95 1.1 times the mean), so its device
  spikes are the core's other tasks inside the trace's wall time. The speaker's task (link_audio) is pinned to the sim's
  core at priority 4, above the sim (2): each 16 ms block it makes (a few ms) lands inside whichever part of the sim runs
  then, and every part's p95 shows it (fill 5.7, water 5.7, items 4.7). New: `w_audio`, the speaker's making a frame on
  that core, and `aprio` to run it below the sim while it plays (it then fills the sim's gaps; listen for gaps in the
  sound). The sim's mean under 11 and p95 under 16 need `calm` and the speaker off the sim's wall, or the scene's items
  kept.

### What remains

Host model, slow chord (held of 300): the old paths 35 to 42, round 7's defaults 13 to 29, these 16 to 27. With the
drawer near 14 ms and the sim under 16 at p95 the scope would sit at two pulses; a frame on every pulse still needs each
core under about 14 ms at p95, which the drawer (cells 5.7 + send 10) is not: the hand lane stays the way to 60 for the
hand.

```sh
D=http://molty.local
curl -fsS -X POST "$D/api/lab" -d '{"reset":1}'; curl -fsS -X POST "$D/api/lab" -d '{"rec":1}'   # the defaults, slow chord, 40 s
curl -fsS "$D/api/lab" | jq '.frames | {sim: .sim.mean, sim95: .sim.p95, water: .w_water.mean, audio: .w_audio.mean, s_cache: .s_cache.mean, px: .s_px.mean, made: .s_cells.mean, pres: .pres_pulses, misses: .cells_misses}'
for k in '{"rec":1,"group":1}' '{"rec":1,"aprio":1}' '{"rec":1,"calm":0}' '{"rec":1,"strokes":1}'; do
  curl -fsS -X POST "$D/api/lab" -d '{"reset":1}' >/dev/null; curl -fsS -X POST "$D/api/lab" -d "$k" >/dev/null; sleep 40
  curl -fsS "$D/api/lab" | jq -c "{k: $k, sim: .frames.sim.mean, sim95: .frames.sim.p95, trace95: .frames.w_trace.p95, audio: .frames.w_audio.mean, s_cache: .frames.s_cache.mean, px_per_cell: (.frames.s_px.mean / (.frames.s_cells.mean + 0.01)), pres: .frames.pres_pulses}"
  curl -fsS "$D/api/log" | grep 'wave.frames' | tail -1
done
curl -fsS "$D/api/log" | grep -E ' lab (w|k) |cells: '
```

Pass: `w_water` near 0.2 with `calm` 1; with `group` 1 `s_px / s_cells` below the default's; with `aprio` 1 the sim's p95
down by about `w_audio` and no gap in the tone; `cells_misses` 0.
