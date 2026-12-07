#include "link_identity.h"
#include "link_protocol.h"
#include "link_e2e.h"
#include "molty_board.h"
#include "haptic.h"
#include <stdio.h>
#include <string.h>
#include "esp_app_desc.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "mbedtls/base64.h"
#include "mbedtls/sha256.h"
#include "nvs.h"

static char s_id[LINK_ID_LEN + 1], s_bound_id[LINK_ID_LEN + 1], s_code[9];
static char s_bound_url[LINK_URL_MAX];
static bool s_use_bound;
static uint8_t s_key[32];
static char s_owner_key[33];
static char s_voice_key[65];   /* the direct voice link's key (local_voice_proto.h): never sent to the relay */
static int64_t s_rotated;

const char *link_identity_id(void) { return s_use_bound ? s_bound_id : s_id; }
const char *link_identity_code(void) { return s_code; }
const char *link_identity_owner_key(void) { return s_owner_key; }
const char *link_identity_voice_key(void) { return s_voice_key; }

static uint32_t random_word(void *ctx) { (void)ctx; return esp_random(); }

void link_identity_rotate(void)
{
    link_code_generate(s_code, random_word, NULL);
    s_rotated = esp_timer_get_time();
}

bool link_identity_tick(void)
{
    if (esp_timer_get_time() - s_rotated < 900000000LL) return false;
    link_identity_rotate();
    return true;
}

static esp_err_t bound_id(char id[LINK_ID_LEN + 1])
{
    uint8_t hash[32];
    if (mbedtls_sha256(s_key, sizeof(s_key), hash, 0) != 0) return ESP_FAIL;
    link_id_from_hash(id, hash);
    return ESP_OK;
}

void link_identity_select_relay(const char *relay_url)
{
    s_use_bound = strlen(s_id) != LINK_ID_LEN &&
                  relay_url && s_bound_url[0] && !strcmp(relay_url, s_bound_url);
}

/* The selected relay refused an unclaimed legacy ID. Keep the legacy ID and key
 * intact so switching back to the original relay preserves its room and pairings. */
esp_err_t link_identity_bind_id(const char *relay_url)
{
    if (strlen(s_id) == LINK_ID_LEN || s_use_bound) return ESP_ERR_INVALID_STATE;
    if (!relay_url || !link_url_valid(relay_url)) return ESP_ERR_INVALID_ARG;
    nvs_handle_t n;
    esp_err_t e = nvs_open("agent_link", NVS_READWRITE, &n);
    if (e != ESP_OK) return e;
    e = nvs_set_str(n, "bound_url", relay_url);
    if (e == ESP_OK) e = nvs_commit(n);
    nvs_close(n);
    if (e == ESP_OK) {
        strcpy(s_bound_url, relay_url);
        s_use_bound = true;
    }
    return e;
}

bool link_identity_has_existing_nvs(void)
{
    nvs_handle_t n;
    if (nvs_open("agent_link", NVS_READONLY, &n) != ESP_OK) return false;
    uint8_t key[32];
    size_t klen = sizeof(key);
    char id[LINK_ID_LEN + 1];
    size_t ilen = sizeof(id);
    bool has = (nvs_get_blob(n, "device_key", key, &klen) == ESP_OK && klen == sizeof(key)) ||
               (nvs_get_str(n, "device_id", id, &ilen) == ESP_OK && id[0] != 0);
    memset(key, 0, sizeof(key));
    nvs_close(n);
    return has;
}

