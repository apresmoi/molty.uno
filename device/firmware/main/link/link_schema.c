/* SPDX-License-Identifier: MIT */
#include "link_schema.h"

#include <string.h>

static int cmp_cstr_slice(const char *cstr, const uint8_t *s, size_t slen)
{
    size_t clen = strlen(cstr);
    size_t mlen = clen < slen ? clen : slen;
    int r = mlen ? memcmp(cstr, s, mlen) : 0;
    if (r != 0) return r;
    if (clen < slen) return -1;
    if (clen > slen) return 1;
    return 0;
}

static bool sorted_cstr_contains(const char *const *list, size_t n, const char *s, size_t slen)
{
    if (!s) return false;
    size_t lo = 0, hi = n;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        int r = cmp_cstr_slice(list[mid], (const uint8_t *)s, slen);
        if (r == 0) return true;
        if (r < 0) lo = mid + 1;
        else hi = mid;
    }
    return false;
}

static const link_schema_cmd_t *find_cmd(const char *name, size_t name_len)
{
    if (!name || name_len == 0) return NULL;
    size_t lo = 0, hi = LINK_SCHEMA_CMDS_N;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        int r = cmp_cstr_slice(LINK_SCHEMA_CMDS[mid].name, (const uint8_t *)name, name_len);
        if (r == 0) return &LINK_SCHEMA_CMDS[mid];
        if (r < 0) lo = mid + 1;
        else hi = mid;
    }
    return NULL;
}

static bool enum_contains(int enum_id, const uint8_t *s, size_t len)
{
    if (enum_id < 0) return true;
    const link_schema_enum_t *e = &LINK_SCHEMA_ENUMS[enum_id];
    return sorted_cstr_contains(&LINK_SCHEMA_ENUM_VALS[e->start], e->count, (const char *)s, len);
}

static bool pat_match_from(const link_schema_pat_step_t *steps, uint16_t nsteps,
                           uint16_t si, const uint8_t *s, size_t slen, size_t pos)
{
    if (si == nsteps) return pos == slen;
    const link_schema_pat_step_t *st = &steps[si];
    size_t max_take = slen - pos;
    if (st->qmax < max_take) max_take = st->qmax;
    size_t matched = 0;
    while (matched < max_take) {
        uint8_t c = s[pos + matched];
        if (c >= 128 || !(st->bits[c >> 3] & (1u << (c & 7)))) break;
        matched++;
    }
    if (matched < st->qmin) return false;
    if (si + 1 == nsteps) return pos + matched == slen;
    for (size_t k = matched;; k--) {
        if (pat_match_from(steps, nsteps, (uint16_t)(si + 1), s, slen, pos + k)) return true;
        if (k == st->qmin) break;
    }
    return false;
}

static bool pattern_matches(int pat_id, const uint8_t *s, size_t len)
{
    if (pat_id < 0) return true;
    const link_schema_pat_t *p = &LINK_SCHEMA_PATS[pat_id];
    return pat_match_from(&LINK_SCHEMA_PAT_STEPS[p->start], p->count, 0, s, len, 0);
}

static size_t utf8_rune_count(const uint8_t *s, size_t len)
{
    size_t n = 0;
    for (size_t i = 0; i < len; i++) {
        if ((s[i] & 0xC0u) != 0x80u) n++;
    }
    return n;
}

static bool check_color(const lj_doc_t *doc, uint32_t idx)
{
    const lj_val_t *v = lj_val(doc, idx);
    if (!v || v->type != LJ_STRING) return false;
    const uint8_t *ts;
    size_t tlen;
    lj_js_trim(lj_str_ptr(doc, v->u.str.off), v->u.str.len, &ts, &tlen);
    if (tlen == 0 || tlen > 16) return false;
    uint8_t low[16];
    for (size_t i = 0; i < tlen; i++) {
        uint8_t c = ts[i];
        low[i] = (c >= 'A' && c <= 'Z') ? (uint8_t)(c + ('a' - 'A')) : c;
    }
    return enum_contains(LINK_SCHEMA_COLOR_ENUM_ID, low, tlen) ||
           pattern_matches(LINK_SCHEMA_HEX_COLOR_PAT_ID, low, tlen);
}

