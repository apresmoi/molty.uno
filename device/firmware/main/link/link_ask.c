/*
 * link_ask.c — a question answered by a tap (link_ask.h).
 *
 * Threading: everything but link_ask_tap runs on the link task. The touch path sees only
 * atomics: s_open_gen (the generation 1..255 of the pending question, 0 = none), s_open_seq
 * (its number on screen, mole_fluid_ask_show) and the tap mailbox s_mailbox (gen << 56 |
 * x << 44 | y << 32 | the capture time's low 32 bits in µs; 0 = empty), claimed by
 * compare-exchange so the first tap is the one that answers.
 *
 * A tap answers only the question the panel showed when it landed (mole_fluid_ask_shown):
 * screen updates are asynchronous, so right after a new question replaced an old one the
 * old labels (or the letters morphing out of them) are still what the finger aimed at —
 * such a tap answers nothing. The link task drains the mailbox every tick and drops a tap
 * whose generation is not the pending question's (one that raced a cancel); a tap captured
 * at or before the deadline wins over the timeout, one captured after it loses.
 */
#include "link_ask.h"
#include "link_protocol.h"
#include "link_client.h"
#include "link_e2e.h"
#include "mole_creature.h"
#include "mole_fluid.h"
#include "molty_board.h"
#include "fluid_ask.h"
#include "esp_timer.h"
#include "mole_diag.h"
#include "haptic.h"
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <stdatomic.h>
#ifdef ESP_PLATFORM
#include "freertos/FreeRTOS.h"
#include "freertos/portmacro.h"
#else
#include <pthread.h>
#endif

_Static_assert(LINK_ASK_MAX == FLUID_ASK_MAX && LINK_ASK_LABEL_MAX == FLUID_ASK_LABEL_MAX && LINK_ASK_TITLE_MAX == FLUID_ASK_TITLE_MAX,
               "link and screen agree on the limits");

static struct {
    bool open;
    bool priv;
    uint8_t kid[8];
    uint8_t rid[16];
    unsigned gen, seq;          /* seq: its number on screen (mole_fluid_ask_show) */
    char job[LINK_STREAM_MAX];
    fluid_ask_q_t q;            /* what is asked: its labels, as the answer echoes them */
    fluid_ask_hit_t hit;        /* ... and where its answers are */
    int64_t deadline;
    link_ask_done_t done;   /* NULL: the agent's ask (an `answer` event) */
} s_ask;
static atomic_uint s_open_gen, s_open_seq, s_open_priv_gen;
static _Atomic uint64_t s_mailbox;
static _Atomic uint32_t s_priv_btn_mb;   /* gen << 2 | (accept ? 3 : 1); 0 = empty */
static atomic_uint s_priv_shake_gen;
static double s_priv_shake_peak;
static int s_priv_shake_rev;
static unsigned s_priv_shake_ms;

/* Cross-task revocation queue: any task (e.g. httpd revoke) pushes a kid here;
 * only link_task drains it and mutates s_ask, eliminating cross-task races. */
#define ASK_REV_Q_MAX 8
static uint8_t s_rev_kids[ASK_REV_Q_MAX][8];
static size_t s_rev_count;
static bool s_rev_all;
#ifdef ESP_PLATFORM
static portMUX_TYPE s_rev_mux = portMUX_INITIALIZER_UNLOCKED;
#define REV_LOCK()   portENTER_CRITICAL(&s_rev_mux)
#define REV_UNLOCK() portEXIT_CRITICAL(&s_rev_mux)
#else
static pthread_mutex_t s_rev_mux = PTHREAD_MUTEX_INITIALIZER;
#define REV_LOCK()   pthread_mutex_lock(&s_rev_mux)
#define REV_UNLOCK() pthread_mutex_unlock(&s_rev_mux)
#endif

typedef struct {
    bool priv;
    uint8_t kid[8];
    uint8_t rid[16];
    char job[LINK_STREAM_MAX];
    char label[LINK_ASK_LABEL_MAX + 1];
    link_ask_done_t done;
} ask_snap_t;

