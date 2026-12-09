/* SPDX-License-Identifier: MIT
 * self_update_test.c - Host test of the REAL self_update.c OTA SDK adapter and boot guard.
 *
 * Compiles device/firmware/main/update/self_update.c directly against minimal SDK mocks
 * to prove that ESP-IDF OTA metadata classification distinguishes positively read blank
 * fresh-flash otadata from unreadable/corrupt metadata and never enables pairing on error. */
#include "self_update_stub.h"
#include "../../main/update/self_update.c"
#include <assert.h>
#include <stdio.h>
#include <string.h>

/* ---- Configurable ESP-IDF OTA & partition mocks ---- */
static esp_partition_t g_part_ota0 = {
    .type = ESP_PARTITION_TYPE_APP,
    .subtype = ESP_PARTITION_SUBTYPE_APP_OTA_0,
    .size = 0x3c0000,
    .erase_size = 4096,
    .label = "ota_0",
};
static esp_partition_t g_part_ota1 = {
    .type = ESP_PARTITION_TYPE_APP,
    .subtype = ESP_PARTITION_SUBTYPE_APP_OTA_1,
    .size = 0x3c0000,
    .erase_size = 4096,
    .label = "ota_1",
};
static esp_partition_t g_part_factory = {
    .type = ESP_PARTITION_TYPE_APP,
    .subtype = ESP_PARTITION_SUBTYPE_APP_FACTORY,
    .size = 0x3c0000,
    .erase_size = 4096,
    .label = "factory",
};
static esp_partition_t g_part_otadata = {
    .type = ESP_PARTITION_TYPE_DATA,
    .subtype = ESP_PARTITION_SUBTYPE_DATA_OTA,
    .size = 0x2000,
    .erase_size = 4096,
    .label = "otadata",
};

static const esp_partition_t *g_running = NULL;
static bool g_has_factory = false;
static bool g_has_otadata = true;
static esp_err_t g_ota_state_err = ESP_OK;
static esp_ota_img_states_t g_ota_state_val = ESP_OTA_IMG_VALID;
static uint8_t g_otadata_sec0[32];
static uint8_t g_otadata_sec1[32];
static esp_err_t g_read_sec0_err = ESP_OK;
static esp_err_t g_read_sec1_err = ESP_OK;
static esp_err_t g_mark_valid_err = ESP_OK;
static esp_err_t g_rollback_err = ESP_FAIL;
static int g_mark_valid_calls = 0;
static int g_rollback_calls = 0;

static bool g_has_display = true;
static bool g_declares_touch = true;
static bool g_has_touch = true;
static bool g_e2e_storage_ok = true;
shutdown_handler_t g_shutdown_handler = NULL;
bool g_stack_internal = true;
static int64_t g_now_us = 1000000;
static esp_timer_cb_t g_timer_cb = NULL;
static bool g_timer_started = false;
static uint64_t g_timer_timeout_us = 0;

static void reset_mocks(void)
{
    g_running = &g_part_ota0;
    g_has_factory = false;
    g_has_otadata = true;
    g_ota_state_err = ESP_OK;
    g_ota_state_val = ESP_OTA_IMG_VALID;
    memset(g_otadata_sec0, 0xff, sizeof(g_otadata_sec0));
    memset(g_otadata_sec1, 0xff, sizeof(g_otadata_sec1));
    g_read_sec0_err = ESP_OK;
    g_read_sec1_err = ESP_OK;
    g_mark_valid_err = ESP_OK;
    g_rollback_err = ESP_FAIL;
    g_mark_valid_calls = 0;
    g_rollback_calls = 0;
    g_has_display = true;
    g_declares_touch = true;
    g_has_touch = true;
    g_e2e_storage_ok = true;
    g_now_us = 1000000;
    g_timer_cb = NULL;
    g_timer_started = false;
    g_timer_timeout_us = 0;
    s_guard = (upd_guard_boot_t){ .rule = UPD_BOOT_NOTHING, .image_valid = false };
    g_shutdown_handler = NULL;
    g_stack_internal = true;
    atomic_store(&s_image_valid, false);
    s_guard_timer = NULL;
}

