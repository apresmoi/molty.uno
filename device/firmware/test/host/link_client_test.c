#include "link_sdk_stub.h"
#include "../../main/link/link_client.c"
#include <assert.h>
#include <pthread.h>
#include <setjmp.h>
#include <stdio.h>
#include <time.h>

struct sdk_ws { bool connected; };
static void (*callback)(void *,esp_event_base_t,int32_t,void *);
static jmp_buf stopped;
static unsigned starts, stops, hellos, codes, forgets, wipes, steps, stage;
static int64_t close_at, forget_at;
static char test_code[9]="ABCDEFGH";
static unsigned scenario, injected_close;
extern char sdk_forget[2];
/* the creature on screen (link_cmd_creature_frame): its generation, and the frames sent */
static unsigned creature_gen=1, creatures;
cJSON *link_cmd_creature_frame(unsigned *gen) {
    if (*gen==creature_gen) return NULL;
    *gen=creature_gen;
    return link_evt_creature_frame("{\"id\":\"duck\",\"name\":\"Duck\"}");
}
/* do not disturb (power.h): the switch, its generation, and the frames sent (the last one's on) */
static unsigned dnd_gen=1, dnds; static bool dnd_on, dnd_last;
bool power_dnd(void) { return dnd_on; }
unsigned power_dnd_gen(void) { return dnd_gen; }
/* activity log uploads: the {"t":"log"} frames sent, in order, and when */
static unsigned logs, log_calls;
static bool log_prev[8];
static int64_t log_at[8];
static unsigned prev_left, cur_left;      /* frames the fake ring still has */
static cJSON *fake_log_frame(bool prev, uint32_t *cursor, int max_lines, int backlog) {
    log_calls++;
    assert(max_lines==48);
    unsigned *left = prev ? &prev_left : &cur_left;
    /* the backlog bound (2 frames) applies to the first frame after a welcome only */
    static bool prev_seen, cur_seen;
    if (prev) { assert(backlog==(prev_seen ? 0 : 96)); prev_seen=true; }
    else { assert(backlog==(cur_seen ? 0 : 96)); cur_seen=true; }
    if (!*left) return NULL;
    (*left)--; (*cursor)+=10;
    cJSON *f=cJSON_CreateObject(); cJSON_AddStringToObject(f,"t","log");
    if (prev) cJSON_AddBoolToObject(f,"prev",true);
    return f;
}

static void text_event(const char *text) {
    esp_websocket_event_data_t d={.op_code=1,.data_ptr=(char *)text,.data_len=(int)strlen(text),.payload_len=(int)strlen(text),.fin=true};
    callback(NULL,NULL,WEBSOCKET_EVENT_DATA,&d);
}
static void close_event(unsigned code) {
    char bytes[2]={(char)(code>>8),(char)code};
    esp_websocket_event_data_t d={.op_code=8,.data_ptr=bytes,.data_len=2};
    callback(NULL,NULL,WEBSOCKET_EVENT_DATA,&d);
    close_at=sdk_now;
}
esp_websocket_client_handle_t esp_websocket_client_init(const esp_websocket_client_config_t *cfg) {
    const char *uri = scenario==6 && stage ? "ws://relay.example:8787/v1/device?id=molty-abcdefghij"
                                          : "ws://192.168.1.2:8787/v1/device?id=molty-abcdefghij";
    assert(!strcmp(cfg->uri, uri));
    assert(cfg->disable_auto_reconnect && cfg->crt_bundle_attach);
    /* a radio stall rides on TCP retransmit; the component aborts when this runs out */
    assert(cfg->network_timeout_ms>=15000 && cfg->pingpong_timeout_sec>cfg->network_timeout_ms/1000);
    return calloc(1,sizeof(struct sdk_ws));
}
esp_err_t esp_websocket_register_events(esp_websocket_client_handle_t ws,int id,void (*fn)(void *,esp_event_base_t,int32_t,void *),void *arg) {
    (void)ws;(void)id;(void)arg; callback=fn; return ESP_OK;
}
esp_err_t esp_websocket_client_start(esp_websocket_client_handle_t ws) {
    starts++; ws->connected=true; callback(NULL,NULL,WEBSOCKET_EVENT_CONNECTED,NULL);
    /* scenario 5: a relay that takes log uploads (and gives its clock); else an older one */
    if (scenario==2 && starts==2) return ESP_OK;   /* the revoked room closes after hello */
    text_event(scenario==5 ? "{\"t\":\"welcome\",\"now\":1790000000000,\"log\":{\"max_lines\":48}}" : "{\"t\":\"welcome\"}");
    /* the relay's listener hints (cap hints): handed to link_audio; a malformed one is not;
     * deeply nested JSON is dropped before cJSON_ParseWithOpts. */
    if (scenario==5) {
        text_event("{\"t\":\"hint\",\"job\":5,\"k\":\"pause\"}");
        text_event("{\"t\":\"hint\",\"job\":\"j1\",\"k\":\"question\"}");
        text_event("[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]");
    }
    return ESP_OK;
}
esp_err_t esp_websocket_client_stop(esp_websocket_client_handle_t ws) { ws->connected=false; stops++; return ESP_OK; }
esp_err_t esp_websocket_client_destroy(esp_websocket_client_handle_t ws) { free(ws); return ESP_OK; }
bool esp_websocket_client_is_connected(esp_websocket_client_handle_t ws) { return ws->connected; }
int esp_websocket_client_send_text(esp_websocket_client_handle_t ws,const char *text,int n,unsigned timeout) {
    (void)ws;(void)timeout;
    cJSON *j=cJSON_Parse(text); assert(j);
    const char *type=cJSON_GetObjectItem(j,"t")->valuestring;
    if(!strcmp(type,"hello")) {
        hellos++;
        if (scenario==2 && starts==2) close_event(LINK_CLOSE_FORGOTTEN);
    }
    if(!strcmp(type,"evt") && !strcmp(cJSON_GetObjectItem(j,"name")->valuestring,"creature")) {
        assert(link_client_connected() && !strcmp(cJSON_GetObjectItem(cJSON_GetObjectItem(j,"data"),"id")->valuestring,"duck"));
        creatures++;
    }
    if(!strcmp(type,"evt") && !strcmp(cJSON_GetObjectItem(j,"name")->valuestring,"dnd")) {
        assert(link_client_connected());
        dnd_last=cJSON_IsTrue(cJSON_GetObjectItem(cJSON_GetObjectItem(j,"data"),"on")); dnds++;
    }
    if(!strcmp(type,"log")) {
        assert(logs<8); log_prev[logs]=cJSON_IsTrue(cJSON_GetObjectItem(j,"prev")); log_at[logs]=sdk_now; logs++;
    }
    if(!strcmp(type,"link_code")) {
        codes++;
        assert(!strcmp(cJSON_GetObjectItem(j,"code")->valuestring,test_code));
        assert(!strcmp(cJSON_GetObjectItem(j,"link_code")->valuestring,test_code));
    }
    if(!strcmp(type,"forget")) {
        forgets++; forget_at=sdk_now;
        if(scenario==2) sdk_now+=17000; /* sending consumes part of the 3 s budget */
    }
    cJSON_Delete(j); return n;
}
static atomic_bool bin_hold_enabled = false;
static atomic_bool bin_in_flight = false;
static atomic_bool bin_finished = false;
static atomic_int bin_send_calls = 0;
static atomic_int audio_enter_priv_calls = 0;
static atomic_bool audio_enter_priv_saw_in_flight = false;

