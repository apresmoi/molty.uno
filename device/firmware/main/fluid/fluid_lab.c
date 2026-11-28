/* SPDX-License-Identifier: MIT, see mole_fluid.h
 *
 * fluid_lab.c: a part of mole_fluid.c, included there whole (its statics are that file's; the build lists only
 * mole_fluid.c): the frame rate lab's glue on the drawer's side (FPS-LAB.md): a frame's record as drawn, and the cells
 * the sim's producers changed, gathered for the sparse pass's cells 3. Split out for size alone, as scene_wheel.c is. */

/* the drawer's frame to the lab (t0 its start, tc fluid_draw_cells', t1 its end, t2 the send's end; nc the cells drawn,
 * b1 the band's cycles at the send's start), then its counters cleared */
static void lab_drawn(int64_t t0, int64_t tc, int64_t t1, int64_t t2, int nc, uint32_t b1) {
    const fluid_draw_t *d = s_draw;
    fps_lab_drawn(&(fl_drawn_t){ (uint32_t)(t1 - t0), (uint32_t)(t2 - t1), s_last_wait_us, (uint32_t)s_send_n, (uint32_t)s_send_px, (uint32_t)nc,
                                 d ? (uint32_t)d->nowed : 0, d ? d->nlook : 0u, fluid_draw_misses(d), (uint32_t)(tc - t0), d ? d->ct : NULL,
                                 d ? (uint32_t)d->move_us : 0, d ? (uint32_t)d->cache_us : 0, d ? (uint32_t)d->draw_us : 0,
                                 d ? (uint32_t)d->m.cmp_us : 0, d ? (uint32_t)d->m.push_us : 0, b1 ? fluid_band_us(fluid_band_cyc() - b1) : 0,
                                 s_tx_frame ? s_tx_last.busy_us : 0, atomic_load(&s_pres_te), atomic_load(&s_pres_t) != 0, s_full_flush });
    if (s_draw) memset(s_draw->ct, 0, sizeof(s_draw->ct));
    static uint32_t seen;                               /* (the sparse pass's sweep or checks: a change no producer flagged) */
    const uint32_t m = fluid_draw_misses(d);
    if (m > seen) mole_diag_event(false, "cells: %lu changed cells no producer flagged (all along), drawn by the sweep", (unsigned long)m);
    seen = m;
}

/* the lab's cells 3 (fps_lab FL_CELLS 3, 4): the cells the sim's producers changed since the drawer last took them, gathered
 * here (PSRAM, 64 rows; the drawer clears what it takes: fluid_rows.c); NULL while the knob is under 3 */
static uint64_t *lab_changed(void) {
    static uint64_t *chg;
    if (fps_lab(FL_CELLS) < 3) return NULL;
    if (!chg) chg = heap_caps_calloc(64, sizeof(uint64_t), MALLOC_CAP_SPIRAM);
    return chg;
}
/* .. a rigged creature's draw's cells (c; NULL: not known) into chg, and what the drawer is to take: chg, or NULL (every
 * cell) when a creature's are not known */
static uint64_t *lab_gather(uint64_t *chg, const uint64_t *c, bool crisp, int H) {
    for (int j = 0; chg && c && j < H && j < 64; j++) chg[j] |= c[j];
    return chg && (c || !crisp) ? chg : NULL;
}
