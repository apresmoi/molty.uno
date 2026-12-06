#!/usr/bin/env bash
# Host acceptance suite for board-side E2E (link_e2e.c + link_seal.c + link_noise.c + update_core.c).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
LINK="$HERE/../../main/link"
UPD="$HERE/../../main/update"
IDF="${IDF_PATH:-$HOME/esp/esp-idf}"
IDF_JSON="$IDF/components/json/cJSON"
MBED="$IDF/components/mbedtls/mbedtls"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/molty-e2e-board.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

python3 "$LINK/gen_schema.py" \
  "$REPO/skills/molty/scripts/lib/command-schema.json" \
  "$OUT/link_schema_gen.c"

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

cc -std=c11 -O2 -Wno-deprecated-declarations ${LINK_TEST_CFLAGS:-} -I"$IDF_JSON" \
  -c "$IDF_JSON/cJSON.c" -o "$OUT/cJSON.o"

# Provide minimal esp_err.h and nvs.h stubs so link_e2e.c compiles verbatim on host with fault injection.
mkdir -p "$OUT/stubs"
cat > "$OUT/stubs/esp_err.h" <<'EOF'
#pragma once
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM 0x101
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_INVALID_STATE 0x103
#define ESP_ERR_INVALID_SIZE 0x104
#define ESP_ERR_NOT_FOUND 0x105
#define ESP_ERR_NOT_SUPPORTED 0x106
#define ESP_ERR_NVS_NOT_FOUND 0x1102
#define ESP_ERR_NVS_REMOVE_FAILED 0x110c
EOF

cat > "$OUT/stubs/nvs.h" <<'EOF'
#pragma once
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
typedef int nvs_handle_t;
#define NVS_READONLY 0
#define NVS_READWRITE 1
esp_err_t nvs_open(const char *ns, int mode, nvs_handle_t *out);
void nvs_close(nvs_handle_t h);
esp_err_t nvs_get_blob(nvs_handle_t h, const char *key, void *out, size_t *len);
esp_err_t nvs_set_blob(nvs_handle_t h, const char *key, const void *data, size_t len);
esp_err_t nvs_get_str(nvs_handle_t h, const char *key, char *out, size_t *len);
esp_err_t nvs_set_str(nvs_handle_t h, const char *key, const char *v);
esp_err_t nvs_commit(nvs_handle_t h);
EOF

cc -std=c11 -Wall -Wextra -Werror -O2 -pthread ${LINK_TEST_CFLAGS:-} \
  -DLINK_SEAL_HOST_TEST "-DMBEDTLS_CONFIG_FILE=\"$OUT/host_mbedtls_config.h\"" \
  -I"$OUT/stubs" -I"$LINK" -I"$HERE/../../main/creature" -I"$UPD" -I"$MBED/include" -I"$IDF_JSON" \
  "$HERE/link_e2e_test.c" \
  "$LINK/link_e2e.c" \
  "$LINK/link_protocol.c" \
  "$LINK/link_rand.c" \
  "$LINK/link_cjson.c" \
  "$LINK/link_noise.c" \
  "$LINK/link_schema.c" \
  "$OUT/link_schema_gen.c" \
  "$LINK/link_seal.c" \
  "$UPD/update_core.c" \
  "$OUT/cJSON.o" "${MBED_OBJS[@]}" -lm -o "$OUT/link_e2e_test"

"$OUT/link_e2e_test"
