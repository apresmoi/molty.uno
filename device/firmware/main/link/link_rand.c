/* SPDX-License-Identifier: MIT */
#include "link_rand.h"

#ifdef ESP_PLATFORM
#include <stdatomic.h>
#include "bootloader_random.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#else
#include <pthread.h>
#include <stdio.h>
#endif

static bool s_wifi_started = false;
static int s_boot_depth = 0;

#ifdef ESP_PLATFORM
static _Atomic(SemaphoreHandle_t) s_rand_lock;

static void rand_lock(void)
{
    SemaphoreHandle_t m = atomic_load(&s_rand_lock);
    if (!m) {
        SemaphoreHandle_t fresh = xSemaphoreCreateMutex(), none = NULL;
        configASSERT(fresh);
        if (atomic_compare_exchange_strong(&s_rand_lock, &none, fresh)) m = fresh;
        else { vSemaphoreDelete(fresh); m = none; }
    }
    xSemaphoreTake(m, portMAX_DELAY);
}

static void rand_unlock(void)
{
    xSemaphoreGive(atomic_load(&s_rand_lock));
}
#else
static pthread_mutex_t s_rand_lock = PTHREAD_MUTEX_INITIALIZER;
static void rand_lock(void) { pthread_mutex_lock(&s_rand_lock); }
static void rand_unlock(void) { pthread_mutex_unlock(&s_rand_lock); }

static bool host_urandom_fill(uint8_t *out, size_t len)
{
    FILE *f = fopen("/dev/urandom", "rb");
    if (!f) return false;
    size_t got = fread(out, 1, len, f);
    fclose(f);
    return got == len;
}
#endif

#ifdef LINK_SEAL_HOST_TEST
static link_rand_hook_t s_hook = NULL;
static void *s_hook_ctx = NULL;

void link_rand_set_hook(link_rand_hook_t fn, void *ctx)
{
    rand_lock();
    s_hook = fn;
    s_hook_ctx = ctx;
    rand_unlock();
}

void link_rand_reset(void)
{
    rand_lock();
    s_wifi_started = false;
    s_boot_depth = 0;
    s_hook = NULL;
    s_hook_ctx = NULL;
    rand_unlock();
}
#endif

void link_rand_set_wifi_started(bool started)
{
    rand_lock();
    s_wifi_started = started;
    rand_unlock();
}

void link_rand_bootloader_enable(void)
{
    rand_lock();
    if (s_boot_depth == 0) {
#ifdef ESP_PLATFORM
        bootloader_random_enable();
#endif
    }
    s_boot_depth++;
    rand_unlock();
}

void link_rand_bootloader_disable(void)
{
    rand_lock();
    if (s_boot_depth > 0) {
        s_boot_depth--;
        if (s_boot_depth == 0) {
#ifdef ESP_PLATFORM
            bootloader_random_disable();
#endif
        }
    }
    rand_unlock();
}

bool link_rand_ready(void)
{
    rand_lock();
    bool ready = s_wifi_started || s_boot_depth > 0;
    rand_unlock();
    return ready;
}

bool link_rand_fill(uint8_t *out, size_t len)
{
    if (len == 0) return true;
    if (!out) return false;
    rand_lock();
#ifdef LINK_SEAL_HOST_TEST
    if (s_hook) {
        link_rand_hook_t fn = s_hook;
        void *ctx = s_hook_ctx;
        rand_unlock();
        return fn(out, len, ctx);
    }
#endif
    bool ok = false;
    if (s_wifi_started || s_boot_depth > 0) {
#ifdef ESP_PLATFORM
        esp_fill_random(out, len);
        ok = true;
#else
        ok = host_urandom_fill(out, len);
#endif
    }
    rand_unlock();
    return ok;
}

int link_rand_mbedtls_cb(void *ctx, unsigned char *buf, size_t len)
{
    (void)ctx;
    /* -0x003C is MBEDTLS_ERR_ENTROPY_SOURCE_FAILED without pulling in entropy.h */
#if !defined(ESP_PLATFORM) && defined(LINK_SEAL_HOST_TEST)
    /* On host tests, side-channel blinding reads OS entropy without disturbing the ephemeral hook. */
    return (len == 0 || (buf && host_urandom_fill(buf, len))) ? 0 : -0x003C;
#else
    return link_rand_fill(buf, len) ? 0 : -0x003C;
#endif
}
