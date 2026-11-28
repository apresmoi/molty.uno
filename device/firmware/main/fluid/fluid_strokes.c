/* SPDX-License-Identifier: MIT
 *
 * fluid_strokes.c: a part of fluid_draw.c, included there whole (its statics are that file's; the build lists only
 * fluid_draw.c): the shapes' pixels (their coverage, a pixel row of them, a cell of the drawing's cache: hdc_cell) and
 * the frame rate lab's knob `strokes` (fluid_draw_t.strokes, FPS-LAB.md round 6). Split out for size alone, as
 * fluid_rows.c is.
 */

/* one bit of a mask's or a char's image, 0 outside it */
static inline int shape_bit(const fluid_shape_t *sh, int x, int y) {
    if (x < 0 || y < 0 || x >= sh->mw || y >= sh->mh) return 0;
    if (sh->k == FLUID_SHAPE_CHAR) return sh->mask[y] >> (4 - x) & 1;
    const int p = y * sh->mw + x;
    return sh->mask[p >> 3] >> (7 - (p & 7)) & 1;
}

/* how much of a mask or a char covers the pixel at (u, v) in its bits: read bilinear, a smooth
 * edge at HD_EDGE (e: half its width, on that reading) */
static inline float mask_cover(const fluid_shape_t *sh, float u, float v, float e) {
    const int iu = ifloor(u), iv = ifloor(v);
    const float tu = u - (float)iu, tv = v - (float)iv;
    const int b00 = shape_bit(sh, iu, iv), b10 = shape_bit(sh, iu + 1, iv), b01 = shape_bit(sh, iu, iv + 1), b11 = shape_bit(sh, iu + 1, iv + 1);
    if (!(b00 | b10 | b01 | b11)) return 0.f;
    const float top = b00 + (b10 - b00) * tu, bot = b01 + (b11 - b01) * tu;
    float t = (top + (bot - top) * tv - (HD_EDGE - e)) * (0.5f / e);   /* fluid_smooth(HD_EDGE - e, HD_EDGE + e, ...) */
    t = t < 0.f ? 0.f : t > 1.f ? 1.f : t;
    return t * t * (3.f - 2.f * t);
}

/* how much of the pixel at (dx, dy) from the shape's centre (stage px) a stroke, a ring or a
 * disc covers, 0..1: by its distance, one pixel of soft edge */
static inline float shape_cover(const fluid_shape_t *sh, float dx, float dy, float il2) {
    float dist;
    switch (sh->k) {
    case FLUID_SHAPE_SEG: {
        const float vx = sh->x1 - sh->x, vy = sh->y1 - sh->y;
        float u = (dx * vx + dy * vy) * il2;
        u = u < 0.f ? 0.f : u > 1.f ? 1.f : u;
        const float ex = dx - u * vx, ey = dy - u * vy;
        const float d2 = ex * ex + ey * ey, lo = sh->hw - 0.5f, hi = sh->hw + 0.5f;
        if (d2 >= hi * hi) return 0.f;                          /* the squared distance first: most pixels need no root */
        if (lo > 0.f && d2 <= lo * lo) return 1.f;
        dist = fsqrt(d2) - sh->hw;
        break;
    }
    case FLUID_SHAPE_RING: {
        dist = fabsf(fsqrt(dx * dx + dy * dy) - sh->r) - sh->hw;
        if (sh->span < 360.f && dist < 0.5f) {
            float a = fmodf(fluid_atan2(-dy, dx) * (180.f / 3.1415927f) - sh->a0, 360.f);
            if (a < 0.f) a += 360.f;
            if (a > sh->span) {                                   /* past an end: round caps */
                const float a0 = sh->a0 * (3.1415927f / 180.f), a1 = (sh->a0 + sh->span) * (3.1415927f / 180.f);
                const float x0 = dx - sh->r * cosf(a0), y0 = dy + sh->r * sinf(a0), x1 = dx - sh->r * cosf(a1), y1 = dy + sh->r * sinf(a1);
                dist = sqrtf(fminf(x0 * x0 + y0 * y0, x1 * x1 + y1 * y1)) - sh->hw;
            }
        }
        break;
    }
    default: {
        const float d2 = dx * dx + dy * dy, lo = sh->r - 0.5f, hi = sh->r + 0.5f;
        if (d2 >= hi * hi) return 0.f;
        if (lo > 0.f && d2 <= lo * lo) return 1.f;
        dist = fsqrt(d2) - sh->r;
        break;
    }
    }
    return dist >= 0.5f ? 0.f : dist <= -0.5f ? 1.f : 0.5f - dist;
}

/* colour c (rgb565, little-endian) at a / 256 over a big-endian rgb565 pixel */
static inline void blend565(uint16_t *px, uint16_t c, int a) {
    if (a >= 256) { *px = (uint16_t)(c >> 8 | c << 8); return; }
    const uint16_t le = (uint16_t)(*px >> 8 | *px << 8);
    const int na = 256 - a;
    const int r = ((le >> 11) * na + (c >> 11) * a + 128) >> 8, g = ((le >> 5 & 63) * na + (c >> 5 & 63) * a + 128) >> 8,
              b = ((le & 31) * na + (c & 31) * a + 128) >> 8;
    const uint16_t o = (uint16_t)(r << 11 | g << 5 | b);
    *px = (uint16_t)(o >> 8 | o << 8);
}

/* The shapes over pixel row y of the window (row[0] is fb x = bx), inside [xa, xb): each pixel
 * at its weight (wt, 0..HD_LEVELS: its cell's; NULL whole), each shape over what is under it. A ring, a
 * disc or a stroke visits only the pixels of the row it can reach. A caption letter shows only the pixels
 * that formed (their hash under 1 - unformed: a dithered order). */
