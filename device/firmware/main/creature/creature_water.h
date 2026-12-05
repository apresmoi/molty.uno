/*
 * SPDX-License-Identifier: MIT
 *
 * creature_water.h: the water floor (docs/MOLTY-FOLDER.md, "Another floor"), a part of creature_dots.c's world pass, included
 * there (its static helpers and its struct are that file's). In place of the ground's dotted floor: rows of short ripple
 * strokes in the lattice's own dots that thin toward the horizon and drift, each cell row moved on every WATER_EVERY
 * frames (rows staggered: a few rows a frame for the panel to resend, as the dust's twinkle). The creature hides the water
 * behind it as it hides the floor (the cells pass keeps the floor's dots off its halo); under the water line its dots are
 * dimmed and cooled and a few faint ripples cross its body; a ring of ripple dots hugs it at the water line, its far half
 * hidden behind it.
 */
#pragma once

#define WATER_EVERY 6                       /* frames: each cell row of the water moves on this often            */
#define WATER_SEG   5.f                     /* a ripple stroke's spacing along a row (world dots at the near row) */

/* one cell row's water (its 4 dot rows into the floor layer and its cells), for the time t */
static void water_row(cd_t *d, int j, float t) {
    static const float LO[3] = { 96 / 255.f, 126 / 255.f, 205 / 255.f }, HI[3] = { 190 / 255.f, 214 / 255.f, 255 / 255.f };
    const int DW = d->DW, W = d->W;
    uint8_t *fc = d->fcell + j * W; uint32_t *fcc = d->fccol + j * W;
    memset(fc, 0, (size_t)W); memset(fcc, 0, sizeof(uint32_t) * (size_t)W);
    for (int r = 0; r < 4; r++) {
        const int Y = 4 * j + r;
        uint32_t *fr = d->frgb + Y * DW;
        if (Y <= d->horizon || Y >= d->DH) { if (Y < d->DH) memset(fr, 0, sizeof(uint32_t) * (size_t)DW); continue; }
        const float zz = d->row_zz[Y], near = d->row_near[Y];
        const float drift = t * (0.55f + 0.4f * hash3f(Y, 1, 5)) * (hash3f(Y, 2, 9) < 0.5f ? 1.f : -1.f) / zz + 97.f * hash3f(Y, 4, 1);
        const uint32_t keep = prob_u(0.24f + 0.16f * near);
        const float x0 = (0.5f - DW / 2.f) * zz + drift + d->fscroll;
        const float *vg = d->vig + Y * DW;
        for (int X = 0; X < DW; X++) {
            fr[X] = 0;
            if (vg[X] <= 0.f) continue;
            const float u = (x0 + X * zz) * (1.f / WATER_SEG);
            const int seg = ffloor(u);
            const float f = u - (float)seg;
            if (hash3u(seg, Y, 7) > keep || f > 0.22f + 0.33f * hash3f(seg, Y, 3)) continue;
            const float glint = 0.5f + 0.5f * sinf(t * 1.7f + seg * 1.3f + Y * 0.7f);
            const float kv = minf(1.f, (0.28f + 0.5f * near) * (0.55f + 0.45f * glint) * vg[X]);
            const float *col = glint > 0.92f ? HI : LO, cc3[3] = { col[0] * kv, col[1] * kv, col[2] * kv };
            const uint32_t v = pack(cc3);
            fr[X] = v | (kv > 0.12f ? FON : 0);
            if (kv <= 0.12f) continue;
            fc[X >> 1] |= (uint8_t)(1 << BIT[(X & 1) << 2 | r]);
            if (lum(v) > lum(fcc[X >> 1])) fcc[X >> 1] = v;
        }
    }
}

/* this band's water rows due this frame: every row when the floor is new (the camera moved, or the water came), else the
 * rows whose turn it is */
static void water_rows(cd_t *d, int ja, int jb) {
    const float t = (float)d->frame / 30.f;
    const int j0 = ((int)d->horizon) >> 2;
    for (int j = ja > j0 ? ja : j0; j < jb; j++)
        if (d->floor_new || (int)((d->frame + (uint32_t)(j * 7)) % WATER_EVERY) == 0) water_row(d, j, t - (float)((d->frame + (uint32_t)(j * 7)) % WATER_EVERY) / 30.f);
}

