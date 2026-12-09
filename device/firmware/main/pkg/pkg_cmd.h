/*
 * SPDX-License-Identifier: MIT
 *
 * pkg_cmd.h: packages and scenes on the link and the local API (docs/PACKAGES.md
 * sections 2 and 3; the rules are pkg_store.h, pkg_parse.h and scene_player.h).
 *
 *   pkg.install {id, url, sha256, size, name, job?, timeout_ms?}: the owner is asked with
 *            one tap (the ask screen: the name, green, or "no"), then `res ok {job?, id}`.
 *            Refusals at once: invalid_args, bad_url, too_big, no_space, busy (an install
 *            is under way), unsupported (no touch: nobody could say yes). Then one event
 *            {"t":"evt","name":"pkg","data":{job?, id, state, ...}}: state "installed"
 *            (+version), "declined" (+reason: "declined" | "timeout" | "cancelled") or
 *            "failed" (+error: hash_mismatch, too_big, bad_package, no_space, download,
 *            tls, http_<code>, ...). The file comes straight from the allowlisted URL over
 *            verified TLS (the certificate bundle), redirects not followed.
 *   pkg.remove {id} → {removed}; not_installed.   pkg.list {} → {packages: [...]}.
 *   scene.play / scene.queue {pkg, layout, params?, ttl_s?} → {pkg, layout, ttl_s};
 *            not_installed, no_layout, bad_params, bad_package, busy (queue full).
 *   scene.clear {} → {}: back to the creature.
 *   creature.select {id} → {id, name}: a built-in or installed creature package becomes the
 *            creature, and the choice survives a reboot; not_installed, bad_package.
 *   creature.list {} → {current, creatures: [{id, name, version, source}]} ("builtin" or
 *            "installed"; current "" while an uploaded .molty is the creature).
 *   local    GET /api/pkg, DELETE /api/pkg?id=, POST /api/scene (scene.play's args),
 *            GET /api/creature/list, POST /api/creature/select?id=.
 */
#pragma once
#include "cJSON.h"
#include "esp_err.h"
#include "esp_http_server.h"

esp_err_t pkg_cmd_install(const cJSON *args, cJSON **result);
esp_err_t pkg_cmd_remove(const cJSON *args, cJSON **result);
esp_err_t pkg_cmd_list(const cJSON *args, cJSON **result);
esp_err_t pkg_cmd_scene_play(const cJSON *args, cJSON **result);
esp_err_t pkg_cmd_scene_queue(const cJSON *args, cJSON **result);
esp_err_t pkg_cmd_scene_clear(const cJSON *args, cJSON **result);
/* atlas.load, atlas.show: the sky atlas (scene/atlas.h, atlas_cmd.c) */
esp_err_t atlas_cmd_load(const cJSON *args, cJSON **result);
esp_err_t atlas_cmd_show(const cJSON *args, cJSON **result);
esp_err_t pkg_cmd_creature_select(const cJSON *args, cJSON **result);
esp_err_t pkg_cmd_creature_list(const cJSON *args, cJSON **result);
esp_err_t pkg_http_register(httpd_handle_t server);
/** Parses every installed scene package into the cache from a task of its own (after the store is mounted). */
void pkg_cmd_warm(void);