bool link_ask_pending(void) { return atomic_load(&s_open_gen) != 0; }

bool link_ask_tap(float dx, float dy)
{
    uint32_t at = (uint32_t)esp_timer_get_time();   /* captured now: the deadline judges this */
    unsigned g = atomic_load(&s_open_gen);
    if (!g) return false;
    /* still not a `tap` event, whatever it lands on: a question is pending */
    unsigned shown = mole_fluid_ask_shown();
    if (!shown || shown != atomic_load(&s_open_seq)) return true;   /* aimed at another question's labels */
    long x = lrintf(dx) + 2048, y = lrintf(dy) + 2048;
    uint64_t v = (uint64_t)g << 56 | (uint64_t)(x < 0 ? 0 : x > 4095 ? 4095 : x) << 44 |
                 (uint64_t)(y < 0 ? 0 : y > 4095 ? 4095 : y) << 32 | at;
    uint64_t none = 0;
    atomic_compare_exchange_strong(&s_mailbox, &none, v);   /* a second tap before the tick: the first wins */
    return true;
}

static void capture_snap(ask_snap_t *snap, int index)
{
    memset(snap, 0, sizeof(*snap));
    snap->priv = s_ask.priv;
    memcpy(snap->kid, s_ask.kid, sizeof(snap->kid));
    memcpy(snap->rid, s_ask.rid, sizeof(snap->rid));
    snprintf(snap->job, sizeof(snap->job), "%s", s_ask.job);
    if (index >= 0 && index < s_ask.q.n) {
        snprintf(snap->label, sizeof(snap->label), "%s", s_ask.q.label[index]);
    }
    snap->done = s_ask.done;
}

static void emit_answer(const ask_snap_t *snap, int index, const char *reason)
{
    if (snap->done) { snap->done(index, reason); return; }   /* the firmware's own question */
    if (snap->priv) {
        link_e2e_emit_ask_answer(snap->kid, snap->rid, snap->job, index,
                                 index >= 0 ? snap->label : NULL, reason);
        return;
    }
    /* Hard guard: never emit a legacy plaintext answer in private mode. */
    if (link_e2e_is_private()) return;
    if (!link_client_connected()) return;   /* events go out only while the link is up */
    cJSON *j = link_evt_answer_frame(snap->job, index, index >= 0 ? snap->label : NULL, reason);
    if (j) link_send_json(j);
    cJSON_Delete(j);
}

static void close_ask(void)
{
    s_ask.open = false;
    s_ask.priv = false;
    atomic_store(&s_open_gen, 0);
    atomic_store(&s_open_priv_gen, 0);
    atomic_store(&s_open_seq, 0);
    atomic_store(&s_mailbox, 0);
    atomic_store(&s_priv_btn_mb, 0);
    atomic_store(&s_priv_shake_gen, 0);
}

/* Link task only: apply any pending kid revocations queued from other tasks.
 * Returns true if incoming_kid (when non-NULL) was matched in the drained batch. */
static bool drain_revokes_check(const uint8_t *incoming_kid)
{
    uint8_t kids[ASK_REV_Q_MAX][8];
    size_t n = 0;
    bool all = false;
    REV_LOCK();
    n = s_rev_count;
    all = s_rev_all;
    if (n > 0) memcpy(kids, s_rev_kids, n * 8u);
    s_rev_count = 0;
    s_rev_all = false;
    REV_UNLOCK();
    bool incoming_hit = false;
    if (incoming_kid) {
        incoming_hit = all;
        for (size_t i = 0; !incoming_hit && i < n; i++) {
            if (memcmp(incoming_kid, kids[i], 8) == 0) incoming_hit = true;
        }
    }
    if (!s_ask.open || !s_ask.priv) return incoming_hit;
    bool hit = all;
    for (size_t i = 0; !hit && i < n; i++) {
        if (memcmp(s_ask.kid, kids[i], 8) == 0) hit = true;
    }
    if (!hit) return incoming_hit;
    char job_copy[LINK_STREAM_MAX];
    snprintf(job_copy, sizeof(job_copy), "%s", s_ask.job);
    mole_fluid_ask_end();
    close_ask();
    mole_diag_event(false, "ask.revoked");
    if (job_copy[0]) mole_diag_job_end(job_copy);
    return incoming_hit;
}

