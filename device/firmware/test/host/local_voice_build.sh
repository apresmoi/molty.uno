#!/usr/bin/env bash
# Host gate for the direct voice link's handshake and sealed records (main/link/local_voice_proto.c),
# on the same mbedTLS primitives as the board (seal_build.sh's subset).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LINK="$HERE/../../main/link"
REPO="$(cd "$HERE/../../../.." && pwd)"
IDF="${IDF_PATH:-$HOME/esp/esp-idf}"
MBED="$IDF/components/mbedtls/mbedtls"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/molty-local-voice-test.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT
# The sealed ping both this test and the phone app's LocalVoiceTest expect (AES-256-GCM, key m2p, counter 0).
VECTOR_RECORD="${VECTOR_RECORD:-f6ace7b95a36f4b97c451e2f4dca4f4a78c5a5d65606785c55a0f190d2}"

# link_noise.c (the HMAC / HKDF / AES-GCM helpers) links against the command schema tables
python3 "$LINK/gen_schema.py" "$REPO/skills/molty/scripts/lib/command-schema.json" "$OUT/link_schema_gen.c"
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
FLAGS=(-std=c11 -O2 "-DMBEDTLS_CONFIG_FILE=\"$OUT/host_mbedtls_config.h\"" "-I$MBED/include" "-I$MBED/library")
OBJS=()
for s in sha256.c aes.c block_cipher.c gcm.c ecp.c ecp_curves.c ecdh.c bignum.c bignum_core.c constant_time.c platform_util.c platform.c; do
  cc "${FLAGS[@]}" -c "$MBED/library/$s" -o "$OUT/$s.o"
  OBJS+=("$OUT/$s.o")
done
cc -std=c11 -Wall -Wextra -Werror -O2 ${LINK_TEST_CFLAGS:-} -DLINK_SEAL_HOST_TEST \
  "-DMBEDTLS_CONFIG_FILE=\"$OUT/host_mbedtls_config.h\"" "-DVECTOR_RECORD=\"$VECTOR_RECORD\"" \
  -I"$LINK" -I"$MBED/include" -I"$IDF/components/json/cJSON" \
  "$HERE/local_voice_test.c" "$LINK/local_voice_proto.c" "$LINK/link_noise.c" "$LINK/link_rand.c" "$LINK/link_cjson.c" \
  "$LINK/link_schema.c" "$OUT/link_schema_gen.c" \
  "${OBJS[@]}" -lm -o "$OUT/local_voice_test"
"$OUT/local_voice_test"