int esp_websocket_client_send_bin(esp_websocket_client_handle_t ws,const void *p,int n,unsigned ticks) {
    (void)ws;(void)p;assert(ticks>=10000);
    atomic_fetch_add(&bin_send_calls, 1);
    if (atomic_load(&bin_hold_enabled)) {
        atomic_store(&bin_in_flight, true);
        /* in flight until private mode has begun (link_audio_enter_private ran): by order, never a time window that a
         * busy machine could miss */
        while (!atomic_load(&audio_enter_priv_calls)) {
            struct timespec ts = { .tv_sec = 0, .tv_nsec = 1000000 };
            nanosleep(&ts, NULL);
        }
        atomic_store(&bin_finished, true);
    }
    return n;
}
esp_err_t link_identity_init(void) { return ESP_OK; }
bool link_identity_has_existing_nvs(void) { return false; }
static char selected_relay[384];
void link_identity_select_relay(const char *relay_url) { snprintf(selected_relay, sizeof(selected_relay), "%s", relay_url ? relay_url : ""); }
esp_err_t link_identity_bind_id(const char *relay_url) { (void)relay_url; return ESP_ERR_INVALID_STATE; }
const char *link_identity_id(void) { return "molty-abcdefghij"; }
const char *link_identity_code(void) { return test_code; }
const char *link_identity_owner_key(void) { return "0123456789abcdef0123456789abcdef"; }
const char *link_identity_voice_key(void) { return "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"; }
/* local_voice.h: the direct voice link (its own task, not run here) */
esp_err_t local_voice_init(void) { return ESP_OK; }
void local_voice_status(cJSON *j) { cJSON_AddObjectToObject(j, "direct"); }
static unsigned direct_ends;   /* the phone's end of turn, handed to the link task */
void link_audio_direct_turn_end(const cJSON *m) {
    assert(!strcmp(cJSON_GetObjectItem(m,"t")->valuestring,"stt.turn_end") && !strcmp(cJSON_GetObjectItem(m,"id")->valuestring,"j1"));
    direct_ends++;
}
/* ...the phone running turns over it: its commands' answers go back to it, its say frames to the audio
 * job (local), its link's end to link_audio_direct_down; never to the relay */