const esp_partition_t *esp_ota_get_running_partition(void) { return g_running; }
const esp_partition_t *esp_ota_get_next_update_partition(const esp_partition_t *start) { (void)start; return &g_part_ota1; }

esp_err_t esp_ota_get_state_partition(const esp_partition_t *part, esp_ota_img_states_t *out)
{
    assert(part != NULL && out != NULL);
    if (g_ota_state_err == ESP_OK) *out = g_ota_state_val;
    return g_ota_state_err;
}

const esp_partition_t *esp_partition_find_first(esp_partition_type_t type, esp_partition_subtype_t subtype, const char *label)
{
    (void)label;
    if (type == ESP_PARTITION_TYPE_APP && subtype == ESP_PARTITION_SUBTYPE_APP_FACTORY) {
        return g_has_factory ? &g_part_factory : NULL;
    }
    if (type == ESP_PARTITION_TYPE_DATA && subtype == ESP_PARTITION_SUBTYPE_DATA_OTA) {
        return g_has_otadata ? &g_part_otadata : NULL;
    }
    return NULL;
}

esp_err_t esp_partition_read(const esp_partition_t *part, size_t offset, void *dst, size_t size)
{
    assert(part == &g_part_otadata && dst != NULL && size == 32);
    if (offset == 0) {
        if (g_read_sec0_err != ESP_OK) return g_read_sec0_err;
        memcpy(dst, g_otadata_sec0, 32);
        return ESP_OK;
    }
    if (offset == part->erase_size) {
        if (g_read_sec1_err != ESP_OK) return g_read_sec1_err;
        memcpy(dst, g_otadata_sec1, 32);
        return ESP_OK;
    }
    return ESP_ERR_INVALID_ARG;
}

esp_err_t esp_ota_mark_app_valid_cancel_rollback(void)
{
    g_mark_valid_calls++;
    return g_mark_valid_err;
}

esp_err_t esp_ota_mark_app_invalid_rollback_and_reboot(void)
{
    g_rollback_calls++;
    return g_rollback_err;
}

bool molty_board_has(unsigned cap)
{
    if (cap == MOLTY_CAP_DISPLAY) return g_has_display;
    if (cap == MOLTY_CAP_TOUCH) return g_has_touch;
    return true;
}

bool molty_board_declares(unsigned cap)
{
    if (cap == MOLTY_CAP_TOUCH) return g_declares_touch;
    return true;
}

bool link_e2e_storage_ok(void) { return g_e2e_storage_ok; }
int64_t esp_timer_get_time(void) { return g_now_us; }
uint32_t mole_flash_calm_ms(void) { return 1000; }

esp_err_t esp_timer_create(const esp_timer_create_args_t *args, esp_timer_handle_t *out)
{
    g_timer_cb = args->callback;
    *out = (esp_timer_handle_t)1;
    return ESP_OK;
}

esp_err_t esp_timer_start_once(esp_timer_handle_t h, uint64_t timeout_us)
{
    (void)h;
    g_timer_started = true;
    g_timer_timeout_us = timeout_us;
    return ESP_OK;
}

esp_err_t esp_timer_stop(esp_timer_handle_t h)
{
    (void)h;
    g_timer_started = false;
    return ESP_OK;
}