static void drain_revokes(void) { (void)drain_revokes_check(NULL); }

/* end the pending question unanswered; screen: let the fluid melt it back */
static void finish(const char *reason, bool screen)
{
    if (!s_ask.open) return;
    ask_snap_t snap;
    capture_snap(&snap, -1);
    if (screen) mole_fluid_ask_end();
    close_ask();
    if (link_e2e_is_private() || snap.priv) mole_diag_event(false, "ask.%s", reason);
    else mole_diag_event(false, "ask.%s job=%s", reason, snap.job);
    emit_answer(&snap, -1, reason);
    if (snap.job[0]) mole_diag_job_end(snap.job);
}

void link_ask_cancel(void) { drain_revokes(); finish("cancelled", true); }

void link_ask_cancel_for_kid(const uint8_t kid[8])
{
    if (!kid) return;
    REV_LOCK();
    if (s_rev_count < ASK_REV_Q_MAX) {
        memcpy(s_rev_kids[s_rev_count++], kid, 8);
    } else {
        s_rev_all = true;
    }
    REV_UNLOCK();
}

bool link_ask_queue_button(bool accept)
{
    unsigned g = atomic_load(&s_open_priv_gen);
    if (!g) return false;
    uint32_t v = (g << 2) | (accept ? 3u : 1u);
    uint32_t none = 0;
    atomic_compare_exchange_strong(&s_priv_btn_mb, &none, v);
    return true;
}

bool link_ask_queue_shake(double peak_g, int reversals, unsigned ms)
{
    unsigned g = atomic_load(&s_open_priv_gen);
    if (!g) return false;
    unsigned none = 0;
    s_priv_shake_peak = peak_g;
    s_priv_shake_rev = reversals;
    s_priv_shake_ms = ms;
    atomic_compare_exchange_strong(&s_priv_shake_gen, &none, g);
    return true;
}

static esp_err_t open_question(const char *job, const fluid_ask_q_t *q, unsigned timeout_ms,
                               link_ask_done_t done, const uint8_t kid[8], const uint8_t rid[16])
{
    const bool priv = (kid != NULL && rid != NULL);
    if (priv && !link_e2e_slot_exists(kid)) return ESP_ERR_NOT_FOUND;
    if (drain_revokes_check(priv ? kid : NULL)) return ESP_ERR_NOT_FOUND;
    if (priv && !link_e2e_slot_exists(kid)) return ESP_ERR_NOT_FOUND;
    esp_err_t e = mole_creature_select("fluid");
    if (e != ESP_OK) return e;
    /* a pending question is cancelled first; the new one replaces it on screen */
    finish("cancelled", false);
    unsigned seq = 0;
    e = mole_fluid_ask_show(q, &seq);
    if (e != ESP_OK) { mole_fluid_ask_end(); return e; }
    s_ask.job[0] = 0;
    s_ask.q = *q;
    s_ask.hit = fluid_ask_hit(q);
    s_ask.done = done;
    s_ask.deadline = esp_timer_get_time() + (int64_t)timeout_ms * 1000;
    s_ask.gen = s_ask.gen % 255 + 1;
    s_ask.seq = seq;
    s_ask.open = true;
    s_ask.priv = priv;
    if (priv) {
        memcpy(s_ask.kid, kid, 8);
        memcpy(s_ask.rid, rid, 16);
    } else {
        memset(s_ask.kid, 0, sizeof(s_ask.kid));
        memset(s_ask.rid, 0, sizeof(s_ask.rid));
    }
    atomic_store(&s_mailbox, 0);
    atomic_store(&s_priv_btn_mb, 0);
    atomic_store(&s_priv_shake_gen, 0);
    if (priv) {
        /* Revalidate owner AFTER publishing s_ask.open/priv/kid and BEFORE making the
         * prompt actionable (s_open_gen / s_open_priv_gen).
         * Revoke erases s_state under state_lock first, then queues kid under REV_LOCK:
         * - Revoke completing before link_e2e_slot_exists() fails here.
         * - Revoke completing after either gets caught by drain_revokes() here or stays
         *   queued in s_rev_kids for the next link_ask_tick(). */
        if (!link_e2e_slot_exists(kid)) {
            mole_fluid_ask_end();
            close_ask();
            mole_diag_event(false, "ask.revoked");
            return ESP_ERR_NOT_FOUND;
        }
        drain_revokes();
        if (!s_ask.open) return ESP_ERR_NOT_FOUND;
    }
    snprintf(s_ask.job, sizeof(s_ask.job), "%s", job ? job : "");
    atomic_store(&s_open_seq, seq);
    atomic_store(&s_open_priv_gen, priv ? s_ask.gen : 0);
    atomic_store(&s_open_gen, s_ask.gen);
    haptic_cue("double");   /* the human must look (dropped while the mic is open) */
    if (s_ask.job[0]) mole_diag_job_begin(s_ask.job);   /* ended with the question (finish / an answer in link_ask_tick) */
    return ESP_OK;
}