/* what a shape's rows share, made once for the rows of a cell (hdc_cell) instead of on each: its colour, and a stroke's
 * divides and root (the same operations as on a row, so the same floats) */
typedef struct { uint16_t le; float il2, il, inx; } shape_prep_t;
static void shape_prep(const fluid_shape_t *sh, int pal, shape_prep_t *p) {
    float c[3];
    shape_rgb(sh, pal, c);
    p->le = (uint16_t)(((int)c[0] & 0xF8) << 8 | ((int)c[1] & 0xFC) << 3 | (int)c[2] >> 3);
    p->il2 = p->il = p->inx = 0.f;
    if (sh->k != FLUID_SHAPE_SEG) return;
    const float vx = sh->x1 - sh->x, vy = sh->y1 - sh->y, l2 = vx * vx + vy * vy;
    p->il2 = l2 > 1e-6f ? 1.f / l2 : 0.f;
    if (fabsf(vy) > 1e-3f) { p->il = 1.f / fsqrt(l2); p->inx = 1.f / (-vy * p->il); }
}
static void shapes_row(const fluid_shape_t *shapes, int nshapes, const int16_t (*box)[4], int ox, int oy, int palette, const uint8_t *wt,
                       float unformed, const float *dim, const shape_prep_t *prep, uint16_t *row, int bx, int y, int xa, int xb);
void fluid_shapes_row(const fluid_shape_t *shapes, int nshapes, const int16_t (*box)[4], int ox, int oy, int palette, const uint8_t *wt,
                      float unformed, uint16_t *row, int bx, int y, int xa, int xb) {
    shapes_row(shapes, nshapes, box, ox, oy, palette, wt, unformed, NULL, NULL, row, bx, y, xa, xb);
}
void fluid_shapes_row_dim(const fluid_shape_t *shapes, int nshapes, const int16_t (*box)[4], int ox, int oy, int palette, const uint8_t *wt,
                          float unformed, const float *dim, uint16_t *row, int bx, int y, int xa, int xb) {
    shapes_row(shapes, nshapes, box, ox, oy, palette, wt, unformed, dim, NULL, row, bx, y, xa, xb);
}
static void shapes_row(const fluid_shape_t *shapes, int nshapes, const int16_t (*box)[4], int ox, int oy, int palette, const uint8_t *wt,
                       float unformed, const float *dim, const shape_prep_t *prep, uint16_t *row, int bx, int y, int xa, int xb) {
    const int pal = (palette >= 0 && palette < FLUID_PAL_COUNT) ? palette : FLUID_PAL_PASTEL;
    const float Y = (float)(y - oy) + 0.5f;
    /* the caption's backdrop over the drawing on this row: how far it reaches (none: dim NULL or off the row) */
    const float dey = !dim ? 1e9f : Y < dim[2] ? dim[2] - Y : Y > dim[3] ? Y - dim[3] : 0.f;
    const bool dimrow = dim && dim[4] > 0.f && dey < FLUID_DIM_REACH;
    for (int n = 0; n < nshapes && n < FLUID_MAX_SHAPES; n++) {
        const int16_t *b = box[n];
        if (y < b[2] || y >= b[3] || b[1] <= xa || b[0] >= xb) continue;
        const fluid_shape_t *sh = &shapes[n];
        const bool forming = sh->tag == FLUID_TAG_CAPTION && unformed > 0.f;
        if (forming && unformed >= 1.f) continue;
        const float cx = ox + sh->x, dy = Y - sh->y;
        float span[2][2] = { { (float)b[0], (float)b[1] }, { 0.f, 0.f } };   /* fb x, at most two */
        float il2 = 0.f, e = 0.f, du = 0.f, dv = 0.f;
        if (sh->k == FLUID_SHAPE_DISC || sh->k == FLUID_SHAPE_RING) {
            const float ro = (sh->k == FLUID_SHAPE_RING ? sh->r + sh->hw : sh->r) + 1.f, ri = sh->k == FLUID_SHAPE_RING ? sh->r - sh->hw - 1.f : 0.f;
            if (ro * ro <= dy * dy) continue;
            const float xo = fsqrt(ro * ro - dy * dy), xi = ri > fabsf(dy) ? fsqrt(ri * ri - dy * dy) : 0.f;
            span[0][0] = cx - xo; span[0][1] = cx + (xi > 0.f ? -xi : xo) + 1.f;
            if (xi > 0.f) { span[1][0] = cx + xi; span[1][1] = cx + xo + 1.f; }
        } else if (sh->k == FLUID_SHAPE_SEG) {
            const float vx = sh->x1 - sh->x, vy = sh->y1 - sh->y, l2 = vx * vx + vy * vy;
            il2 = prep ? prep[n].il2 : l2 > 1e-6f ? 1.f / l2 : 0.f;
            if (fabsf(vy) > 1e-3f) {                    /* not level: where the band crosses the row */
                const float il = prep ? prep[n].il : 1.f / fsqrt(l2), ny = vx * il, reach = sh->hw + 1.f, c = ny * (Y - sh->y),
                            inx = prep ? prep[n].inx : 1.f / (-vy * il);
                const float p = (-reach - c) * inx, q = (reach - c) * inx;
                const float lo = ox + sh->x + (p < q ? p : q) - 1.f, hi = ox + sh->x + (p < q ? q : p) + 2.f;
                if (lo > span[0][0]) span[0][0] = lo;
                if (hi < span[0][1]) span[0][1] = hi;
            }
        } else {                                        /* a mask: (u, v) in its bits, a step a pixel */
            const float kx = sh->mw / sh->w, ky = sh->mh / sh->h;
            e = 0.5f * (kx > ky ? kx : ky);
            e = e < 0.02f ? 0.02f : e > 0.45f ? 0.45f : e;
            du = sh->co / sh->w * sh->mw; dv = sh->si / sh->h * sh->mh;
        }
        const bool mask = sh->k == FLUID_SHAPE_MASK || sh->k == FLUID_SHAPE_CHAR;
        uint16_t le;
        if (prep) le = prep[n].le;
        else { float c[3]; shape_rgb(sh, pal, c); le = (uint16_t)(((int)c[0] & 0xF8) << 8 | ((int)c[1] & 0xFC) << 3 | (int)c[2] >> 3); }
        for (int q = 0; q < 2; q++) {
            if (span[q][1] <= span[q][0]) continue;
            int l = span[q][0] < -1000.f ? -1000 : ifloor(span[q][0]), r = span[q][1] > 5000.f ? 5000 : iceil(span[q][1]);
            if (l < xa) l = xa;
            if (l < b[0]) l = b[0];
            if (r > xb) r = xb;
            if (r > b[1]) r = b[1];
            const float dx0 = (float)(l - ox) + 0.5f - sh->x;
            float u = ((sh->co * dx0 - sh->si * dy) / sh->w + 0.5f) * sh->mw - 0.5f, v = ((sh->si * dx0 + sh->co * dy) / sh->h + 0.5f) * sh->mh - 0.5f;
            const bool dimmed = dimrow && sh->tag != FLUID_TAG_CAPTION;
            for (int x = l; x < r; x++, u += du, v += dv) {
                const int w = wt ? wt[x] : HD_LEVELS;
                if (!w || (forming && hash_u(x - ox, y - oy, 3) >= 1.f - unformed)) continue;
                float a = mask ? mask_cover(sh, u, v, e) : shape_cover(sh, (float)(x - ox) + 0.5f - sh->x, dy, il2);
                if (a > 0.f && dimmed) {
                    const float X = (float)(x - ox) + 0.5f, dex = X < dim[0] ? dim[0] - X : X > dim[1] ? X - dim[1] : 0.f;
                    const float dd = fsqrt(dex * dex + dey * dey);
                    if (dd < FLUID_DIM_REACH && dd >= dim[5] && dd < dim[6]) { const float t = dd / FLUID_DIM_REACH; a *= 1.f - dim[4] * (1.f - t * t * (3.f - 2.f * t)); }
                }
                if (a > 0.f) blend565(&row[x - bx], le, (int)(a * w * (256.f / HD_LEVELS) + 0.5f));
            }
        }
    }
}