static unsigned lv_res_ok, lv_res_forbidden, lv_frames_in, lv_downs, local_cmds;
esp_err_t local_voice_send_json(const cJSON *j) {
    assert(!strcmp(cJSON_GetObjectItem(j,"t")->valuestring,"res"));
    if (cJSON_IsTrue(cJSON_GetObjectItem(j,"ok"))) { assert(!strcmp(cJSON_GetObjectItem(j,"id")->valuestring,"p1")); lv_res_ok++; }
    else { assert(!strcmp(cJSON_GetObjectItem(j,"error")->valuestring,"forbidden")); lv_res_forbidden++; }
    return ESP_OK;
}
void link_audio_direct_down(void) { lv_downs++; }
static void post_text(const char *m) { link_client_post_local(m, strlen(m), false); }
bool link_identity_tick(void) { return false; }
cJSON *link_identity_hello(void) { return cJSON_Parse("{\"t\":\"hello\"}"); }
esp_err_t link_identity_forget(void) {
    wipes++;
    if(scenario==1) { assert(forgets==1 && atomic_load(&s_close_code)==4410); assert(sdk_now-forget_at<3000000); }
    if(scenario==2) assert(forgets==1 && starts==2 && sdk_now-forget_at>=3000000);
    if(scenario==3) assert(forgets==1 && starts==1);
    assert(!strcmp(sdk_forget, "1"));
    assert(!s_ws); /* socket stopped before changing its identity */
    xSemaphoreGive(s_config); /* release lock held by caller before longjmp unwinds */
    longjmp(stopped,1);
}
esp_err_t link_audio_init(void) { return ESP_OK; }
esp_err_t link_pair_init(void) { return ESP_OK; }
void link_cmd_init(void) {}
void link_audio_cancel(void) {}
void link_audio_enter_private(void) {
    atomic_fetch_add(&audio_enter_priv_calls, 1);
    if (atomic_load(&bin_in_flight) && !atomic_load(&bin_finished)) {
        atomic_store(&audio_enter_priv_saw_in_flight, true);
    }
}
bool link_audio_probe(void) { return false; }
void link_audio_pong(void) {}
void link_audio_link_down(void) {}
void link_audio_resume_hello(cJSON *hello) { (void)hello; }
void link_audio_resume_welcome(const cJSON *welcome) { (void)welcome; }
static bool relay_adopts;
void link_audio_relay_adopts(bool on) { relay_adopts=on; }
void link_audio_hold(bool down, const char *input) { (void)down; (void)input; }
void link_pair_cancel(void) {}
esp_err_t link_ui_show_pair_private(const char *agent_name, bool switching) { (void)agent_name; (void)switching; return ESP_OK; }
void link_pair_ui_close(int pick) { (void)pick; }
esp_err_t mole_fluid_set_text(const char *t, int len) { (void)t; (void)len; return ESP_OK; }
esp_err_t mole_fluid_scene(mole_scene_op_t op, struct scene *sc) { (void)op; (void)sc; return ESP_OK; }
void atlas_clear(void) {}
void rhythm_clear_library(void) {}
void wave_clear_library(void) {}
bool self_update_image_valid(void) { return true; }
esp_err_t link_cmd_show_text(const char *text, size_t len, int wpm) { (void)text; (void)len; (void)wpm; return ESP_OK; }
esp_err_t link_cmd_show_text_marks(const char *text, size_t len, int wpm, const link_mark_t *marks, int nmarks) {
    (void)text; (void)len; (void)wpm; (void)marks; (void)nmarks; return ESP_OK;
}
void link_cmd_marks_clear(void) {}
void link_cmd_marks_tick(void) {}
esp_err_t link_cmd_private_status(cJSON **out) { *out = cJSON_CreateObject(); return ESP_OK; }
esp_err_t link_ask_open(const char *job, const char *title, const char *detail, const char *const *labels, const int32_t *colors, int n, unsigned timeout_ms, link_ask_done_t done) {
    (void)job;(void)title;(void)detail;(void)labels;(void)colors;(void)n;(void)timeout_ms;(void)done; return ESP_OK;
}
esp_err_t link_ask_open_private(const uint8_t kid[8], const uint8_t rid[16], const char *job, const char *title, const char *const *labels, const int32_t *colors, int n, unsigned timeout_ms) {
    (void)kid;(void)rid;(void)job;(void)title;(void)labels;(void)colors;(void)n;(void)timeout_ms; return ESP_OK;
}
void link_ask_cancel_for_kid(const uint8_t kid[8]) { (void)kid; }
void link_audio_tick(void) {}
static char hint_job[64], hint_kind[16]; static unsigned hints;
void link_audio_hint(const char *job, const char *kind) { snprintf(hint_job,sizeof(hint_job),"%s",job); snprintf(hint_kind,sizeof(hint_kind),"%s",kind); hints++; }
/* link_ask.c: ticked every loop, its question cancelled whenever the session goes */
static unsigned ask_cancels, ask_ticks, ask_cancels_connected;
void link_ask_cancel(void) { ask_cancels++; if (link_client_connected()) ask_cancels_connected++; }
void link_ask_tick(void) { ask_ticks++; }
/* self_update.c: told of every welcome (a fresh image is kept on it), and the refusal
 * code a handler chose (link_cmd_refuse) is the res's error */
