/*
 * SPDX-License-Identifier: MIT
 *
 * web_sdk.h: the chip's SDK as the fluid (main/fluid/mole_fluid.c) uses it, for a computer
 * and for WebAssembly: one thread, no flash, no radio. Every other header in this folder (the
 * SDK's names: esp_timer.h, freertos/task.h, nvs.h, ...) is this one. web_sdk.c is the other half.
 *
 * Only what mole_fluid.c calls is here. A call it gains later fails the build until it is
 * given a meaning here: nothing is ever drawn by a stand-in.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ── esp_err.h ───────────────────────────────────────────────────────────── */
typedef int esp_err_t;
#define ESP_OK                 0
#define ESP_FAIL               (-1)
#define ESP_ERR_NO_MEM         0x101
#define ESP_ERR_INVALID_ARG    0x102
#define ESP_ERR_INVALID_STATE  0x103
#define ESP_ERR_INVALID_SIZE   0x104
#define ESP_ERR_NOT_FOUND      0x105
#define ESP_ERR_NOT_SUPPORTED  0x106
#define ESP_ERR_TIMEOUT        0x107
#define ESP_ERR_NVS_NOT_FOUND  0x1102
const char *esp_err_to_name(esp_err_t e);
#define ESP_ERROR_CHECK(x) do { if ((x) != ESP_OK) abort(); } while (0)

/* ── esp_log.h: the log goes nowhere (its arguments are still checked, and count as used) ── */
#define WEB_LOG(tag, ...) do { (void)(tag); if (0) (void)printf(__VA_ARGS__); } while (0)
#define ESP_LOGE(tag, ...) WEB_LOG(tag, __VA_ARGS__)
#define ESP_LOGW(tag, ...) WEB_LOG(tag, __VA_ARGS__)
#define ESP_LOGI(tag, ...) WEB_LOG(tag, __VA_ARGS__)
#define ESP_LOGD(tag, ...) WEB_LOG(tag, __VA_ARGS__)

/* ── esp_timer.h: the clock is the caller's (web_sdk_clock) ───────────────── */
int64_t esp_timer_get_time(void);
typedef struct web_timer *esp_timer_handle_t;
typedef struct { void (*callback)(void *arg); void *arg; const char *name; } esp_timer_create_args_t;
esp_err_t esp_timer_create(const esp_timer_create_args_t *args, esp_timer_handle_t *out);
esp_err_t esp_timer_start_once(esp_timer_handle_t t, uint64_t us);
esp_err_t esp_timer_stop(esp_timer_handle_t t);
esp_err_t esp_timer_delete(esp_timer_handle_t t);

/* ── esp_heap_caps.h: one heap ───────────────────────────────────────────── */
#define MALLOC_CAP_8BIT     (1u << 0)
#define MALLOC_CAP_DMA      (1u << 1)
#define MALLOC_CAP_SPIRAM   (1u << 2)
#define MALLOC_CAP_INTERNAL (1u << 3)
static inline void *heap_caps_malloc(size_t n, uint32_t caps) { (void)caps; return malloc(n); }
static inline void *heap_caps_calloc(size_t k, size_t n, uint32_t caps) { (void)caps; return calloc(k, n); }
static inline void *heap_caps_realloc(void *p, size_t n, uint32_t caps) { (void)caps; return realloc(p, n); }
static inline void  heap_caps_free(void *p) { free(p); }
static inline size_t heap_caps_get_free_size(uint32_t caps) { (void)caps; return 0; }

/* ── esp_random.h, esp_task_wdt.h, esp_private/esp_clk.h ─────────────────── */
uint32_t esp_random(void);                         /* seeded: web_sdk_seed */
static inline esp_err_t esp_task_wdt_add(void *t) { (void)t; return ESP_OK; }
static inline esp_err_t esp_task_wdt_reset(void) { return ESP_OK; }
static inline esp_err_t esp_task_wdt_delete(void *t) { (void)t; return ESP_OK; }
static inline int esp_clk_cpu_freq(void) { return 240000000; }

/* ── nvs.h: nothing is kept, every setting reads as never set ────────────── */
typedef int nvs_handle_t;
typedef enum { NVS_READONLY, NVS_READWRITE } nvs_open_mode_t;
static inline esp_err_t nvs_open(const char *ns, nvs_open_mode_t m, nvs_handle_t *h) { (void)ns; (void)m; (void)h; return ESP_ERR_NVS_NOT_FOUND; }
static inline void      nvs_close(nvs_handle_t h) { (void)h; }
static inline esp_err_t nvs_get_i32(nvs_handle_t h, const char *k, int32_t *v) { (void)h; (void)k; (void)v; return ESP_ERR_NOT_FOUND; }
static inline esp_err_t nvs_set_i32(nvs_handle_t h, const char *k, int32_t v) { (void)h; (void)k; (void)v; return ESP_ERR_NOT_FOUND; }
static inline esp_err_t nvs_erase_key(nvs_handle_t h, const char *k) { (void)h; (void)k; return ESP_ERR_NOT_FOUND; }
static inline esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_ERR_NOT_FOUND; }

