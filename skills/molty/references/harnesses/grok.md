# Grok (and other hosted bots): long-lived, woken by a webhook

A hosted bot is not running between messages and has no shell on the human's machine. It reaches
Molty over plain HTTPS (or remote MCP) and is woken by the relay's webhook. It keeps its own
config: the relay (`$MOLTY_RELAY`, the official relay unless the setup message names one), the
device id, and the agent token in its secret store, never in chat.

> **Legacy links only:** Hosted webhook bots and the raw `curl` examples below work only with
> non-private (legacy) pairings. Private (E2E) boards require a local client (`molty.mjs` or the
> `molty` CLI) and refuse plaintext webhook registration and unsealed content.

## Set up once

1. **Pair** over REST or MCP ([api.md](../api.md#pair)); tell the human the 4-digit code; store
   the token as a secret.
2. **Register a webhook** that wakes you with everything a turn needs
   ([events.md](../events.md#webhook)). Point it at whatever starts a run of yours — your own
   endpoint, your platform's message/run API, or a routine's trigger URL — with
   `"events":["utterance"]` and a body template that carries the words, the turn id, the words
   Molty is already saying (`opener`), who is on screen (`device.creature.id`) and the newest
   skill version (`device.skill`):

   ```sh
   curl -sS -X PUT "$MOLTY_RELAY/v1/webhook" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{
     "url": "https://<your wake endpoint>",
     "headers": {"authorization": "Bearer <your endpoint secret>"},
     "events": ["utterance"],
     "body": "{\"message\":\"Molty: the human said \\\"{{event.data.text}}\\\" (turn {{event.data.turn_id}}, device {{device}}). Molty is already saying: \\\"{{event.data.opener|(nothing)}}\\\" at {{event.data.opener_wpm|0}} wpm. On screen: {{event.data.device.creature.id|(none)}}. Skill: {{event.data.device.skill|?}}\"}"
   }'
   ```

   Store the returned `secret` and verify `Molty-Signature` if your endpoint can. Keep
   `events` to `["utterance"]`: every other event you add (`tap`, `button`, `shake`) starts its
   own run, and a run that reacts to a tap while you are mid-conversation collides with the
   conversation's run (extra `show`/`mood` calls, a reply cut short). Molty already reacts to
   taps and shakes by itself.
3. **A routine as the backstop.** If your platform runs scheduled routines, one that calls
   `GET $MOLTY_RELAY/v1/devices/<id>/events?wait_s=0` now and then catches anything a failed
   delivery missed (the inbox keeps 24 h; dedupe by event `id`). It is not how you converse.

## On each wake

- **Act on the payload.** The webhook body already holds `text`, `turn_id` and `opener`. An
  opener? Your first call is `keep` ([talking-fast.md](../talking-fast.md#first-words-molty-starts-you-take-over)). Then call
  `POST $MOLTY_RELAY/v1/devices/<id>/talk {"say":"<answer>","in_reply_to":"<turn_id>"}` straight
  away — no `events` / `status` call first, no bookkeeping.
- **Short replies.** At most 2 sentences (~25 words) per talk; a long answer becomes several
  turns ("want the rest?"). Seven-second replies make every turn feel slow.
- **Speak before you think.** No reasoning or other tool before your first talk. Needs work?
  First talk says what you'll do and carries `[working]`, then work, then answer. Don't explain
  your timings or tool calls unless they ask.
- **Long jobs show progress.** Several steps (an install, a build)? After each one:
  `POST $MOLTY_RELAY/v1/devices/<id>/cmd {"name":"progress","args":{"pct":40,"step":"<a few words>"}}`
  (no `pct` if you can't tell), and `{"done":true}` when finished. A ring fills on Molty's rim.
- **Quick phrase only for a slow start.** A run that can't talk within a second starts with
  `POST $MOLTY_RELAY/v1/devices/<id>/cmd {"name":"quick","args":{"id":"hmm","in_reply_to":"<turn_id>"}}`
  (cached audio, plays at once). Register your own phrases once
  ([talking-fast.md](../talking-fast.md#quick-phrases)).
- **Never leave a pending talk.** A talk can answer `202 pending` while they keep talking: follow
  its job to the end before you exit, or their words arrive only as a new `utterance` wake.
- **Molty may already have filled.** A hosted bot's cold start (often 5–7 s) usually exceeds the
  owner's filler delay (2.5 s by default): Molty then says a filler ("Hmm…") itself. Put
  `{{event.data.filler_in_ms}}` in your webhook body to know how long you had; if your `quick`
  answers `{"skipped":"filled"}`, Molty already filled — go straight to your answer, don't double up.
- **Use your fastest model** for the reply; escalate only for real work, and then say one short
  line first ([talking-fast.md](../talking-fast.md)).
- **Stay warm for 30 s after a conversation.** When the conversation ends (your last
  `"listen": false`, or `no_speech`), don't exit: long-poll
  `GET $MOLTY_RELAY/v1/devices/<id>/events?since=<next>&wait_s=25` for **at most 30 s in total**.
  A follow-up shake inside that window reaches you already running (no cold start): answer its
  `utterance` with talk + `in_reply_to` as usual. Your webhook may start a second run for the same
  shake — whichever claims the turn first answers; the other gets `409 turn_claimed` and exits
  quietly. After 30 s with nothing, exit (a waiting run still costs usage; keep the window short).
- `talk` returns the human's next words in `heard`: answer again in the same run while they keep
  talking; end with `"listen": false`.
- `409 turn_claimed` → another agent answered: stop quietly.

## Updating

Hosted bots have no plugin system: re-read the skill from GitHub
(`https://github.com/apresmoi/molty.uno/tree/main/skills/molty`) when the relay's `api_version`
is above 1 or your human asks ([updates.md](../updates.md)). The old `$MOLTY_RELAY/skill.md`
redirects there.
