/* SPDX-License-Identifier: MIT */
#include "link_cjson.h"

#include <errno.h>
#include <math.h>
#include <stdalign.h>
#include <stdlib.h>
#include <string.h>

static void lj_zeroize(void *p, size_t n)
{
    volatile uint8_t *vp = (volatile uint8_t *)p;
    while (n--) *vp++ = 0;
}

/* ---- UTF-8 & JS whitespace helpers ---- */

size_t lj_utf8_decode(const uint8_t *s, size_t len, uint32_t *cp)
{
    if (len == 0) return 0;
    uint8_t b0 = s[0];
    if (b0 < 0x80) {
        *cp = b0;
        return 1;
    }
    if (b0 >= 0xC2 && b0 <= 0xDF) {
        if (len < 2 || (s[1] & 0xC0) != 0x80) return 0;
        *cp = ((uint32_t)(b0 & 0x1F) << 6) | (uint32_t)(s[1] & 0x3F);
        return 2;
    }
    if (b0 >= 0xE0 && b0 <= 0xEF) {
        if (len < 3 || (s[1] & 0xC0) != 0x80 || (s[2] & 0xC0) != 0x80) return 0;
        if (b0 == 0xE0 && s[1] < 0xA0) return 0; /* overlong */
        if (b0 == 0xED && s[1] >= 0xA0) return 0; /* UTF-16 surrogate */
        *cp = ((uint32_t)(b0 & 0x0F) << 12) | ((uint32_t)(s[1] & 0x3F) << 6) |
              (uint32_t)(s[2] & 0x3F);
        return 3;
    }
    if (b0 >= 0xF0 && b0 <= 0xF4) {
        if (len < 4 || (s[1] & 0xC0) != 0x80 || (s[2] & 0xC0) != 0x80 || (s[3] & 0xC0) != 0x80) {
            return 0;
        }
        if (b0 == 0xF0 && s[1] < 0x90) return 0; /* overlong */
        if (b0 == 0xF4 && s[1] > 0x8F) return 0; /* > U+10FFFF */
        *cp = ((uint32_t)(b0 & 0x07) << 18) | ((uint32_t)(s[1] & 0x3F) << 12) |
              ((uint32_t)(s[2] & 0x3F) << 6) | (uint32_t)(s[3] & 0x3F);
        return 4;
    }
    return 0;
}

bool lj_utf8_valid(const uint8_t *s, size_t len)
{
    size_t i = 0;
    while (i < len) {
        if (s[i] < 0x80) {
            i++;
            continue;
        }
        uint32_t cp;
        size_t n = lj_utf8_decode(s + i, len - i, &cp);
        if (n == 0) return false;
        i += n;
    }
    return true;
}

static size_t utf8_encode(uint32_t cp, uint8_t out[4])
{
    if (cp < 0x80) {
        out[0] = (uint8_t)cp;
        return 1;
    }
    if (cp < 0x800) {
        out[0] = (uint8_t)(0xC0 | (cp >> 6));
        out[1] = (uint8_t)(0x80 | (cp & 0x3F));
        return 2;
    }
    if (cp < 0x10000) {
        out[0] = (uint8_t)(0xE0 | (cp >> 12));
        out[1] = (uint8_t)(0x80 | ((cp >> 6) & 0x3F));
        out[2] = (uint8_t)(0x80 | (cp & 0x3F));
        return 3;
    }
    out[0] = (uint8_t)(0xF0 | (cp >> 18));
    out[1] = (uint8_t)(0x80 | ((cp >> 12) & 0x3F));
    out[2] = (uint8_t)(0x80 | ((cp >> 6) & 0x3F));
    out[3] = (uint8_t)(0x80 | (cp & 0x3F));
    return 4;
}

/* Exact ECMAScript String.prototype.trim() whitespace (includes U+FEFF, excludes U+0085). */
bool lj_is_js_trim_space(uint32_t cp)
{
    if (cp == 0x20 || (cp >= 0x09 && cp <= 0x0D)) return true;
    if (cp < 0xA0) return false;
    if (cp == 0xA0 || cp == 0x1680 || cp == 0x2028 || cp == 0x2029 ||
        cp == 0x202F || cp == 0x205F || cp == 0x3000 || cp == 0xFEFF) {
        return true;
    }
    return cp >= 0x2000 && cp <= 0x200A;
}

void lj_js_trim(const uint8_t *s, size_t len, const uint8_t **out_ptr, size_t *out_len)
{
    size_t start = 0;
    while (start < len) {
        uint32_t cp;
        size_t n = lj_utf8_decode(s + start, len - start, &cp);
        if (n == 0 || !lj_is_js_trim_space(cp)) break;
        start += n;
    }
    size_t end = start;
    size_t pos = start;
    while (pos < len) {
        uint32_t cp;
        size_t n = lj_utf8_decode(s + pos, len - pos, &cp);
        if (n == 0) {
            end = len;
            break;
        }
        pos += n;
        if (!lj_is_js_trim_space(cp)) end = pos;
    }
    *out_ptr = s + start;
    *out_len = end - start;
}

/* ---- Exact shortest-roundtrip IEEE-754 double formatter (Dragon4, |f| <= 2^53-1) ---- */

#define BI_LIMBS 28

typedef struct {
    uint32_t w[BI_LIMBS];
    int n;
} bi_t;

static void bi_set_u64(bi_t *a, uint64_t v)
{
    a->w[0] = (uint32_t)v;
    a->w[1] = (uint32_t)(v >> 32);
    a->n = a->w[1] ? 2 : (a->w[0] ? 1 : 0);
}

static void bi_mul_u32(bi_t *a, uint32_t m)
{
    uint64_t carry = 0;
    for (int i = 0; i < a->n; i++) {
        uint64_t p = (uint64_t)a->w[i] * m + carry;
        a->w[i] = (uint32_t)p;
        carry = p >> 32;
    }
    if (carry && a->n < BI_LIMBS) a->w[a->n++] = (uint32_t)carry;
}

