#!/usr/bin/env bash
# Host gate for the board-side E2E seal module (Noise NNpsk0 responder, vectors,
# entropy guard, sessions, replay window, sequence counters, schema allowlist).
# With `--diff <out-bin>`, builds the NDJSON differential harness binary instead.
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
if [ "${1:-}" = "--diff" ]; then
  if [ $# -lt 2 ]; then
    echo "usage: seal_build.sh --diff <out-binary>" >&2
    exit 2
  fi
  DIFF_OUT="$2"
fi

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

MBED_FLAGS=(-std=c11 -O2 "-DMBEDTLS_CONFIG_FILE=\"$OUT/host_mbedtls_config.h\"" "-I$MBED/include" "-I$MBED/library")
MBED_OBJS=()
for s in sha256.c aes.c block_cipher.c gcm.c ecp.c ecp_curves.c ecdh.c bignum.c bignum_core.c constant_time.c platform_util.c platform.c; do
  cc "${MBED_FLAGS[@]}" -c "$MBED/library/$s" -o "$OUT/$s.o"
  MBED_OBJS+=("$OUT/$s.o")
done

cc -std=c11 -Wno-deprecated-declarations ${LINK_TEST_CFLAGS:-} -I"$IDF_JSON" \
  -c "$IDF_JSON/cJSON.c" -o "$OUT/cJSON.o"

SRC_MAIN="$HERE/link_seal_test.c"
BIN_OUT="$OUT/link_seal_test"
if [ -n "$DIFF_OUT" ]; then
  SRC_MAIN="$HERE/link_seal_diff.c"
  BIN_OUT="$DIFF_OUT"
fi

cc -std=c11 -Wall -Wextra -Werror -O2 ${LINK_TEST_CFLAGS:-} \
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

if [ -z "$DIFF_OUT" ]; then
  "$BIN_OUT" "$REPO/tools/e2e-fixture"
fi