/* ── esp_http_server.h: names only (mole_diag.h mentions them) ───────────── */
typedef void *httpd_handle_t;
typedef struct httpd_req httpd_req_t;

/* ── freertos: one thread. A task is a function the caller runs (web_sdk_task); a semaphore
 *    is a count, and taking an empty one for ever is a bug here (it aborts) ─────────────── */
typedef int      BaseType_t;
typedef uint32_t TickType_t;
#define pdTRUE         1
#define pdFALSE        0
#define pdPASS         1
#define portMAX_DELAY  0xffffffffu
#define pdMS_TO_TICKS(ms) ((TickType_t)(ms))
typedef struct web_sem  *SemaphoreHandle_t;
typedef struct web_task *TaskHandle_t;
SemaphoreHandle_t xSemaphoreCreateMutex(void);
SemaphoreHandle_t xSemaphoreCreateBinary(void);
BaseType_t xSemaphoreTake(SemaphoreHandle_t s, TickType_t wait);
BaseType_t xSemaphoreGive(SemaphoreHandle_t s);
void       vSemaphoreDelete(SemaphoreHandle_t s);
BaseType_t xTaskCreatePinnedToCore(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out, int core);
static inline void vTaskDelete(TaskHandle_t t) { (void)t; }
/* a task with its stack in chosen memory (freertos/idf_additions.h): the firmware makes a creature on one, under the
 * screen's tasks, and makes it in place when there is no memory for the task. There is one thread here, so there
 * never is: the creature is made where it is asked for, the firmware's own way. */
#define tskNO_AFFINITY 0x7fffffff
static inline BaseType_t xTaskCreatePinnedToCoreWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio,
                                                         TaskHandle_t *out, int core, uint32_t caps) {
    (void)fn; (void)name; (void)stack; (void)arg; (void)prio; (void)out; (void)core; (void)caps;
    return pdFALSE;
}
static inline void vTaskDeleteWithCaps(TaskHandle_t t) { (void)t; }
static inline void vTaskSuspend(TaskHandle_t t) { (void)t; }
void vTaskDelay(TickType_t t);
static inline TaskHandle_t xTaskGetCurrentTaskHandle(void) { return NULL; }
static inline BaseType_t xTaskNotifyGive(TaskHandle_t t) { (void)t; return pdPASS; }
uint32_t ulTaskNotifyTake(BaseType_t clear, TickType_t wait);
/* queues (freertos/queue.h): none here. The only user is the scenes' sender task (mole_fluid.c tx_start), which then
 * does not start: one thread draws and sends in line, the firmware's own path when it has no room for that task */
typedef struct web_queue *QueueHandle_t;
static inline QueueHandle_t xQueueCreate(uint32_t n, uint32_t size) { (void)n; (void)size; return NULL; }
static inline void vQueueDelete(QueueHandle_t q) { (void)q; }
static inline BaseType_t xQueueSend(QueueHandle_t q, const void *item, TickType_t wait) { (void)q; (void)item; (void)wait; return pdFALSE; }
static inline BaseType_t xQueueReceive(QueueHandle_t q, void *item, TickType_t wait) { (void)q; (void)item; (void)wait; return pdFALSE; }
static inline SemaphoreHandle_t xSemaphoreCreateCounting(uint32_t max, uint32_t n) { (void)max; (void)n; return NULL; }

/* ── the caller's side (web_molty.c) ─────────────────────────────────────── */
void web_sdk_seed(uint32_t seed);                  /* esp_random from here on */
void web_sdk_clock(int64_t us);                    /* esp_timer_get_time from here on */
void web_sdk_clock_once(int64_t us);               /* ... but its next answer is this */
void web_sdk_cpu(double x);                        /* 0: it stands still in a task; x: it runs at x times the wall clock (the page only) */
/** The device's cost model instead (us > 0, with web_sdk_cpu 0): the clock moves by `us` for each unit of work the
 *  firmware counts (web_sdk_work: the drawing's cache, a shape over a pixel), the same on every computer; 0 off. */
void web_sdk_work_cost(double us);
void web_sdk_work(uint32_t units);
/** Run the task `name` (as given to xTaskCreatePinnedToCore) from its top until it returns. */
void web_sdk_task(const char *name);
/** Called when a task would wait (a delay, a notification, a semaphore with a time out). */
extern void (*web_sdk_on_wait)(void);

#ifdef __cplusplus
}
#endif