static void bi_mul_pow5(bi_t *a, int p)
{
    static const uint32_t p5[14] = {
        1u, 5u, 25u, 125u, 625u, 3125u, 15625u, 78125u,
        390625u, 1953125u, 9765625u, 48828125u, 244140625u, 1220703125u
    };
    while (p >= 13) {
        bi_mul_u32(a, p5[13]);
        p -= 13;
    }
    if (p > 0) bi_mul_u32(a, p5[p]);
}

static void bi_shl(bi_t *a, int bits)
{
    if (a->n == 0 || bits <= 0) return;
    int ws = bits >> 5;
    int bs = bits & 31;
    int old_n = a->n;
    if (bs == 0) {
        for (int i = old_n - 1; i >= 0; i--) {
            if (i + ws < BI_LIMBS) a->w[i + ws] = a->w[i];
        }
        for (int i = 0; i < ws && i < BI_LIMBS; i++) a->w[i] = 0;
        a->n = (old_n + ws < BI_LIMBS) ? old_n + ws : BI_LIMBS;
        return;
    }
    uint32_t carry = a->w[old_n - 1] >> (32 - bs);
    if (carry && old_n + ws < BI_LIMBS) {
        a->w[old_n + ws] = carry;
        a->n = old_n + ws + 1;
    } else {
        a->n = (old_n + ws < BI_LIMBS) ? old_n + ws : BI_LIMBS;
    }
    for (int i = old_n - 1; i >= 1; i--) {
        if (i + ws < BI_LIMBS) {
            a->w[i + ws] = (a->w[i] << bs) | (a->w[i - 1] >> (32 - bs));
        }
    }
    if (ws < BI_LIMBS) a->w[ws] = a->w[0] << bs;
    for (int i = 0; i < ws && i < BI_LIMBS; i++) a->w[i] = 0;
}

static int bi_cmp(const bi_t *a, const bi_t *b)
{
    if (a->n != b->n) return a->n < b->n ? -1 : 1;
    for (int i = a->n - 1; i >= 0; i--) {
        if (a->w[i] != b->w[i]) return a->w[i] < b->w[i] ? -1 : 1;
    }
    return 0;
}

static void bi_add(bi_t *dst, const bi_t *a, const bi_t *b)
{
    int maxn = a->n > b->n ? a->n : b->n;
    uint64_t carry = 0;
    for (int i = 0; i < maxn; i++) {
        uint64_t av = i < a->n ? a->w[i] : 0;
        uint64_t bv = i < b->n ? b->w[i] : 0;
        uint64_t s = av + bv + carry;
        dst->w[i] = (uint32_t)s;
        carry = s >> 32;
    }
    if (carry && maxn < BI_LIMBS) dst->w[maxn++] = (uint32_t)carry;
    dst->n = maxn;
}

static void bi_sub(bi_t *a, const bi_t *b)
{
    uint64_t borrow = 0;
    for (int i = 0; i < a->n; i++) {
        uint64_t av = a->w[i];
        uint64_t bv = (i < b->n ? (uint64_t)b->w[i] : 0) + borrow;
        if (av < bv) {
            a->w[i] = (uint32_t)((UINT64_C(1) << 32) + av - bv);
            borrow = 1;
        } else {
            a->w[i] = (uint32_t)(av - bv);
            borrow = 0;
        }
    }
    while (a->n > 0 && a->w[a->n - 1] == 0) a->n--;
}

static size_t format_i64(int64_t v, char *out)
{
    char tmp[24];
    size_t n = 0;
    uint64_t u;
    bool neg = v < 0;
    u = neg ? (uint64_t)(-(v + 1)) + 1ULL : (uint64_t)v;
    do {
        tmp[n++] = (char)('0' + (u % 10u));
        u /= 10u;
    } while (u != 0);
    size_t pos = 0;
    if (neg) out[pos++] = '-';
    while (n > 0) out[pos++] = tmp[--n];
    return pos;
}