/* labels (copied verbatim) and colours (-1 or NULL: the screen's default by index) into q */
static void set_options(fluid_ask_q_t *q, const char *const *labels, const int32_t *colors, int n)
{
    q->n = n;
    for (int i = 0; i < n; i++) { snprintf(q->label[i], sizeof(q->label[i]), "%s", labels[i]); q->rgb[i] = fluid_ask_color(colors ? colors[i] : -1, i); }
}

esp_err_t link_ask_cmd(const cJSON *args, cJSON **out)
{
    if (!molty_board_has(MOLTY_CAP_TOUCH)) return ESP_ERR_NOT_SUPPORTED;   /* nothing could answer */
    char job[LINK_STREAM_MAX], label[LINK_ASK_MAX][LINK_ASK_LABEL_MAX + 1];
    int32_t colors[LINK_ASK_MAX];
    int n; unsigned timeout_ms;
    fluid_ask_q_t q;
    memset(&q, 0, sizeof(q));
    if (!link_ask_args(args, job, label, colors, &n, &timeout_ms, q.title)) return ESP_ERR_INVALID_ARG;
    const char *labels[LINK_ASK_MAX];
    for (int i = 0; i < n; i++) labels[i] = label[i];
    set_options(&q, labels, colors, n);
    cJSON *result = cJSON_CreateObject();
    if (!result) return ESP_ERR_NO_MEM;
    cJSON_AddStringToObject(result, "job", job);
    esp_err_t e = open_question(job, &q, timeout_ms, NULL, NULL, NULL);
    if (e != ESP_OK) { cJSON_Delete(result); return e; }
    *out = result;
    return ESP_OK;
}

esp_err_t link_ask_open(const char *job, const char *title, const char *detail, const char *const *labels, const int32_t *colors, int n,
                        unsigned timeout_ms, link_ask_done_t done)
{
    if (!molty_board_has(MOLTY_CAP_TOUCH)) return ESP_ERR_NOT_SUPPORTED;
    if (!job || !job[0] || strlen(job) >= LINK_STREAM_MAX || n < 1 || n > LINK_ASK_MAX || !done) return ESP_ERR_INVALID_ARG;
    if ((title && strlen(title) > FLUID_ASK_TITLE_MAX) || (detail && strlen(detail) > FLUID_ASK_DETAIL_MAX)) return ESP_ERR_INVALID_ARG;
    for (int i = 0; i < n; i++)
        if (!labels[i] || !labels[i][0] || strlen(labels[i]) > (size_t)link_ask_label_max(n)) return ESP_ERR_INVALID_ARG;
    fluid_ask_q_t q;
    memset(&q, 0, sizeof(q));
    snprintf(q.title, sizeof(q.title), "%s", title ? title : "");
    snprintf(q.detail, sizeof(q.detail), "%s", detail ? detail : "");
    set_options(&q, labels, colors, n);
    return open_question(job, &q, timeout_ms, done, NULL, NULL);
}

