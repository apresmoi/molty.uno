#!/usr/bin/env bash
# Integrated host test compiling real link_e2e.c + link_ask.c + fluid_ask.c + link_cmd.c + link_uplink.c + link_protocol.c + link_seal.c.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
LINK="$HERE/../../main/link"
FLUID="$HERE/../../main/fluid"
CREATURE="$HERE/../../main/creature"
IDF="${IDF_PATH:-$HOME/esp/esp-idf}"
IDF_JSON="$IDF/components/json/cJSON"
MBED="$IDF/components/mbedtls/mbedtls"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/molty-e2e-int.XXXXXX")"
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

mkdir -p "$OUT/stubs/freertos"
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

cat > "$OUT/stubs/esp_timer.h" <<'EOF'
#pragma once
#include <stdint.h>
int64_t esp_timer_get_time(void);
EOF

cat > "$OUT/stubs/esp_heap_caps.h" <<'EOF'
#pragma once
#include <stdlib.h>
static inline void heap_caps_free(void *p) { free(p); }
EOF

cat > "$OUT/stubs/esp_app_desc.h" <<'EOF'
#pragma once
typedef struct { const char *version; } esp_app_desc_t;
const esp_app_desc_t *esp_app_get_description(void);
EOF

cat > "$OUT/stubs/esp_wifi.h" <<'EOF'
#pragma once
#include <stdint.h>
#include "esp_err.h"
typedef struct { int8_t rssi; } wifi_ap_record_t;
static inline esp_err_t esp_wifi_sta_get_ap_info(wifi_ap_record_t *ap) { ap->rssi = -50; return ESP_OK; }
EOF

cat > "$OUT/stubs/sdkconfig.h" <<'EOF'
#pragma once
#define CONFIG_MOLTY_DISPLAY_WIDTH 412
#define CONFIG_MOLTY_DISPLAY_HEIGHT 412
EOF

cat > "$OUT/stubs/freertos/FreeRTOS.h" <<'EOF'
#pragma once
#include <assert.h>
#define portMAX_DELAY 0xffffffffu
#define configASSERT(x) assert(x)
EOF

cat > "$OUT/stubs/freertos/semphr.h" <<'EOF'
#pragma once
#include <pthread.h>
#include <stdlib.h>
typedef pthread_mutex_t *SemaphoreHandle_t;
static inline SemaphoreHandle_t xSemaphoreCreateMutex(void) {
    pthread_mutex_t *m = (pthread_mutex_t *)malloc(sizeof(*m));
    if (m) pthread_mutex_init(m, NULL);
    return m;
}
static inline void vSemaphoreDelete(SemaphoreHandle_t m) {
    if (m) { pthread_mutex_destroy(m); free(m); }
}
static inline int xSemaphoreTake(SemaphoreHandle_t m, unsigned wait) { (void)wait; return pthread_mutex_lock(m) == 0; }
static inline int xSemaphoreGive(SemaphoreHandle_t m) { return pthread_mutex_unlock(m) == 0; }
EOF

cat > "$OUT/stubs/esp_http_server.h" <<'EOF'
#pragma once
typedef void *httpd_handle_t;
EOF

cat > "$OUT/stubs/molty_board.h" <<'EOF'
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#define MOLTY_CAP_TOUCH 1u
typedef struct { float ax, ay, az, gx, gy, gz; uint32_t ms; } molty_imu_sample_t;
bool molty_board_has(unsigned cap);
bool molty_board_has_touch(void);
bool molty_board_has_mic(void);
bool molty_board_has_speaker(void);
const char *molty_board_id(void);
int molty_display_width(void);
int molty_display_height(void);
esp_err_t molty_speaker_set_volume(uint8_t v);
bool molty_imu_get(molty_imu_sample_t *s);
EOF

cat > "$OUT/stubs/mole_creature.h" <<'EOF'
#pragma once
#include <stddef.h>
#include "esp_err.h"
esp_err_t mole_creature_select(const char *id);
esp_err_t mole_creature_state_set(const char *json);
const char *mole_creature_current(void);
esp_err_t mole_creature_state_get(char **out);
EOF

cat > "$OUT/stubs/mole_fluid.h" <<'EOF'
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"
#include "esp_err.h"
#include "fluid_ask.h"
esp_err_t mole_fluid_ask_show(const fluid_ask_q_t *q, unsigned *seq);
void mole_fluid_ask_end(void);
void mole_fluid_ask_pick(int pick);
unsigned mole_fluid_ask_shown(void);
esp_err_t mole_fluid_set_text(const char *text, int len);
unsigned mole_fluid_text_ver(void);
bool mole_fluid_text_shown(unsigned ver, int word);
bool mole_fluid_screen_on(void);
void mole_fluid_act(int act);
void mole_fluid_cue_mood(int mood, unsigned ver);
void mole_fluid_progress(float pct, bool done);
int mole_fluid_gesture(const char *name, float *dur);
char *mole_fluid_creature_info(unsigned *gen);
float mole_fluid_fps(void);
esp_err_t mole_fluid_gestures_apply(const cJSON *b);
cJSON *mole_fluid_gestures_json(void);
void mole_fluid_mood_hold(double s);
EOF