/* Kept noinline so bigint arrays never sit on lj_write_canonical's stack frame. */
#if defined(__GNUC__) || defined(__clang__)
__attribute__((noinline))
#endif
static size_t dragon4_non_int(double v, bool neg, char *out)
{
    uint64_t bits;
    memcpy(&bits, &v, sizeof(bits));
    int raw_exp = (int)((bits >> 52) & 0x7FFu);
    uint64_t raw_frac = bits & ((UINT64_C(1) << 52) - 1u);

    uint64_t m;
    int e2;
    bool is_pow2;
    if (raw_exp == 0) {
        m = raw_frac;
        e2 = -1074;
        is_pow2 = false;
    } else {
        m = (UINT64_C(1) << 52) | raw_frac;
        e2 = raw_exp - 1075;
        is_pow2 = (raw_frac == 0 && raw_exp > 1);
    }

    int k = -e2; /* 1 <= k <= 1074 because v is not an integer */
    bool even = (m & 1u) == 0;

    int msb = 0;
    for (uint64_t t = m; t > 1; t >>= 1) msb++;
    /* Floor estimate of log10(v) accurate within +-1; exact adjustment below. */
    int log2_v = e2 + msb;
    int exp10 = (log2_v >= 0) ? (log2_v * 30103) / 100000
                              : -(((-log2_v) * 30103 + 99999) / 100000);

    bi_t num, den, mp, mm, tmp;
    bi_set_u64(&num, m * 4u);
    bi_set_u64(&mp, 2u);
    bi_set_u64(&mm, is_pow2 ? 1u : 2u);

    if (exp10 < 0) {
        int p = -exp10;
        bi_mul_pow5(&num, p);
        bi_mul_pow5(&mp, p);
        bi_mul_pow5(&mm, p);
        bi_set_u64(&den, 1u);
        bi_shl(&den, k + 2 - p);
    } else {
        bi_set_u64(&den, 1u);
        bi_mul_pow5(&den, exp10);
        bi_shl(&den, k + 2 + exp10);
    }

    /* Adjust exp10 so den <= num + mp < 10*den (matching even inclusivity). */
    for (;;) {
        bi_add(&tmp, &num, &mp);
        int c2 = bi_cmp(&tmp, &den);
        if (even ? (c2 < 0) : (c2 <= 0)) {
            exp10--;
            bi_mul_u32(&num, 10u);
            bi_mul_u32(&mp, 10u);
            bi_mul_u32(&mm, 10u);
            continue;
        }
        /* Compare num + mp against 10 * den using only 5 bi_t locals. */
        bi_mul_u32(&den, 10u);
        int c = bi_cmp(&tmp, &den);
        if (even ? (c >= 0) : (c > 0)) {
            exp10++;
            continue;
        }
        /* Undo den *= 10 cleanly via exact division by 10. */
        uint64_t rem = 0;
        for (int i = den.n - 1; i >= 0; i--) {
            uint64_t cur = (rem << 32) | den.w[i];
            den.w[i] = (uint32_t)(cur / 10u);
            rem = cur % 10u;
        }
        while (den.n > 0 && den.w[den.n - 1] == 0) den.n--;
        break;
    }

    char digits[20];
    int nd = 0;
    for (;;) {
        int q = 0;
        while (bi_cmp(&num, &den) >= 0) {
            bi_sub(&num, &den);
            q++;
        }
        int cl = bi_cmp(&num, &mm);
        bool low = even ? (cl <= 0) : (cl < 0);
        bi_add(&tmp, &num, &mp);
        int ch = bi_cmp(&tmp, &den);
        bool high = even ? (ch >= 0) : (ch > 0);
        if (!low && !high) {
            digits[nd++] = (char)('0' + q);
            bi_mul_u32(&num, 10u);
            bi_mul_u32(&mp, 10u);
            bi_mul_u32(&mm, 10u);
        } else {
            if (low && !high) {
                digits[nd++] = (char)('0' + q);
            } else if (!low && high) {
                digits[nd++] = (char)('0' + q + 1);
            } else {
                bi_shl(&num, 1);
                int cm = bi_cmp(&num, &den);
                if (cm < 0) digits[nd++] = (char)('0' + q);
                else if (cm > 0) digits[nd++] = (char)('0' + q + 1);
                else digits[nd++] = (char)('0' + ((q & 1) ? q + 1 : q));
            }
            break;
        }
    }

    size_t pos = 0;
    if (neg) out[pos++] = '-';
    if (exp10 >= -6 && exp10 < 21) {
        if (exp10 < 0) {
            out[pos++] = '0';
            out[pos++] = '.';
            for (int i = 0; i < -exp10 - 1; i++) out[pos++] = '0';
            memcpy(out + pos, digits, (size_t)nd);
            pos += (size_t)nd;
        } else {
            int int_d = exp10 + 1;
            if (int_d >= nd) {
                memcpy(out + pos, digits, (size_t)nd);
                pos += (size_t)nd;
                for (int i = nd; i < int_d; i++) out[pos++] = '0';
            } else {
                memcpy(out + pos, digits, (size_t)int_d);
                pos += (size_t)int_d;
                out[pos++] = '.';
                memcpy(out + pos, digits + int_d, (size_t)(nd - int_d));
                pos += (size_t)(nd - int_d);
            }
        }
    } else {
        out[pos++] = digits[0];
        if (nd > 1) {
            out[pos++] = '.';
            memcpy(out + pos, digits + 1, (size_t)(nd - 1));
            pos += (size_t)(nd - 1);
        }
        out[pos++] = 'e';
        out[pos++] = '-';
        pos += format_i64((int64_t)(-exp10), out + pos);
    }
    return pos;
}

bool lj_format_double(double f, char *out, size_t out_cap, size_t *out_len)
{
    if (out_len) *out_len = 0;
    if (isnan(f) || isinf(f) || fabs(f) > (double)LINK_JSON_MAX_SAFE_INT) return false;
    char buf[32];
    size_t len;
    if (f == 0.0) {
        buf[0] = '0';
        len = 1;
    } else if (trunc(f) == f) {
        len = format_i64((int64_t)f, buf);
    } else {
        len = dragon4_non_int(fabs(f), f < 0.0, buf);
    }
    if (out) {
        if (len > out_cap) return false;
        memcpy(out, buf, len);
    }
    if (out_len) *out_len = len;
    return true;
}

/* ---- Canonical string formatting ---- */

bool lj_format_string(const uint8_t *s, size_t s_len, uint8_t *out, size_t out_cap, size_t *out_len)
{
    static const char hex[] = "0123456789abcdef";
    if (out_len) *out_len = 0;
    if ((s_len > 0 && !s) || !lj_utf8_valid(s, s_len)) return false;
    size_t pos = 0;
#define EMIT_B(ch) do { \
    if (out) { if (pos >= out_cap) return false; out[pos] = (uint8_t)(ch); } \
    if (pos == SIZE_MAX) return false; \
    pos++; \
} while (0)
    EMIT_B('"');
    for (size_t i = 0; i < s_len; i++) {
        uint8_t c = s[i];
        switch (c) {
        case '"':  EMIT_B('\\'); EMIT_B('"'); break;
        case '\\': EMIT_B('\\'); EMIT_B('\\'); break;
        case '\b': EMIT_B('\\'); EMIT_B('b'); break;
        case '\f': EMIT_B('\\'); EMIT_B('f'); break;
        case '\n': EMIT_B('\\'); EMIT_B('n'); break;
        case '\r': EMIT_B('\\'); EMIT_B('r'); break;
        case '\t': EMIT_B('\\'); EMIT_B('t'); break;
        default:
            if (c < 0x20) {
                EMIT_B('\\'); EMIT_B('u'); EMIT_B('0'); EMIT_B('0');
                EMIT_B(hex[c >> 4]); EMIT_B(hex[c & 0x0F]);
            } else {
                EMIT_B(c);
            }
            break;
        }
    }
    EMIT_B('"');
#undef EMIT_B
    if (out_len) *out_len = pos;
    return true;
}

/* ---- Iterative strict RFC 8259 JSON parser ---- */

typedef struct {
    uint16_t container_idx;
    uint16_t head;
    uint16_t tail;
    uint16_t count;
    uint8_t is_obj;
} parse_frame_t;