/* A scene on fine dust redraws only the dust most frames, over a drawing that stays: the drawing (every shape but the
 * caption's, whole) is drawn once into d->hdc, a cell at a time when a window first needs it (or a shape there changed),
 * and copied from there; the caption's letters are drawn over it live. */
static bool hdc_ref(fluid_draw_t *d, const fluid_draw_opts_t *o, int k, int ncache) {
    const int i = k % d->W, j = k / d->W, x0 = d->cx[i], x1 = d->cx[i + 1], y0 = d->cy[j], y1 = d->cy[j + 1];
    /* the few shapes that reach the cell, in their order (each row then looks at those alone); the scratch for them in
     * PSRAM (the drawer's stack is small) */
    enum { NEAR = 96 };                                 /* (past it every shape is tried on each row: at the chart's middle, where
                                                         * its lines meet, that drew a cell in ~10 ms on the device) */
    if (!d->near) d->near = FLUID_CALLOC((sizeof(fluid_shape_t) + sizeof(int16_t[4]) + sizeof(shape_prep_t)) * NEAR);
    fluid_shape_t *sh = d->near;
    int16_t (*box)[4] = (int16_t (*)[4])(sh + NEAR);
    shape_prep_t *prep = (shape_prep_t *)(box + NEAR);
    int n = d->near ? 0 : NEAR + 1;
    const float ccx = (x0 + x1) * 0.5f - d->ox, ccy = (y0 + y1) * 0.5f - d->oy;   /* its centre (stage px) and half diagonal */
    const float hx = (x1 - x0) * 0.5f, hy = (y1 - y0) * 0.5f, reach = fsqrt(hx * hx + hy * hy) + 1.5f;
    for (int q = 0; q < ncache && n <= NEAR; q++) {
        const int16_t *b = d->sb[q];
        if (b[3] <= y0 || b[2] >= y1 || b[1] <= x0 || b[0] >= x1) continue;
        /* (a ring's or a long stroke's box holds far more cells than it crosses) */
        const fluid_shape_t *sq = &o->shapes[q];
        if (sq->k == FLUID_SHAPE_RING) {
            const float dc = fsqrt((ccx - sq->x) * (ccx - sq->x) + (ccy - sq->y) * (ccy - sq->y)) - sq->r;
            if ((dc < 0.f ? -dc : dc) > sq->hw + reach) continue;
        } else if (sq->k == FLUID_SHAPE_SEG) {
            const float vx = sq->x1 - sq->x, vy = sq->y1 - sq->y, l2 = vx * vx + vy * vy;
            float u = l2 > 1e-6f ? ((ccx - sq->x) * vx + (ccy - sq->y) * vy) / l2 : 0.f;
            u = u < 0.f ? 0.f : u > 1.f ? 1.f : u;
            const float ex = ccx - sq->x - u * vx, ey = ccy - sq->y - u * vy, lim = sq->hw + reach;
            if (ex * ex + ey * ey > lim * lim) continue;
        } else if (sq->k == FLUID_SHAPE_DISC) {
            const float lim = sq->r + reach;
            if ((ccx - sq->x) * (ccx - sq->x) + (ccy - sq->y) * (ccy - sq->y) > lim * lim) continue;
        }
        if (n < NEAR) { sh[n] = o->shapes[q]; memcpy(box[n], b, sizeof(box[n])); shape_prep(&sh[n], o->palette >= 0 && o->palette < FLUID_PAL_COUNT ? o->palette : FLUID_PAL_PASTEL, &prep[n]); }
        n++;
    }
    for (int y = y0; y < y1; y++) {
        uint16_t *row = d->hdc + (size_t)y * d->fb_w;
        memset(row + x0, 0, sizeof(uint16_t) * (size_t)(x1 - x0));
        if (n > NEAR) fluid_shapes_row(o->shapes, ncache, (const int16_t (*)[4])d->sb, d->ox, d->oy, o->palette, NULL, 0.f, row, 0, y, x0, x1);
        else if (n) shapes_row(sh, n, (const int16_t (*)[4])box, d->ox, d->oy, o->palette, NULL, 0.f, NULL, prep, row, 0, y, x0, x1);
    }
    FLUID_WORK((x1 - x0) * (y1 - y0) * (n + 1));
    d->hdcv[k] = n > 0 ? 2 : 1;                         /* (1: nothing of the drawing reaches it, black) */
    d->nbuilt++;
    return n > 0;
}