static unsigned welcomes;
void self_update_welcomed(void) { welcomes++; assert(link_client_connected()); }
static unsigned allows;   /* the fluid may take internal RAM once the network is up */
void mole_fluid_allow_internal(void) { allows++; assert(link_client_connected()); }
const char *link_cmd_refusal(void) { return "bad_url"; }
void link_pair_tick(void) {}
void link_pair_status(cJSON *j) { cJSON_AddNullToObject(j,"pair"); cJSON_AddNullToObject(j,"last_pair"); }
void link_pair_request(const cJSON *args) { (void)args; assert(!"unexpected pairing"); }
esp_err_t link_audio_receive(const void *data,size_t n,bool local) { assert(local && n==5 && !memcmp(data,"frame",5)); lv_frames_in++; return ESP_OK; }
esp_err_t link_cmd_run(const char *name,const cJSON *args,cJSON **out) {
    (void)args; assert(!strcmp(name,"mood") && link_client_cmd_local()); local_cmds++; *out=cJSON_CreateObject(); return ESP_OK;
}

static void tick(void) {
    assert(++steps<160); /* deterministic watch/termination condition */
    if(scenario==0) {
        httpd_req_t r={0}; assert(http_get(&r)==ESP_OK);
        assert(!strcmp(cJSON_GetObjectItem(sdk_sent,"device_id")->valuestring, link_identity_id()));
        /* the creature and do not disturb went up once on the welcome; a change goes up too, on the same socket */
        if(link_client_connected()) assert(strlen(cJSON_GetObjectItem(sdk_sent,"voice_key")->valuestring)==64 && cJSON_GetObjectItem(sdk_sent,"direct"));
        if(link_client_connected() && !stage) {
            assert(creatures==1 && dnds==1 && !dnd_last); strcpy(test_code,"JKLMNPQR"); creature_gen++; dnd_on=true; dnd_gen++; stage++;
            /* the phone's end of turn by the direct link reaches the link task */
            direct_ends=0; post_text("{\"t\":\"stt.turn_end\",\"id\":\"j1\"}");
            /* the phone's command runs and is answered to it; a package command is refused; its audio and its end go on */
            post_text("{\"t\":\"cmd\",\"id\":\"p1\",\"name\":\"mood\",\"args\":{\"mood\":\"happy\"}}");
            post_text("{\"t\":\"cmd\",\"id\":\"p2\",\"name\":\"pkg.install\",\"args\":{}}");
            link_client_post_local("frame", 5, true);
            link_client_post_local(NULL, 0, false);
        }
        else if(codes) {
            assert(starts==1 && stops==0 && hellos==1 && creatures==2 && dnds==2 && dnd_last && direct_ends==1);
            assert(local_cmds==1 && lv_res_ok==1 && lv_res_forbidden==1 && lv_frames_in==1 && lv_downs==1 && !link_client_cmd_local());
            longjmp(stopped,1);
        }
    } else if(scenario==6) {
        if (link_client_connected() && !stage) {
            const char *body = "{\"relay_url\":\"ws://relay.example:8787\"}";
            httpd_req_t r = {.content_len=(int)strlen(body), .body=body};
            assert(http_set(&r)==ESP_OK);
            assert(!cJSON_GetObjectItem(sdk_sent,"device_id")->valuestring[0]);
            assert(!cJSON_IsTrue(cJSON_GetObjectItem(sdk_sent,"connected")));
            stage=1;
            text_event("{\"t\":\"welcome\"}"); /* still the old socket */
        } else if (stage && link_client_connected()) {
            assert(starts==2);
            assert(!strcmp(selected_relay, "ws://relay.example:8787"));
            httpd_req_t r={0}; assert(http_get(&r)==ESP_OK);
            assert(!strcmp(cJSON_GetObjectItem(sdk_sent,"device_id")->valuestring, link_identity_id()));
            assert(!strcmp(cJSON_GetObjectItem(sdk_sent,"relay_url")->valuestring, "ws://relay.example:8787"));
            char announced[9], announced_inv[17];
            const unsigned before=hellos;
            assert(!send_hello(announced, announced_inv, "ws://wrong.example") && hellos==before);
            assert(send_hello(announced, announced_inv, "ws://relay.example:8787") && hellos==before+1);
            longjmp(stopped,1);
        }
    } else if(scenario==5) {
        /* the previous boot's lines first, then this boot's backlog, 2 s apart */
        if(logs==2 && !stage) {
            assert(log_prev[0] && !log_prev[1] && log_at[1]-log_at[0]>=2000000);
            assert(sdk_sync_wall==1790000000000LL && sdk_sync_up<=sdk_now/1000);
            stage=1; steps=0; cur_left=1; sdk_log_request=true;   /* a job ended: its lines go up */
        } else if(stage==1 && logs==3) {
            assert(!log_prev[2] && log_at[2]-log_at[1]>=2000000);
            /* nothing new: no more frames */
            stage=2; steps=0;
        } else if(stage==2 && steps>60) { assert(logs==3 && s_prev_done && !s_log_due); longjmp(stopped,1); }
    } else if(scenario<=3) {
        if(link_client_connected() && !stage) {
            httpd_req_t r={0}; assert(http_forget(&r)==ESP_OK); stage++;
        }
        if (forgets && scenario==3) close_event(LINK_CLOSE_FORGOTTEN);
        if(forgets && scenario==1 && !injected_close) {
            assert(wipes==0); text_event("{\"t\":\"forgotten\"}");
            /* Forgotten text alone must not trigger the identity wipe. */
            if(sdk_now-forget_at>=200000) { injected_close=4410; close_event(4410); }
        }
    } else {
        if(link_client_connected() && stage==0) { close_event(injected_close); stage=1; }
        else if(!s_ws && stage==1) {
            assert(starts==1);
            httpd_req_t r={0}; assert(http_get(&r)==ESP_OK);
            assert(cJSON_IsTrue(cJSON_GetObjectItem(sdk_sent,"auth_failed"))==(injected_close==4401));
            assert(cJSON_GetObjectItem(sdk_sent,"close_code")->valueint==(int)injected_close);
            sdk_now=close_at+(injected_close==4401 ? 300000000LL : 1000000LL)-1; stage=2;
        } else if(stage==2) {
            assert(starts==1); sdk_now=close_at+(injected_close==4401 ? 300000000LL : 1000000LL); stage=3;
        } else if(stage==3 && starts==2 && link_client_connected()) {
            assert(!atomic_load(&s_auth) && creatures==2 && dnds==2); longjmp(stopped,1);   /* again after the new welcome */
        }
    }
}
static void run(unsigned which,unsigned code) {
    disconnect("test");
    strcpy(s_url,"ws://192.168.1.2:8787"); strcpy(test_code,"ABCDEFGH");
    atomic_store(&s_auth,false); atomic_store(&s_connected,false); atomic_store(&s_lost,false);
    strcpy(sdk_forget, which==3 ? "1" : "");
    atomic_store(&s_forget, which==3); atomic_store(&s_forget_force, false); atomic_store(&s_reconnect,false); atomic_store(&s_close_code,0);
    s_confirmed=false;
    httpd_req_t r={0}; assert(http_get(&r)==ESP_OK);
    assert(!cJSON_GetObjectItem(sdk_sent,"device_id")->valuestring[0]);
    assert(!cJSON_GetObjectItem(sdk_sent,"link_code")->valuestring[0]);
    assert(!cJSON_GetObjectItem(sdk_sent,"owner_key") && !cJSON_GetObjectItem(sdk_sent,"voice_key"));
    starts=stops=hellos=codes=forgets=wipes=steps=stage=creatures=dnds=0; dnd_on=false; dnd_gen=1;
    sdk_now=close_at=forget_at=0; scenario=which; injected_close=code; sdk_wait=tick;
    logs=0; prev_left=which==5 ? 1 : 0; cur_left=which==5 ? 1 : 0;
    s_prev_done=false; s_prev_first=true; s_log_last=0; s_log_cur=s_prev_cur=0; s_log_max=0;
    if(!setjmp(stopped)) link_task(NULL);
    sdk_wait=NULL;
}
static void *in_flight_binary_sender_fn(void *arg) {
    (void)arg;
    assert(link_send_binary("pcm", 3) == ESP_OK);
    return NULL;
}

