#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Generate static const C command-schema tables from skills/molty/scripts/lib/command-schema.json.
# Invoked at build time by device/firmware/main/CMakeLists.txt and host test scripts.

import json
import sys
from pathlib import Path


def c_str(s):
    if s is None:
        return "NULL"
    out = ['"']
    for ch in s:
        o = ord(ch)
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif 0x20 <= o <= 0x7E:
            out.append(ch)
        else:
            raise ValueError(f"non-ASCII string in schema: {s!r}")
    out.append('"')
    return "".join(out)


def compile_pattern(pat):
    """Compile an anchored ASCII regex (^...$) into a sequence of (bitmap[16], min, max) steps."""
    if not pat.startswith("^") or not pat.endswith("$"):
        raise ValueError(f"pattern must be anchored ^...$: {pat!r}")
    body = pat[1:-1]
    i = 0
    steps = []
    while i < len(body):
        bits = [0] * 16
        if body[i] == "[":
            i += 1
            if i >= len(body) or body[i] == "^":
                raise ValueError(f"unsupported negated/empty class in {pat!r}")
            first = True
            while i < len(body) and (body[i] != "]" or first):
                first = False
                c1 = ord(body[i])
                if c1 >= 128:
                    raise ValueError(f"non-ASCII char in {pat!r}")
                if i + 2 < len(body) and body[i + 1] == "-" and body[i + 2] != "]":
                    c2 = ord(body[i + 2])
                    if c2 >= 128 or c2 < c1:
                        raise ValueError(f"bad range in {pat!r}")
                    for c in range(c1, c2 + 1):
                        bits[c >> 3] |= 1 << (c & 7)
                    i += 3
                else:
                    bits[c1 >> 3] |= 1 << (c1 & 7)
                    i += 1
            if i >= len(body) or body[i] != "]":
                raise ValueError(f"unterminated class in {pat!r}")
            i += 1
        else:
            c = ord(body[i])
            if c >= 128 or body[i] in ".?*+{}()|\\^$":
                raise ValueError(f"unsupported regex token {body[i]!r} in {pat!r}")
            bits[c >> 3] |= 1 << (c & 7)
            i += 1

        qmin, qmax = 1, 1
        if i < len(body) and body[i] == "+":
            qmin, qmax = 1, 0xFFFF
            i += 1
        elif i < len(body) and body[i] == "*":
            qmin, qmax = 0, 0xFFFF
            i += 1
        elif i < len(body) and body[i] == "?":
            qmin, qmax = 0, 1
            i += 1
        elif i < len(body) and body[i] == "{":
            end = body.find("}", i)
            if end < 0:
                raise ValueError(f"unterminated quantifier in {pat!r}")
            q = body[i + 1 : end]
            if "," in q:
                a, b = q.split(",", 1)
                qmin = int(a)
                qmax = int(b) if b else 0xFFFF
            else:
                qmin = qmax = int(q)
            i = end + 1
        steps.append((bits, qmin, qmax))
    return steps


RULE_TYPE_ENUM = {
    "int": "LS_RULE_INT",
    "num": "LS_RULE_NUM",
    "bool": "LS_RULE_BOOL",
    "str": "LS_RULE_STR",
    "color": "LS_RULE_COLOR",
    "pkg_url": "LS_RULE_PKG_URL",
    "obj": "LS_RULE_OBJ",
    "map": "LS_RULE_MAP",
    "arr": "LS_RULE_ARR",
    "tuple": "LS_RULE_TUPLE",
    "anyOf": "LS_RULE_ANY_OF",
    "ask_options": "LS_RULE_ASK_OPTIONS",
}


