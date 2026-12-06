#!/usr/bin/env bash
# Host gate for the board-side E2E seal module (Noise NNpsk0 responder, vectors,
# entropy guard, sessions, replay window, schema allowlist, deterministic fuzz).
# Flags:
#   --sanitize        compile and run with AddressSanitizer + UndefinedBehaviorSanitizer
#   --diff <out-bin>  build the NDJSON differential harness binary instead of running unit tests
#   --diff-edge       build and stress-test the differential harness on full buffers & handle limits
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
LINK="$HERE/../../main/link"
IDF="${IDF_PATH:-$HOME/esp/esp-idf}"
IDF_JSON="$IDF/components/json/cJSON"
MBED="$IDF/components/mbedtls/mbedtls"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/molty-seal-test.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

DIFF_OUT=""
DIFF_EDGE=0
SANITIZE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --sanitize)
      SANITIZE=1
      shift
      ;;
    --diff)
      if [ $# -lt 2 ]; then
        echo "usage: seal_build.sh [--sanitize] [--diff <out-binary> | --diff-edge]" >&2
        exit 2
      fi
      DIFF_OUT="$2"
      shift 2
      ;;
    --diff-edge)
      DIFF_EDGE=1
      shift
      ;;
    *)
      echo "unknown option: $1" >&2
      exit 2
      ;;
  esac
done

# Generate command-schema tables directly from skills/molty/scripts/lib/command-schema.json.
python3 "$LINK/gen_schema.py" \
  "$REPO/skills/molty/scripts/lib/command-schema.json" \
  "$OUT/link_schema_gen.c"

# Minimal host mbedTLS config matching ESP32-S3 primitives (zero-heap block_cipher GCM).
cat > "$OUT/host_mbedtls_config.h" <<'EOF'
#pragma once
#define MBEDTLS_AES_C
#define MBEDTLS_BIGNUM_C
#define MBEDTLS_BLOCK_CIPHER_C
#define MBEDTLS_ECDH_C
#define MBEDTLS_ECP_C
#define MBEDTLS_ECP_DP_CURVE25519_ENABLED
#define MBEDTLS_GCM_C
#define MBEDTLS_SHA256_C
#define MBEDTLS_PLATFORM_C
#define MBEDTLS_NO_PLATFORM_ENTROPY
EOF

OPT_FLAGS=(-O2)
SAN_FLAGS=()
if [ "$SANITIZE" -eq 1 ]; then
  OPT_FLAGS=(-O1 -g)
  SAN_FLAGS=(-fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all)
fi

MBED_FLAGS=(-std=c11 "${OPT_FLAGS[@]}" ${SAN_FLAGS[@]+"${SAN_FLAGS[@]}"} "-DMBEDTLS_CONFIG_FILE=\"$OUT/host_mbedtls_config.h\"" "-I$MBED/include" "-I$MBED/library")
MBED_OBJS=()
for s in sha256.c aes.c block_cipher.c gcm.c ecp.c ecp_curves.c ecdh.c bignum.c bignum_core.c constant_time.c platform_util.c platform.c; do
  cc "${MBED_FLAGS[@]}" -c "$MBED/library/$s" -o "$OUT/$s.o"
  MBED_OBJS+=("$OUT/$s.o")
done

cc -std=c11 "${OPT_FLAGS[@]}" ${SAN_FLAGS[@]+"${SAN_FLAGS[@]}"} -Wno-deprecated-declarations ${LINK_TEST_CFLAGS:-} -I"$IDF_JSON" \
  -c "$IDF_JSON/cJSON.c" -o "$OUT/cJSON.o"

SRC_MAIN="$HERE/link_seal_test.c"
BIN_OUT="$OUT/link_seal_test"
if [ -n "$DIFF_OUT" ]; then
  SRC_MAIN="$HERE/link_seal_diff.c"
  BIN_OUT="$DIFF_OUT"
elif [ "$DIFF_EDGE" -eq 1 ]; then
  SRC_MAIN="$HERE/link_seal_diff.c"
  BIN_OUT="$OUT/link_seal_diff_edge"
fi

cc -std=c11 -Wall -Wextra -Werror "${OPT_FLAGS[@]}" ${SAN_FLAGS[@]+"${SAN_FLAGS[@]}"} -pthread ${LINK_TEST_CFLAGS:-} \
  -DLINK_SEAL_HOST_TEST "-DMBEDTLS_CONFIG_FILE=\"$OUT/host_mbedtls_config.h\"" \
  -I"$LINK" -I"$MBED/include" -I"$IDF_JSON" \
  "$SRC_MAIN" \
  "$LINK/link_rand.c" \
  "$LINK/link_cjson.c" \
  "$LINK/link_noise.c" \
  "$LINK/link_schema.c" \
  "$OUT/link_schema_gen.c" \
  "$LINK/link_seal.c" \
  "$OUT/cJSON.o" "${MBED_OBJS[@]}" -lm -o "$BIN_OUT"