/* ── the knob `strokes`: the same cells of the drawing's cache, made with less ──────────────────────────────────────
 * hdc_ref tries every shape's box against each cell it makes, makes each near shape's colour and a stroke's divides
 * again for every cell, and for every pixel row works out each near shape's span on it and (any kind) a mask's (u, v):
 * two divides a shape and a row. strokes 1 makes the same pixels with less: (a) each cell row's shapes (their box over
 * its pixel rows) listed once a frame, the first time a cell of it is made, so a cell tries only those; a shape's
 * preparation (shape_prep) once a frame; (b) a shape's span on a pixel row (where it can reach, clipped to its box: the
 * same floats as shapes_row) once a frame for all the cells of the row, and (u, v) only for a mask; (c) a cell whose
 * shapes (those hdc_ref would draw in it) are all as they were when it was made (their hashes in order, shape_boxes;
 * the palette) keeps its pixels: a stroke that moved near it but not over it leaves it as it is. And
 * glass_cache visits only the changed cells, in its own order. Valid only after this frame's shape_boxes (strokes_boxes:
 * a change's pass at the frame's start draws this frame's shapes with the last one's boxes): before, hdc_ref. strokes 2
 * (the check): hdc_ref makes every cell, the fast way's pixels (and its black or drawn) are compared with it, and each
 * that differs counted (FLUID_CT_SMISS: none may). strokes 3: as 1 with no spans kept (b), each made where it is used
 * (8 bytes a shape's pixel row written and read again in PSRAM, against a few multiplies and roots: the device says). */
#define ST_SPANS 4096                                   /* the spans' room a frame (8 bytes each); past it they are made in place */
#define ST_ORDER 256                                    /* glass_cache's changed cells sorted at most; more: its whole walk */
enum { ST_NEAR = 96 };                                  /* (hdc_ref's NEAR) */
struct fluid_strokes {
    int n, fw, ox, oy;                                  /* the cells and the glass it was made for                        */
    uint32_t gen;                                       /* this frame's boxes (strokes_boxes): the lists, preps, spans of it */
    bool ok;                                            /* .. made, for the shapes this frame draws                        */
    int nc, nsp, inv;                                   /* the shapes the lists hold; spans in use; 997's inverse mod n    */
    shape_prep_t *prep;                                 /* FLUID_MAX_SHAPES: a shape's prep, made in frame pgen          */
    uint32_t *pgen, *rgen, *sig, *ord;                  /* .. ; a cell row's list made in frame rgen; a cell's shapes when it
                                                         * was made (a hash); the changed cells by their place in the order */
    int16_t (*sp)[4];                                   /* ST_SPANS: a pixel row's spans of a shape, [l, r) twice, its box's  */
    uint16_t *ro, *rn, *cell;                           /* per cell row and listed shape: 1 + its spans' place (0: none yet);
                                                         * a list's length; strokes 2: the fast way's cell (the largest)    */
    uint8_t *ri, *val, *nr;                             /* per cell row: its shapes; per cell: hdcv as made (0: not known);
                                                         * FLUID_MAX_SHAPES: the shapes the cell being made draws           */
    uint32_t *dirty; int dw, pal;                       /* strokes 2, 4: per fb row, a bit a pixel some shape that came or went
                                                         * may reach since its cell was made (dw words a row); the palette  */
    int8_t pm;                                          /* the knob these bits were kept for                                */
    uint64_t dm[64];                                    /* the cell being made: each pixel row's pixels to make             */
};
/* the room, as the knob and the glass want it (false: none, the reference way) */
static bool strokes_room(fluid_draw_t *d) {
    struct fluid_strokes *st = d->st;
    const int N = d->W * d->H, H = d->H, S = FLUID_MAX_SHAPES;
    if (st && (!d->strokes || st->n != N || st->fw != d->fb_w || st->ox != d->ox || st->oy != d->oy)) { FLUID_FREE(st); d->st = st = NULL; }
    if (st || !d->strokes) return st != NULL;
    int cw = 0, chh = 0;
    for (int i = 0; i < d->W; i++) cw = d->cx[i + 1] - d->cx[i] > cw ? d->cx[i + 1] - d->cx[i] : cw;
    for (int j = 0; j < H; j++) chh = d->cy[j + 1] - d->cy[j] > chh ? d->cy[j + 1] - d->cy[j] : chh;
    if (chh > 64) return false;                         /* (a cell's rows: st->dm) */
    const int dw = (d->fb_w + 31) / 32;
    const size_t z = sizeof(*st) + sizeof(shape_prep_t) * S + 4 * ((size_t)S + H + N + ST_ORDER + (size_t)dw * d->fb_h) + 8 * (size_t)ST_SPANS +
                     2 * ((size_t)H * S + H + (size_t)cw * chh) + (size_t)H * S + N + S;
    if (!(st = FLUID_CALLOC(z))) { d->strokes = 0; return false; }
    st->n = N; st->fw = d->fb_w; st->ox = d->ox; st->oy = d->oy; st->gen = 1; st->nc = -1;
    st->prep = (shape_prep_t *)(st + 1); st->pgen = (uint32_t *)(st->prep + S); st->rgen = st->pgen + S; st->sig = st->rgen + H;
    st->ord = st->sig + N; st->dirty = st->ord + ST_ORDER; st->dw = dw; st->pm = -1; st->pal = -1;
    st->sp = (int16_t (*)[4])(st->dirty + (size_t)dw * d->fb_h); st->ro = (uint16_t *)(st->sp + ST_SPANS);
    st->rn = st->ro + (size_t)H * S; st->cell = st->rn + H; st->ri = (uint8_t *)(st->cell + (size_t)cw * chh);
    st->val = st->ri + (size_t)H * S; st->nr = st->val + N;
    for (int x = 1; x < N && !st->inv; x++) if ((997 % N) * x % N == 1) st->inv = x;   /* (997's inverse mod N, if coprime) */
    d->st = st;
    return true;
}
/* strokes 2, 4 (the changed shapes' pixels alone remade): every pixel of the cache to be made again (a full repaint, a
 * change of picture, the palette) */