static int cmp_key_bytes(const lj_doc_t *doc, uint32_t a_idx, uint32_t b_idx)
{
    const lj_val_t *a = &doc->vals[a_idx];
    const lj_val_t *b = &doc->vals[b_idx];
    size_t min_len = a->key_len < b->key_len ? a->key_len : b->key_len;
    int r = min_len ? memcmp(doc->str_buf + a->key_off, doc->str_buf + b->key_off, min_len) : 0;
    if (r != 0) return r;
    if (a->key_len < b->key_len) return -1;
    if (a->key_len > b->key_len) return 1;
    return 0;
}

/* O(n log n) worst-case, O(1) stack heapsort of object member indices by UTF-8 key order. */
static void sort_obj_members(const lj_doc_t *doc, uint16_t *arr, uint32_t n)
{
    if (n <= 1) return;
    /* Sift-down macro inline via small loop. */
    for (uint32_t start = n / 2; start > 0; start--) {
        uint32_t root = start - 1;
        for (;;) {
            uint32_t child = root * 2 + 1;
            if (child >= n) break;
            if (child + 1 < n && cmp_key_bytes(doc, arr[child], arr[child + 1]) < 0) child++;
            if (cmp_key_bytes(doc, arr[root], arr[child]) < 0) {
                uint16_t t = arr[root]; arr[root] = arr[child]; arr[child] = t;
                root = child;
            } else {
                break;
            }
        }
    }
    for (uint32_t end = n - 1; end > 0; end--) {
        uint16_t t = arr[end]; arr[end] = arr[0]; arr[0] = t;
        uint32_t root = 0;
        for (;;) {
            uint32_t child = root * 2 + 1;
            if (child >= end) break;
            if (child + 1 < end && cmp_key_bytes(doc, arr[child], arr[child + 1]) < 0) child++;
            if (cmp_key_bytes(doc, arr[root], arr[child]) < 0) {
                uint16_t tmp = arr[root]; arr[root] = arr[child]; arr[child] = tmp;
                root = child;
            } else {
                break;
            }
        }
    }
}

static int hex_val(uint8_t c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

static bool read_hex4(const uint8_t *raw, size_t len, size_t *pos, uint32_t *out)
{
    if (len - *pos < 4u) return false;
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
        int h = hex_val(raw[(*pos)++]);
        if (h < 0) return false;
        v = (v << 4) | (uint32_t)h;
    }
    *out = v;
    return true;
}

static void skip_ws(const uint8_t *raw, size_t len, size_t *pos)
{
    while (*pos < len) {
        uint8_t c = raw[*pos];
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') (*pos)++;
        else break;
    }
}

static bool parse_string(const uint8_t *raw, size_t len, size_t *pos,
                         lj_doc_t *doc, uint32_t *out_off, uint32_t *out_len)
{
    if (*pos >= len || raw[*pos] != '"') return false;
    (*pos)++;
    uint32_t start_off = (uint32_t)doc->str_len;
    while (*pos < len) {
        uint8_t c = raw[*pos];
        if (c == '"') {
            (*pos)++;
            *out_off = start_off;
            *out_len = (uint32_t)(doc->str_len - start_off);
            return true;
        }
        if (c < 0x20) return false;
        if (c != '\\') {
            if (doc->str_len >= doc->str_cap) return false;
            doc->str_buf[doc->str_len++] = c;
            (*pos)++;
            continue;
        }
        (*pos)++;
        if (*pos >= len) return false;
        uint8_t esc = raw[(*pos)++];
        uint8_t rep = 0;
        switch (esc) {
        case '"':  rep = '"'; break;
        case '\\': rep = '\\'; break;
        case '/':  rep = '/'; break;
        case 'b':  rep = '\b'; break;
        case 'f':  rep = '\f'; break;
        case 'n':  rep = '\n'; break;
        case 'r':  rep = '\r'; break;
        case 't':  rep = '\t'; break;
        case 'u': {
            uint32_t u;
            if (!read_hex4(raw, len, pos, &u)) return false;
            if (u >= 0xDC00u && u <= 0xDFFFu) return false;
            uint32_t cp = u;
            if (u >= 0xD800u && u <= 0xDBFFu) {
                if (len - *pos < 2u || raw[*pos] != '\\' || raw[*pos + 1] != 'u') return false;
                *pos += 2;
                uint32_t lo;
                if (!read_hex4(raw, len, pos, &lo)) return false;
                if (lo < 0xDC00u || lo > 0xDFFFu) return false;
                cp = 0x10000u + (((u - 0xD800u) << 10) | (lo - 0xDC00u));
            }
            uint8_t enc[4];
            size_t en = utf8_encode(cp, enc);
            if (en > doc->str_cap - doc->str_len) return false;
            memcpy(doc->str_buf + doc->str_len, enc, en);
            doc->str_len += en;
            continue;
        }
        default:
            return false;
        }
        if (doc->str_len >= doc->str_cap) return false;
        doc->str_buf[doc->str_len++] = rep;
    }
    return false;
}