esp_err_t link_identity_init(void)
{
    nvs_handle_t n;
    esp_err_t e = nvs_open("agent_link", NVS_READWRITE, &n);
    if (e != ESP_OK) return e;
    bool dirty = false;
    size_t len = sizeof(s_key);
    esp_err_t key_err = nvs_get_blob(n, "device_key", s_key, &len);
    size_t id_len = sizeof(s_id);
    esp_err_t id_err = nvs_get_str(n, "device_id", s_id, &id_len);
    /* Older firmware stored only a key for its MAC-derived ID. Migrate both
     * together: the old public ID must never be reused with a new key. */
    if ((key_err == ESP_OK || key_err == ESP_ERR_NVS_NOT_FOUND) &&
        (id_err == ESP_OK || id_err == ESP_ERR_NVS_NOT_FOUND) &&
        (key_err == ESP_ERR_NVS_NOT_FOUND || id_err == ESP_ERR_NVS_NOT_FOUND)) {
        esp_fill_random(s_key, sizeof(s_key));
        e = bound_id(s_id);
        if (e == ESP_OK) e = nvs_set_str(n, "device_id", s_id);
        if (e == ESP_OK) e = nvs_set_blob(n, "device_key", s_key, sizeof(s_key));
        dirty = true;
    } else if (key_err != ESP_OK) e = key_err;
    else if (id_err != ESP_OK) e = id_err;
    else if (len != sizeof(s_key) || !link_id_valid(s_id)) e = ESP_ERR_INVALID_SIZE;
    if (e == ESP_OK) e = bound_id(s_bound_id);
    if (e == ESP_OK) {
        size_t bound_len = sizeof(s_bound_url);
        esp_err_t be = nvs_get_str(n, "bound_url", s_bound_url, &bound_len);
        if (be == ESP_ERR_NVS_NOT_FOUND) s_bound_url[0] = 0;
        else if (be != ESP_OK) e = be;
        else if (!link_url_valid(s_bound_url)) s_bound_url[0] = 0;
        s_use_bound = false;
    }
    if (e == ESP_OK) {
        size_t owner_len = sizeof(s_owner_key);
        e = nvs_get_str(n, "owner_key", s_owner_key, &owner_len);
        if (e == ESP_ERR_NVS_NOT_FOUND) {
            uint8_t bytes[16];
            esp_fill_random(bytes, sizeof(bytes));
            for (size_t i = 0; i < sizeof(bytes); i++) snprintf(s_owner_key + i * 2, 3, "%02x", bytes[i]);
            e = nvs_set_str(n, "owner_key", s_owner_key);
            dirty = true;
        } else if (e == ESP_OK && owner_len != sizeof(s_owner_key)) e = ESP_ERR_INVALID_SIZE;
    }
    if (e == ESP_OK) {
        size_t voice_len = sizeof(s_voice_key);
        e = nvs_get_str(n, "voice_key", s_voice_key, &voice_len);
        if (e == ESP_ERR_NVS_NOT_FOUND) {
            uint8_t bytes[32];
            esp_fill_random(bytes, sizeof(bytes));
            for (size_t i = 0; i < sizeof(bytes); i++) snprintf(s_voice_key + i * 2, 3, "%02x", bytes[i]);
            memset(bytes, 0, sizeof(bytes));
            e = nvs_set_str(n, "voice_key", s_voice_key);
            dirty = true;
        } else if (e == ESP_OK && voice_len != sizeof(s_voice_key)) e = ESP_ERR_INVALID_SIZE;
    }
    if (e == ESP_OK && dirty) e = nvs_commit(n);
    nvs_close(n);
    if (e == ESP_OK) link_identity_rotate();
    return e;
}

esp_err_t link_identity_forget(void)
{
    nvs_handle_t n;
    esp_err_t e = nvs_open("agent_link", NVS_READWRITE, &n);
    if (e != ESP_OK) return e;
    e = nvs_erase_all(n);
    if (e == ESP_OK) e = nvs_commit(n);
    nvs_close(n);
    if (e == ESP_OK) {
        memset(s_key, 0, sizeof(s_key));
        s_bound_url[0] = 0;
        s_use_bound = false;
        e = link_identity_init();
    }
    return e;
}