static bool check_pkg_url(const uint8_t *s, size_t len, const char *prefix, int32_t max_bytes)
{
    if (!prefix || len == 0 || (max_bytes >= 0 && len > (size_t)max_bytes)) return false;
    if (memchr(s, 0, len) != NULL) return false;
    size_t plen = strlen(prefix);
    if (len < plen || memcmp(s, prefix, plen) != 0) return false;
    const uint8_t *rest = s + plen;
    size_t rlen = len - plen;
    if (!pattern_matches(LINK_SCHEMA_PKG_URL_PATH_PAT_ID, rest, rlen)) return false;
    for (size_t i = 0; i + 1 < rlen; i++) {
        if (rest[i] == '.' && rest[i + 1] == '.') return false;
    }
    size_t segs = 0, seg_start = 0;
    size_t last_start = 0, last_len = 0;
    for (size_t i = 0; i <= rlen; i++) {
        if (i == rlen || rest[i] == '/') {
            size_t sl = i - seg_start;
            if (sl == 0 || (sl == 1 && rest[seg_start] == '.')) return false;
            last_start = seg_start;
            last_len = sl;
            segs++;
            seg_start = i + 1;
        }
    }
    if (segs < 4 || last_len < 5) return false;
    return memcmp(rest + last_start + last_len - 5, ".json", 5) == 0;
}

static bool check_ask_options(const lj_doc_t *doc, uint32_t idx, const link_schema_rule_t *rule)
{
    const lj_val_t *arr = lj_val(doc, idx);
    if (!arr || arr->type != LJ_ARRAY || arr->u.list.count < 1 ||
        arr->u.list.count > rule->mbc_len || rule->mbc_len > 8) {
        return false;
    }
    size_t max_len = LINK_SCHEMA_MAX_BY_COUNT[rule->mbc_idx + arr->u.list.count - 1];
    uint8_t seen[8][16];
    uint8_t seen_len[8];
    if (max_len > sizeof(seen[0])) return false;

    for (uint32_t i = 0; i < arr->u.list.count; i++) {
        uint32_t item_idx = lj_arr_get(doc, idx, i);
        const lj_val_t *it = lj_val(doc, item_idx);
        if (!it) return false;
        uint32_t raw_idx = item_idx;
        if (it->type == LJ_OBJECT) {
            for (uint32_t m = 0; m < it->u.list.count; m++) {
                uint32_t cidx = doc->elems[it->u.list.first + m];
                const lj_val_t *mv = &doc->vals[cidx];
                const uint8_t *kp = lj_str_ptr(doc, mv->key_off);
                bool is_label = (mv->key_len == 5 && memcmp(kp, "label", 5) == 0);
                bool is_color = (mv->key_len == 5 && memcmp(kp, "color", 5) == 0);
                if (!is_label && !is_color) return false;
                if (is_color && !check_color(doc, cidx)) return false;
            }
            raw_idx = lj_obj_get(doc, item_idx, "label", 5);
        }
        const lj_val_t *rv = lj_val(doc, raw_idx);
        if (!rv || rv->type != LJ_STRING) return false;
        const uint8_t *ts;
        size_t tlen;
        lj_js_trim(lj_str_ptr(doc, rv->u.str.off), rv->u.str.len, &ts, &tlen);
        if (tlen < 1 || tlen > max_len ||
            !pattern_matches(LINK_SCHEMA_PRINTABLE_ASCII_PAT_ID, ts, tlen)) {
            return false;
        }
        uint8_t low[16];
        for (size_t k = 0; k < tlen; k++) {
            uint8_t c = ts[k];
            low[k] = (c >= 'A' && c <= 'Z') ? (uint8_t)(c + ('a' - 'A')) : c;
        }
        for (uint32_t prev = 0; prev < i; prev++) {
            if (seen_len[prev] == tlen && memcmp(seen[prev], low, tlen) == 0) return false;
        }
        memcpy(seen[i], low, tlen);
        seen_len[i] = (uint8_t)tlen;
    }
    return true;
}