static void strokes_all(fluid_draw_t *d) {
    if (d->st) memset(d->st->dirty, 0xff, sizeof(uint32_t) * (size_t)d->st->dw * d->fb_h);
}
static inline bool strokes_partial(const fluid_draw_t *d) { return d->strokes == 2 || d->strokes == 4; }
static void stroke_span(const fluid_shape_t *sh, const int16_t *b, const shape_prep_t *p, int ox, int oy, int y, int16_t out[4]);
/* .. a shape that came or went (stale_shape: its box b): each pixel it may reach, as its spans (stroke_span) have them */
static void strokes_mark(fluid_draw_t *d, const fluid_shape_t *sh, const int16_t *b) {
    struct fluid_strokes *st = d->st;
    if (!st || !strokes_partial(d)) return;
    const uint32_t c0 = d->ctime ? fluid_cycles() : 0;
    shape_prep_t p;
    shape_prep(sh, FLUID_PAL_PASTEL, &p);               /* (its spans read no colour) */
    for (int y = b[2] < 0 ? 0 : b[2]; y < b[3] && y < d->fb_h; y++) {
        int16_t sp[4];
        stroke_span(sh, b, &p, d->ox, d->oy, y, sp);
        uint32_t *br = st->dirty + (size_t)y * st->dw;
        for (int q = 0; q < 2; q++)
            for (int x = sp[2 * q] < 0 ? 0 : sp[2 * q], e = sp[2 * q + 1] > d->fb_w ? d->fb_w : sp[2 * q + 1]; x < e; x++) br[x >> 5] |= 1u << (x & 31);
    }
    if (d->ctime) d->ct[FLUID_CT_SMARK] += fluid_cycles() - c0;
}
/* the frame's start (fluid_draw_cells): what the caches hold is the last frame's until shape_boxes */
static void strokes_frame(fluid_draw_t *d) {
    if (!strokes_room(d)) return;
    struct fluid_strokes *st = d->st;
    st->ok = false;
    if (st->pm != d->strokes) { st->pm = d->strokes; strokes_all(d); }   /* (bits not kept till now: every pixel) */
}
/* this frame's boxes and hashes are in (shape_boxes) */
static void strokes_boxes(fluid_draw_t *d) {
    if (!d->st) return;
    d->st->gen++; d->st->nsp = 0; d->st->ok = d->sh1 != NULL;
}