static void test_unreadable_and_fresh_otadata(void)
{
    /* Startup default BEFORE self_update_boot() must be closed (false). */
    assert(!self_update_image_valid());

    /* 1. ESP_ERR_NOT_FOUND due to flash read error on sector 0 -> UNVERIFIED (pairing stays closed). */
    reset_mocks();
    g_ota_state_err = ESP_ERR_NOT_FOUND;
    g_read_sec0_err = ESP_FAIL;
    self_update_boot();
    assert(!self_update_image_valid());

    /* 2. ESP_ERR_NOT_FOUND due to flash read error on sector 1 -> UNVERIFIED. */
    reset_mocks();
    g_ota_state_err = ESP_ERR_NOT_FOUND;
    g_read_sec1_err = ESP_FAIL;
    self_update_boot();
    assert(!self_update_image_valid());

    /* 3. ESP_ERR_NOT_FOUND with missing otadata partition -> UNVERIFIED. */
    reset_mocks();
    g_ota_state_err = ESP_ERR_NOT_FOUND;
    g_has_otadata = false;
    self_update_boot();
    assert(!self_update_image_valid());

    /* 4. ESP_ERR_NOT_FOUND (e.g. mmap failure in esp_ota_get_state_partition) while otadata on flash
     * holds non-erased OTA metadata for a pending image -> UNVERIFIED. */
    reset_mocks();
    g_ota_state_err = ESP_ERR_NOT_FOUND;
    g_otadata_sec0[0] = 0x01; /* non-blank ota_seq */
    self_update_boot();
    assert(!self_update_image_valid());

    reset_mocks();
    g_ota_state_err = ESP_ERR_NOT_FOUND;
    g_otadata_sec1[31] = 0x00; /* non-blank sector 1 */
    self_update_boot();
    assert(!self_update_image_valid());

    /* 5. ESP_ERR_NOT_FOUND on ota_1 even with blank otadata -> UNVERIFIED (fresh flash only boots ota_0). */
    reset_mocks();
    g_running = &g_part_ota1;
    g_ota_state_err = ESP_ERR_NOT_FOUND;
    self_update_boot();
    assert(!self_update_image_valid());

    /* 6. ESP_ERR_NOT_FOUND on ota_0 when a factory partition exists -> UNVERIFIED. */
    reset_mocks();
    g_has_factory = true;
    g_ota_state_err = ESP_ERR_NOT_FOUND;
    self_update_boot();
    assert(!self_update_image_valid());

    /* 7. Positively identified fresh flash: ota_0, no factory, both otadata sectors read ESP_OK and all 0xFF. */
    reset_mocks();
    g_ota_state_err = ESP_ERR_NOT_FOUND;
    self_update_boot();
    assert(self_update_image_valid());

    /* Same fresh flash with failed local check (e.g. storage) must stay closed. */
    reset_mocks();
    g_ota_state_err = ESP_ERR_NOT_FOUND;
    g_e2e_storage_ok = false;
    self_update_boot();
    assert(!self_update_image_valid());
}