static bool check_rule_ok(const lj_doc_t *doc, uint32_t idx, const link_schema_rule_t *rule,
                          uint32_t all_args_idx)
{
    const lj_val_t *v = lj_val(doc, idx);
    if (!v) return false;

    switch (rule->type) {
    case LS_RULE_INT:
    case LS_RULE_NUM: {
        double fv;
        if (v->type == LJ_INT) fv = (double)v->u.ival;
        else if (v->type == LJ_FLOAT && rule->type == LS_RULE_NUM) fv = v->u.fval;
        else return false;
        bool has_max = (rule->flags & LS_FLAG_HAS_MAX) != 0;
        double hi = rule->max_val;
        if (rule->max_index_of) {
            uint32_t peer_idx = lj_obj_get_cstr(doc, all_args_idx, rule->max_index_of);
            const lj_val_t *pv = lj_val(doc, peer_idx);
            if (!pv || pv->type != LJ_ARRAY) return false;
            has_max = true;
            hi = (double)((int64_t)pv->u.list.count - 1);
        }
        if ((rule->flags & LS_FLAG_HAS_MIN) && fv < rule->min_val) return false;
        if (has_max && fv > hi) return false;
        return true;
    }
    case LS_RULE_BOOL:
        if (v->type != LJ_BOOL) return false;
        return !(rule->flags & LS_FLAG_MUST_BE_TRUE) || v->bval != 0;
    case LS_RULE_STR: {
        if (v->type != LJ_STRING) return false;
        const uint8_t *s = lj_str_ptr(doc, v->u.str.off);
        size_t len = v->u.str.len;
        if ((rule->flags & LS_FLAG_NO_NUL) && memchr(s, 0, len) != NULL) return false;
        if (rule->flags & LS_FLAG_TRIM) lj_js_trim(s, len, &s, &len);
        if (rule->min_bytes >= 0 && len < (size_t)rule->min_bytes) return false;
        if (rule->max_bytes >= 0 && !(rule->flags & LS_FLAG_TOO_LARGE) && len > (size_t)rule->max_bytes) {
            return false;
        }
        if (rule->min_len >= 0 || rule->max_len >= 0) {
            size_t rlen = utf8_rune_count(s, len);
            if (rule->min_len >= 0 && rlen < (size_t)rule->min_len) return false;
            if (rule->max_len >= 0 && rlen > (size_t)rule->max_len) return false;
        }
        if (rule->enum_id >= 0 && !enum_contains(rule->enum_id, s, len)) return false;
        if (rule->pattern_id >= 0 && !pattern_matches(rule->pattern_id, s, len)) return false;
        return true;
    }
    case LS_RULE_COLOR:
        return check_color(doc, idx);
    case LS_RULE_PKG_URL:
        if (v->type != LJ_STRING) return false;
        return check_pkg_url(lj_str_ptr(doc, v->u.str.off), v->u.str.len, rule->prefix, rule->max_bytes);
    case LS_RULE_OBJ:
        return v->type == LJ_OBJECT;
    case LS_RULE_MAP: {
        if (v->type != LJ_OBJECT) return false;
        if (rule->min_keys >= 0 && v->u.list.count < (uint32_t)rule->min_keys) return false;
        for (uint32_t i = 0; i < v->u.list.count; i++) {
            uint32_t cidx = doc->elems[v->u.list.first + i];
            const lj_val_t *mv = &doc->vals[cidx];
            if (rule->key_enum_id >= 0 &&
                !enum_contains(rule->key_enum_id, lj_str_ptr(doc, mv->key_off), mv->key_len)) {
                return false;
            }
            if (mv->type != LJ_STRING) return false;
            if (rule->val_enum_id >= 0 &&
                !enum_contains(rule->val_enum_id, lj_str_ptr(doc, mv->u.str.off), mv->u.str.len)) {
                return false;
            }
        }
        return true;
    }
    case LS_RULE_ARR: {
        if (v->type != LJ_ARRAY) return false;
        if (rule->min_len >= 0 && v->u.list.count < (uint32_t)rule->min_len) return false;
        if (rule->max_len >= 0 && v->u.list.count > (uint32_t)rule->max_len) return false;
        if (rule->same_len_as) {
            uint32_t peer_idx = lj_obj_get_cstr(doc, all_args_idx, rule->same_len_as);
            const lj_val_t *pv = lj_val(doc, peer_idx);
            if (!pv || pv->type != LJ_ARRAY || pv->u.list.count != v->u.list.count) return false;
        }
        if (rule->sub_count > 0) {
            const link_schema_rule_t *item_rule = &LINK_SCHEMA_RULES[rule->sub_idx];
            for (uint32_t i = 0; i < v->u.list.count; i++) {
                if (!check_rule_ok(doc, lj_arr_get(doc, idx, i), item_rule, all_args_idx)) {
                    return false;
                }
            }
        }
        return true;
    }
    case LS_RULE_TUPLE: {
        if (v->type != LJ_ARRAY || v->u.list.count != rule->sub_count) return false;
        for (uint16_t i = 0; i < rule->sub_count; i++) {
            if (!check_rule_ok(doc, lj_arr_get(doc, idx, i), &LINK_SCHEMA_RULES[rule->sub_idx + i],
                               all_args_idx)) {
                return false;
            }
        }
        return true;
    }
    case LS_RULE_ANY_OF: {
        for (uint16_t i = 0; i < rule->sub_count; i++) {
            if (check_rule_ok(doc, idx, &LINK_SCHEMA_RULES[rule->sub_idx + i], all_args_idx)) {
                return true;
            }
        }
        return false;
    }
    case LS_RULE_ASK_OPTIONS:
        return check_ask_options(doc, idx, rule);
    default:
        return false;
    }
}

