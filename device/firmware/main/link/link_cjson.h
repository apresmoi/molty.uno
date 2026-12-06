/* SPDX-License-Identifier: MIT
 * link_cjson.h - strict RFC 8259 JSON parser and canonical JSON serializer.
 *
 * Zero heap allocation: operates in a caller-provided workspace buffer.
 * Iterative (O(1) stack depth up to LINK_JSON_MAX_DEPTH = 64).
 * Matches skills/molty/scripts/lib/seal.mjs and apps/cli/internal/seal byte for byte. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define LINK_JSON_MAX_DEPTH 64
#define LINK_JSON_MAX_SAFE_INT INT64_C(9007199254740991)
#define LINK_JSON_NONE UINT32_MAX

typedef enum {
    LJ_NULL = 0,
    LJ_BOOL = 1,
    LJ_INT = 2,    /* exact int64 in [-2^53+1, 2^53-1] */
    LJ_FLOAT = 3,  /* non-integer finite double in (-2^53, 2^53) */
    LJ_STRING = 4,
    LJ_ARRAY = 5,
    LJ_OBJECT = 6,
} lj_type_t;

typedef struct {
    uint8_t type;
    uint8_t bval;
    uint16_t _pad;
    uint32_t key_off; /* object member key offset in str_buf */
    uint32_t key_len; /* object member key byte length */
    uint32_t next;    /* temporary link during parse */
    union {
        int64_t ival;
        double fval;
        struct { uint32_t off; uint32_t len; } str;
        struct { uint32_t first; uint32_t count; } list;
    } u;
} lj_val_t;

typedef struct {
    uint8_t *str_buf;
    size_t str_cap;
    size_t str_len;
    lj_val_t *vals;
    uint32_t val_cap;
    uint32_t val_count;
    uint32_t *elems;
    uint32_t elem_cap;
    uint32_t elem_used;
    uint32_t root;
} lj_doc_t;

/* Parse RFC 8259 JSON strictly into doc, using workspace[0..ws_cap-1].
 * Rejects leading UTF-8 BOM, invalid UTF-8, lone surrogates, duplicate keys,
 * depth > 64, unsafe integers/floats, and trailing data.
 * Object members are sorted in canonical UTF-8 byte order during parsing. */
bool lj_parse(const uint8_t *raw, size_t raw_len, void *workspace, size_t ws_cap, lj_doc_t *doc);

/* Same as lj_parse, also requiring the root value to be a JSON object. */
bool lj_parse_object(const uint8_t *raw, size_t raw_len, void *workspace, size_t ws_cap, lj_doc_t *doc);

/* Wipe decoded strings, values, and indices from doc's workspace and reset doc. */
void lj_doc_release(lj_doc_t *doc);

/* Serialize value node idx in doc to canonical JSON into out[0..out_cap-1].
 * Returns false if out_cap is too small or value is invalid. */
bool lj_write_canonical(const lj_doc_t *doc, uint32_t idx, uint8_t *out, size_t out_cap, size_t *out_len);

/* Return canonical JSON byte length of value node idx without writing to a buffer. */
bool lj_canonical_len(const lj_doc_t *doc, uint32_t idx, size_t *out_len);

/* Convenience: strict parse + canonical write (set require_object=true for objects only). */
bool lj_canonicalize(const uint8_t *raw, size_t raw_len, bool require_object,
                     void *workspace, size_t ws_cap,
                     uint8_t *out, size_t out_cap, size_t *out_len);

/* Format an IEEE-754 double to ECMAScript/Go canonical JSON form (shortest round-trip).
 * Rejects NaN, Inf, and |f| > 2^53-1. Writes at most 32 bytes (not NUL-terminated). */
bool lj_format_double(double f, char *out, size_t out_cap, size_t *out_len);

/* Format a UTF-8 string as a canonical JSON string literal (validates UTF-8). */
bool lj_format_string(const uint8_t *s, size_t s_len, uint8_t *out, size_t out_cap, size_t *out_len);

/* Lookup helpers (zero heap). */
const lj_val_t *lj_val(const lj_doc_t *doc, uint32_t idx);
const uint8_t *lj_str_ptr(const lj_doc_t *doc, uint32_t off);
uint32_t lj_obj_get(const lj_doc_t *doc, uint32_t obj_idx, const char *key, size_t key_len);
uint32_t lj_obj_get_cstr(const lj_doc_t *doc, uint32_t obj_idx, const char *key);
uint32_t lj_arr_get(const lj_doc_t *doc, uint32_t arr_idx, uint32_t i);
bool lj_str_eq_cstr(const lj_doc_t *doc, uint32_t str_idx, const char *s);

/* UTF-8 validation and JS String.prototype.trim() space helpers (shared with schema). */
bool lj_utf8_valid(const uint8_t *s, size_t len);
size_t lj_utf8_decode(const uint8_t *s, size_t len, uint32_t *cp);
bool lj_is_js_trim_space(uint32_t cp);
void lj_js_trim(const uint8_t *s, size_t len, const uint8_t **out_ptr, size_t *out_len);
