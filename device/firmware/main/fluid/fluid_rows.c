/* SPDX-License-Identifier: MIT
 *
 * fluid_rows.c: a part of fluid_draw.c, included there whole (its statics are that file's; the build lists only
 * fluid_draw.c): the sparse cells pass (fluid_draw_t.sparse, the frame rate lab's knob `cells`, FPS-LAB.md). Split out
 * for size alone, as scene_wheel.c is.
 *
 * The cells pass looks at every cell every frame, and most of them, calm, only find they are as they were. A cell is
 * passed over when its last look left it settled and nothing it reads has changed since: the look would find the same
 * again, to the bit. Settled: it took a calm cell's first way out (fluid_draw_cells: nothing written but dirty 0), or
 * lies outside the glass and stayed empty. What a settled cell reads, compared with what it was at its last look: the
 * mask, its key (the shapes, overlays and changes that mark cells stale write it), its dots and (a scene's drawing) its
 * four neighbours', its dust's signature (a scene), its colour (crisp dots); none of the letters or the halo on it; and
 * the water calm under it: its slope short of what would move a dot (WATER_CALM of the half sub-dot hd_still and
 * crisp_flat allow). A row at a time: a row the same as it was is one compare of each of its inputs; a row that is not
 * finds its changed cells. Anything global (a change of picture, a full repaint, the dust's experiments, haze riding
 * the water) and every cell is looked at. sparse 2 (a check): every cell looked at all the same, those it would have
 * passed over and the look found not settled counted (rows->misses: none may). sparse 3: the producers' flags instead of
 * the compare (rows_begin); 4: their check.
 */

#define WATER_CALM 0.35f          /* a cell's water calm: each slope at most this much of a sub-dot (hd_still: under 0.5) */

struct fluid_rows {
    int n;                        /* cells, as made                                                                   */
    uint32_t mode;                /* the last look's (rows_mode): another and every cell is looked at                  */
    uint32_t misses;              /* sparse 2: cells it would have passed over that the look did not find settled;
                                   * sparse 4: settled cells the compare found changed and no producer flagged          */
    uint64_t settled[64];         /* per row, a bit a cell: the last look left it settled                             */
    uint64_t vis[64], would[64];  /* per row: the cells looked at this frame; (sparse 2) those it would have          */
    uint64_t flag[64];            /* per row (sparse 3, 4): the drawer's own producers' changes since the last look   */
    uint8_t sweep;                /* sparse 3, 4: the row looked at whole this frame (rows_begin), one a frame in turn  */
    uint8_t *mask, *dots; uint16_t *key; uint32_t *sig; fluid_rgba16_t *col;   /* the inputs as last looked at      */
};

static uint32_t rows_mode(const fluid_draw_t *d, const fluid_draw_opts_t *o, bool hd, bool crisp) {
    if (!((hd && o->fine && !o->haze_live) || (crisp && d->crisp0)) || d->force || o->dust > 0.f || d->sd_kind || d->m.on || d->morphed) return 0;
    return 1u | (uint32_t)hd << 1 | (uint32_t)crisp << 2 | (uint32_t)d->sparse << 3;   /* (another kind: snapshots anew) */
}
/* the cells of a row where a and b differ (n bytes a cell): 0 at once when the row is the same */
static uint64_t rows_diff(const void *a, const void *b, int W, size_t n) {
    if (!memcmp(a, b, n * (size_t)W)) return 0;
    uint64_t m = 0;
    for (int i = 0; i < W; i++) if (memcmp((const uint8_t *)a + n * i, (const uint8_t *)b + n * i, n)) m |= 1ull << i;
    return m;
}
static uint64_t rows_dots(const struct fluid_rows *r, const fluid_draw_opts_t *o, int j, int W) { return rows_diff(r->dots + j * W, o->dots + j * W, W, 1); }
static uint64_t rows_set(const uint8_t *p, int W) {   /* the cells of a row that are not 0 */
    static const uint8_t zero[64];
    if (!memcmp(p, zero, (size_t)W)) return 0;
    uint64_t m = 0;
    for (int i = 0; i < W; i++) if (p[i]) m |= 1ull << i;
    return m;
}
/* row j's cells whose water is not calm (the edges never read it); none at once where the rows' largest |h| (the sim's
 * snapshot, fluid_frame_t.hmax) cannot make a slope that passes (|a - b| <= |a| + |b|) */
static uint64_t rows_water(const fluid_frame_t *s, int j, int tx, int ty) {
    const int W = s->W;
    if (j <= 0 || j >= s->H - 1) return 0;
    if (s->hmax && 2 * s->hmax[j] <= tx && s->hmax[j - 1] + s->hmax[j + 1] <= ty) return 0;
    const int16_t *h = s->h + j * W;
    uint64_t m = 0;
    for (int i = 1; i < W - 1; i++) {
        const int dx = h[i + 1] - h[i - 1], dy = h[i + W] - h[i - W];
        if (dx > tx || dx < -tx || dy > ty || dy < -ty) m |= 1ull << i;
    }
    return m;
}