/* What this firmware does, for the relay's hello and cmd status (the phone reads it there by the direct link). */
cJSON *link_identity_caps(void)
{
    /* say / listen only where the board has a speaker / mic (the relay refuses those
     * jobs up front otherwise); board names the hardware for agents and support */
    const bool priv = link_e2e_is_private();
    const char *caps[44]; int n = 0;
    caps[n++] = "fluid";
    caps[n++] = "e2e";
    if (!priv) {
        if (molty_board_has(MOLTY_CAP_SPEAKER)) caps[n++] = "say";
        if (molty_board_has(MOLTY_CAP_SPEAKER)) caps[n++] = "say_cues";   /* say {cues:true}: word-timed text */
        if (molty_board_has(MOLTY_CAP_SPEAKER)) caps[n++] = "say_marks";  /* say {marks}: inline [mood]/[action] cues fire on their word */
        if (molty_board_has(MOLTY_CAP_SPEAKER)) caps[n++] = "say_text";   /* cmd say_text: a running say's text, further */
        if (molty_board_has(MOLTY_CAP_MIC)) caps[n++] = "listen";
        if (molty_board_has(MOLTY_CAP_MIC)) caps[n++] = "listen_stop";   /* the relay may end a listen early (turn_end) */
        if (molty_board_has(MOLTY_CAP_MIC)) caps[n++] = "listen_window";   /* ms optional (the setting), 0..30000, 0 = unlimited */
        if (molty_board_has(MOLTY_CAP_MIC)) caps[n++] = "ack";   /* acknowledges the end of a turn itself (chirp + thinking) */
        if (molty_board_has(MOLTY_CAP_MIC) && molty_board_has(MOLTY_CAP_IMU)) caps[n++] = "shake_talk";   /* a shake starts a listen (setting) */
        if (molty_board_has(MOLTY_CAP_MIC)) caps[n++] = "trace";   /* listen frames carry the turn trace (ct, lv, cl, rt, wq; end: tr) */
        if (molty_board_has(MOLTY_CAP_MIC)) caps[n++] = "hints";   /* takes {"t":"hint"} while listening: listener reactions */
        if (molty_board_has(MOLTY_CAP_SPEAKER) || molty_board_has(MOLTY_CAP_MIC)) caps[n++] = "resume";   /* keeps a say / listen through a short drop (hello.resume) */
        if (molty_board_has(MOLTY_CAP_SPEAKER)) caps[n++] = "say_cancel";   /* the relay may drop a say it gave up on */
        if (molty_board_has(MOLTY_CAP_SPEAKER)) caps[n++] = "rhythm";   /* rhythm.play / .set / .stop: the beat player (rhythm.h) */
        if (molty_board_has(MOLTY_CAP_SPEAKER)) caps[n++] = "wave";     /* wave.play / .set / .stop: the tone player (wave.h) */
    }
    if (haptic_available()) caps[n++] = "haptic";   /* cmd buzz: the vibration motor (haptic.h) */
    caps[n++] = "gestures";   /* cmd gestures: tap, double tap and the buttons do what the human chose */
    caps[n++] = "dnd";   /* reports do not disturb (evt dnd); the relay holds back unprompted speech */
    caps[n++] = "show"; caps[n++] = "mood"; caps[n++] = "act"; caps[n++] = "creature";
    caps[n++] = "working";   /* mood working; actions inspect, paddle */
    caps[n++] = "progress";   /* progress {pct?, done?}: a line fills the ring while the creature works */
    caps[n++] = "react";   /* mood {react:true}: shown, never counted as an explicit mood (the turn's ack stays) */
    if (molty_board_has(MOLTY_CAP_TOUCH)) caps[n++] = "ask";   /* answered by a tap */
    if (molty_board_has(MOLTY_CAP_TOUCH)) caps[n++] = "ask_title";   /* ask {title?}, labels 14 / 10 / 8 by count (link_ask_label_max) */
    if (molty_board_has(MOLTY_CAP_TOUCH)) caps[n++] = "update";   /* self-update, confirmed by a tap */
    if (molty_board_has(MOLTY_CAP_TOUCH)) caps[n++] = "pkg";   /* pkg.install (confirmed by a tap), pkg.remove, pkg.list */
    caps[n++] = "scene";   /* scene.play / scene.queue / scene.clear: an installed package's layouts */
    caps[n++] = "scene_turns";   /* a scene stays up while Molty listens, thinks and speaks over it (fw 0.1.1) */
    if (!priv) caps[n++] = "atlas";   /* atlas.load / atlas.show: the sky atlas's cards (atlas.h) */
    caps[n++] = "creatures";   /* creature.select / creature.list: the built-in and installed creature packages */
    if (!priv) caps[n++] = "log_upload";   /* sends its log lines up ({"t":"log"}) when the relay's welcome asks */
    return cJSON_CreateStringArray(caps, n);
}

cJSON *link_identity_hello(void)
{
    char key[48]; size_t len;
    if (mbedtls_base64_encode((unsigned char *)key, sizeof(key), &len, s_key, sizeof(s_key))) return NULL;
    key[len] = 0;
    cJSON *j = cJSON_CreateObject();
    if (!j) return NULL;
    cJSON_AddStringToObject(j, "t", "hello");
    cJSON_AddStringToObject(j, "id", link_identity_id());
    cJSON_AddStringToObject(j, "key", key);
    memset(key, 0, sizeof(key));
    cJSON_AddStringToObject(j, "fw", esp_app_get_description()->version);
    const bool priv = link_e2e_is_private();
    cJSON_AddItemToObject(j, "caps", link_identity_caps());
    cJSON_AddStringToObject(j, "board", molty_board_id());
    cJSON_AddStringToObject(j, "mode", priv ? "private" : "legacy");
    const char *inv_id = link_e2e_invite_id();
    if (inv_id && inv_id[0]) cJSON_AddStringToObject(j, "invite_id", inv_id);
    if (!priv) cJSON_AddStringToObject(j, "link_code", s_code);
    cJSON_AddStringToObject(j, "owner_key", s_owner_key);
    return j;
}
