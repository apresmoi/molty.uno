/* SPDX-License-Identifier: MIT
 * link_schema.h - command allowlist and schema validation driven by generated
 * tables from skills/molty/scripts/lib/command-schema.json (never hand-copied). */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "link_cjson.h"
#include "link_seal.h"

typedef enum {
    LS_RULE_INT = 0,
    LS_RULE_NUM,
    LS_RULE_BOOL,
    LS_RULE_STR,
    LS_RULE_COLOR,
    LS_RULE_PKG_URL,
    LS_RULE_OBJ,
    LS_RULE_MAP,
    LS_RULE_ARR,
    LS_RULE_TUPLE,
    LS_RULE_ANY_OF,
    LS_RULE_ASK_OPTIONS,
} link_schema_rule_type_t;

#define LS_FLAG_REQUIRED     (1u << 0)
#define LS_FLAG_MUST_BE_TRUE (1u << 1)
#define LS_FLAG_NO_NUL       (1u << 2)
#define LS_FLAG_TOO_LARGE    (1u << 3)
#define LS_FLAG_TRIM         (1u << 4)
#define LS_FLAG_HAS_MIN      (1u << 5)
#define LS_FLAG_HAS_MAX      (1u << 6)

typedef struct {
    uint16_t start;
    uint16_t count;
} link_schema_enum_t;

typedef struct {
    uint8_t bits[16]; /* 128-bit ASCII membership bitmap */
    uint16_t qmin;
    uint16_t qmax;
} link_schema_pat_step_t;

typedef struct {
    uint16_t start;
    uint16_t count;
} link_schema_pat_t;

typedef struct {
    uint8_t type;
    uint8_t flags;
    double min_val;
    double max_val;
    int32_t min_len;
    int32_t max_len;
    int32_t min_bytes;
    int32_t max_bytes;
    int32_t max_json_bytes;
    int32_t min_keys;
    int16_t enum_id;
    int16_t key_enum_id;
    int16_t val_enum_id;
    int16_t pattern_id;
    const char *prefix;
    const char *same_len_as;
    const char *max_index_of;
    uint16_t sub_idx;
    uint16_t sub_count;
    uint16_t mbc_idx;
    uint16_t mbc_len;
} link_schema_rule_t;

typedef struct {
    const char *name;
    uint16_t rule_idx;
} link_schema_field_t;

typedef struct {
    uint16_t start;
    uint16_t count;
} link_schema_group_t;

typedef struct {
    const char *name;
    bool atlas_check;
    uint8_t min_keys;
    uint16_t fields_idx;
    uint16_t fields_count;
    uint16_t one_of_idx;
    uint16_t one_of_count;
    uint16_t max_one_of_idx;
    uint16_t max_one_of_count;
} link_schema_cmd_t;

/* Generated tables (emitted at build time by gen_schema.py -> link_schema_gen.c). */
extern const size_t LINK_SCHEMA_MAX_PAIR_M1_BYTES;
extern const size_t LINK_SCHEMA_MAX_PAIR_M1_B64;
extern const uint32_t LINK_SCHEMA_MAX_JSON_VALUES;
extern const size_t LINK_SCHEMA_MAX_SC_MSG_BYTES;
extern const char *const LINK_SCHEMA_READ_CMDS[];
extern const size_t LINK_SCHEMA_READ_CMDS_N;
extern const char *const LINK_SCHEMA_UNSEALED_CMDS[];
extern const size_t LINK_SCHEMA_UNSEALED_CMDS_N;
extern const char *const LINK_SCHEMA_ENUM_VALS[];
extern const link_schema_enum_t LINK_SCHEMA_ENUMS[];
extern const int LINK_SCHEMA_COLOR_ENUM_ID;
extern const int LINK_SCHEMA_HEX_COLOR_PAT_ID;
extern const int LINK_SCHEMA_PRINTABLE_ASCII_PAT_ID;
extern const int LINK_SCHEMA_PKG_URL_PATH_PAT_ID;
extern const link_schema_pat_step_t LINK_SCHEMA_PAT_STEPS[];
extern const link_schema_pat_t LINK_SCHEMA_PATS[];
extern const uint8_t LINK_SCHEMA_MAX_BY_COUNT[];
extern const link_schema_rule_t LINK_SCHEMA_RULES[];
extern const link_schema_field_t LINK_SCHEMA_FIELDS[];
extern const char *const LINK_SCHEMA_GROUP_NAMES[];
extern const link_schema_group_t LINK_SCHEMA_GROUPS[];
extern const link_schema_cmd_t LINK_SCHEMA_CMDS[];
extern const size_t LINK_SCHEMA_CMDS_N;

/* Public allowlist and validation API (length-carried; rejects embedded NUL). */
bool link_seal_is_mutation(const char *name, size_t name_len);
bool link_seal_is_private_allowed(const char *name, size_t name_len);
bool link_seal_is_unsealed_allowed(const char *name, size_t name_len);
bool link_seal_layout_has_atlas(const lj_doc_t *doc, uint32_t layout_idx);

/* Validate command name + parsed args (plus optional resolved layout for scene.play/queue).
 * Returns OK, PRIVATE_MODE, BAD_SEAL, or TOO_LARGE with exact parity to Node and Go. */
link_seal_err_t link_seal_validate_cmd(const char *name, size_t name_len,
                                       const lj_doc_t *args_doc, uint32_t args_idx,
                                       const lj_doc_t *layout_doc, uint32_t layout_idx);
