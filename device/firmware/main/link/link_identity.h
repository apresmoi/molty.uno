#pragma once
#include <stdbool.h>
#include "esp_err.h"
#include "cJSON.h"
esp_err_t link_identity_init(void);
bool link_identity_has_existing_nvs(void);
esp_err_t link_identity_forget(void);
void link_identity_select_relay(const char *relay_url);
esp_err_t link_identity_bind_id(const char *relay_url);
const char *link_identity_id(void);
const char *link_identity_code(void);
const char *link_identity_owner_key(void);
/* 64 lowercase hex: the direct voice link's key (local_voice.h), shown only on the local console. */
const char *link_identity_voice_key(void);
void link_identity_rotate(void);
bool link_identity_tick(void);
cJSON *link_identity_hello(void);
/* The hello's caps array (what this firmware does); cmd status carries it too. */
cJSON *link_identity_caps(void);