/* this frame's cells to look at, a mask a row (NULL: every cell). sparse 3 (the producers' flags): no compare, what the
 * producers say changed since the last look: the drawer's own (fluid_draw_t.flag: a stale mark, an overlay's, the halo
 * and the caption's box, a letter's cell), a rigged creature's draw or a scene's dots (o->changed: a scene's dots read
 * by their four neighbours too), the fine dust (its sig, fluid_fine_t.schg), the water where it is not calm; the
 * glass's mask is the sim's own, fixed. Each taken is cleared. And a row a frame in turn is looked at whole (the sweep:
 * every cell about once a second at 36 rows), a cell there that changed with no flag counted in misses and drawn: a
 * producer missed heals within the sweep's turn. sparse 4 (their check): the compare as 1 and the flags as
 * 3, both looked at, and each settled cell the compare finds changed and no producer flagged counted (misses: none may) */
static const uint64_t *rows_begin(fluid_draw_t *d, const fluid_frame_t *s, const fluid_draw_opts_t *o, bool hd, bool crisp) {
    const int W = s->W, H = s->H, N = W * H;
    struct fluid_rows *r = d->rows;
    d->nlook = (uint16_t)N;
    if (r && (!d->sparse || r->n != N)) { d->flag = NULL; FLUID_FREE(r); d->rows = r = NULL; }
    if (!d->sparse || H > 64 || W > 64) return NULL;
    if (!r) {
        r = FLUID_CALLOC(sizeof(*r) + (size_t)N * (2 * sizeof(uint8_t) + sizeof(uint16_t) + sizeof(uint32_t) + sizeof(fluid_rgba16_t)));
        if (!r) { d->sparse = 0; return NULL; }   /* (no memory: the full pass, as without the knob) */
        r->n = N;
        r->sig = (uint32_t *)(r + 1); r->col = (fluid_rgba16_t *)(r->sig + N); r->key = (uint16_t *)(r->col + N);
        r->mask = (uint8_t *)(r->key + N); r->dots = r->mask + N;
        d->rows = r;
    }
    const uint64_t all = W == 64 ? ~0ull : (1ull << W) - 1;
    const uint32_t mode = rows_mode(d, o, hd, crisp);
    const bool on = mode && mode == r->mode, prod = d->sparse >= 3 && (crisp || hd), cmp = !prod || d->sparse == 4;
    uint64_t *pc = prod ? o->changed : NULL, *pf = prod && hd ? o->fine->schg : NULL;
    d->flag = prod ? r->flag : NULL;                    /* (from here on the producers flag for the next look) */
    r->mode = mode;
    if (!on) {
        for (int j = 0; j < H; j++) r->vis[j] = r->would[j] = all;
        memset(r->flag, 0, sizeof(r->flag));
        if (pc) memset(pc, 0, sizeof(uint64_t) * (size_t)H);
        if (pf) memset(pf, 0, sizeof(uint64_t) * (size_t)H);
        return r->vis;
    }
    const float rk = DOT_REFR * (1.f / FQ_H);
    const int tx = (int)(WATER_CALM / (2.f * rk)), ty = (int)(WATER_CALM / (rk * 4.f * H / W));
    uint64_t up = 0, at = cmp ? rows_dots(r, o, 0, W) : 0;   /* the dots' changes (the compare): the row before, this one */
    for (int j = 0; j < H; j++) {
        const int a = j * W;
        const uint64_t down = j < H - 1 && cmp ? rows_dots(r, o, j + 1, W) : 0, water = rows_water(s, j, tx, ty);
        uint64_t ch = 0, pr = 0;
        if (cmp) {
            ch = rows_diff(r->mask + a, s->mask + a, W, 1) | rows_diff(r->key + a, d->key + a, W, sizeof(uint16_t)) | rows_set(d->skip + a, W) | water;
            if (hd) ch |= rows_set(d->hch + a, W) | rows_diff(r->sig + a, o->fine->sig + a, W, sizeof(uint32_t)) | at | at << 1 | at >> 1 | up | down;
            else ch |= at | rows_diff(r->col + a, s->col + a, W, sizeof(fluid_rgba16_t));
        }
        if (prod) {
            const uint64_t c = pc ? pc[j] : all, cu = !pc ? all : j > 0 ? pc[j - 1] : 0, cd = !pc ? all : j < H - 1 ? pc[j + 1] : 0;
            pr = r->flag[j] | water | (hd ? c | c << 1 | c >> 1 | cu | cd | (pf ? pf[j] : all) : c);
        }
        if (d->sparse == 4) r->misses += (uint32_t)__builtin_popcountll(ch & ~pr & r->settled[j] & all);
        r->vis[j] = (~r->settled[j] | ch | pr) & all;
        d->nlook -= (uint16_t)(W - __builtin_popcountll(r->vis[j]));
        up = at; at = down;
    }
    memset(r->flag, 0, sizeof(r->flag));
    if (pc) memset(pc, 0, sizeof(uint64_t) * (size_t)H);
    if (pf) memset(pf, 0, sizeof(uint64_t) * (size_t)H);
    if (d->sparse == 2) { memcpy(r->would, r->vis, sizeof(r->vis)); for (int j = 0; j < H; j++) r->vis[j] = all; }
    if (prod) {                                         /* (the sweep: a row a frame looked at whole, each change no producer
                                                         * flagged counted, and drawn) */
        r->sweep = (uint8_t)((r->sweep + 1) % H);
        r->would[r->sweep] = r->vis[r->sweep];
        d->nlook += (uint16_t)(W - __builtin_popcountll(r->vis[r->sweep]));   /* (the row all looked at) */
        r->vis[r->sweep] = all;
    }
    return r->vis;
}
/* a row passed over: as the look would leave it */
static void rows_pass(fluid_draw_t *d, int j) {
    memset(d->dirty + j * d->W, 0, (size_t)d->W);
    d->span[2 * j] = d->span[2 * j + 1] = 0;
}
/* a row looked at: the cells it left settled */
static void rows_looked(fluid_draw_t *d, int j, uint64_t pure) {
    struct fluid_rows *r = d->rows;
    if (!r) return;
    if ((d->sparse == 2 || (d->sparse >= 3 && j == r->sweep)) && r->mode) r->misses += (uint32_t)__builtin_popcountll(~r->would[j] & ~pure & r->vis[j]);
    r->settled[j] = pure;
}
/* the rows looked at, their inputs as they are now */
static void rows_end(fluid_draw_t *d, const fluid_frame_t *s, const fluid_draw_opts_t *o, bool hd, bool crisp) {
    struct fluid_rows *r = d->rows;
    if (!r) return;
    const int W = s->W;
    for (int j = 0; j < s->H; j++) {
        if (r->mode && !r->vis[j]) continue;            /* (passed over: as they were) */
        const int a = j * W;
        if (d->sparse == 3 && (crisp || hd)) continue;   /* (cells 3: no snapshot, the producers flag) */
        memcpy(r->mask + a, s->mask + a, (size_t)W); memcpy(r->key + a, d->key + a, sizeof(uint16_t) * (size_t)W);
        memcpy(r->dots + a, o->dots ? o->dots + a : r->dots + a, (size_t)W);
        if (hd && o->fine) memcpy(r->sig + a, o->fine->sig + a, sizeof(uint32_t) * (size_t)W);
        if (crisp) memcpy(r->col + a, s->col + a, sizeof(fluid_rgba16_t) * (size_t)W);
    }
}
uint32_t fluid_draw_misses(const fluid_draw_t *d) { return d && d->rows ? d->rows->misses : 0; }
/* a scene's dots handed to the drawer (mole_fluid.c): copied, and (chg) the cells whose dots changed gathered for its
 * cells 3 (fluid_draw_opts_t.changed) */
