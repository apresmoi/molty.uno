/* local_voice_test.c - the direct voice link's handshake and sealed records (main/link/local_voice_proto.c):
 * both ends, a wrong key on either side, forged / replayed / reflected records, and the fixed vector
 * the phone app's LocalVoiceTest checks too (same key, nonces and record, so the two agree byte for byte). */
#include "local_voice_proto.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void hex(const uint8_t *p, size_t n, char *out) { for (size_t i = 0; i < n; i++) sprintf(out + 2 * i, "%02x", p[i]); }

static uint8_t key[32], nm[16], np[16];

static void vector(void)
{
    uint8_t hello[LV_HELLO_BYTES], reply[LV_REPLY_BYTES], confirm[LV_TAG_BYTES];
    lv_session_t m, p;
    char h[200];
    lv_hello(nm, hello);
    assert(!memcmp(hello, "MLV1", 4) && !memcmp(hello + 4, nm, 16));
    assert(lv_reply(key, hello, sizeof(hello), np, reply));
    hex(reply + 16, 32, h);
    assert(!strcmp(h, "179499584143cd89b9365183a3d105c8514439de702de96c5b79612e261dd6f8"));
    assert(lv_client_accept(key, nm, reply, sizeof(reply), confirm, &m));
    hex(confirm, 32, h);
    assert(!strcmp(h, "1400a7f170935cb0fa95039f149586a3ec934fef0119a159b2d793605eb2a6d1"));
    hex(m.k_tx, 32, h);
    assert(!strcmp(h, "63a79ee14a9c91402e9ed000b35ebb3e3eeed77bea73ac1383b1f97b006f266e"));   /* m2p */
    hex(m.k_rx, 32, h);
    assert(!strcmp(h, "96620d3205fe5bb20a14b8760c88483b91bbb87487ec833d0fc0f6d8629692a4"));   /* p2m */
    assert(lv_server_accept(key, nm, np, confirm, sizeof(confirm), &p));
    assert(!memcmp(m.k_tx, p.k_rx, 32) && !memcmp(m.k_rx, p.k_tx, 32));
    /* Molty's first record, a ping: the phone app's test seals the same and gets the same bytes */
    uint8_t rec[64];
    const char *ping = "{\"t\":\"ping\"}";
    const size_t n = lv_seal(&m, LV_TEXT, (const uint8_t *)ping, strlen(ping), rec, sizeof(rec));
    assert(n == strlen(ping) + 1 + 16);
    hex(rec, n, h);
    printf("vector record: %s\n", h);
    assert(!strcmp(h, VECTOR_RECORD));
    uint8_t type; const uint8_t *body;
    assert(lv_open(&p, rec, n, &type, &body) == (int)strlen(ping) && type == LV_TEXT && !memcmp(body, ping, strlen(ping)));
}