static bool parse_number(const uint8_t *raw, size_t len, size_t *pos, lj_doc_t *doc, lj_val_t *v)
{
    size_t start = *pos;
    bool neg = false;
    if (*pos < len && raw[*pos] == '-') {
        neg = true;
        (*pos)++;
    }
    if (*pos >= len) return false;
    if (raw[*pos] == '0') {
        (*pos)++;
    } else if (raw[*pos] >= '1' && raw[*pos] <= '9') {
        (*pos)++;
        while (*pos < len && raw[*pos] >= '0' && raw[*pos] <= '9') (*pos)++;
    } else {
        return false;
    }
    bool is_float = false;
    if (*pos < len && raw[*pos] == '.') {
        is_float = true;
        (*pos)++;
        if (*pos >= len || raw[*pos] < '0' || raw[*pos] > '9') return false;
        while (*pos < len && raw[*pos] >= '0' && raw[*pos] <= '9') (*pos)++;
    }
    if (*pos < len && (raw[*pos] == 'e' || raw[*pos] == 'E')) {
        is_float = true;
        (*pos)++;
        if (*pos < len && (raw[*pos] == '+' || raw[*pos] == '-')) (*pos)++;
        if (*pos >= len || raw[*pos] < '0' || raw[*pos] > '9') return false;
        while (*pos < len && raw[*pos] >= '0' && raw[*pos] <= '9') (*pos)++;
    }
    size_t nlen = *pos - start;
    if (!is_float) {
        size_t i = start + (neg ? 1 : 0);
        uint64_t acc = 0;
        for (; i < *pos; i++) {
            uint64_t d = (uint64_t)(raw[i] - '0');
            if (acc > ((uint64_t)LINK_JSON_MAX_SAFE_INT - d) / 10u) return false;
            acc = acc * 10u + d;
        }
        v->type = LJ_INT;
        v->u.ival = (acc == 0) ? 0 : (neg ? -(int64_t)acc : (int64_t)acc);
        return true;
    }
    /* str_buf has raw_len + 1 bytes and doc->str_len <= start, so nlen + 1 fits in the tail. */
    if (nlen > doc->str_cap - doc->str_len) return false;
    char *nbuf = (char *)(doc->str_buf + doc->str_len);
    memcpy(nbuf, raw + start, nlen);
    nbuf[nlen] = '\0';
    errno = 0;
    char *end = NULL;
    double f = strtod(nbuf, &end);
    if (end != nbuf + nlen || isnan(f) || isinf(f) || fabs(f) > (double)LINK_JSON_MAX_SAFE_INT) {
        return false;
    }
    if (f == 0.0) {
        v->type = LJ_INT;
        v->u.ival = 0;
    } else if (trunc(f) == f) {
        v->type = LJ_INT;
        v->u.ival = (int64_t)f;
    } else {
        v->type = LJ_FLOAT;
        v->u.fval = f;
    }
    return true;
}

static bool ws_align(uint8_t **ptr, size_t *rem, size_t align)
{
    uintptr_t addr = (uintptr_t)(*ptr);
    size_t mis = (size_t)(addr & (align - 1u));
    size_t pad = mis ? (align - mis) : 0u;
    if (pad > *rem) return false;
    *ptr += pad;
    *rem -= pad;
    return true;
}

static uint8_t *ws_take(uint8_t **ptr, size_t *rem, size_t bytes, size_t align)
{
    if (!ws_align(ptr, rem, align) || bytes > *rem) return NULL;
    uint8_t *out = *ptr;
    *ptr += bytes;
    *rem -= bytes;
    return out;
}

static uint32_t alloc_val(lj_doc_t *doc, size_t val_region_end)
{
    if (doc->val_count >= doc->val_cap) return LINK_JSON_NONE;
    size_t used_bytes = (size_t)(doc->val_count + 1u) * sizeof(lj_val_t);
    size_t elem_bytes = (size_t)doc->elem_used * sizeof(uint16_t);
    if (used_bytes > val_region_end || elem_bytes > val_region_end - used_bytes) {
        return LINK_JSON_NONE;
    }
    uint32_t idx = doc->val_count++;
    memset(&doc->vals[idx], 0, sizeof(lj_val_t));
    doc->vals[idx].next = LJ_NEXT_NONE;
    return idx;
}

static lj_err_t finalize_container(lj_doc_t *doc, parse_frame_t *fr, size_t val_region_end)
{
    lj_val_t *cv = &doc->vals[fr->container_idx];
    if (fr->count == 0) {
        cv->u.list.first = 0;
        cv->u.list.count = 0;
        return LJ_OK;
    }
    if (fr->count > doc->elem_cap - doc->elem_used) return LJ_ERR_NO_SPACE;
    size_t used_bytes = (size_t)doc->val_count * sizeof(lj_val_t);
    size_t new_elem_used = (size_t)doc->elem_used + (size_t)fr->count;
    size_t elem_bytes = new_elem_used * sizeof(uint16_t);
    if (used_bytes > val_region_end || elem_bytes > val_region_end - used_bytes) {
        return LJ_ERR_NO_SPACE;
    }
    uint32_t base = doc->elem_cap - (uint32_t)new_elem_used;
    doc->elem_used = (uint32_t)new_elem_used;
    uint16_t cur = fr->head;
    for (uint32_t i = 0; i < fr->count; i++) {
        doc->elems[base + i] = cur;
        cur = doc->vals[cur].next;
    }
    if (fr->is_obj) {
        sort_obj_members(doc, &doc->elems[base], fr->count);
        for (uint32_t i = 1; i < fr->count; i++) {
            if (cmp_key_bytes(doc, doc->elems[base + i - 1], doc->elems[base + i]) == 0) {
                return LJ_ERR_INVALID; /* duplicate key */
            }
        }
    }
    cv->u.list.first = base;
    cv->u.list.count = fr->count;
    return LJ_OK;
}

void lj_doc_release(lj_doc_t *doc)
{
    if (!doc) return;
    if (doc->str_buf) lj_zeroize(doc->str_buf, doc->str_cap + 1u);
    if (doc->vals && doc->val_count > 0) {
        lj_zeroize(doc->vals, (size_t)doc->val_count * sizeof(lj_val_t));
    }
    if (doc->elems && doc->elem_used > 0 && doc->elem_used <= doc->elem_cap) {
        lj_zeroize(doc->elems + (doc->elem_cap - doc->elem_used),
                   (size_t)doc->elem_used * sizeof(uint16_t));
    }
    memset(doc, 0, sizeof(*doc));
    doc->root = LINK_JSON_NONE;
}

size_t lj_workspace_bytes(size_t max_raw_len, uint32_t max_values)
{
    size_t frames_bytes = sizeof(parse_frame_t) * LINK_JSON_MAX_DEPTH;
    size_t frames_pad = alignof(parse_frame_t) - 1u;
    size_t str_bytes = max_raw_len + 1u;
    size_t vals_pad = alignof(lj_val_t) - 1u;
    size_t vals_bytes = (size_t)max_values * sizeof(lj_val_t);
    size_t elems_bytes = (max_values > 0 ? (size_t)(max_values - 1u) : 0u) * sizeof(uint16_t);
    size_t tail_pad = sizeof(uint16_t) - 1u;
    return frames_bytes + frames_pad + str_bytes + vals_pad + vals_bytes + elems_bytes + tail_pad;
}

