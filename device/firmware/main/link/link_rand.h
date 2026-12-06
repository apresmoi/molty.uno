/* SPDX-License-Identifier: MIT
 * link_rand.h - entropy-guarded randomness for E2E pairing and session sealing.
 *
 * On ESP-IDF, esp_fill_random() only produces hardware-backed true entropy while
 * Wi-Fi/BT is started or bootloader_random_enable() is active. Draws outside
 * both are refused so secrets are never generated from a deterministic PRNG. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

void link_rand_set_wifi_started(bool started);
void link_rand_bootloader_enable(void);
void link_rand_bootloader_disable(void);
bool link_rand_ready(void);

/* Fill out[0..len-1] with random bytes. Returns false if no entropy source is active. */
bool link_rand_fill(uint8_t *out, size_t len);

/* mbedTLS f_rng callback backed by the locked entropy source (for Curve25519 blinding). */
int link_rand_mbedtls_cb(void *ctx, unsigned char *buf, size_t len);

#ifdef LINK_SEAL_HOST_TEST
typedef bool (*link_rand_hook_t)(uint8_t *out, size_t len, void *ctx);
void link_rand_set_hook(link_rand_hook_t fn, void *ctx);
void link_rand_reset(void);
#endif