static void flows(void)
{
    uint8_t hello[LV_HELLO_BYTES], reply[LV_REPLY_BYTES], confirm[LV_TAG_BYTES], other[32];
    lv_session_t m, p;
    memcpy(other, key, 32); other[5] ^= 1;
    lv_hello(nm, hello);
    /* not a hello: refused */
    uint8_t bad[LV_HELLO_BYTES]; memcpy(bad, hello, sizeof(bad)); bad[0] = 'X';
    assert(!lv_reply(key, bad, sizeof(bad), np, reply) && !lv_reply(key, hello, sizeof(hello) - 1, np, reply));
    /* a phone without the key: Molty refuses it and sends nothing more (no confirm, no audio) */
    assert(lv_reply(other, hello, sizeof(hello), np, reply));
    assert(!lv_client_accept(key, nm, reply, sizeof(reply), confirm, &m));
    /* a Molty without the key: the phone refuses its confirm */
    assert(lv_reply(key, hello, sizeof(hello), np, reply));
    assert(lv_client_accept(other, nm, reply, sizeof(reply), confirm, &m) == false);
    uint8_t wrong[32];
    {   /* what a keyless Molty could send: the phone's own tag reflected, or anything else */
        assert(!lv_server_accept(key, nm, np, reply + 16, 32, &p));
        memset(wrong, 0x5a, sizeof(wrong));
        assert(!lv_server_accept(key, nm, np, wrong, sizeof(wrong), &p));
    }
    /* both with the key: records both ways, in order */
    assert(lv_client_accept(key, nm, reply, sizeof(reply), confirm, &m));
    assert(lv_server_accept(key, nm, np, confirm, sizeof(confirm), &p));
    static uint8_t frame[LV_RECORD_MAX], copy[LV_RECORD_MAX];
    const char *head = "{\"s\":\"j1\",\"seq\":0,\"kind\":\"pcm16\",\"rate\":16000,\"end\":false,\"o\":0}\n";
    const size_t hn = strlen(head);
    uint8_t body[16384 + 100];
    memcpy(body, head, hn);
    for (size_t i = 0; i < 9600; i++) body[hn + i] = (uint8_t)i;
    size_t n = lv_seal(&m, LV_AUDIO, body, hn + 9600, frame, sizeof(frame));
    assert(n == hn + 9600 + 17);
    memcpy(copy, frame, n);
    uint8_t type; const uint8_t *out;
    assert(lv_open(&p, frame, n, &type, &out) == (int)(hn + 9600) && type == LV_AUDIO && !memcmp(out, body, hn + 9600));
    /* replayed: the counter moved on */
    assert(lv_open(&p, copy, n, &type, &out) < 0);
    /* forged: one bit off */
    n = lv_seal(&m, LV_AUDIO, body, hn + 9600, frame, sizeof(frame));
    frame[40] ^= 1;
    assert(lv_open(&p, frame, n, &type, &out) < 0);
    /* a direction's records never open the other way (reflection) */
    lv_session_t m2, p2;
    assert(lv_client_accept(key, nm, reply, sizeof(reply), confirm, &m2) && lv_server_accept(key, nm, np, confirm, sizeof(confirm), &p2));
    n = lv_seal(&p2, LV_TEXT, (const uint8_t *)"{}", 2, frame, sizeof(frame));
    memcpy(copy, frame, n);
    assert(lv_open(&p2, copy, n, &type, &out) < 0);
    assert(lv_open(&m2, frame, n, &type, &out) == 2);
    /* a long command (an atlas.load, 23 KB): one record, sealed and opened whole */
    {
        const size_t big = 23421;
        uint8_t *cmd = malloc(big), *rec = malloc(big + 17);
        memset(cmd, 'x', big);
        n = lv_seal(&m2, LV_TEXT, cmd, big, rec, big + 17);
        assert(n == big + 17 && lv_open(&p2, rec, n, &type, &out) == (int)big && type == LV_TEXT && !memcmp(out, cmd, big));
        assert(!lv_seal(&m2, LV_TEXT, cmd, LV_RECORD_IN_MAX, rec, (size_t)-1));   /* (past the record's 2-byte length) */
        free(cmd); free(rec);
    }
    /* too big to seal, too short to open */
    assert(!lv_seal(&m2, LV_AUDIO, body, sizeof(body), frame, 100));
    assert(lv_open(&m2, frame, 10, &type, &out) < 0);
    /* the key as /api/link shows it */
    uint8_t k[32];
    assert(lv_key_parse("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", k) && !memcmp(k, key, 32));
    assert(!lv_key_parse("", k) && !lv_key_parse("000102", k) && !lv_key_parse(NULL, k));
    assert(!lv_key_parse("000102030405060708090A0B0C0D0E0F101112131415161718191a1b1c1d1e1f", k));
}

int main(void)
{
    for (int i = 0; i < 32; i++) key[i] = (uint8_t)i;
    for (int i = 0; i < 16; i++) nm[i] = (uint8_t)(0xA0 + i), np[i] = (uint8_t)(0xB0 + i);
    vector();
    flows();
    puts("LOCAL VOICE PASS: handshake vector (tags, session keys, first record), wrong key either side, "
         "reflected / forged / replayed records, frame-sized records, key parsing");
    return 0;
}