cat > "$OUT/stubs/mole_diag.h" <<'EOF'
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"
void mole_diag_log(bool important, const char *fmt, ...);
void mole_diag_event(bool important, const char *fmt, ...);
void mole_diag_job_begin(const char *job);
void mole_diag_job_end(const char *job);
cJSON *mole_diag_json(int tl);
char *mole_diag_log_text(uint32_t since, size_t max, uint32_t *next, bool raw);
EOF

cat > "$OUT/stubs/haptic.h" <<'EOF'
#pragma once
#include "cJSON.h"
#include "esp_err.h"
void haptic_cue(const char *name);
void haptic_touch(void);
esp_err_t haptic_cmd(const cJSON *args, cJSON **out);
EOF

cat > "$OUT/stubs/link_client.h" <<'EOF'
#pragma once
#include <stdbool.h>
#include "cJSON.h"
#include "esp_err.h"
esp_err_t link_send_json(const cJSON *j);
bool link_client_connected(void);
EOF

cat > "$OUT/stubs/link_audio.h" <<'EOF'
#pragma once
#include <stdint.h>
#include "cJSON.h"
#include "esp_err.h"
void link_audio_external_react(uint32_t ms);
esp_err_t link_audio_say(const cJSON *args, cJSON **out);
esp_err_t link_audio_listen(const cJSON *args, cJSON **out);
esp_err_t link_audio_listen_stop(const cJSON *args, cJSON **out);
esp_err_t link_audio_say_cancel(const cJSON *args, cJSON **out);
esp_err_t link_audio_say_text(const cJSON *args, cJSON **out);
EOF

cat > "$OUT/stubs/link_pair.h" <<'EOF'
#pragma once
#include <stdbool.h>
bool link_pair_active(void);
EOF

cat > "$OUT/stubs/self_update.h" <<'EOF'
#pragma once
#include <stdbool.h>
#include "cJSON.h"
#include "esp_err.h"
bool self_update_busy(void);
esp_err_t self_update_cmd(const cJSON *args, cJSON **out);
EOF

cat > "$OUT/stubs/pkg_cmd.h" <<'EOF'
#pragma once
#include "cJSON.h"
#include "esp_err.h"
esp_err_t pkg_cmd_install(const cJSON *a, cJSON **o);
esp_err_t pkg_cmd_remove(const cJSON *a, cJSON **o);
esp_err_t pkg_cmd_list(const cJSON *a, cJSON **o);
esp_err_t pkg_cmd_scene_play(const cJSON *a, cJSON **o);
esp_err_t pkg_cmd_scene_queue(const cJSON *a, cJSON **o);
esp_err_t pkg_cmd_scene_clear(const cJSON *a, cJSON **o);
esp_err_t pkg_cmd_creature_select(const cJSON *a, cJSON **o);
esp_err_t pkg_cmd_creature_list(const cJSON *a, cJSON **o);
esp_err_t atlas_cmd_load(const cJSON *a, cJSON **o);
esp_err_t atlas_cmd_show(const cJSON *a, cJSON **o);
EOF

cat > "$OUT/stubs/rhythm_dev.h" <<'EOF'
#pragma once
#include "cJSON.h"
#include "esp_err.h"
esp_err_t rhythm_cmd_play(const cJSON *a, cJSON **o);
esp_err_t rhythm_cmd_set(const cJSON *a, cJSON **o);
esp_err_t rhythm_cmd_stop(const cJSON *a, cJSON **o);
esp_err_t wave_cmd_play(const cJSON *a, cJSON **o);
esp_err_t wave_cmd_set(const cJSON *a, cJSON **o);
esp_err_t wave_cmd_stop(const cJSON *a, cJSON **o);
EOF

cc -std=c11 -Wall -Wextra -Werror -O2 -pthread ${LINK_TEST_CFLAGS:-} \
  -DLINK_SEAL_HOST_TEST "-DMBEDTLS_CONFIG_FILE=\"$OUT/host_mbedtls_config.h\"" \
  -I"$OUT/stubs" -I"$LINK" -I"$FLUID" -I"$CREATURE" -I"$MBED/include" -I"$IDF_JSON" \
  "$HERE/e2e_integrated_test.c" \
  "$LINK/link_e2e.c" \
  "$LINK/link_ask.c" \
  "$LINK/link_cmd.c" \
  "$LINK/link_uplink.c" \
  "$LINK/link_protocol.c" \
  "$LINK/link_rand.c" \
  "$LINK/link_cjson.c" \
  "$LINK/link_noise.c" \
  "$LINK/link_schema.c" \
  "$OUT/link_schema_gen.c" \
  "$LINK/link_seal.c" \
  "$FLUID/fluid_ask.c" \
  "$OUT/cJSON.o" "${MBED_OBJS[@]}" -lm -o "$OUT/e2e_integrated_test"

"$OUT/e2e_integrated_test"
