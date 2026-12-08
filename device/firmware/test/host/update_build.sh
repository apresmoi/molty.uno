#!/usr/bin/env bash
# update_build.sh - host build + run of the firmware self-update rules and real self_update.c SDK adapter
# (main/update/update_core.c + main/update/self_update.c + cJSON from ESP-IDF: set IDF_PATH, default ~/esp/esp-idf).
# UPDATE_SRC overrides update_core.c (mutation checks).
# Usage: test/host/update_build.sh   (run from anywhere)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UPD="$(cd "$HERE/../.." && pwd)/main/update"
IDF_JSON="${IDF_PATH:-$HOME/esp/esp-idf}/components/json/cJSON"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/molty-update.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

cc -std=c11 -Wno-deprecated-declarations -I"$IDF_JSON" -c "$IDF_JSON/cJSON.c" -o "$OUT/cJSON.o"
cc -std=c11 -Wall -Wextra -Werror -O2 \
  -I"$UPD" -I"$IDF_JSON" \
  "$HERE/update_test.c" \
  "${UPDATE_SRC:-$UPD/update_core.c}" \
  "$OUT/cJSON.o" -lm \
  -o "$OUT/update_test"
"$OUT/update_test"

# Build and run the real self_update.c SDK adapter test (OTA metadata classification & boot guard).
mkdir -p "$OUT/stubs/freertos" "$OUT/stubs/mbedtls"
cat > "$OUT/stubs/self_update_stub.h" <<'EOF'
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <assert.h>
#include "cJSON.h"

typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM 0x101
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_INVALID_STATE 0x103
#define ESP_ERR_NOT_FOUND 0x105
#define ESP_ERR_NOT_SUPPORTED 0x106
#define ESP_ERR_NVS_NOT_FOUND 0x1102
static inline const char *esp_err_to_name(esp_err_t e) { (void)e; return "err"; }

#define CONFIG_MOLTY_RELEASES_REPO "apresmoi/molty.uno"
#define MOLTY_IMAGE_TAG_OFFSET (0x20 + 256)
#define MOLTY_IMAGE_TAG_BYTES 64
#define MOLTY_CAP_DISPLAY 1u
#define MOLTY_CAP_TOUCH   2u
bool molty_board_has(unsigned cap);
bool molty_board_declares(unsigned cap);
static inline const char *molty_board_id(void) { return "test-board"; }
static inline const char *molty_board_dir(void) { return "test-board"; }
static inline int molty_board_image_check(const uint8_t *h, size_t n, char *o, size_t c) { (void)h;(void)n;(void)o;(void)c; return 1; }

typedef void *SemaphoreHandle_t;
#define portMAX_DELAY 0xffffffffu
#define pdPASS 1
#define pdTRUE 1
#define pdMS_TO_TICKS(ms) (ms)
#define configASSERT(x) assert(x)
static inline SemaphoreHandle_t xSemaphoreCreateMutex(void) { return (void *)1; }
static inline int xSemaphoreTake(SemaphoreHandle_t m, unsigned w) { (void)m;(void)w; return 1; }
static inline int xSemaphoreGive(SemaphoreHandle_t m) { (void)m; return 1; }
static inline void vSemaphoreDelete(SemaphoreHandle_t m) { (void)m; }
static inline int xTaskCreate(void (*fn)(void *), const char *n, unsigned s, void *a, unsigned p, void *o) { (void)fn;(void)n;(void)s;(void)a;(void)p;(void)o; return pdPASS; }
static inline void vTaskDelay(unsigned t) { (void)t; }
static inline void vTaskDelete(void *t) { (void)t; }

#define MALLOC_CAP_SPIRAM 1
static inline void *heap_caps_malloc(size_t n, int c) { (void)c; return malloc(n); }
static inline void heap_caps_free(void *p) { free(p); }
static inline void esp_restart(void) {}
typedef void (*shutdown_handler_t)(void);
extern shutdown_handler_t g_shutdown_handler;
static inline esp_err_t esp_register_shutdown_handler(shutdown_handler_t h) { g_shutdown_handler = h; return ESP_OK; }
extern bool g_stack_internal;
static inline bool esp_ptr_internal(const void *p) { (void)p; return g_stack_internal; }
#define ESP_LOGI(tag, fmt, ...) ((void)(tag))
#define ESP_LOGW(tag, fmt, ...) ((void)(tag))