static void test_sdk_states_and_pending_verify(void)
{
    /* Factory app returning ESP_ERR_NOT_SUPPORTED -> VALID. */
    reset_mocks();
    g_running = &g_part_factory;
    g_ota_state_err = ESP_ERR_NOT_SUPPORTED;
    self_update_boot();
    assert(self_update_image_valid());

    /* OTA slot unexpectedly returning ESP_ERR_NOT_SUPPORTED -> UNVERIFIED. */
    reset_mocks();
    g_running = &g_part_ota0;
    g_ota_state_err = ESP_ERR_NOT_SUPPORTED;
    self_update_boot();
    assert(!self_update_image_valid());

    /* NULL running partition -> UNVERIFIED. */
    reset_mocks();
    g_running = NULL;
    self_update_boot();
    assert(!self_update_image_valid());

    /* Non-valid SDK states (NEW, INVALID, ABORTED) -> UNVERIFIED. */
    const esp_ota_img_states_t bad_states[] = {
        ESP_OTA_IMG_NEW, ESP_OTA_IMG_INVALID, ESP_OTA_IMG_ABORTED,
    };
    for (size_t i = 0; i < sizeof(bad_states) / sizeof(bad_states[0]); i++) {
        reset_mocks();
        g_ota_state_err = ESP_OK;
        g_ota_state_val = bad_states[i];
        self_update_boot();
        assert(!self_update_image_valid());
    }

    /* PENDING_VERIFY: closed at boot, timer armed; mark_valid failure keeps image_valid false. */
    reset_mocks();
    g_ota_state_err = ESP_OK;
    g_ota_state_val = ESP_OTA_IMG_PENDING_VERIFY;
    g_mark_valid_err = ESP_FAIL;
    self_update_boot();
    assert(!self_update_image_valid());
    assert(g_timer_started && g_timer_cb != NULL);
    /* Relay welcome never bypasses settle. */
    self_update_welcomed();
    assert(!self_update_image_valid());
    g_now_us = UPD_SETTLE_US;
    g_timer_cb(NULL);
    assert(g_mark_valid_calls == 1 && g_rollback_calls == 0);
    assert(!self_update_image_valid());

    /* PENDING_VERIFY: settle + mark_valid ESP_OK enables pairing. */
    reset_mocks();
    g_ota_state_err = ESP_OK;
    g_ota_state_val = ESP_OTA_IMG_PENDING_VERIFY;
    g_mark_valid_err = ESP_OK;
    self_update_boot();
    assert(!self_update_image_valid());
    g_now_us = UPD_SETTLE_US;
    g_timer_cb(NULL);
    assert(g_mark_valid_calls == 1 && g_rollback_calls == 0);
    assert(self_update_image_valid());

    /* PENDING_VERIFY: failed local check triggers rollback immediately and stays false if rollback returns. */
    reset_mocks();
    g_ota_state_err = ESP_OK;
    g_ota_state_val = ESP_OTA_IMG_PENDING_VERIFY;
    g_has_display = false;
    self_update_boot();
    assert(g_rollback_calls == 1 && g_mark_valid_calls == 0);
    assert(!self_update_image_valid());

    /* PENDING_VERIFY: a deliberate restart (esp_restart's handler) or power off after its checks and 10 s keeps it;
     * the settle timer then has nothing to do */
    reset_mocks();
    g_ota_state_err = ESP_OK;
    g_ota_state_val = ESP_OTA_IMG_PENDING_VERIFY;
    self_update_boot();
    assert(g_shutdown_handler == self_update_shutdown);
    g_now_us = UPD_SHUTDOWN_MIN_US - 1;
    g_shutdown_handler();                              /* too soon: the reset rolls it back, as before */
    assert(g_mark_valid_calls == 0 && !self_update_image_valid());
    g_now_us = UPD_SHUTDOWN_MIN_US;
    g_stack_internal = false;
    g_shutdown_handler();                              /* a PSRAM stack never writes the flash */
    assert(g_mark_valid_calls == 0 && !self_update_image_valid());
    g_stack_internal = true;
    self_update_shutdown();
    assert(g_mark_valid_calls == 1 && g_rollback_calls == 0 && self_update_image_valid());
    g_now_us = UPD_SETTLE_US;
    g_timer_cb(NULL);
    assert(g_mark_valid_calls == 1 && g_rollback_calls == 0);

    /* a failed local check at the restart: not kept (and no rollback from the handler: the reset does it) */
    reset_mocks();
    g_ota_state_err = ESP_OK;
    g_ota_state_val = ESP_OTA_IMG_PENDING_VERIFY;
    self_update_boot();
    g_has_display = false;
    g_now_us = UPD_SETTLE_US;
    self_update_shutdown();
    assert(g_mark_valid_calls == 0 && g_rollback_calls == 0 && !self_update_image_valid());

    /* a valid image registers nothing */
    reset_mocks();
    self_update_boot();
    assert(g_shutdown_handler == NULL);
}

int main(void)
{
    test_unreadable_and_fresh_otadata();
    test_sdk_states_and_pending_verify();
    puts("SELF UPDATE ADAPTER PASS: unreadable/missing/non-blank otadata stays unverified, positively read blank fresh flash on ota_0 valid, factory/pending/mark_valid/rollback SDK adapter verified");
    return 0;
}