/* Strict RFC 8259 JSON parser error-precedence rule (shared by Node, Go and C):
 * 1. Leading UTF-8 BOM and full-input UTF-8 validity are checked first (LJ_ERR_INVALID / bad_seal).
 * 2. Tokens are scanned in input order; on entering each value, the value cap
 *    (max_values -> LJ_ERR_TOO_LARGE / too_large) is checked before nesting depth and
 *    token/number/string syntax (LJ_ERR_INVALID / bad_seal).
 * 3. Duplicate object keys are reported when that object closes ('}'), after its members' values
 *    have been parsed (LJ_ERR_INVALID / bad_seal).
 * 4. Trailing data and root-type checks run after the root value closes (LJ_ERR_INVALID / bad_seal). */
lj_err_t lj_parse_ex(const uint8_t *raw, size_t raw_len, void *workspace, size_t ws_cap,
                     uint32_t max_values, bool require_object, lj_doc_t *doc)
{
    _Static_assert(sizeof(lj_val_t) == 16u, "lj_val_t packed");
    _Static_assert(alignof(lj_val_t) >= alignof(uint16_t), "lj_val_t align");
    _Static_assert((alignof(lj_val_t) % alignof(uint16_t)) == 0, "lj_val_t align mult");

    if (doc) {
        memset(doc, 0, sizeof(*doc));
        doc->root = LINK_JSON_NONE;
    }
    if (!raw || !workspace || !doc || raw_len == 0 || raw_len > UINT16_MAX) {
        return LJ_ERR_INVALID;
    }
    if (raw_len >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF) return LJ_ERR_INVALID;
    if (!lj_utf8_valid(raw, raw_len)) return LJ_ERR_INVALID;

    /* Workspace layout (every typed region aligned by absolute address):
     *   parse_frame_t frames[LINK_JSON_MAX_DEPTH]
     *   uint8_t str_buf[raw_len + 1] (decoded strings + NUL-terminated float scratch)
     *   aligned lj_val_t[] growing up, uint16_t elems[] growing down */
    uint8_t *cur = (uint8_t *)workspace;
    size_t rem = ws_cap;
    size_t frames_bytes = sizeof(parse_frame_t) * LINK_JSON_MAX_DEPTH;
    parse_frame_t *frames = (parse_frame_t *)ws_take(&cur, &rem, frames_bytes, alignof(parse_frame_t));
    if (!frames) return LJ_ERR_NO_SPACE;
    uint8_t *str_buf = ws_take(&cur, &rem, raw_len + 1u, 1u);
    if (!str_buf) return LJ_ERR_NO_SPACE;
    if (!ws_align(&cur, &rem, alignof(lj_val_t))) return LJ_ERR_NO_SPACE;
    size_t val_region_bytes = rem - (rem % sizeof(uint16_t));
    if (val_region_bytes < sizeof(lj_val_t)) return LJ_ERR_NO_SPACE;

    size_t val_cap_sz = val_region_bytes / sizeof(lj_val_t);
    size_t elem_cap_sz = val_region_bytes / sizeof(uint16_t);
    if (val_cap_sz > UINT16_MAX) val_cap_sz = UINT16_MAX;
    if (elem_cap_sz > UINT32_MAX) elem_cap_sz = UINT32_MAX;

    doc->str_buf = str_buf;
    doc->str_cap = raw_len;
    doc->vals = (lj_val_t *)cur;
    doc->val_cap = (uint32_t)val_cap_sz;
    doc->elems = (uint16_t *)cur;
    doc->elem_cap = (uint32_t)elem_cap_sz;

    size_t pos = 0;
    int depth = 0;
    uint32_t pend_koff = 0, pend_klen = 0;
    bool have_pend_key = false;
    lj_err_t err = LJ_ERR_INVALID;

    /* State machine:
     *   ST_VAL: expecting a JSON value (at root or after '[' / ',' / ':')
     *   ST_AFTER_VAL: just completed a value; expecting ',' or closing '}' / ']' or EOF */
    enum { ST_VAL, ST_AFTER_VAL } st = ST_VAL;

    for (;;) {
        if (st == ST_VAL) {
            skip_ws(raw, raw_len, &pos);
            if (pos >= raw_len) goto fail;
            if (max_values > 0 && doc->val_count >= max_values) {
                err = LJ_ERR_TOO_LARGE;
                goto fail;
            }
            uint8_t c = raw[pos];
            uint32_t idx = alloc_val(doc, val_region_bytes);
            if (idx == LINK_JSON_NONE) {
                err = LJ_ERR_NO_SPACE;
                goto fail;
            }
            if (have_pend_key) {
                doc->vals[idx].key_off = (uint16_t)pend_koff;
                doc->vals[idx].key_len = (uint16_t)pend_klen;
                have_pend_key = false;
            }
            if (depth == 0) {
                doc->root = idx;
            } else {
                parse_frame_t *pf = &frames[depth - 1];
                if (pf->count == 0) pf->head = (uint16_t)idx;
                else doc->vals[pf->tail].next = (uint16_t)idx;
                pf->tail = (uint16_t)idx;
                pf->count++;
            }

            if (c == '{' || c == '[') {
                if (depth >= LINK_JSON_MAX_DEPTH) goto fail;
                bool is_obj = (c == '{');
                doc->vals[idx].type = is_obj ? LJ_OBJECT : LJ_ARRAY;
                pos++;
                skip_ws(raw, raw_len, &pos);
                if (pos < raw_len && raw[pos] == (is_obj ? '}' : ']')) {
                    pos++;
                    doc->vals[idx].u.list.first = 0;
                    doc->vals[idx].u.list.count = 0;
                    st = ST_AFTER_VAL;
                    continue;
                }
                frames[depth].container_idx = (uint16_t)idx;
                frames[depth].head = LJ_NEXT_NONE;
                frames[depth].tail = LJ_NEXT_NONE;
                frames[depth].count = 0;
                frames[depth].is_obj = is_obj ? 1u : 0u;
                depth++;
                if (is_obj) {
                    if (!parse_string(raw, raw_len, &pos, doc, &pend_koff, &pend_klen)) goto fail;
                    if (pend_koff > UINT16_MAX || pend_klen > UINT16_MAX) {
                        err = LJ_ERR_NO_SPACE;
                        goto fail;
                    }
                    skip_ws(raw, raw_len, &pos);
                    if (pos >= raw_len || raw[pos] != ':') goto fail;
                    pos++;
                    have_pend_key = true;
                }
                st = ST_VAL;
                continue;
            }
            if (c == '"') {
                doc->vals[idx].type = LJ_STRING;
                if (!parse_string(raw, raw_len, &pos, doc, &doc->vals[idx].u.str.off,
                                  &doc->vals[idx].u.str.len)) {
                    goto fail;
                }
            } else if (c == '-' || (c >= '0' && c <= '9')) {
                if (!parse_number(raw, raw_len, &pos, doc, &doc->vals[idx])) goto fail;
            } else if (c == 't' && raw_len - pos >= 4u && memcmp(raw + pos, "true", 4) == 0) {
                pos += 4;
                doc->vals[idx].type = LJ_BOOL;
                doc->vals[idx].bval = 1;
            } else if (c == 'f' && raw_len - pos >= 5u && memcmp(raw + pos, "false", 5) == 0) {
                pos += 5;
                doc->vals[idx].type = LJ_BOOL;
                doc->vals[idx].bval = 0;
            } else if (c == 'n' && raw_len - pos >= 4u && memcmp(raw + pos, "null", 4) == 0) {
                pos += 4;
                doc->vals[idx].type = LJ_NULL;
            } else {
                goto fail;
            }
            st = ST_AFTER_VAL;
        } else {
            skip_ws(raw, raw_len, &pos);
            if (depth == 0) {
                if (pos != raw_len) goto fail;
                if (require_object &&
                    (doc->root == LINK_JSON_NONE || doc->vals[doc->root].type != LJ_OBJECT)) {
                    goto fail;
                }
                lj_zeroize(frames, frames_bytes);
                return LJ_OK;
            }
            if (pos >= raw_len) goto fail;
            parse_frame_t *pf = &frames[depth - 1];
            uint8_t sep = raw[pos++];
            if (sep == (pf->is_obj ? '}' : ']')) {
                lj_err_t ferr = finalize_container(doc, pf, val_region_bytes);
                if (ferr != LJ_OK) {
                    err = ferr;
                    goto fail;
                }
                depth--;
                st = ST_AFTER_VAL;
            } else if (sep == ',') {
                if (pf->is_obj) {
                    skip_ws(raw, raw_len, &pos);
                    if (!parse_string(raw, raw_len, &pos, doc, &pend_koff, &pend_klen)) goto fail;
                    if (pend_koff > UINT16_MAX || pend_klen > UINT16_MAX) {
                        err = LJ_ERR_NO_SPACE;
                        goto fail;
                    }
                    skip_ws(raw, raw_len, &pos);
                    if (pos >= raw_len || raw[pos] != ':') goto fail;
                    pos++;
                    have_pend_key = true;
                }
                st = ST_VAL;
            } else {
                goto fail;
            }
        }
    }

fail:
    lj_zeroize(frames, frames_bytes);
    lj_doc_release(doc);
    return err;
}