typedef int nvs_handle_t;
#define NVS_READWRITE 1
static inline esp_err_t nvs_open(const char *ns, int m, nvs_handle_t *o) { (void)ns;(void)m;*o=1; return ESP_ERR_NVS_NOT_FOUND; }
static inline esp_err_t nvs_set_str(nvs_handle_t h, const char *k, const char *v) { (void)h;(void)k;(void)v; return ESP_OK; }
static inline esp_err_t nvs_get_str(nvs_handle_t h, const char *k, char *o, size_t *l) { (void)h;(void)k;(void)o;(void)l; return ESP_ERR_NVS_NOT_FOUND; }
static inline esp_err_t nvs_erase_key(nvs_handle_t h, const char *k) { (void)h;(void)k; return ESP_OK; }
static inline esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_OK; }
static inline void nvs_close(nvs_handle_t h) { (void)h; }

typedef enum { ESP_PARTITION_TYPE_APP = 0, ESP_PARTITION_TYPE_DATA = 1 } esp_partition_type_t;
typedef enum {
    ESP_PARTITION_SUBTYPE_APP_FACTORY = 0x00,
    ESP_PARTITION_SUBTYPE_APP_OTA_0   = 0x10,
    ESP_PARTITION_SUBTYPE_APP_OTA_1   = 0x11,
    ESP_PARTITION_SUBTYPE_DATA_OTA    = 0x00,
} esp_partition_subtype_t;
typedef struct {
    esp_partition_type_t type;
    esp_partition_subtype_t subtype;
    uint32_t size;
    uint32_t erase_size;
    char label[17];
} esp_partition_t;
const esp_partition_t *esp_partition_find_first(esp_partition_type_t type, esp_partition_subtype_t subtype, const char *label);
esp_err_t esp_partition_read(const esp_partition_t *part, size_t offset, void *dst, size_t size);

typedef enum {
    ESP_OTA_IMG_NEW = 0,
    ESP_OTA_IMG_PENDING_VERIFY = 1,
    ESP_OTA_IMG_VALID = 2,
    ESP_OTA_IMG_INVALID = 3,
    ESP_OTA_IMG_ABORTED = 4,
    ESP_OTA_IMG_UNDEFINED = 0xffffffff,
} esp_ota_img_states_t;
typedef uint32_t esp_ota_handle_t;
#define OTA_WITH_SEQUENTIAL_WRITES 0xffffffffu
const esp_partition_t *esp_ota_get_running_partition(void);
const esp_partition_t *esp_ota_get_next_update_partition(const esp_partition_t *start);
esp_err_t esp_ota_get_state_partition(const esp_partition_t *part, esp_ota_img_states_t *out);
esp_err_t esp_ota_mark_app_valid_cancel_rollback(void);
esp_err_t esp_ota_mark_app_invalid_rollback_and_reboot(void);
static inline esp_err_t esp_ota_begin(const esp_partition_t *p, size_t s, esp_ota_handle_t *h) { (void)p;(void)s;*h=1; return ESP_OK; }
static inline esp_err_t esp_ota_write(esp_ota_handle_t h, const void *d, size_t n) { (void)h;(void)d;(void)n; return ESP_OK; }
static inline esp_err_t esp_ota_end(esp_ota_handle_t h) { (void)h; return ESP_OK; }
static inline esp_err_t esp_ota_set_boot_partition(const esp_partition_t *p) { (void)p; return ESP_OK; }
static inline esp_err_t esp_ota_abort(esp_ota_handle_t h) { (void)h; return ESP_OK; }

typedef void *esp_timer_handle_t;
typedef void (*esp_timer_cb_t)(void *arg);
typedef struct { esp_timer_cb_t callback; const char *name; } esp_timer_create_args_t;
int64_t esp_timer_get_time(void);
esp_err_t esp_timer_create(const esp_timer_create_args_t *args, esp_timer_handle_t *out);
esp_err_t esp_timer_start_once(esp_timer_handle_t h, uint64_t timeout_us);
esp_err_t esp_timer_stop(esp_timer_handle_t h);

typedef void *esp_http_client_handle_t;
typedef struct {
    const char *url;
    void (*crt_bundle_attach)(void);
    int timeout_ms, buffer_size, buffer_size_tx;
    const char *user_agent;
    bool keep_alive_enable;
} esp_http_client_config_t;
#define ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME 0x8001
#define ESP_ERR_MBEDTLS_CERT_PARTLY_OK 0x8002
static inline void esp_crt_bundle_attach(void) {}
static inline esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t *c) { (void)c; return NULL; }
static inline esp_err_t esp_http_client_open(esp_http_client_handle_t h, int l) { (void)h;(void)l; return ESP_FAIL; }
static inline int esp_http_client_fetch_headers(esp_http_client_handle_t h) { (void)h; return -1; }
static inline int esp_http_client_get_status_code(esp_http_client_handle_t h) { (void)h; return 0; }
static inline void esp_http_client_flush_response(esp_http_client_handle_t h, int *l) { (void)h;(void)l; }
static inline esp_err_t esp_http_client_set_redirection(esp_http_client_handle_t h) { (void)h; return ESP_FAIL; }
static inline esp_err_t esp_http_client_get_url(esp_http_client_handle_t h, char *u, int n) { (void)h;(void)u;(void)n; return ESP_FAIL; }
static inline bool esp_http_client_is_chunked_response(esp_http_client_handle_t h) { (void)h; return false; }
static inline int64_t esp_http_client_get_content_length(esp_http_client_handle_t h) { (void)h; return -1; }
static inline int esp_http_client_read(esp_http_client_handle_t h, char *b, int c) { (void)h;(void)b;(void)c; return -1; }
static inline void esp_http_client_close(esp_http_client_handle_t h) { (void)h; }
static inline void esp_http_client_cleanup(esp_http_client_handle_t h) { (void)h; }
static inline void esp_http_client_get_and_clear_last_tls_error(esp_http_client_handle_t h, int *c, int *f) { (void)h;*c=0;*f=0; }