esp_err_t link_ask_open_private(const uint8_t kid[8], const uint8_t rid[16],
                                const char *job, const char *title,
                                const char *const *labels, const int32_t *colors,
                                int n, unsigned timeout_ms)
{
    if (!molty_board_has(MOLTY_CAP_TOUCH)) return ESP_ERR_NOT_SUPPORTED;
    if (!kid || !rid || (job && strlen(job) >= LINK_STREAM_MAX) || n < 1 || n > LINK_ASK_MAX)
        return ESP_ERR_INVALID_ARG;
    if (title && strlen(title) > FLUID_ASK_TITLE_MAX) return ESP_ERR_INVALID_ARG;
    for (int i = 0; i < n; i++)
        if (!labels[i] || !labels[i][0] || strlen(labels[i]) > (size_t)link_ask_label_max(n))
            return ESP_ERR_INVALID_ARG;
    fluid_ask_q_t q;
    memset(&q, 0, sizeof(q));
    snprintf(q.title, sizeof(q.title), "%s", title ? title : "");
    set_options(&q, labels, colors, n);
    return open_question(job ? job : "", &q, timeout_ms, NULL, kid, rid);
}

int link_ask_pick(const fluid_ask_hit_t *hit, float dx, float dy)
{
    const int w = molty_display_width(), h = molty_display_height();
    const float r = (w < h ? w : h) * 0.5f;
    return r > 0.f ? fluid_ask_pick(hit, dx / r, dy / r) : -1;
}

void link_ask_tick(void)
{
    /* Drain queued kid revocations first so a revoked ask never emits an answer. */
    drain_revokes();
    uint64_t t = atomic_exchange(&s_mailbox, 0);
    uint32_t pbtn = atomic_exchange(&s_priv_btn_mb, 0);
    unsigned pshk = atomic_exchange(&s_priv_shake_gen, 0);
    if (!s_ask.open) return;
    if (s_ask.priv) {
        if (pbtn && (pbtn >> 2) == s_ask.gen) {
            cJSON *d = cJSON_CreateObject();
            if (d) {
                cJSON_AddStringToObject(d, "button", (pbtn & 2u) ? "accept" : "reject");
                link_e2e_emit_sealed_event(s_ask.kid, s_ask.rid, "button", d);
                cJSON_Delete(d);
            }
        }
        if (pshk && pshk == s_ask.gen) {
            cJSON *d = cJSON_CreateObject();
            if (d) {
                cJSON_AddNumberToObject(d, "peak_g", s_priv_shake_peak);
                cJSON_AddNumberToObject(d, "reversals", s_priv_shake_rev);
                cJSON_AddNumberToObject(d, "ms", s_priv_shake_ms);
                link_e2e_emit_sealed_event(s_ask.kid, s_ask.rid, "shake", d);
                cJSON_Delete(d);
            }
        }
    }
    /* a tap of this question captured at or before the deadline (wrap-safe: <= 120 s apart) */
    /* ... on an answer (one on the question or the centre answers nothing: it waits for one) */
    const int index = t && t >> 56 == s_ask.gen && (int32_t)((uint32_t)t - (uint32_t)s_ask.deadline) <= 0
                    ? link_ask_pick(&s_ask.hit, (float)(t >> 44 & 4095u) - 2048.f, (float)(t >> 32 & 4095u) - 2048.f) : -1;
    if (index >= 0) {
        ask_snap_t snap;
        capture_snap(&snap, index);
        mole_fluid_ask_pick(index);   /* the screen first: the send may block on a slow socket */
        haptic_touch();               /* the tap was taken */
        close_ask();
        if (link_e2e_is_private() || snap.priv) mole_diag_event(false, "ask.answer");
        else mole_diag_event(false, "ask.answer job=%s index=%d", snap.job, index);
        emit_answer(&snap, index, NULL);
        if (snap.job[0]) mole_diag_job_end(snap.job);
        return;
    }
    if (esp_timer_get_time() >= s_ask.deadline) finish("timeout", true);
}
