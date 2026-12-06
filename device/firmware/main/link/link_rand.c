/* SPDX-License-Identifier: MIT */
#include "link_rand.h"

#include <stdatomic.h>

#ifdef ESP_PLATFORM
#include "bootloader_random.h"
#include "esp_random.h"
#else
#include <stdio.h>
#endif

static atomic_bool s_wifi_started = false;
static atomic_int s_boot_depth = 0;

#ifdef LINK_SEAL_HOST_TEST
static link_rand_hook_t s_hook = NULL;
static void *s_hook_ctx = NULL;

void link_rand_set_hook(link_rand_hook_t fn, void *ctx)
{
    s_hook = fn;
    s_hook_ctx = ctx;
}

void link_rand_reset(void)
{
    atomic_store(&s_wifi_started, false);
    atomic_store(&s_boot_depth, 0);
    s_hook = NULL;
    s_hook_ctx = NULL;
}
#endif

void link_rand_set_wifi_started(bool started)
{
    atomic_store(&s_wifi_started, started);
}

void link_rand_bootloader_enable(void)
{
    if (atomic_fetch_add(&s_boot_depth, 1) == 0) {
#ifdef ESP_PLATFORM
        bootloader_random_enable();
#endif
    }
}

void link_rand_bootloader_disable(void)
{
    int prev = atomic_load(&s_boot_depth);
    while (prev > 0) {
        if (atomic_compare_exchange_weak(&s_boot_depth, &prev, prev - 1)) {
            if (prev == 1) {
#ifdef ESP_PLATFORM
                bootloader_random_disable();
#endif
            }
            return;
        }
    }
}

bool link_rand_ready(void)
{
    return atomic_load(&s_wifi_started) || atomic_load(&s_boot_depth) > 0;
}

bool link_rand_fill(uint8_t *out, size_t len)
{
    if (len == 0) return true;
    if (!out) return false;
#ifdef LINK_SEAL_HOST_TEST
    if (s_hook) return s_hook(out, len, s_hook_ctx);
#endif
    if (!link_rand_ready()) return false;
#ifdef ESP_PLATFORM
    esp_fill_random(out, len);
    return true;
#else
    FILE *f = fopen("/dev/urandom", "rb");
    if (!f) return false;
    size_t got = fread(out, 1, len, f);
    fclose(f);
    return got == len;
#endif
}

int link_rand_mbedtls_cb(void *ctx, unsigned char *buf, size_t len)
{
    (void)ctx;
    /* -0x003C is MBEDTLS_ERR_ENTROPY_SOURCE_FAILED without pulling in entropy.h */
    return link_rand_fill(buf, len) ? 0 : -0x003C;
}
