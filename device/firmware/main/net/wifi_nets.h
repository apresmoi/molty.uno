/* wifi_nets: the Wi-Fi networks Molty knows, and which one to join (plain C, host-tested:
 * test/host/wifi_nets_test.c).
 *
 * Up to WIFI_NETS_MAX networks, most recently saved or joined first. A join that works (set_creds,
 * Improv) adds its network or updates its password; a full list drops the oldest, never the phone's.
 * A forget drops one. network.c keeps the list in NVS (namespace "wifi", blob "nets").
 *
 * The phone's network: its own hotspot, the one Molty was on when the phone's direct voice link came
 * up with the phone as the gateway (a link over a home network the phone shares never marks it, and
 * takes the mark off it: an older image marked wherever the link came up). It
 * comes first whenever it is heard at WIFI_MIN_RSSI or better, so the direct link works; then the
 * other known networks in the list's order (the order they were saved in, the same every time),
 * each heard at WIFI_MIN_RSSI or better; none that well, the strongest known. Joined to another
 * one, Molty looks for the phone's network now and then and moves back to it. */
#pragma once
#include <stdbool.h>
#include <stdint.h>

#define WIFI_NETS_MAX       4
#define WIFI_NETS_VERSION   1
#define WIFI_MIN_RSSI       (-78)      /* a network is chosen in its turn from here up */
#define WIFI_PHONE_CHECK_MS 60000u     /* on another network: look for the phone's this often */

typedef struct { char ssid[33]; char pass[65]; } wifi_net_t;

typedef struct {
    uint32_t version;                  /* WIFI_NETS_VERSION: a blob of another shape is refused */
    uint8_t n;
    wifi_net_t net[WIFI_NETS_MAX];
    char phone[33];                    /* the phone's network ("" none) */
} wifi_nets_t;

/* A network heard in a scan: its best signal. */
typedef struct { char ssid[33]; int8_t rssi; } wifi_heard_t;

void wifi_nets_init(wifi_nets_t *w);
/* A blob read back: true if it is whole and of this shape (else w is left empty). */
bool wifi_nets_valid(wifi_nets_t *w);
int  wifi_nets_find(const wifi_nets_t *w, const char *ssid);   /* index, or -1 */
/* Joined, or saved: first in the list, with this password (NULL keeps the saved one). False: no room
 * (only when every slot is the phone's, which cannot happen) or a bad ssid. */
bool wifi_nets_put(wifi_nets_t *w, const char *ssid, const char *pass);
bool wifi_nets_drop(wifi_nets_t *w, const char *ssid);         /* forgot it; false: not known */
void wifi_nets_set_phone(wifi_nets_t *w, const char *ssid);    /* the phone's link came up here */
bool wifi_nets_is_phone(const wifi_nets_t *w, const char *ssid);
/* The phone's link came up on ssid with the phone a client there: not its hotspot. True if that took its mark. */
bool wifi_nets_not_phone(wifi_nets_t *w, const char *ssid);
/* Keep the strongest signal of each network heard: add one scan record to heard[*n] (max entries). */
void wifi_heard_add(wifi_heard_t *heard, int *n, int max, const char *ssid, int8_t rssi);
/* The network to join among those heard: the phone's at WIFI_MIN_RSSI or better, else the first in
 * the list heard that well, else the strongest known one. Its index in w, or -1 (none heard). */
int  wifi_nets_pick(const wifi_nets_t *w, const wifi_heard_t *heard, int n);