typedef struct { int dummy; } mbedtls_sha256_context;
static inline void mbedtls_sha256_init(mbedtls_sha256_context *c) { (void)c; }
static inline void mbedtls_sha256_starts(mbedtls_sha256_context *c, int i) { (void)c;(void)i; }
static inline void mbedtls_sha256_update(mbedtls_sha256_context *c, const uint8_t *b, size_t n) { (void)c;(void)b;(void)n; }
static inline void mbedtls_sha256_finish(mbedtls_sha256_context *c, uint8_t o[32]) { (void)c;(void)o; }
static inline void mbedtls_sha256_free(mbedtls_sha256_context *c) { (void)c; }

typedef void *httpd_handle_t;
typedef struct { int content_len; } httpd_req_t;
typedef struct { const char *uri; int method; esp_err_t (*handler)(httpd_req_t *); } httpd_uri_t;
#define HTTP_GET 0
#define HTTP_POST 1
static inline int http_recv_full(httpd_req_t *r, char *b, int n) { (void)r;(void)b;(void)n; return 0; }
static inline esp_err_t http_send_json(httpd_req_t *r, const char *b) { (void)r;(void)b; return ESP_OK; }
static inline esp_err_t httpd_register_uri_handler(httpd_handle_t s, const httpd_uri_t *u) { (void)s;(void)u; return ESP_OK; }

typedef void (*link_ask_done_t)(int index, const char *reason);
static inline esp_err_t link_ask_open(const char *j, const char *t, const char *d, const char *const *l, const int32_t *c, int n, unsigned to, link_ask_done_t fn) { (void)j;(void)t;(void)d;(void)l;(void)c;(void)n;(void)to;(void)fn; return ESP_OK; }
static inline bool link_client_connected(void) { return false; }
static inline esp_err_t link_send_json(const cJSON *j) { (void)j; return ESP_OK; }
static inline esp_err_t link_cmd_refuse(const char *c) { (void)c; return ESP_FAIL; }
static inline void link_cmd_screen_claim(const char *s) { (void)s; }
bool link_e2e_storage_ok(void);
static inline esp_err_t mole_creature_select(const char *c) { (void)c; return ESP_OK; }
static inline esp_err_t mole_creature_state_set(const char *s) { (void)s; return ESP_OK; }
static inline esp_err_t mole_fluid_set_text(const char *w, int l) { (void)w;(void)l; return ESP_OK; }
static inline void mole_fluid_dark(int ms) { (void)ms; }
uint32_t mole_flash_calm_ms(void);
static inline void mole_diag_event(bool imp, const char *fmt, ...) { (void)imp;(void)fmt; }
static inline void mole_diag_job_begin(const char *j) { (void)j; }
static inline void mole_diag_job_end(const char *j) { (void)j; }
EOF

for header in esp_err.h link_ask.h link_client.h link_cmd.h link_e2e.h http.h molty_board.h \
  mole_creature.h mole_fluid.h mole_diag.h esp_http_client.h esp_crt_bundle.h \
  esp_tls_errors.h esp_ota_ops.h esp_partition.h esp_timer.h esp_system.h \
  esp_heap_caps.h esp_memory_utils.h esp_log.h mbedtls/sha256.h nvs.h sdkconfig.h \
  freertos/FreeRTOS.h freertos/task.h freertos/semphr.h esp_http_server.h; do
  printf '#include "self_update_stub.h"\n' > "$OUT/stubs/$header"
done

cc -std=c11 -Wall -Wextra -Werror -O2 \
  -I"$OUT/stubs" -I"$UPD" -I"$IDF_JSON" \
  "$HERE/self_update_test.c" \
  "${UPDATE_SRC:-$UPD/update_core.c}" \
  "$OUT/cJSON.o" -lm \
  -o "$OUT/self_update_test"
"$OUT/self_update_test"