static void test_enter_private_send_barrier(void) {
    /* Finding 7: exercise the REAL production barrier in link_client.c:e2e_on_enter_private()
     * against a real concurrent link_send_binary() holding s_send. Removing the s_send
     * take/give barrier in link_client.c causes e2e_on_enter_private() to return while
     * esp_websocket_client_send_bin is still in flight (bin_finished == false). */
    disconnect("test");
    struct sdk_ws fake_ws = { .connected = true };
    s_ws = &fake_ws;
    sdk_e2e_private = false;
    atomic_store(&bin_hold_enabled, true);
    atomic_store(&bin_in_flight, false);
    atomic_store(&bin_finished, false);
    atomic_store(&bin_send_calls, 0);
    atomic_store(&audio_enter_priv_calls, 0);
    atomic_store(&audio_enter_priv_saw_in_flight, false);

    pthread_t th;
    assert(pthread_create(&th, NULL, in_flight_binary_sender_fn, NULL) == 0);
    while (!atomic_load(&bin_in_flight)) {
        struct timespec ts = { .tv_sec = 0, .tv_nsec = 1000000 };
        nanosleep(&ts, NULL);
    }

    /* Enter private mode while the binary frame is mid-socket-write. */
    sdk_e2e_private = true;
    e2e_on_enter_private();

    /* Production barrier MUST have waited for the in-flight send_bin to finish before returning! */
    assert(atomic_load(&audio_enter_priv_calls) == 1);
    assert(atomic_load(&audio_enter_priv_saw_in_flight) == true);
    assert(atomic_load(&bin_finished) == true);

    assert(pthread_join(th, NULL) == 0);

    /* Any binary frame attempted after private flip is refused inside s_send without calling send_bin. */
    atomic_store(&bin_hold_enabled, false);
    int calls_before = atomic_load(&bin_send_calls);
    assert(link_send_binary("pcm", 3) == ESP_ERR_INVALID_STATE);
    assert(atomic_load(&bin_send_calls) == calls_before);

    sdk_e2e_private = false;
    s_ws = NULL;
}

/* A relay drop flushes what the relay sent, never what the phone sent by the direct link: its say frames
 * and commands are still due (a relay reconnect with no internet must not cut a direct turn). */