if [ "$DIFF_EDGE" -eq 1 ]; then
  python3 - "$BIN_OUT" "$REPO/tools/e2e-fixture" <<'PY'
import json, subprocess, sys
bin_path, fx_dir = sys.argv[1], sys.argv[2]
sc = "AAAAAAAAAAAAAAAAAAAAAA"
cases = [
    # Full-buffer hex/b64 inputs (previously overran s_out_buf or indexed failed encode).
    {"id": "zero_full", "op": "zeroize", "raw_hex": "aa" * (128 * 1024)},
    {"id": "zero_over", "op": "zeroize", "raw_hex": "aa" * (128 * 1024 + 1)},
    {"id": "b64e_full", "op": "b64url_encode", "raw_hex": "bb" * (128 * 1024)},
    {"id": "b64e_over", "op": "b64url_encode", "raw_hex": "bb" * (128 * 1024 + 1)},
    {"id": "b64d_full", "op": "b64url_decode", "text": "AAAA" * (32 * 1024)},
    {"id": "b64d_over", "op": "b64url_decode", "text": "AAAA" * (43 * 1024)},
    {"id": "cjson_big", "op": "canonical_roundtrip", "raw_hex": ('{"x":"' + 'a' * (64 * 1024 - 10) + '"}').encode().hex()},
    # Out-of-range and fractional numeric adapters (previously UB double->int64_t).
    {"id": "hdr_huge", "op": "build_blob_header", "num": 1e30, "raw_hex": "00" * 8, "raw_hex2": "00" * 16, "raw_hex3": "00" * 16},
    {"id": "hdr_neg", "op": "build_blob_header", "num": -1, "raw_hex": "00" * 8, "raw_hex2": "00" * 16, "raw_hex3": "00" * 16},
    {"id": "hdr_frac", "op": "build_blob_header", "num": 1.5, "raw_hex": "00" * 8, "raw_hex2": "00" * 16, "raw_hex3": "00" * 16},
    {"id": "hdr_256", "op": "build_blob_header", "num": 256, "raw_hex": "00" * 8, "raw_hex2": "00" * 16, "raw_hex3": "00" * 16},
    {"id": "ad_huge", "op": "build_blob_ad", "num": 1e30, "raw_hex": "61", "raw_hex2": "62", "raw_hex3": "00" * 16, "raw_hex4": "00" * 42},
]
# Exhaust replay and responder handle tables (> MAX_HANDLES = 32).
for i in range(35):
    cases.append({"id": f"rw_h_{i}", "op": "replay_new", "handle": f"h{i}", "sc": sc})
for i in range(35):
    cases.append({"id": f"resp_h_{i}", "op": "live_resp_accept", "handle": f"r{i}", "text": "mi1.short", "name": "dev", "m1": "AAAA", "raw_hex": "00" * 16})
inp = "\n".join(json.dumps(c) for c in cases) + "\n"
proc = subprocess.run([bin_path, fx_dir], input=inp, text=True, capture_output=True)
if proc.returncode != 0:
    sys.stderr.write(f"diff-edge failed rc={proc.returncode}\n{proc.stderr}\n")
    sys.exit(1)
out = {json.loads(line)["id"]: json.loads(line) for line in proc.stdout.strip().splitlines()}
assert out["zero_full"]["accept"] and len(out["zero_full"]["out"]) == 256 * 1024
assert not out["zero_over"]["accept"]
assert out["b64e_full"]["accept"]
assert not out["b64e_over"]["accept"]
assert out["b64d_full"]["accept"]
assert not out["b64d_over"]["accept"]
assert out["cjson_big"]["accept"]
for k in ("hdr_huge", "hdr_neg", "hdr_frac", "hdr_256", "ad_huge"):
    assert not out[k]["accept"]
assert out["rw_h_31"]["accept"]
assert not out["rw_h_32"]["accept"] and out["rw_h_32"]["error"] == "busy"
assert not out["resp_h_32"]["accept"] and out["resp_h_32"]["error"] == "busy"
print(f"LINK SEAL DIFF EDGE PASS: {len(cases)} edge cases clean")
PY
elif [ -z "$DIFF_OUT" ]; then
  "$BIN_OUT" "$REPO/tools/e2e-fixture"
fi
