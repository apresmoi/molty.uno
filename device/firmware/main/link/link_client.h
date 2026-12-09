#pragma once
#include <stdbool.h>
#include "esp_err.h"
#include "esp_http_server.h"
#include "cJSON.h"
esp_err_t link_client_init(void);
esp_err_t link_http_register(httpd_handle_t server);
esp_err_t link_send_json(const cJSON *j);
esp_err_t link_send_binary(const void *data, size_t len);
bool link_client_connected(void);
/* A record from the direct voice link (local_voice.h) for the link task, which owns the audio jobs:
 * JSON text, or (binary) a say's audio frame; NULL data: the link went down. Any task but the link task. */
void link_client_post_local(const void *data, size_t len, bool binary);
/* Link task: the command running now came by the direct link (its job is the phone's). */
bool link_client_cmd_local(void);
/* To the relay, or (local) to the phone by the direct link. */
esp_err_t link_send_reply(bool local, const cJSON *j);
/* Since the last call (then from zero): messages the socket handed the link task, those it dropped (the link task 8
 * behind for 750 ms: the link then resets), the most waiting at once, the link task's longest turn of its loop without
 * its wait for a message (ms). For a say's log line (link_audio.c). Any task. */
typedef struct { unsigned msgs, drops, most, turn_ms; } link_rx_stats_t;
void link_rx_stats(link_rx_stats_t *out);
/* For the screen's status mark (sense.c): Wi-Fi has an IP, the relay welcomed this
 * socket, the relay refused the device key (4401) and the 5-minute retry is pending. */
void link_client_health(bool *wifi, bool *relay, bool *auth_failed);