def generate(schema_path: Path) -> str:
    schema = json.loads(schema_path.read_text("utf-8"))

    read_cmds = sorted(schema["readCommands"])
    unsealed_cmds = sorted(schema["unsealedCommands"])

    # Enums (plus derived 'cue' = mood + action)
    enums_raw = dict(schema["enums"])
    enums_raw["cue"] = list(enums_raw["mood"]) + list(enums_raw["action"])
    enum_names = sorted(enums_raw.keys())
    enum_ids = {name: idx for idx, name in enumerate(enum_names)}

    enum_vals = []
    enum_descs = []
    for name in enum_names:
        vals = sorted(set(enums_raw[name]))
        start = len(enum_vals)
        enum_vals.extend(vals)
        enum_descs.append((name, start, len(vals)))

    # Patterns
    pat_names = sorted(schema["patterns"].keys())
    pat_ids = {name: idx for idx, name in enumerate(pat_names)}
    pat_steps = []
    pat_descs = []
    for name in pat_names:
        steps = compile_pattern(schema["patterns"][name])
        start = len(pat_steps)
        pat_steps.extend(steps)
        pat_descs.append((name, start, len(steps)))

    # Rules, fields, groups, commands
    rules = []
    max_by_counts = []
    group_names = []
    groups = []
    fields_pool = []

    def add_rule(r):
        rtype = RULE_TYPE_ENUM[r["type"]]
        flags = 0
        if r.get("required"):
            flags |= 1 << 0
        if r.get("mustBeTrue"):
            flags |= 1 << 1
        if r.get("noNul"):
            flags |= 1 << 2
        if r.get("tooLarge"):
            flags |= 1 << 3
        if r.get("trim"):
            flags |= 1 << 4
        if "min" in r:
            flags |= 1 << 5
        if "max" in r:
            flags |= 1 << 6

        sub_idx = 0
        sub_count = 0
        if "items" in r:
            sub_idx = add_rule(r["items"])
            sub_count = 1
        elif "tuple" in r:
            # Reserve contiguous indices for tuple children
            children = [None] * len(r["tuple"])
            # To keep children contiguous, build them recursively first? No: nested rules could
            # append to `rules`. Only flat children are needed here; verify no nested sub-rules
            # break contiguity by allocating slots first!
            sub_idx = len(rules)
            sub_count = len(r["tuple"])
            for _ in range(sub_count):
                rules.append(None)
            for idx_off, child in enumerate(r["tuple"]):
                fill_rule(sub_idx + idx_off, child)
        elif "anyOf" in r:
            sub_idx = len(rules)
            sub_count = len(r["anyOf"])
            for _ in range(sub_count):
                rules.append(None)
            for idx_off, child in enumerate(r["anyOf"]):
                fill_rule(sub_idx + idx_off, child)

        slot = len(rules)
        rules.append(None)
        fill_rule_entry(slot, r, rtype, flags, sub_idx, sub_count)
        return slot

    def fill_rule(slot, r):
        rtype = RULE_TYPE_ENUM[r["type"]]
        flags = 0
        if r.get("required"):
            flags |= 1 << 0
        if r.get("mustBeTrue"):
            flags |= 1 << 1
        if r.get("noNul"):
            flags |= 1 << 2
        if r.get("tooLarge"):
            flags |= 1 << 3
        if r.get("trim"):
            flags |= 1 << 4
        if "min" in r:
            flags |= 1 << 5
        if "max" in r:
            flags |= 1 << 6
        sub_idx = 0
        sub_count = 0
        if "items" in r:
            sub_idx = add_rule(r["items"])
            sub_count = 1
        elif "tuple" in r:
            sub_idx = len(rules)
            sub_count = len(r["tuple"])
            for _ in range(sub_count):
                rules.append(None)
            for idx_off, child in enumerate(r["tuple"]):
                fill_rule(sub_idx + idx_off, child)
        elif "anyOf" in r:
            sub_idx = len(rules)
            sub_count = len(r["anyOf"])
            for _ in range(sub_count):
                rules.append(None)
            for idx_off, child in enumerate(r["anyOf"]):
                fill_rule(sub_idx + idx_off, child)
        fill_rule_entry(slot, r, rtype, flags, sub_idx, sub_count)

    def fill_rule_entry(slot, r, rtype, flags, sub_idx, sub_count):
        mbc_idx = 0
        mbc_len = 0
        if "maxByCount" in r:
            mbc_idx = len(max_by_counts)
            mbc_len = len(r["maxByCount"])
            max_by_counts.extend(r["maxByCount"])
        rules[slot] = {
            "type": rtype,
            "flags": flags,
            "min_val": float(r.get("min", 0.0)),
            "max_val": float(r.get("max", 0.0)),
            "min_len": r.get("minLen", -1),
            "max_len": r.get("maxLen", -1),
            "min_bytes": r.get("minBytes", -1),
            "max_bytes": r.get("maxBytes", -1),
            "max_json_bytes": r.get("maxJsonBytes", -1),
            "min_keys": r.get("minKeys", -1),
            "enum_id": enum_ids[r["enum"]] if "enum" in r else -1,
            "key_enum_id": enum_ids[r["keyEnum"]] if "keyEnum" in r else -1,
            "val_enum_id": enum_ids[r["valEnum"]] if "valEnum" in r else -1,
            "pattern_id": pat_ids[r["pattern"]] if "pattern" in r else -1,
            "prefix": r.get("prefix"),
            "same_len_as": r.get("sameLenAs"),
            "max_index_of": r.get("maxIndexOf"),
            "sub_idx": sub_idx,
            "sub_count": sub_count,
            "mbc_idx": mbc_idx,
            "mbc_len": mbc_len,
        }

    def add_groups(grps):
        start = len(groups)
        for g in grps:
            n_start = len(group_names)
            group_names.extend(g)
            groups.append((n_start, len(g)))
        return start, len(grps)

    shared = schema.get("shared", {})
    raw_cmds = schema["commands"]
    resolved_cache = {}
    cmds = []
    for name in sorted(raw_cmds.keys()):
        spec = raw_cmds[name]
        target = spec.get("alias", name)
        if target not in resolved_cache:
            tspec = raw_cmds[target]
            merged = {}
            if "extends" in tspec:
                for fk, fv in shared[tspec["extends"]].items():
                    merged[fk] = dict(fv)
            for fk, fv in tspec.get("fields", {}).items():
                merged[fk] = dict(fv)
            for rk in tspec.get("required", []):
                merged[rk]["required"] = True

            f_start = len(fields_pool)
            for fk in sorted(merged.keys()):
                r_idx = add_rule(merged[fk])
                fields_pool.append((fk, r_idx))
            f_count = len(fields_pool) - f_start

            one_idx, one_cnt = add_groups(tspec.get("oneOf", []))
            max1_idx, max1_cnt = add_groups(tspec.get("maxOneOf", []))
            resolved_cache[target] = (
                bool(tspec.get("atlasCheck", False)),
                int(tspec.get("minKeys", 0)),
                f_start,
                f_count,
                one_idx,
                one_cnt,
                max1_idx,
                max1_cnt,
            )
        cmds.append((name, *resolved_cache[target]))

    lines = [
        "/* Generated by device/firmware/main/link/gen_schema.py from command-schema.json: do not edit. */",
        '#include "link_schema.h"',
        "",
        f"const char *const LINK_SCHEMA_READ_CMDS[{len(read_cmds)}] = {{",
        "    " + ", ".join(c_str(s) for s in read_cmds),
        "};",
        f"const size_t LINK_SCHEMA_READ_CMDS_N = {len(read_cmds)};",
        "",
        f"const char *const LINK_SCHEMA_UNSEALED_CMDS[{len(unsealed_cmds)}] = {{",
        "    " + ", ".join(c_str(s) for s in unsealed_cmds),
        "};",
        f"const size_t LINK_SCHEMA_UNSEALED_CMDS_N = {len(unsealed_cmds)};",
        "",
        f"const char *const LINK_SCHEMA_ENUM_VALS[{len(enum_vals)}] = {{",
    ]
    for i in range(0, len(enum_vals), 8):
        lines.append("    " + ", ".join(c_str(s) for s in enum_vals[i : i + 8]) + ",")
    lines.append("};")
    lines.append(f"const link_schema_enum_t LINK_SCHEMA_ENUMS[{len(enum_descs)}] = {{")
    for name, start, count in enum_descs:
        lines.append(f"    {{ {start}, {count} }}, /* {name} */")
    lines.append("};")
    lines.append(f"const int LINK_SCHEMA_COLOR_ENUM_ID = {enum_ids['color']};")
    lines.append(f"const int LINK_SCHEMA_HEX_COLOR_PAT_ID = {pat_ids['hexColor']};")
    lines.append(f"const int LINK_SCHEMA_PRINTABLE_ASCII_PAT_ID = {pat_ids['printableAscii']};")
    lines.append(f"const int LINK_SCHEMA_PKG_URL_PATH_PAT_ID = {pat_ids['pkgUrlPath']};")
    lines.append("")

    lines.append(f"const link_schema_pat_step_t LINK_SCHEMA_PAT_STEPS[{len(pat_steps)}] = {{")
    for bits, qmin, qmax in pat_steps:
        bstr = ", ".join(f"0x{b:02x}" for b in bits)
        lines.append(f"    {{ {{ {bstr} }}, {qmin}, {qmax} }},")
    lines.append("};")
    lines.append(f"const link_schema_pat_t LINK_SCHEMA_PATS[{len(pat_descs)}] = {{")
    for name, start, count in pat_descs:
        lines.append(f"    {{ {start}, {count} }}, /* {name} */")
    lines.append("};")
    lines.append("")

    lines.append(f"const uint8_t LINK_SCHEMA_MAX_BY_COUNT[{max(1, len(max_by_counts))}] = {{")
    lines.append("    " + (", ".join(str(x) for x in max_by_counts) if max_by_counts else "0"))
    lines.append("};")
    lines.append("")

    lines.append(f"const link_schema_rule_t LINK_SCHEMA_RULES[{len(rules)}] = {{")
    for r in rules:
        lines.append(
            f"    {{ {r['type']}, 0x{r['flags']:02x}u, {r['min_val']!r}, {r['max_val']!r}, "
            f"{r['min_len']}, {r['max_len']}, {r['min_bytes']}, {r['max_bytes']}, "
            f"{r['max_json_bytes']}, {r['min_keys']}, {r['enum_id']}, {r['key_enum_id']}, "
            f"{r['val_enum_id']}, {r['pattern_id']}, {c_str(r['prefix'])}, "
            f"{c_str(r['same_len_as'])}, {c_str(r['max_index_of'])}, "
            f"{r['sub_idx']}, {r['sub_count']}, {r['mbc_idx']}, {r['mbc_len']} }},"
        )
    lines.append("};")
    lines.append("")

    lines.append(f"const link_schema_field_t LINK_SCHEMA_FIELDS[{len(fields_pool)}] = {{")
    for fk, r_idx in fields_pool:
        lines.append(f"    {{ {c_str(fk)}, {r_idx} }},")
    lines.append("};")
    lines.append("")

    lines.append(f"const char *const LINK_SCHEMA_GROUP_NAMES[{max(1, len(group_names))}] = {{")
    lines.append("    " + (", ".join(c_str(s) for s in group_names) if group_names else "NULL"))
    lines.append("};")
    lines.append(f"const link_schema_group_t LINK_SCHEMA_GROUPS[{max(1, len(groups))}] = {{")
    if groups:
        for start, count in groups:
            lines.append(f"    {{ {start}, {count} }},")
    else:
        lines.append("    { 0, 0 },")
    lines.append("};")
    lines.append("")

    lines.append(f"const link_schema_cmd_t LINK_SCHEMA_CMDS[{len(cmds)}] = {{")
    for name, atlas, min_keys, fs, fc, oi, oc, mi, mc in cmds:
        lines.append(
            f"    {{ {c_str(name)}, {'true' if atlas else 'false'}, {min_keys}, "
            f"{fs}, {fc}, {oi}, {oc}, {mi}, {mc} }},"
        )
    lines.append("};")
    lines.append(f"const size_t LINK_SCHEMA_CMDS_N = {len(cmds)};")
    lines.append("")
    return "\n".join(lines)


def main():
    if len(sys.argv) != 3:
        sys.stderr.write("usage: gen_schema.py <command-schema.json> <out.c>\n")
        sys.exit(2)
    src = Path(sys.argv[1])
    dst = Path(sys.argv[2])
    content = generate(src)
    if dst.exists() and dst.read_text("utf-8") == content:
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(content, "utf-8")


if __name__ == "__main__":
    main()