/* shape sh's spans on fb row y as shapes_row has them, clipped to its box b ([l, r) twice; none: l > r) */
static void stroke_span(const fluid_shape_t *sh, const int16_t *b, const shape_prep_t *p, int ox, int oy, int y, int16_t out[4]) {
    out[0] = out[2] = 1; out[1] = out[3] = 0;
    if (y < b[2] || y >= b[3]) return;
    const float Y = (float)(y - oy) + 0.5f;
    const float cx = ox + sh->x, dy = Y - sh->y;
    float span[2][2] = { { (float)b[0], (float)b[1] }, { 0.f, 0.f } };
    if (sh->k == FLUID_SHAPE_DISC || sh->k == FLUID_SHAPE_RING) {
        const float ro = (sh->k == FLUID_SHAPE_RING ? sh->r + sh->hw : sh->r) + 1.f, ri = sh->k == FLUID_SHAPE_RING ? sh->r - sh->hw - 1.f : 0.f;
        if (ro * ro <= dy * dy) return;
        const float xo = fsqrt(ro * ro - dy * dy), xi = ri > fabsf(dy) ? fsqrt(ri * ri - dy * dy) : 0.f;
        span[0][0] = cx - xo; span[0][1] = cx + (xi > 0.f ? -xi : xo) + 1.f;
        if (xi > 0.f) { span[1][0] = cx + xi; span[1][1] = cx + xo + 1.f; }
    } else if (sh->k == FLUID_SHAPE_SEG) {
        const float vx = sh->x1 - sh->x, vy = sh->y1 - sh->y;
        if (fabsf(vy) > 1e-3f) {
            const float il = p->il, ny = vx * il, reach = sh->hw + 1.f, c = ny * (Y - sh->y), inx = p->inx;
            const float pp = (-reach - c) * inx, q = (reach - c) * inx;
            const float lo = ox + sh->x + (pp < q ? pp : q) - 1.f, hi = ox + sh->x + (pp < q ? q : pp) + 2.f;
            if (lo > span[0][0]) span[0][0] = lo;
            if (hi < span[0][1]) span[0][1] = hi;
        }
    }
    for (int q = 0; q < 2; q++) {
        if (span[q][1] <= span[q][0]) continue;
        int l = span[q][0] < -1000.f ? -1000 : ifloor(span[q][0]), r = span[q][1] > 5000.f ? 5000 : iceil(span[q][1]);
        if (l < b[0]) l = b[0];
        if (r > b[1]) r = b[1];
        out[2 * q] = (int16_t)l; out[2 * q + 1] = (int16_t)r;
    }
}
/* the dirty bits of fb row br's pixels [x0, x0 + n) (n <= 64), bit 0 the first; and a cell's cleared or set */
static inline uint64_t dirty_bits(const uint32_t *br, int x0, int n) {
    uint64_t m = 0;
    for (int x = x0, e = x0 + n; x < e; ) {
        const int sft = x & 31, take = 32 - sft < e - x ? 32 - sft : e - x;
        m |= (uint64_t)(br[x >> 5] >> sft & (take == 32 ? ~0u : (1u << take) - 1)) << (x - x0);
        x += take;
    }
    return m;
}
static void dirty_set(struct fluid_strokes *st, int x0, int x1, int y0, int y1, bool on) {
    for (int y = y0; y < y1; y++) {
        uint32_t *br = st->dirty + (size_t)y * st->dw;
        for (int x = x0; x < x1; ) {
            const int sft = x & 31, take = 32 - sft < x1 - x ? 32 - sft : x1 - x;
            const uint32_t m = (take == 32 ? ~0u : (1u << take) - 1) << sft;
            br[x >> 5] = on ? br[x >> 5] | m : br[x >> 5] & ~m;
            x += take;
        }
    }
}
#define dirty_clear(st, x0, x1, y0, y1) dirty_set(st, x0, x1, y0, y1, false)
#define dirty_mark(st, x0, x1, y0, y1)  dirty_set(st, x0, x1, y0, y1, true)
/* a cell of the drawing's cache the fast way, into dst (fb row y at dst + (y - ry) * stride, fb x x at [x - bx]); its hdcv
 * value (1 black, 2 drawn), the cell's shapes' hash into *hash, and kept: its pixels as they are (dst untouched) */