bool lj_parse(const uint8_t *raw, size_t raw_len, void *workspace, size_t ws_cap, lj_doc_t *doc)
{
    return lj_parse_ex(raw, raw_len, workspace, ws_cap, 0, false, doc) == LJ_OK;
}

bool lj_parse_object(const uint8_t *raw, size_t raw_len, void *workspace, size_t ws_cap, lj_doc_t *doc)
{
    return lj_parse_ex(raw, raw_len, workspace, ws_cap, 0, true, doc) == LJ_OK;
}

/* ---- Iterative canonical JSON serializer (O(1) stack) ---- */

typedef struct {
    uint32_t idx;
    uint32_t next_child;
} write_frame_t;

static bool write_canonical_impl(const lj_doc_t *doc, uint32_t root_idx,
                                 uint8_t *out, size_t out_cap, size_t *out_len)
{
    if (out_len) *out_len = 0;
    if (!doc || root_idx == LINK_JSON_NONE || root_idx >= doc->val_count) return false;
    write_frame_t stk[LINK_JSON_MAX_DEPTH]; /* 64 * 8 = 512 bytes */
    int depth = 0;
    size_t pos = 0;

#define EMIT_BYTES(ptr, n) do { \
    size_t _n = (n); \
    if (out) { if (_n > out_cap - pos) return false; memcpy(out + pos, (ptr), _n); } \
    if (_n > SIZE_MAX - pos) return false; \
    pos += _n; \
} while (0)
#define EMIT_CH(ch) do { \
    if (out) { if (pos >= out_cap) return false; out[pos] = (uint8_t)(ch); } \
    if (pos == SIZE_MAX) return false; \
    pos++; \
} while (0)

    uint32_t cur = root_idx;
    bool have_cur = true;

    for (;;) {
        if (have_cur) {
            const lj_val_t *v = &doc->vals[cur];
            have_cur = false;
            switch (v->type) {
            case LJ_NULL:
                EMIT_BYTES("null", 4);
                break;
            case LJ_BOOL:
                if (v->bval) EMIT_BYTES("true", 4);
                else EMIT_BYTES("false", 5);
                break;
            case LJ_INT: {
                char nbuf[24];
                size_t n = format_i64(v->u.ival, nbuf);
                EMIT_BYTES(nbuf, n);
                break;
            }
            case LJ_FLOAT: {
                char nbuf[32];
                size_t n = 0;
                if (!lj_format_double(v->u.fval, nbuf, sizeof(nbuf), &n)) return false;
                EMIT_BYTES(nbuf, n);
                break;
            }
            case LJ_STRING: {
                size_t n = 0;
                if (!lj_format_string(doc->str_buf + v->u.str.off, v->u.str.len,
                                      out ? out + pos : NULL,
                                      out && pos <= out_cap ? out_cap - pos : 0, &n)) {
                    return false;
                }
                if (n > SIZE_MAX - pos) return false;
                pos += n;
                break;
            }
            case LJ_ARRAY:
            case LJ_OBJECT: {
                bool is_obj = (v->type == LJ_OBJECT);
                EMIT_CH(is_obj ? '{' : '[');
                if (v->u.list.count == 0) {
                    EMIT_CH(is_obj ? '}' : ']');
                    break;
                }
                if (depth >= LINK_JSON_MAX_DEPTH) return false;
                stk[depth].idx = cur;
                stk[depth].next_child = 0;
                depth++;
                break;
            }
            default:
                return false;
            }
        }

        if (depth == 0) break;
        write_frame_t *fr = &stk[depth - 1];
        const lj_val_t *cv = &doc->vals[fr->idx];
        bool is_obj = (cv->type == LJ_OBJECT);
        if (fr->next_child >= cv->u.list.count) {
            EMIT_CH(is_obj ? '}' : ']');
            depth--;
            continue;
        }
        if (fr->next_child > 0) EMIT_CH(',');
        uint32_t child = doc->elems[cv->u.list.first + fr->next_child++];
        if (is_obj) {
            const lj_val_t *mv = &doc->vals[child];
            size_t kn = 0;
            if (!lj_format_string(doc->str_buf + mv->key_off, mv->key_len,
                                  out ? out + pos : NULL,
                                  out && pos <= out_cap ? out_cap - pos : 0, &kn)) {
                return false;
            }
            if (kn > SIZE_MAX - pos) return false;
            pos += kn;
            EMIT_CH(':');
        }
        cur = child;
        have_cur = true;
    }

