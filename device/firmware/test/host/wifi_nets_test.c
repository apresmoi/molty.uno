/* wifi_nets_test.c: the networks Molty knows (main/net/wifi_nets.c), on the host. */
#include "wifi_nets.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static int pick(const wifi_nets_t *w, const char *a, int ra, const char *b, int rb)
{
    wifi_heard_t h[4];
    int n = 0;
    if (a) wifi_heard_add(h, &n, 4, a, (int8_t)ra);
    if (b) wifi_heard_add(h, &n, 4, b, (int8_t)rb);
    return wifi_nets_pick(w, h, n);
}

int main(void)
{
    wifi_nets_t w;
    wifi_nets_init(&w);
    assert(w.n == 0 && pick(&w, "Home", -50, NULL, 0) == -1);

    /* a join adds its network first; a second join of it updates the password and moves it first */
    assert(wifi_nets_put(&w, "Extender", "pw-ext") && wifi_nets_put(&w, "Hotspot", "pw-hot"));
    assert(w.n == 2 && !strcmp(w.net[0].ssid, "Hotspot") && !strcmp(w.net[1].ssid, "Extender"));
    assert(wifi_nets_put(&w, "Extender", "pw-ext2") && w.n == 2 && !strcmp(w.net[0].ssid, "Extender") && !strcmp(w.net[0].pass, "pw-ext2"));
    assert(wifi_nets_put(&w, "Hotspot", NULL) && !strcmp(w.net[0].ssid, "Hotspot") && !strcmp(w.net[0].pass, "pw-hot"));   /* NULL keeps it */
    assert(!wifi_nets_put(&w, "", "x") && !wifi_nets_put(&w, "123456789012345678901234567890123", "x"));
    printf("  put     a join adds or updates its network, first; a bad name refused\n");

    /* no phone yet: the list's order (Hotspot, then Extender), whatever the signals, from WIFI_MIN_RSSI up */
    assert(pick(&w, "Hotspot", -70, "Extender", -55) == wifi_nets_find(&w, "Hotspot"));
    assert(pick(&w, "Extender", -40, "Hotspot", -75) == wifi_nets_find(&w, "Hotspot"));
    assert(pick(&w, "Hotspot", WIFI_MIN_RSSI - 1, "Extender", -60) == wifi_nets_find(&w, "Extender"));   /* too weak: its turn passes */
    assert(pick(&w, "Hotspot", -85, "Extender", -82) == wifi_nets_find(&w, "Extender"));                /* none well: the strongest */
    assert(pick(&w, "Stranger", -30, NULL, 0) == -1);
    /* the phone's network first while heard well enough, else the strongest */
    wifi_nets_set_phone(&w, "Hotspot");
    assert(wifi_nets_is_phone(&w, "Hotspot") && !wifi_nets_is_phone(&w, "Extender"));
    assert(pick(&w, "Hotspot", -70, "Extender", -45) == wifi_nets_find(&w, "Hotspot"));
    assert(pick(&w, "Hotspot", WIFI_MIN_RSSI, "Extender", -45) == wifi_nets_find(&w, "Hotspot"));
    assert(pick(&w, "Hotspot", WIFI_MIN_RSSI - 1, "Extender", -45) == wifi_nets_find(&w, "Extender"));
    assert(pick(&w, NULL, 0, "Extender", -80) == wifi_nets_find(&w, "Extender"));   /* the hotspot off: the extender */
    assert(pick(&w, "Hotspot", -85, NULL, 0) == wifi_nets_find(&w, "Hotspot"));     /* weak, but alone: better than none */
    wifi_nets_set_phone(&w, "Stranger");                                            /* not known: no change */
    assert(wifi_nets_is_phone(&w, "Hotspot"));
    /* the phone a client on a network: never its hotspot, the mark comes off it (and only off it) */
    assert(!wifi_nets_not_phone(&w, "Extender") && wifi_nets_is_phone(&w, "Hotspot"));
    assert(wifi_nets_not_phone(&w, "Hotspot") && !w.phone[0] && !wifi_nets_not_phone(&w, "Hotspot"));
    assert(pick(&w, "Extender", -40, "Hotspot", -60) == wifi_nets_find(&w, "Hotspot"));   /* unmarked: the list's order */
    wifi_nets_set_phone(&w, "Hotspot");
    /* the phone's first even when saved before the others (the list's last) */
    assert(wifi_nets_put(&w, "Extender", NULL) && w.net[0].ssid[0] == 'E');   /* Extender, Hotspot */
    assert(pick(&w, "Extender", -40, "Hotspot", -76) == wifi_nets_find(&w, "Hotspot"));
    assert(wifi_nets_put(&w, "Hotspot", NULL));                                /* Hotspot, Extender again */
    printf("  pick    the phone's network from %d dBm, then the others in the list's order, else the strongest known; none heard: none\n", WIFI_MIN_RSSI);

    /* full: the oldest goes, never the phone's */
    assert(wifi_nets_put(&w, "A", "a") && wifi_nets_put(&w, "B", "b"));            /* B A Hotspot Extender */
    assert(w.n == WIFI_NETS_MAX && wifi_nets_put(&w, "C", "c"));                   /* Extender goes */
    assert(wifi_nets_find(&w, "Extender") < 0 && wifi_nets_find(&w, "Hotspot") == 3 && !strcmp(w.net[0].ssid, "C"));
    assert(wifi_nets_put(&w, "D", "d") && wifi_nets_find(&w, "Hotspot") >= 0 && wifi_nets_find(&w, "A") < 0);   /* the phone's stays */
    printf("  full    %d networks: the oldest goes, never the phone's\n", WIFI_NETS_MAX);

    /* forget one: the phone's mark goes with it */
    assert(wifi_nets_drop(&w, "Hotspot") && !w.phone[0] && wifi_nets_find(&w, "Hotspot") < 0 && w.n == 3);
    assert(!wifi_nets_drop(&w, "Hotspot") && wifi_nets_drop(&w, "D") && w.n == 2 && !strcmp(w.net[0].ssid, "C"));
    printf("  forget  drops one network (and the phone's mark with it)\n");

    /* a blob read back: garbage is refused, a good one kept */
    wifi_nets_t g = w;
    assert(wifi_nets_valid(&g) && g.n == 2);
    g.n = 9;
    assert(!wifi_nets_valid(&g) && g.n == 0 && g.version == WIFI_NETS_VERSION);
    g = w; memset(g.net[1].ssid, 'x', sizeof(g.net[1].ssid));
    assert(!wifi_nets_valid(&g) && g.n == 0);
    g = w; g.version = 0;
    assert(!wifi_nets_valid(&g));
    printf("  blob    a stored list of another shape or unterminated is refused\n");

    /* a scan keeps each network's best signal */
    wifi_heard_t h[2];
    int n = 0;
    wifi_heard_add(h, &n, 2, "X", -70); wifi_heard_add(h, &n, 2, "X", -60); wifi_heard_add(h, &n, 2, "X", -80);
    wifi_heard_add(h, &n, 2, "Y", -50); wifi_heard_add(h, &n, 2, "Z", -40); wifi_heard_add(h, &n, 2, "", -40);
    assert(n == 2 && h[0].rssi == -60 && !strcmp(h[1].ssid, "Y"));
    printf("WIFI NETS PASS: up to %d networks, the phone's first, the oldest dropped when full\n", WIFI_NETS_MAX);
    return 0;
}