static int strokes_make(fluid_draw_t *d, const fluid_draw_opts_t *o, int k, int nc, uint16_t *dst, int stride, int bx, int ry,
                        uint32_t *hash, bool *kept) {
    struct fluid_strokes *st = d->st;
    const int S = FLUID_MAX_SHAPES, i = k % d->W, j = k / d->W, x0 = d->cx[i], x1 = d->cx[i + 1], y0 = d->cy[j], y1 = d->cy[j + 1];
    const int pal = o->palette >= 0 && o->palette < FLUID_PAL_COUNT ? o->palette : FLUID_PAL_PASTEL, ox = d->ox, oy = d->oy;
    const bool part = strokes_partial(d) && x1 - x0 <= 64, tm = d->ctime;
    uint32_t c0 = tm ? fluid_cycles() : 0, c1;
#define ST_T(slot) do { if (tm) { c1 = fluid_cycles(); d->ct[slot] += c1 - c0; c0 = c1; } } while (0)
    if (part && pal != st->pal) { st->pal = pal; strokes_all(d); }
    if (nc != st->nc) { st->nc = nc; st->gen++; st->nsp = 0; }
    uint8_t *li = st->ri + (size_t)j * S;
    uint16_t *lo = st->ro + (size_t)j * S;
    if (st->rgen[j] != st->gen) {                       /* (a): the row's shapes, once a frame */
        int m = 0;
        for (int q = 0; q < nc; q++) { const int16_t *b = d->sb[q]; if (b[3] > y0 && b[2] < y1) { li[m] = (uint8_t)q; lo[m++] = 0; } }
        st->rn[j] = (uint16_t)m; st->rgen[j] = st->gen;
    }
    ST_T(FLUID_CT_SINDEX);
    const int m = st->rn[j];
    /* the near ones (hdc_ref's tests, the same floats); more than ST_NEAR: every one whose box is over it (its way too) */
    const float ccx = (x0 + x1) * 0.5f - d->ox, ccy = (y0 + y1) * 0.5f - d->oy;
    const float hx = (x1 - x0) * 0.5f, hy = (y1 - y0) * 0.5f, reach = fsqrt(hx * hx + hy * hy) + 1.5f;
    int n = 0;
    for (int e = 0; e < m && n <= ST_NEAR; e++) {
        const int16_t *b = d->sb[li[e]];
        if (b[1] <= x0 || b[0] >= x1) continue;
        const fluid_shape_t *sq = &o->shapes[li[e]];
        if (sq->k == FLUID_SHAPE_RING) {
            const float dc = fsqrt((ccx - sq->x) * (ccx - sq->x) + (ccy - sq->y) * (ccy - sq->y)) - sq->r;
            if ((dc < 0.f ? -dc : dc) > sq->hw + reach) continue;
        } else if (sq->k == FLUID_SHAPE_SEG) {
            const float vx = sq->x1 - sq->x, vy = sq->y1 - sq->y, l2 = vx * vx + vy * vy;
            float u = l2 > 1e-6f ? ((ccx - sq->x) * vx + (ccy - sq->y) * vy) / l2 : 0.f;
            u = u < 0.f ? 0.f : u > 1.f ? 1.f : u;
            const float ex = ccx - sq->x - u * vx, ey = ccy - sq->y - u * vy, lim = sq->hw + reach;
            if (ex * ex + ey * ey > lim * lim) continue;
        } else if (sq->k == FLUID_SHAPE_DISC) {
            const float lim = sq->r + reach;
            if ((ccx - sq->x) * (ccx - sq->x) + (ccy - sq->y) * (ccy - sq->y) > lim * lim) continue;
        }
        if (n < ST_NEAR) st->nr[n] = (uint8_t)e;
        n++;
    }
    const bool all = n > ST_NEAR;
    int nd = 0;
    if (all) for (int e = 0; e < m; e++) { const int16_t *b = d->sb[li[e]]; if (!(b[1] <= x0 || b[0] >= x1)) st->nr[nd++] = (uint8_t)e; }
    else nd = n;
    /* (c): the shapes it draws, in order (their hashes), and the palette: as when it was made, its pixels are */
    uint32_t h = (2166136261u ^ (uint32_t)pal ^ (all ? 0x80000000u : 0u)) * 16777619u;
    for (int a = 0; a < nd; a++) h = (h ^ d->sh1[li[st->nr[a]]]) * 16777619u;
    h = (h ^ (uint32_t)nd) * 16777619u;
    *hash = h;
    *kept = st->val[k] && st->sig[k] == h;
    ST_T(FLUID_CT_SNEAR);
    if (*kept) { if (part) dirty_clear(st, x0, x1, y0, y1); return st->val[k]; }
    for (int a = 0; a < nd; a++) {                      /* their preps, once a frame; (b) their spans on the row's pixel rows */
        const int e = st->nr[a], q = li[e];
        if (st->pgen[q] != st->gen) { shape_prep(&o->shapes[q], pal, &st->prep[q]); st->pgen[q] = st->gen; }
        if (!lo[e] && d->strokes != 3 && st->nsp + (y1 - y0) <= ST_SPANS) {
            for (int y = y0; y < y1; y++) stroke_span(&o->shapes[q], d->sb[q], &st->prep[q], ox, oy, y, st->sp[st->nsp + y - y0]);
            lo[e] = (uint16_t)(1 + st->nsp); st->nsp += y1 - y0;
        }
    }
    ST_T(FLUID_CT_SSPAN);
    const uint64_t cell = x1 - x0 >= 64 ? ~0ull : (1ull << (x1 - x0)) - 1;
    uint64_t *dms = st->dm;                             /* (each pixel row's pixels to make; the shapes then over them, a shape
                                                         * at a time: each pixel still takes them in their order) */
    int ya = y1, yb = y0;
    for (int y = y0; y < y1; y++) {
        uint16_t *row = dst + (size_t)(y - ry) * stride;
        /* (strokes 2, 4: only the pixels a shape that came or went may reach; the others are as they were made) */
        const uint64_t dm = dms[y - y0] = part ? dirty_bits(st->dirty + (size_t)y * st->dw, x0, x1 - x0) : cell;
        if (!dm) continue;
        if (y < ya) ya = y;
        yb = y + 1;
        if (dm == cell) memset(row + (x0 - bx), 0, sizeof(uint16_t) * (size_t)(x1 - x0));
        else for (int x = x0; x < x1; x++) if (dm >> (x - x0) & 1) row[x - bx] = 0;
        d->ct[FLUID_CT_SPIX] += (uint32_t)__builtin_popcountll(dm);
        FLUID_WORK(__builtin_popcountll(dm) * (nd + 1));
    }
    for (int a = 0; n && a < nd; a++) {
        const int e = st->nr[a], q = li[e];
        const int16_t *b = d->sb[q];
        const int ys = b[2] > ya ? b[2] : ya, ye = b[3] < yb ? b[3] : yb;
        if (ys >= ye) continue;
        const fluid_shape_t *sh = &o->shapes[q];
        const shape_prep_t *p = &st->prep[q];
        const bool mask = sh->k == FLUID_SHAPE_MASK || sh->k == FLUID_SHAPE_CHAR;
        float em = 0.f, du = 0.f, dv = 0.f;
        if (mask) {
            const float kx = sh->mw / sh->w, ky = sh->mh / sh->h;
            em = 0.5f * (kx > ky ? kx : ky);
            em = em < 0.02f ? 0.02f : em > 0.45f ? 0.45f : em;
            du = sh->co / sh->w * sh->mw; dv = sh->si / sh->h * sh->mh;
        }
        const int w = HD_LEVELS;
        for (int y = ys; y < ye; y++) {
            const uint64_t dm = dms[y - y0];
            if (!dm) continue;
            const bool whole = dm == cell;
            uint16_t *row = dst + (size_t)(y - ry) * stride;
            int16_t own[4];
            const int16_t *sp = lo[e] ? st->sp[lo[e] - 1 + y - y0] : (stroke_span(sh, b, p, ox, oy, y, own), own);
            const float dy = ((float)(y - oy) + 0.5f) - sh->y;
            for (int s = 0; s < 2; s++) {
                const int l = sp[2 * s] < x0 ? x0 : sp[2 * s], r = sp[2 * s + 1] > x1 ? x1 : sp[2 * s + 1];
                if (l >= r) continue;
                if (mask) {
                    const float dx0 = (float)(l - ox) + 0.5f - sh->x;
                    float u = ((sh->co * dx0 - sh->si * dy) / sh->w + 0.5f) * sh->mw - 0.5f, v = ((sh->si * dx0 + sh->co * dy) / sh->h + 0.5f) * sh->mh - 0.5f;
                    for (int x = l; x < r; x++, u += du, v += dv) {
                        if (!whole && !(dm >> (x - x0) & 1)) continue;
                        const float c = mask_cover(sh, u, v, em);
                        if (c > 0.f) blend565(&row[x - bx], p->le, (int)(c * w * (256.f / HD_LEVELS) + 0.5f));
                    }
                } else for (int x = l; x < r; x++) {
                    if (!whole && !(dm >> (x - x0) & 1)) continue;
                    const float c = shape_cover(sh, (float)(x - ox) + 0.5f - sh->x, dy, p->il2);
                    if (c > 0.f) blend565(&row[x - bx], p->le, (int)(c * w * (256.f / HD_LEVELS) + 0.5f));
                }
            }
        }
    }
    if (part) dirty_clear(st, x0, x1, y0, y1);
    ST_T(FLUID_CT_SPX);
#undef ST_T
    return n > 0 ? 2 : 1;
}
static bool hdc_cell(fluid_draw_t *d, const fluid_draw_opts_t *o, int k, int ncache) {
    d->ct[FLUID_CT_SCELLS]++;
    struct fluid_strokes *st = d->st;
    /* (no room, or before this frame's boxes: the reference way; its pixels drawn over the last frame's boxes are no base
     * to remake a part of: the cell whole next time) */
    if (!d->strokes || !st || !st->ok || !d->sh1) {
        if (st) { const int i = k % d->W, j = k / d->W; st->val[k] = 0; dirty_mark(st, d->cx[i], d->cx[i + 1], d->cy[j], d->cy[j + 1]); }
        return hdc_ref(d, o, k, ncache);
    }
    uint32_t h;
    bool kept;
    if (d->strokes != 2) {
        const int v = strokes_make(d, o, k, ncache, d->hdc, d->fb_w, 0, 0, &h, &kept);
        d->hdcv[k] = (uint8_t)v; st->val[k] = (uint8_t)v; st->sig[k] = h;
        if (kept) { d->ct[FLUID_CT_SCELLS]--; d->ct[FLUID_CT_SKEPT]++; } else d->nbuilt++;
        return v == 2;
    }
    /* strokes 2: the fast way into its own cell (or the cell as it is, kept), the reference into the cache, compared */
    const int i = k % d->W, j = k / d->W, x0 = d->cx[i], x1 = d->cx[i + 1], y0 = d->cy[j], y1 = d->cy[j + 1], cw = x1 - x0;
    for (int y = y0; y < y1; y++) memcpy(st->cell + (size_t)(y - y0) * cw, d->hdc + (size_t)y * d->fb_w + x0, sizeof(uint16_t) * (size_t)cw);
    const int v = strokes_make(d, o, k, ncache, st->cell, cw, x0, y0, &h, &kept);   /* (over the cell as it is: kept, or remade in part) */
    const bool r = hdc_ref(d, o, k, ncache);
    uint32_t miss = v != d->hdcv[k];
    for (int y = y0; y < y1; y++) for (int x = x0; x < x1; x++) miss += st->cell[(size_t)(y - y0) * cw + x - x0] != d->hdc[(size_t)y * d->fb_w + x];
    d->ct[FLUID_CT_SMISS] += miss; d->ct[FLUID_CT_SKEPT] += kept;
    st->val[k] = d->hdcv[k]; st->sig[k] = h;
    return r;
}
/* glass_cache's cell k made; with the lab's `group` the changed cells of its row next to it too, left to right (each one's
 * shapes, spans and the glass's lines it shares with its neighbour still in the data cache: the same pixels, made a few
 * cells sooner than their turn) */
