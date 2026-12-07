#include "link_sdk_stub.h"
#include "link_identity.h"
#include "link_protocol.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "mbedtls/sha256.h"

static bool motor;   /* haptic.h: a vibration motor wired and up (the stub board has none) */
bool haptic_available(void) { return motor; }

int main(void)
{
    assert(link_identity_init() == ESP_OK);
    char first[LINK_ID_LEN+1]; strcpy(first,link_identity_id());
    uint8_t key[32]; memcpy(key,sdk_key,32);
    uint8_t digest[32];
    assert(mbedtls_sha256(key, sizeof(key), digest, 0) == 0);
    char bound[LINK_ID_LEN+1]; link_id_from_hash(bound, digest);
    assert(link_id_valid(first) && !strcmp(first, bound) && !strcmp(first,sdk_id));
    assert(sdk_commits==1 && sdk_key_len==32);
    char owner[33]; strcpy(owner, link_identity_owner_key());
    assert(strlen(owner) == 32 && !strcmp(owner, sdk_owner_key));
    assert(link_identity_init()==ESP_OK && !strcmp(first,link_identity_id()));
    assert(!strcmp(owner, link_identity_owner_key()));
    /* the direct voice link's key: 64 hex, kept, never in the hello (the relay must not learn it) */
    char voice[65]; strcpy(voice, link_identity_voice_key());
    assert(strlen(voice) == 64 && !strcmp(voice, sdk_voice_key) && strcmp(voice, owner));
    assert(sdk_commits==1 && !memcmp(key,sdk_key,32));
    cJSON *hello=link_identity_hello(); assert(hello);
    assert(!strcmp(cJSON_GetObjectItem(hello,"id")->valuestring,first));
    assert(cJSON_GetObjectItem(hello,"key") && cJSON_GetObjectItem(hello,"link_code"));
    assert(!strcmp(cJSON_GetObjectItem(hello, "owner_key")->valuestring, owner));
    { char *all = cJSON_PrintUnformatted(hello); assert(!strstr(all, voice) && !cJSON_GetObjectItem(hello, "voice_key")); free(all); }
    assert(!strcmp(cJSON_GetObjectItem(hello,"board")->valuestring,"test-board"));
    char *caps=cJSON_PrintUnformatted(cJSON_GetObjectItem(hello,"caps"));
    assert(!strcmp(caps,"[\"fluid\",\"e2e\",\"say\",\"say_cues\",\"say_marks\",\"say_text\",\"listen\",\"listen_stop\",\"listen_window\",\"ack\",\"shake_talk\",\"trace\",\"hints\",\"resume\",\"say_cancel\",\"rhythm\",\"wave\",\"gestures\",\"dnd\",\"show\",\"mood\",\"act\",\"creature\",\"working\",\"progress\",\"react\",\"ask\",\"ask_title\",\"update\",\"pkg\",\"scene\",\"scene_turns\",\"atlas\",\"creatures\",\"log_upload\"]")); free(caps);
    cJSON_Delete(hello);
    /* no speaker / mic (the 1.28): no say / listen, so the relay refuses those jobs */
    sdk_caps &= ~(MOLTY_CAP_SPEAKER | MOLTY_CAP_MIC);
    hello=link_identity_hello(); caps=cJSON_PrintUnformatted(cJSON_GetObjectItem(hello,"caps"));
    assert(!strcmp(caps,"[\"fluid\",\"e2e\",\"gestures\",\"dnd\",\"show\",\"mood\",\"act\",\"creature\",\"working\",\"progress\",\"react\",\"ask\",\"ask_title\",\"update\",\"pkg\",\"scene\",\"scene_turns\",\"atlas\",\"creatures\",\"log_upload\"]")); free(caps); cJSON_Delete(hello);
    /* no touch: nothing could answer a question, so no ask, no update and no pkg (nobody could
     * confirm it on screen; the relay gates on these caps) */
    sdk_caps &= ~MOLTY_CAP_TOUCH;
    hello=link_identity_hello(); caps=cJSON_PrintUnformatted(cJSON_GetObjectItem(hello,"caps"));
    assert(!strcmp(caps,"[\"fluid\",\"e2e\",\"gestures\",\"dnd\",\"show\",\"mood\",\"act\",\"creature\",\"working\",\"progress\",\"react\",\"scene\",\"scene_turns\",\"atlas\",\"creatures\",\"log_upload\"]")); free(caps); cJSON_Delete(hello);
    /* a board with a motor says so (cap haptic: the link's buzz) */
    motor = true;
    hello=link_identity_hello(); caps=cJSON_PrintUnformatted(cJSON_GetObjectItem(hello,"caps"));
    assert(strstr(caps,"\"haptic\",\"gestures\"")); free(caps); cJSON_Delete(hello);
    motor = false;
    sdk_caps = 0xFFFFFFFFu;
    char code[9]; strcpy(code,link_identity_code());
    sdk_now=899999999; assert(!link_identity_tick());
    sdk_now=900000000; assert(link_identity_tick());
    assert(strcmp(code,link_identity_code()));
    assert(!strcmp(first,link_identity_id()) && !memcmp(key,sdk_key,32));
    strcpy(sdk_url,"ws://lan:8787");
    assert(link_identity_forget()==ESP_OK && sdk_erases==1 && !sdk_url[0]);
    assert(link_id_valid(link_identity_id()) && strcmp(first,link_identity_id()));
    assert(memcmp(key,sdk_key,32));
    assert(strcmp(owner, link_identity_owner_key()));
    assert(strcmp(voice, link_identity_voice_key()) && strlen(link_identity_voice_key()) == 64);   /* forget: a new one */
    /* Migrate old installations that stored only the MAC identity's key. */
    memcpy(key,sdk_key,32); sdk_id[0]=0;
    assert(link_identity_init()==ESP_OK && link_id_valid(link_identity_id()));
    assert(memcmp(key,sdk_key,32));
    strcpy(sdk_id,"molty-yz23456789");
    sdk_bound_url[0]=0;
    memcpy(key,sdk_key,32);
    assert(link_identity_init()==ESP_OK && !strcmp(link_identity_id(), "molty-yz23456789"));
    assert(link_identity_bind_id("wss://other.example")==ESP_OK && !memcmp(key,sdk_key,32));
    assert(strlen(link_identity_id())==LINK_ID_LEN && !strcmp(sdk_id, "molty-yz23456789"));
    assert(!strcmp(sdk_bound_url, "wss://other.example"));
    assert(link_identity_bind_id("wss://other.example")==ESP_ERR_INVALID_STATE);
    /* Reboot on the bound relay keeps using the key-derived ID. */
    assert(link_identity_init()==ESP_OK);
    link_identity_select_relay("wss://other.example");
    assert(strlen(link_identity_id())==LINK_ID_LEN);
    hello=link_identity_hello(); assert(hello && !strcmp(cJSON_GetObjectItem(hello,"id")->valuestring, link_identity_id())); cJSON_Delete(hello);
    /* Switching back to the original relay restores the preserved legacy ID. */
    link_identity_select_relay("wss://relay.molty.uno");
    assert(!strcmp(link_identity_id(), "molty-yz23456789"));
    hello=link_identity_hello(); assert(hello && !strcmp(cJSON_GetObjectItem(hello,"id")->valuestring, "molty-yz23456789")); cJSON_Delete(hello);
    strcpy(sdk_id,"molty-a1b2c3");
    assert(link_identity_init()==ESP_ERR_INVALID_SIZE);
    puts("LINK IDENTITY PASS: persisted ID/key, reboot, rotation, forget and legacy migration");
}