static bool field_exists_in_cmd(const link_schema_cmd_t *cmd, const uint8_t *k, size_t klen)
{
    size_t lo = 0, hi = cmd->fields_count;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        int r = cmp_cstr_slice(LINK_SCHEMA_FIELDS[cmd->fields_idx + mid].name, k, klen);
        if (r == 0) return true;
        if (r < 0) lo = mid + 1;
        else hi = mid;
    }
    return false;
}

static uint32_t count_group_present(const lj_doc_t *doc, uint32_t obj_idx, const link_schema_group_t *g)
{
    uint32_t n = 0;
    for (uint16_t i = 0; i < g->count; i++) {
        if (lj_obj_get_cstr(doc, obj_idx, LINK_SCHEMA_GROUP_NAMES[g->start + i]) != LINK_JSON_NONE) {
            n++;
        }
    }
    return n;
}

bool link_seal_is_mutation(const char *name, size_t name_len)
{
    if (!name) return true;
    return !sorted_cstr_contains(LINK_SCHEMA_READ_CMDS, LINK_SCHEMA_READ_CMDS_N, name, name_len);
}

bool link_seal_is_private_allowed(const char *name, size_t name_len)
{
    return find_cmd(name, name_len) != NULL;
}

bool link_seal_is_unsealed_allowed(const char *name, size_t name_len)
{
    if (!name) return false;
    return sorted_cstr_contains(LINK_SCHEMA_UNSEALED_CMDS, LINK_SCHEMA_UNSEALED_CMDS_N,
                                name, name_len);
}

bool link_seal_layout_has_atlas(const lj_doc_t *doc, uint32_t layout_idx)
{
    const lj_val_t *lv = lj_val(doc, layout_idx);
    if (!lv || lv->type != LJ_OBJECT) return false;
    uint32_t items_idx = lj_obj_get(doc, layout_idx, "items", 5);
    const lj_val_t *iv = lj_val(doc, items_idx);
    if (!iv || iv->type != LJ_ARRAY) return false;
    for (uint32_t i = 0; i < iv->u.list.count; i++) {
        uint32_t it_idx = lj_arr_get(doc, items_idx, i);
        const lj_val_t *it = lj_val(doc, it_idx);
        if (it && it->type == LJ_OBJECT &&
            lj_str_eq_cstr(doc, lj_obj_get(doc, it_idx, "k", 1), "atlas")) {
            return true;
        }
    }
    return false;
}