static void strokes_run(fluid_draw_t *d, const fluid_draw_opts_t *o, int k, int nc) {
    if (!d->group || !d->strokes) { hdc_cell(d, o, k, nc); return; }
    const int W = d->W, j = k / W;
    int a = k % W, b = a + 1;
#define ST_RUN(q) (d->dirty[j * W + (q)] && !(d->why[j * W + (q)] & WHY_LEAD) && cache_wanted(d, j * W + (q)))
    while (a > 0 && ST_RUN(a - 1)) a--;
    while (b < W && ST_RUN(b)) b++;
#undef ST_RUN
    for (int i = a; i < b; i++) if (cache_wanted(d, j * W + i)) hdc_cell(d, o, j * W + i, nc);
}
/* glass_cache's changed cells (a mover's aside) in its own order, (k0 + 997 q) % N for q from 0, into *n: NULL (its whole
 * walk, *n the cells) when strokes is off or they are many, and with strokes 2 (the walk, each cell out of its place in
 * the list counted) */
static const uint32_t *strokes_order(fluid_draw_t *d, int k0, int *n) {
    struct fluid_strokes *st = d->st;
    const int N = d->W * d->H;
    *n = N;
    if (!d->strokes || !st || !st->inv || N > 4096) return NULL;
    int m = 0;
    for (int k = 0; k < N; k++) {
        if (!d->dirty[k] || (d->why[k] & WHY_LEAD)) continue;
        if (m == ST_ORDER) return NULL;
        const uint32_t key = (uint32_t)((int64_t)(((k - k0) % N + N) % N) * st->inv % N) << 12 | (uint32_t)k;
        int a = m++;
        for (; a > 0 && st->ord[a - 1] > key; a--) st->ord[a] = st->ord[a - 1];
        st->ord[a] = key;
    }
    if (d->strokes == 2) {                              /* (the check: the walk's own order, each one out of place counted) */
        for (int q = 0, k = k0, a = 0; q < N; q++, k = (k + 997) % N)
            if (d->dirty[k] && !(d->why[k] & WHY_LEAD)) d->ct[FLUID_CT_SMISS] += a >= m || (int)(st->ord[a++] & 0xFFFu) != k;
        return NULL;
    }
    *n = m;
    return st->ord;
}