/* a cell of the creature's, below the water line: its colour dimmed and cooled */
static inline uint32_t water_dim(uint32_t v) {
    const unsigned r = v >> 16 & 255, g = v >> 8 & 255, b = v & 255;
    const unsigned r2 = r * 30 / 100, g2 = g * 38 / 100, b2 = b * 42 / 100 + 46;
    return r2 << 16 | g2 << 8 | (b2 > 255 ? 255 : b2);
}

/* the water's touch on the creature's cells of rows [ja, jb): under the water line its own cells dimmed, and in its halo
 * there (its body, out of sight under the water) a few faint ripples */
static void water_cells(cd_t *d, int ja, int jb) {
    const layer_t *L = d->L;
    const int W = d->W, DW = d->DW, jl = (int)(d->floor_row + 2.f) >> 2;
    const int cy0 = L->y0 > ja ? L->y0 : ja, cy1 = L->y1 < jb ? L->y1 : jb;
    for (int j = cy0 > jl ? cy0 : jl; j < cy1; j++) for (int i = L->x0; i < L->x1; i++) {
        const int k = j * W + i;
        if (L->pri[k]) { d->ccol[k] = water_dim(d->ccol[k]); continue; }
        if (!L->fh[k]) continue;
        uint8_t bits = 0; uint32_t v = 0;
        for (int r = 0; r < 4 && 4 * j + r < d->DH; r++) for (int c = 0; c < 2; c++) {
            const uint32_t f = d->frgb[(4 * j + r) * DW + 2 * i + c];
            if (!(f & FON) || hash3u(2 * i + c, 4 * j + r, 13) > prob_u(0.4f)) continue;
            bits |= (uint8_t)(1 << BIT[c << 2 | r]);
            v = water_dim(f & 0xffffff);
        }
        if (bits) { d->cdots[k] |= bits; if (!d->ccol[k]) d->ccol[k] = v; }
    }
}

/* the ring round the creature at the water line: as wide as its halo there, its near half over the water in front of it,
 * its far half only where the creature is not (behind it); it swells and eases, a broken line that moves */
static void water_ring(cd_t *d) {
    const layer_t *L = d->L;
    const int W = d->W, jl = (int)d->floor_row >> 2;
    int x0 = d->DW, x1 = -1;
    for (int j = jl - 1; j <= jl + 1; j++) {
        if (j < L->y0 || j >= L->y1) continue;
        for (int i = L->x0; i < L->x1; i++) if (L->pri[j * W + i] | L->fh[j * W + i]) { if (2 * i < x0) x0 = 2 * i; if (2 * i + 1 > x1) x1 = 2 * i + 1; }
    }
    if (x1 < x0) return;
    const float t = (float)d->frame / 30.f, cx = (x0 + x1 + 1) * 0.5f, rx = (x1 - x0 + 1) * 0.5f + 1.5f + 0.8f * sinf(t * 2.1f), ry = 2.6f + 0.4f * sinf(t * 2.1f);
    const int n = (int)(6.2832f * rx) + 1, tick = (int)(t * 4.f);
    const uint32_t col = 0xcddeffu;
    for (int q = 0; q < n; q++) {
        if (hash3u(q, tick, 5) < prob_u(0.25f)) continue;
        const float th = 6.2832f * (float)q / (float)n, sn = sinf(th);
        const int X = (int)(cx + rx * cosf(th)), Y = (int)(d->floor_row + ry * sn);
        if (X < 0 || Y <= d->horizon || X >= d->DW || Y >= d->DH || d->vig[Y * d->DW + X] <= 0.f) continue;
        const int k = (Y >> 2) * W + (X >> 1), bit = 1 << BIT[(X & 1) << 2 | (Y & 3)];
        const bool in = k >= 0 && (L->pri[k] & bit);
        if (in || (sn <= 0.f && (L->fh[k] & bit))) continue;    /* never over its own dots; behind it, hidden */
        if (d->catm[k]) continue;                               /* a cell of the creature's shows only it */
        d->cdots[k] |= (uint8_t)bit;
        if (!d->ccol[k] || lum(col) > lum(d->ccol[k])) d->ccol[k] = col;
    }
}