static void test_drop_keeps_direct(void) {
    disconnect("test");
    atomic_store(&s_lost,false);
    char relay[]="{\"t\":\"ping\"}";
    esp_websocket_event_data_t d={.op_code=1,.data_ptr=relay,.data_len=12,.payload_len=12,.fin=true};
    websocket_event(NULL,NULL,WEBSOCKET_EVENT_DATA,&d);
    link_client_post_local("frame", 5, true);
    post_text("{\"t\":\"cmd\",\"id\":\"p1\",\"name\":\"mood\"}");
    assert(uxQueueMessagesWaiting(s_rxq)==3);
    disconnect("test");
    rx_msg_t m;
    assert(xQueueReceive(s_rxq,&m,0)==pdTRUE && m.local && m.opcode==2 && m.len==5); free(m.data);
    assert(xQueueReceive(s_rxq,&m,0)==pdTRUE && m.local && m.opcode==1); free(m.data);
    assert(xQueueReceive(s_rxq,&m,0)!=pdTRUE);
}

/* A slow command (a scene's first package read: 2-3 s on the link task) while the relay streams a line: ~55 messages
 * wait in the queue, none dropped and the link kept (8 slots overflowed and dropped it) */
static void test_slow_command_keeps_link(void) {
    disconnect("test");
    atomic_store(&s_lost,false);
    char relay[]="{\"t\":\"ping\"}";
    sdk_heap_biggest=0;   /* (each message as big as it is: a 64 KB block apiece failed with the memory a scene left) */
    for (int i=0;i<60;i++) {
        esp_websocket_event_data_t d={.op_code=1,.data_ptr=relay,.data_len=12,.payload_len=12,.fin=true};
        websocket_event(NULL,NULL,WEBSOCKET_EVENT_DATA,&d);
    }
    assert(!atomic_load(&s_lost) && uxQueueMessagesWaiting(s_rxq)==60 && sdk_heap_biggest==13);
    disconnect("test");
}

static void test_receive_bounds(void) {
    disconnect("test");
    atomic_store(&s_lost,false);
    char *data=malloc(LINK_TEXT_MAX); assert(data); memset(data,' ',LINK_TEXT_MAX);
    data[0]='{'; data[1]='}';
    esp_websocket_event_data_t d={.op_code=1,.data_ptr=data,.data_len=4096,.payload_len=8192,.fin=false};
    websocket_event(NULL,NULL,WEBSOCKET_EVENT_DATA,&d);
    d.data_ptr=data+4096; d.payload_offset=4096;
    websocket_event(NULL,NULL,WEBSOCKET_EVENT_DATA,&d);
    /* Continuation at the WebSocket frame boundary, to exactly 64 KiB. */
    d.op_code=0; d.data_ptr=data+8192; d.payload_offset=0;
    d.payload_len=LINK_TEXT_MAX-8192; d.data_len=d.payload_len; d.fin=true;
    websocket_event(NULL,NULL,WEBSOCKET_EVENT_DATA,&d);
    rx_msg_t m; assert(xQueueReceive(s_rxq,&m,0)==pdTRUE);
    assert(m.opcode==1 && m.len==LINK_TEXT_MAX && !atomic_load(&s_lost)); free(m.data);
    d.op_code=1; d.data_ptr=data; d.payload_offset=0; d.data_len=0; d.payload_len=LINK_TEXT_MAX+1;
    websocket_event(NULL,NULL,WEBSOCKET_EVENT_DATA,&d);
    assert(atomic_load(&s_lost)); disconnect("test"); atomic_store(&s_lost,false);
    d.op_code=2; d.payload_len=LINK_MESSAGE_MAX+1;
    websocket_event(NULL,NULL,WEBSOCKET_EVENT_DATA,&d);
    assert(atomic_load(&s_lost)); disconnect("test");
    d.close_status_code=4401;
    websocket_event(NULL,NULL,WEBSOCKET_EVENT_CLOSED,&d);
    assert(atomic_load(&s_auth) && atomic_load(&s_close_code)==4401);

    /* Finding 7: send_data refuses binary frames in private mode under s_send mutex. */
    struct sdk_ws fake_ws = { .connected = true };
    s_ws = &fake_ws;
    sdk_e2e_private = false;
    assert(send_data("pcm", 3, true, true) == ESP_OK);
    sdk_e2e_private = true;
    assert(send_data("pcm", 3, true, true) == ESP_ERR_INVALID_STATE);
    sdk_e2e_private = false;
    s_ws = NULL;

    /* Nesting bound: link_json_nesting_ok rejects depth > LINK_JSON_PARSE_MAX_DEPTH. */
    char deep[64];
    for (int i = 0; i < 30; i++) deep[i] = '[';
    for (int i = 0; i < 30; i++) deep[30 + i] = ']';
    deep[60] = 0;
    assert(!link_json_nesting_ok(deep, 60, LINK_JSON_PARSE_MAX_DEPTH));
    assert(strstr(sdk_event, "link.rx_nest") != NULL);

    free(data);
}
static atomic_bool log_trigger_private_approval = false;

static cJSON *prepared_log_races_approval_frame(bool prev, uint32_t *cursor, int max_lines, int backlog) {
    (void)prev; (void)max_lines; (void)backlog;
    (*cursor) += 10;
    cJSON *f = cJSON_CreateObject();
    cJSON_AddStringToObject(f, "t", "log");
    cJSON_AddStringToObject(f, "text", "CANARY-PREPARED-LOG-LINE");
    /* Simulate private pairing approval completing on another task AFTER log_upload()
     * passed its pre-check and prepared the JSON frame, BEFORE link_send_json(f) runs. */
    if (atomic_exchange(&log_trigger_private_approval, false)) {
        sdk_e2e_private = true;
        e2e_on_enter_private();
    }
    return f;
}