void fluid_rows_copy(uint8_t *dst, const uint8_t *src, int W, int H, uint64_t *chg) {
    for (int j = 0; chg && j < H && j < 64; j++) chg[j] |= W <= 64 ? rows_diff(dst + j * W, src + j * W, W, 1) : ~0ull;
    memcpy(dst, src, (size_t)W * H);
}

/* ── the lab's split of the cells pass (fluid_draw_t.ctime, .ct) ─────────────────────────────────────────────────
 * CT(part): the time since the last mark into that part, less what the creature's second band ran on this core in it
 * (creature_dots.c cd_band_cyc: at a higher priority than the drawer, it preempts it), which goes to FLUID_CT_BAND. */
#ifdef ESP_PLATFORM
#include "esp_private/esp_clk.h"
extern volatile uint32_t cd_band_cyc;
static inline uint32_t ct_band(void) { return cd_band_cyc; }
static inline uint32_t ct_band_us(uint32_t cyc) { return cyc / (uint32_t)(esp_clk_cpu_freq() / 1000000); }
#else
static inline uint32_t ct_band(void) { return 0; }
static inline uint32_t ct_band_us(uint32_t cyc) { return cyc; }
#endif
#define CT_BEGIN() int64_t ct_t = d->ctime ? now_us() : 0; uint32_t ct_b = d->ctime ? ct_band() : 0
#define CT(part) do { if (ct_t) { const int64_t t_ = now_us(); const uint32_t b_ = ct_band(), bu_ = ct_band_us(b_ - ct_b); \
                                  const uint32_t w_ = (uint32_t)(t_ - ct_t); d->ct[FLUID_CT_BAND] += bu_ < w_ ? bu_ : w_; \
                                  d->ct[FLUID_CT_##part] += bu_ < w_ ? w_ - bu_ : 0; ct_t = t_; ct_b = b_; } } while (0)
uint32_t fluid_band_cyc(void) { return ct_band(); }
uint32_t fluid_band_us(uint32_t cyc) { return ct_band_us(cyc); }
