/* wifi_nets: the networks Molty knows (wifi_nets.h). */
#include "wifi_nets.h"
#include <string.h>

static bool ssid_ok(const char *s) { return s && s[0] && strlen(s) < sizeof(((wifi_net_t *)0)->ssid); }

void wifi_nets_init(wifi_nets_t *w)
{
    memset(w, 0, sizeof(*w));
    w->version = WIFI_NETS_VERSION;
}

bool wifi_nets_valid(wifi_nets_t *w)
{
    bool ok = w->version == WIFI_NETS_VERSION && w->n <= WIFI_NETS_MAX && memchr(w->phone, 0, sizeof(w->phone));
    for (int i = 0; ok && i < w->n; i++)
        ok = memchr(w->net[i].ssid, 0, sizeof(w->net[i].ssid)) && w->net[i].ssid[0] && memchr(w->net[i].pass, 0, sizeof(w->net[i].pass));
    if (!ok) wifi_nets_init(w);
    return ok;
}

int wifi_nets_find(const wifi_nets_t *w, const char *ssid)
{
    for (int i = 0; ssid && i < w->n; i++) if (!strcmp(w->net[i].ssid, ssid)) return i;
    return -1;
}

bool wifi_nets_put(wifi_nets_t *w, const char *ssid, const char *pass)
{
    if (!ssid_ok(ssid) || (pass && strlen(pass) >= sizeof(w->net[0].pass))) return false;
    wifi_net_t keep;
    int at = wifi_nets_find(w, ssid);
    if (at >= 0) keep = w->net[at];
    else {
        memset(&keep, 0, sizeof(keep));
        strcpy(keep.ssid, ssid);
        if (w->n < WIFI_NETS_MAX) at = w->n++;
        else {                                         /* full: the oldest goes, never the phone's */
            for (at = w->n - 1; at >= 0 && wifi_nets_is_phone(w, w->net[at].ssid); at--) {}
            if (at < 0) return false;
        }
    }
    if (pass) { memset(keep.pass, 0, sizeof(keep.pass)); strcpy(keep.pass, pass); }
    memmove(&w->net[1], &w->net[0], sizeof(w->net[0]) * (size_t)at);
    w->net[0] = keep;
    memset(&keep, 0, sizeof(keep));
    return true;
}

bool wifi_nets_drop(wifi_nets_t *w, const char *ssid)
{
    const int at = wifi_nets_find(w, ssid);
    if (at < 0) return false;
    if (wifi_nets_is_phone(w, ssid)) w->phone[0] = '\0';
    memmove(&w->net[at], &w->net[at + 1], sizeof(w->net[0]) * (size_t)(w->n - at - 1));
    memset(&w->net[--w->n], 0, sizeof(w->net[0]));
    return true;
}

void wifi_nets_set_phone(wifi_nets_t *w, const char *ssid)
{
    if (wifi_nets_find(w, ssid) >= 0) strcpy(w->phone, ssid);
}

bool wifi_nets_is_phone(const wifi_nets_t *w, const char *ssid) { return w->phone[0] && ssid && !strcmp(w->phone, ssid); }

bool wifi_nets_not_phone(wifi_nets_t *w, const char *ssid)
{
    if (!wifi_nets_is_phone(w, ssid)) return false;
    w->phone[0] = '\0';
    return true;
}

void wifi_heard_add(wifi_heard_t *heard, int *n, int max, const char *ssid, int8_t rssi)
{
    if (!ssid_ok(ssid)) return;
    for (int i = 0; i < *n; i++)
        if (!strcmp(heard[i].ssid, ssid)) { if (rssi > heard[i].rssi) heard[i].rssi = rssi; return; }
    if (*n >= max) return;
    strcpy(heard[*n].ssid, ssid);
    heard[(*n)++].rssi = rssi;
}

int wifi_nets_pick(const wifi_nets_t *w, const wifi_heard_t *heard, int n)
{
    int first = -1, best = -1, best_rssi = -128;
    for (int i = 0; i < n; i++) {
        const int at = wifi_nets_find(w, heard[i].ssid);
        if (at < 0) continue;
        if (heard[i].rssi >= WIFI_MIN_RSSI) {
            if (wifi_nets_is_phone(w, heard[i].ssid)) return at;
            if (first < 0 || at < first) first = at;
        }
        if (heard[i].rssi > best_rssi || (heard[i].rssi == best_rssi && at < best)) { best = at; best_rssi = heard[i].rssi; }
    }
    return first >= 0 ? first : best;
}