static atomic_bool log_thread_waiting = false;
static atomic_int log_thread_result = -999;

static void *prepared_log_sender_fn(void *arg) {
    cJSON *f = (cJSON *)arg;
    atomic_store(&log_thread_waiting, true);
    atomic_store(&log_thread_result, (int)link_send_json(f));
    return NULL;
}

static void test_prepared_log_across_private_approval(void) {
    /* Review4 P1 #7: a prepared log frame (and every other legacy-only frame) must
     * be re-checked while holding s_send and refused once private mode is entered. */
    disconnect("test");
    struct sdk_ws fake_ws = { .connected = true };
    s_ws = &fake_ws;
    atomic_store(&s_connected, true);
    atomic_store(&s_lost, false);
    sdk_e2e_private = false;

    /* 1. Exercise real log_upload(): frame prepared in legacy mode, private approval
     *    completes before link_send_json(f) acquires s_send -> ZERO log frames sent! */
    cJSON *(*saved_hook)(bool, uint32_t *, int, int) = sdk_log_frame;
    sdk_log_frame = prepared_log_races_approval_frame;
    s_log_max = 48;
    s_prev_done = true;
    s_log_due = true;
    s_log_first = false;
    s_log_last = 0;
    unsigned logs_before = logs;
    atomic_store(&log_trigger_private_approval, true);
    log_upload(LOG_UPLOAD_GAP_MS * 1000LL + 1000LL);
    assert(sdk_e2e_private == true);
    assert(logs == logs_before);
    assert(s_log_max == 0 && !s_log_due);
    assert(!atomic_load(&s_lost));
    sdk_log_frame = saved_hook;

    /* 2. Concurrent thread holding a prepared log waiting on s_send while private approval
     *    completes: once s_send is released, link_send_json MUST see private mode under lock. */
    sdk_e2e_private = false;
    cJSON *prepared = cJSON_CreateObject();
    cJSON_AddStringToObject(prepared, "t", "log");
    cJSON_AddStringToObject(prepared, "text", "CONCURRENT-LOG");
    xSemaphoreTake(s_send, portMAX_DELAY);
    atomic_store(&log_thread_waiting, false);
    atomic_store(&log_thread_result, -999);
    pthread_t th;
    assert(pthread_create(&th, NULL, prepared_log_sender_fn, prepared) == 0);
    while (!atomic_load(&log_thread_waiting)) {
        struct timespec ts = { .tv_sec = 0, .tv_nsec = 1000000 };
        nanosleep(&ts, NULL);
    }
    /* Flip private mode before releasing s_send. */
    sdk_e2e_private = true;
    xSemaphoreGive(s_send);
    assert(pthread_join(th, NULL) == 0);
    assert(atomic_load(&log_thread_result) == ESP_ERR_INVALID_STATE);
    assert(logs == logs_before);
    cJSON_Delete(prepared);

    /* 3. Frame classification table: all legacy-only frames refused in private mode;
     *    allowed private frames succeed. */
    const char *legacy_only_frames[] = {
        "{\"t\":\"log\",\"lines\":[]}",
        "{\"t\":\"link_code\",\"code\":\"ABCDEFGH\"}",
        "{\"t\":\"say.done\",\"job\":\"j1\"}",
        "{\"t\":\"hello\",\"link_code\":\"ABCDEFGH\"}",
        "{\"t\":\"hello\",\"resume\":{\"job\":\"j1\"}}",
        "{\"t\":\"pair.result\",\"req\":\"r1\",\"ok\":true}",
        "{\"t\":\"evt\",\"name\":\"answer\",\"data\":{\"label\":\"yes\"}}",
        "{\"t\":\"evt\",\"name\":\"pkg\",\"data\":{\"id\":\"cat\"}}",
        "{\"t\":\"evt\",\"name\":\"scene\",\"data\":{\"why\":\"open\"}}",
        "{\"t\":\"evt\",\"name\":\"shake\",\"data\":{\"listen\":\"shake-1\"}}",
        "{\"t\":\"evt\",\"name\":\"shake\",\"data\":{\"job\":\"j1\"}}",
        "{\"t\":\"unknown_future_frame\"}",
    };
    for (size_t i = 0; i < sizeof(legacy_only_frames)/sizeof(legacy_only_frames[0]); i++) {
        cJSON *f = cJSON_Parse(legacy_only_frames[i]);
        assert(f != NULL);
        assert(link_frame_legacy_only(f) == true);
        assert(link_send_json(f) == ESP_ERR_INVALID_STATE);
        cJSON_Delete(f);
    }
    assert(logs == logs_before);

    /* 4. Real link_evt_shake_frame() builder across legacy -> private transition:
     *    listen-bearing shake frames prepared before approval are refused once private mode
     *    activates, while ordinary private-mode shake hints (listen == NULL) remain allowed. */
    sdk_e2e_private = false;
    cJSON *shake_with_listen = link_evt_shake_frame(2.4, 5, 900, "shake-1", NULL, false);
    cJSON *shake_gesture_listen = link_evt_shake_frame(0.0, 0, 0, "shake-2", "button_accept", true);
    cJSON *shake_hint_only = link_evt_shake_frame(2.1, 4, 750, NULL, NULL, false);
    assert(shake_with_listen && shake_gesture_listen && shake_hint_only);
    /* In legacy mode all three may be sent. */
    assert(link_send_json(shake_with_listen) == ESP_OK);
    assert(link_send_json(shake_gesture_listen) == ESP_OK);
    assert(link_send_json(shake_hint_only) == ESP_OK);
    /* Transition to private mode: previously prepared listen-bearing frames MUST be blocked. */
    sdk_e2e_private = true;
    e2e_on_enter_private();
    assert(link_frame_legacy_only(shake_with_listen) == true);
    assert(link_send_json(shake_with_listen) == ESP_ERR_INVALID_STATE);
    assert(link_frame_legacy_only(shake_gesture_listen) == true);
    assert(link_send_json(shake_gesture_listen) == ESP_ERR_INVALID_STATE);
    /* Ordinary private-mode shake hints (no data.listen) continue working. */
    assert(link_frame_legacy_only(shake_hint_only) == false);
    assert(link_send_json(shake_hint_only) == ESP_OK);
    cJSON_Delete(shake_with_listen);
    cJSON_Delete(shake_gesture_listen);
    cJSON_Delete(shake_hint_only);

    const char *private_ok_frames[] = {
        "{\"t\":\"ping\"}",
        "{\"t\":\"pong\"}",
        "{\"t\":\"invite_id\",\"invite_id\":\"0123456789abcdef\"}",
        "{\"t\":\"pair.offer\",\"req\":\"r1\",\"ok\":true,\"m2\":\"AQID\"}",
        "{\"t\":\"pair.result\",\"req\":\"r1\",\"ok\":true,\"receipt\":\"AQID\",\"mode\":\"private\"}",
        "{\"t\":\"pair.result\",\"req\":\"r1\",\"ok\":false,\"reason\":\"rejected\"}",
        "{\"t\":\"res\",\"id\":\"1\",\"ok\":true,\"sealed\":\"AQID\"}",
        "{\"t\":\"evt\",\"name\":\"answer\",\"sealed\":\"AQID\"}",
        "{\"t\":\"evt\",\"name\":\"tap\",\"data\":{\"x\":0.5,\"y\":0.5}}",
        "{\"t\":\"evt\",\"name\":\"shake\",\"data\":{\"peak_g\":2.0}}",
        "{\"t\":\"evt\",\"name\":\"dnd\",\"data\":{\"on\":false}}",
        "{\"t\":\"evt\",\"name\":\"creature\",\"data\":{\"id\":\"duck\"}}",
        "{\"t\":\"hello\",\"mode\":\"private\"}",
    };
    for (size_t i = 0; i < sizeof(private_ok_frames)/sizeof(private_ok_frames[0]); i++) {
        cJSON *f = cJSON_Parse(private_ok_frames[i]);
        assert(f != NULL);
        assert(link_frame_legacy_only(f) == false);
        assert(link_send_json(f) == ESP_OK);
        cJSON_Delete(f);
    }

    sdk_e2e_private = false;
    atomic_store(&s_connected, false);
    s_ws = NULL;
}