link_seal_err_t link_seal_validate_cmd(const char *name, size_t name_len,
                                       const lj_doc_t *args_doc, uint32_t args_idx,
                                       const lj_doc_t *layout_doc, uint32_t layout_idx)
{
    /* Stage 1: allowlist */
    const link_schema_cmd_t *cmd = find_cmd(name, name_len);
    if (!cmd) return LINK_SEAL_ERR_PRIVATE_MODE;

    /* Stage 2: strict argument object & field rules */
    const lj_val_t *av = lj_val(args_doc, args_idx);
    if (!av || av->type != LJ_OBJECT) return LINK_SEAL_ERR_BAD_SEAL;
    if (cmd->min_keys > 0 && av->u.list.count < cmd->min_keys) return LINK_SEAL_ERR_BAD_SEAL;

    for (uint32_t i = 0; i < av->u.list.count; i++) {
        uint32_t cidx = args_doc->elems[av->u.list.first + i];
        const lj_val_t *mv = &args_doc->vals[cidx];
        if (!field_exists_in_cmd(cmd, lj_str_ptr(args_doc, mv->key_off), mv->key_len)) {
            return LINK_SEAL_ERR_BAD_SEAL;
        }
    }
    for (uint16_t i = 0; i < cmd->one_of_count; i++) {
        if (count_group_present(args_doc, args_idx, &LINK_SCHEMA_GROUPS[cmd->one_of_idx + i]) != 1) {
            return LINK_SEAL_ERR_BAD_SEAL;
        }
    }
    for (uint16_t i = 0; i < cmd->max_one_of_count; i++) {
        if (count_group_present(args_doc, args_idx, &LINK_SCHEMA_GROUPS[cmd->max_one_of_idx + i]) > 1) {
            return LINK_SEAL_ERR_BAD_SEAL;
        }
    }

    for (uint16_t i = 0; i < cmd->fields_count; i++) {
        const link_schema_field_t *f = &LINK_SCHEMA_FIELDS[cmd->fields_idx + i];
        const link_schema_rule_t *r = &LINK_SCHEMA_RULES[f->rule_idx];
        uint32_t v_idx = lj_obj_get_cstr(args_doc, args_idx, f->name);
        if (v_idx == LINK_JSON_NONE) {
            if (r->flags & LS_FLAG_REQUIRED) return LINK_SEAL_ERR_BAD_SEAL;
            continue;
        }
        if (!check_rule_ok(args_doc, v_idx, r, args_idx)) return LINK_SEAL_ERR_BAD_SEAL;
    }

    /* Stage 3: atlas refusal (private_mode) */
    if (cmd->atlas_check) {
        if (lj_str_eq_cstr(args_doc, lj_obj_get(args_doc, args_idx, "pkg", 3), "atlas") &&
            lj_str_eq_cstr(args_doc, lj_obj_get(args_doc, args_idx, "layout", 6), "atlas")) {
            return LINK_SEAL_ERR_PRIVATE_MODE;
        }
        if (layout_doc != NULL && layout_idx != LINK_JSON_NONE) {
            const lj_val_t *lv = lj_val(layout_doc, layout_idx);
            if (!lv || lv->type != LJ_OBJECT) return LINK_SEAL_ERR_BAD_SEAL;
            if (link_seal_layout_has_atlas(layout_doc, layout_idx)) {
                return LINK_SEAL_ERR_PRIVATE_MODE;
            }
        }
    }

    /* Stage 4: byte limits (too_large) */
    for (uint16_t i = 0; i < cmd->fields_count; i++) {
        const link_schema_field_t *f = &LINK_SCHEMA_FIELDS[cmd->fields_idx + i];
        const link_schema_rule_t *r = &LINK_SCHEMA_RULES[f->rule_idx];
        uint32_t v_idx = lj_obj_get_cstr(args_doc, args_idx, f->name);
        if (v_idx == LINK_JSON_NONE) continue;
        if ((r->flags & LS_FLAG_TOO_LARGE) && r->max_bytes >= 0) {
            const lj_val_t *sv = lj_val(args_doc, v_idx);
            if (sv && sv->type == LJ_STRING && sv->u.str.len > (size_t)r->max_bytes) {
                return LINK_SEAL_ERR_TOO_LARGE;
            }
        }
        if (r->max_json_bytes >= 0) {
            size_t clen = 0;
            if (!lj_canonical_len(args_doc, v_idx, &clen)) return LINK_SEAL_ERR_BAD_SEAL;
            if (clen > (size_t)r->max_json_bytes) return LINK_SEAL_ERR_TOO_LARGE;
        }
    }

    return LINK_SEAL_OK;
}