#undef EMIT_BYTES
#undef EMIT_CH
    if (out_len) *out_len = pos;
    return true;
}

bool lj_write_canonical(const lj_doc_t *doc, uint32_t idx, uint8_t *out, size_t out_cap, size_t *out_len)
{
    if (!out) return false;
    return write_canonical_impl(doc, idx, out, out_cap, out_len);
}

bool lj_canonical_len(const lj_doc_t *doc, uint32_t idx, size_t *out_len)
{
    return write_canonical_impl(doc, idx, NULL, 0, out_len);
}

lj_err_t lj_canonicalize_ex(const uint8_t *raw, size_t raw_len, bool require_object,
                            uint32_t max_values, void *workspace, size_t ws_cap,
                            uint8_t *out, size_t out_cap, size_t *out_len)
{
    lj_doc_t doc;
    lj_err_t err = lj_parse_ex(raw, raw_len, workspace, ws_cap, max_values, require_object, &doc);
    if (err != LJ_OK) return err;
    bool ok = lj_write_canonical(&doc, doc.root, out, out_cap, out_len);
    lj_doc_release(&doc);
    return ok ? LJ_OK : LJ_ERR_NO_SPACE;
}

bool lj_canonicalize(const uint8_t *raw, size_t raw_len, bool require_object,
                     void *workspace, size_t ws_cap,
                     uint8_t *out, size_t out_cap, size_t *out_len)
{
    return lj_canonicalize_ex(raw, raw_len, require_object, 0, workspace, ws_cap,
                              out, out_cap, out_len) == LJ_OK;
}

/* ---- Lookup helpers ---- */

const lj_val_t *lj_val(const lj_doc_t *doc, uint32_t idx)
{
    if (!doc || idx == LINK_JSON_NONE || idx >= doc->val_count) return NULL;
    return &doc->vals[idx];
}

const uint8_t *lj_str_ptr(const lj_doc_t *doc, uint32_t off)
{
    return doc->str_buf + off;
}

uint32_t lj_obj_get(const lj_doc_t *doc, uint32_t obj_idx, const char *key, size_t key_len)
{
    const lj_val_t *ov = lj_val(doc, obj_idx);
    if (!ov || ov->type != LJ_OBJECT || ov->u.list.count == 0) return LINK_JSON_NONE;
    uint32_t lo = 0, hi = ov->u.list.count;
    while (lo < hi) {
        uint32_t mid = lo + (hi - lo) / 2;
        uint32_t cidx = doc->elems[ov->u.list.first + mid];
        const lj_val_t *mv = &doc->vals[cidx];
        size_t min_len = mv->key_len < key_len ? mv->key_len : key_len;
        int r = min_len ? memcmp(doc->str_buf + mv->key_off, key, min_len) : 0;
        if (r == 0) {
            if (mv->key_len < key_len) r = -1;
            else if (mv->key_len > key_len) r = 1;
            else return cidx;
        }
        if (r < 0) lo = mid + 1;
        else hi = mid;
    }
    return LINK_JSON_NONE;
}

uint32_t lj_obj_get_cstr(const lj_doc_t *doc, uint32_t obj_idx, const char *key)
{
    return lj_obj_get(doc, obj_idx, key, strlen(key));
}

uint32_t lj_arr_get(const lj_doc_t *doc, uint32_t arr_idx, uint32_t i)
{
    const lj_val_t *av = lj_val(doc, arr_idx);
    if (!av || av->type != LJ_ARRAY || i >= av->u.list.count) return LINK_JSON_NONE;
    return doc->elems[av->u.list.first + i];
}

bool lj_str_eq_cstr(const lj_doc_t *doc, uint32_t str_idx, const char *s)
{
    const lj_val_t *sv = lj_val(doc, str_idx);
    if (!sv || sv->type != LJ_STRING || !s) return false;
    size_t slen = strlen(s);
    return sv->u.str.len == slen &&
           (slen == 0 || memcmp(doc->str_buf + sv->u.str.off, s, slen) == 0);
}