int main(void) {
    strcpy(sdk_forget, "1");
    assert(link_client_init()==ESP_OK && atomic_load(&s_forget));
    run(0,0); run(1,0); run(2,0); run(3,0);
    sdk_log_frame=fake_log_frame;
    run(4,4401); run(4,4400); run(4,4409); run(4,4410);
    /* an older relay (welcome without `log`): never asked for a frame, nothing sent */
    assert(logs==0 && log_calls==0);
    run(5,0); run(6,0);
    test_drop_keeps_direct(); test_slow_command_keeps_link(); test_receive_bounds();
    test_enter_private_send_barrier();
    /* Check disconnect invariant from scenarios 0..6 before running connected-mode private-switch tests. */
    assert(ask_ticks>0 && ask_cancels>0 && !ask_cancels_connected);
    test_prepared_log_across_private_approval();
    disconnect("test"); free(s_rxq); cJSON_Delete(sdk_sent);
    assert(welcomes>0 && allows==welcomes);
    assert(!relay_adopts);   /* a welcome without listen_adopt: no shake to talk */
    assert(hints==1 && !strcmp(hint_job,"j1") && !strcmp(hint_kind,"question"));
    assert(!strcmp(error_code(LINK_CMD_REFUSED),"bad_url") && !strcmp(error_code(ESP_ERR_INVALID_STATE),"busy"));
    puts("LINK CLIENT PASS: code update without reconnect, forget ack, reconnect retry, persisted intent, close codes, 5-minute auth retry, setup hides the ID until the selected relay welcomes, API status, welcome → self-update, the creature on each welcome and change, the phone's direct-link commands answered to it (package commands refused), its audio and its link's end, kept through a relay drop, refusal codes, log uploads only for a relay that asks (prev boot first, backlog bound, job end, 2 s gap, time sync)");
}
