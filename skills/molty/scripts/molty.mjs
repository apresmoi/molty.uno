#!/usr/bin/env node
// Molty CLI for skills: single entry point for private + guarded legacy operations.
import { readFileSync } from "node:fs";
import {
  ClientError,
  DEFAULT_RELAY,
  canonicalizeRelayUrl,
  createPrivateClient,
  createSkillSession,
  legacyPair,
  privatePair,
  relayJson,
  resolveSavedRelay,
  resolveTarget,
  saveLegacyShellLink,
} from "./lib/client.mjs";
import { SealError } from "./lib/seal.mjs";

const USAGE = `Usage: molty-uno <pair|show|say|ask|talk|mood|act|buzz|progress|quick|watch> [options]
       (in the repo: node skills/molty/scripts/molty.mjs ...)

Commands:
  pair DEVICE CODE|INVITE [NAME]
  pair --device ID (--invite mi1.... | --invite-file PATH | --code CODE | --secret VALUE) --name NAME [--relay URL] [--save-shell]
  show [text] [--wpm N] [--device ID] [--kid KID]
  say [text] [--wpm N] [--device ID] [--kid KID]
  ask --title TITLE --option LABEL [--option LABEL ...] [--timeout-ms N] [--device ID] [--kid KID]
  ask QUESTION OPT1 [OPT2 ...]
  talk TEXT [--no-listen] [--reply TURN_ID]
  mood MOOD [HOLD_S]
  act GESTURE
  buzz [PATTERN] [STRENGTH]
  progress <PCT|-> [STEP] | progress done
  quick PHRASE_ID [--reply TURN_ID]
  watch [--once [WAIT_S]]
`;

const BOOL_FLAGS = new Set(["no-listen", "save-shell", "once"]);

function parseArgs(argv) {
  const opts = { options: [], pos: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      opts.pos.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h" || a === "--help") {
      opts.help = true;
      continue;
    }
    if (!a.startsWith("--")) {
      opts.pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (eq < 0 && BOOL_FLAGS.has(key)) {
      if (key === "no-listen") opts.noListen = true;
      else if (key === "save-shell") opts.saveShell = true;
      else if (key === "once") opts.once = true;
      continue;
    }
    const val = eq >= 0 ? a.slice(eq + 1) : argv[++i];
    if (val === undefined) throw new ClientError("invalid_args", `missing value for --${key}`);
    switch (key) {
      case "device": opts.device = val; break;
      case "kid": opts.kid = val; break;
      case "relay": opts.relay = val; break;
      case "token": opts.token = val; break;
      case "invite": opts.invite = val; break;
      case "invite-file": opts.inviteFile = val; break;
      case "code": opts.code = val; break;
      case "secret": opts.secret = val; break;
      case "name": opts.name = val; break;
      case "wpm": opts.wpm = Number(val); break;
      case "title": opts.title = val; break;
      case "option": opts.options.push(val); break;
      case "timeout-ms": opts.timeoutMs = Number(val); break;
      case "reply": opts.reply = val; break;
      default: throw new ClientError("invalid_args", `unknown flag --${key}`);
    }
  }
  return opts;
}

function readStdin() {
  return readFileSync(0, "utf8");
}

function isAscii(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

async function postAndPoll(target, path, body, { timeoutMs = 40_000 } = {}) {
  const relay = canonicalizeRelayUrl(target.relay || DEFAULT_RELAY);
  if (!target.device || !target.token) {
    throw new ClientError("not_paired", "not paired: pair with molty.mjs pair first");
  }
  let res = await relayJson(undefined, relay, path, {
    method: "POST",
    token: target.token,
    deviceId: target.device,
    body,
    timeoutMs,
  });
  let out = res.json || {};
  for (let i = 0; i < 40; i++) {
    const r = out && typeof out.result === "object" && out.result ? out.result : out;
    const st = r.status || out.status;
    if (st !== "pending" && st !== "running" && st !== "queued") break;
    const job = r.job || out.job;
    if (typeof job !== "string" || !job) break;
    res = await relayJson(undefined, relay, `/v1/jobs/${encodeURIComponent(job)}?wait_s=8`, {
      method: "GET",
      token: target.token,
      deviceId: target.device,
      timeoutMs,
    });
    out = res.json || {};
  }
  return out;
}

function printCmdShort(out) {
  process.stdout.write(JSON.stringify(out).slice(0, 300) + "\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || opts.pos.length === 0) {
    process.stdout.write(USAGE);
    process.exit(opts.help ? 0 : 1);
  }
  let [cmd, ...rest] = opts.pos;
  // Shell forms (npx molty-uno pair DEVICE CODE [NAME], ask "question" yes no): the same as the .sh helpers.
  if (cmd === "pair" && !opts.device && rest.length >= 2) {
    [opts.device, opts.secret, opts.name = "Molty agent"] = rest;
    opts.saveShell = true;
  }
  if (cmd === "ask" && !opts.title && opts.options.length === 0 && rest.length >= 2) cmd = "ask-shell";

  if (cmd === "pair") {
    const deviceId = opts.device || process.env.MOLTY_DEVICE || "";
    const relay = opts.relay || process.env.MOLTY_RELAY || resolveSavedRelay(process.env) || DEFAULT_RELAY;
    const name = opts.name || "";
    let invite = opts.invite || "";
    let code = opts.code || "";
    if (opts.secret !== undefined) {
      if (opts.secret.startsWith("mi1.")) invite = opts.secret;
      else code = opts.secret;
    }
    if (!invite && !code && opts.inviteFile) {
      invite = readFileSync(opts.inviteFile, "utf8").trim();
    }
    if (!invite && !code && process.env.MOLTY_INVITE) {
      invite = process.env.MOLTY_INVITE;
    }
    if (!deviceId || !name) {
      throw new ClientError("invalid_args", "pair requires --device and --name");
    }
    if (invite) {
      const out = await privatePair({ invite, deviceId, name, relay });
      process.stdout.write(JSON.stringify({
        ok: true,
        private: true,
        device_id: out.device_id,
        kid: out.kid,
        name: out.name,
        relay: out.relay,
        saved: out.saved,
      }) + "\n");
      return;
    }
    if (code) {
      const out = await legacyPair({
        code,
        deviceId,
        name,
        relay,
        token: opts.token || "",
        kid: opts.kid || "",
        onCode: (shown) => {
          (opts.saveShell ? process.stdout : process.stderr).write(`Molty shows ${shown} - tap Molty to accept\n`);
        },
      });
      if (opts.saveShell) {
        saveLegacyShellLink(out.relay, out.device_id, out.agent_token);
        process.stdout.write(`paired (api_version ${out.api_version ?? ""}); token stored\n`);
        return;
      }
      process.stdout.write(JSON.stringify({
        ok: true,
        private: false,
        device_id: out.device_id,
        relay: out.relay,
      }) + "\n");
      return;
    }
    throw new ClientError("invalid_args", "pair requires --invite (private) or --code (legacy)");
  }

  if (cmd === "watch") {
    const session = createSkillSession({ userAgent: "molty-skill", bufferInbox: false });
    const showEvents = (events) => {
      for (const e of events || []) {
        const t = e?.type;
        const data = e?.data && typeof e.data === "object" ? e.data : {};
        if (t === "utterance") {
          const claimed = data.claimed ? ", claimed by another agent's opener: stay quiet" : "";
          process.stdout.write(`MOLTY utterance: ${JSON.stringify(data.text ?? null)} (reason ${data.reason}, turn ${data.turn_id}${claimed})\n`);
        } else if (t === "utterance.partial") {
          process.stdout.write(`MOLTY partial (still talking, don't answer): ${JSON.stringify(data.text_so_far ?? null)} (turn ${data.turn_id}, seq ${data.seq})\n`);
        } else if (t === "draft.used") {
          process.stdout.write(`MOLTY draft.used: your opener ${JSON.stringify(data.opener ?? null)} is playing: continue with --reply ${data.turn_id}\n`);
        } else if (t === "draft.dropped") {
          process.stdout.write(`MOLTY draft.dropped (${data.reason}): answer the utterance as usual (turn ${data.turn_id})\n`);
        } else {
          process.stdout.write(`MOLTY ${t}: ${JSON.stringify(data).slice(0, 160)}\n`);
        }
      }
    };
    if (opts.once) {
      const wait = rest.length > 0 ? Math.max(0, Math.min(25, Number.parseInt(rest[0], 10) || 0)) : 0;
      const d = await session.pollEvents({ waitS: wait });
      showEvents(d.events);
      if (d.more) process.stdout.write("MOLTY more unread events: run again\n");
      return;
    }
    const init = await session.pollEvents({ waitS: 0 });
    let since = typeof init.next === "string" ? init.next : "";
    process.stdout.write("MOLTY watching events\n");
    for (;;) {
      try {
        const d = await session.pollEvents({ waitS: 25, since });
        showEvents(d.events);
        if (typeof d.next === "string" && d.next) since = d.next;
      } catch {
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  const target = resolveTarget({
    deviceId: opts.device,
    kid: opts.kid,
    relay: opts.relay,
    token: opts.token,
  });

  if (cmd === "show" || cmd === "say") {
    if (!target.privateLink) {
      throw new ClientError("not_paired", "no private link found; pair first with molty.mjs pair --invite ...");
    }
    const client = createPrivateClient({ link: target.privateLink, token: target.token });
    const text = rest.length > 0 ? rest.join(" ") : readStdin();
    const out = await (cmd === "say" ? client.say : client.show)(text, { wpm: Number.isFinite(opts.wpm) ? opts.wpm : undefined });
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  if (cmd === "ask") {
    if (!target.privateLink) {
      throw new ClientError("not_paired", "no private link found; pair first with molty.mjs pair --invite ...");
    }
    const client = createPrivateClient({ link: target.privateLink, token: target.token });
    const options = opts.options.length > 0 ? opts.options : rest;
    if (options.length === 0) {
      throw new ClientError("invalid_args", "ask requires at least one --option or positional option");
    }
    const out = await client.ask({
      options,
      title: opts.title,
      timeoutMs: Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 60_000,
    });
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  if (cmd === "ask-shell") {
    if (rest.length < 2) {
      throw new ClientError("invalid_args", "ask requires a question and at least one option");
    }
    const [question, ...options] = rest;
    const trimmed = question.trim();
    if (target.privateLink) {
      if (trimmed.length === 0 || trimmed.length > 40 || !isAscii(trimmed)) {
        throw new ClientError("invalid_args", "private ask title must be 1..40 printable ASCII characters");
      }
      const client = createPrivateClient({ link: target.privateLink, token: target.token });
      const out = await client.ask({ title: trimmed, options, timeoutMs: 120_000 });
      process.stdout.write(`ANSWER: ${out.label ?? "None"} | index ${out.index ?? "None"} | reason ${out.reason ?? "None"}\n`);
      return;
    }
    const body = { say: question, options, timeout_s: 120 };
    if (trimmed.length > 0 && trimmed.length <= 40 && isAscii(trimmed)) body.title = trimmed;
    const d = await postAndPoll(target, `/v1/devices/${encodeURIComponent(target.device)}/ask`, body);
    const r = d && typeof d.result === "object" && d.result ? d.result : d;
    if (d.ok === false || r.error) {
      process.stdout.write(`ERROR ${r.error || d.error} ${r.message || d.message || ""} | job ${d.job || r.job || ""}\n`);
    } else {
      process.stdout.write(`ANSWER: ${r.answer ?? "None"} | index ${r.index ?? "None"} | reason ${r.reason ?? "None"}\n`);
    }
    return;
  }

  if (cmd === "talk") {
    if (rest.length < 1) {
      throw new ClientError("invalid_args", "talk requires text");
    }
    if (target.privateLink) {
      throw new ClientError("private_mode", "talk is disabled on private links; use molty.mjs show or say");
    }
    const body = { say: rest[0], listen: !opts.noListen };
    if (opts.reply) body.in_reply_to = opts.reply;
    const d = await postAndPoll(target, `/v1/devices/${encodeURIComponent(target.device)}/talk`, body);
    const r = d && typeof d.result === "object" && d.result ? d.result : d;
    const m = r && typeof r.ms === "object" && r.ms ? r.ms : {};
    if (d.ok === false || r.error) {
      process.stdout.write(`ERROR ${r.error || d.error} ${r.message || d.message || ""} | job ${d.job || r.job || ""}\n`);
    } else {
      process.stdout.write(`HEARD: ${JSON.stringify(r.heard ?? null)} | reason ${r.reason ?? "None"} | tts_first ${m.tts_first_audio ?? "None"} stt ${m.stt ?? "None"} total ${m.total ?? "None"}\n`);
    }
    return;
  }

  if (cmd === "mood") {
    if (rest.length < 1) throw new ClientError("invalid_args", "mood requires a mood name");
    const args = { mood: rest[0] };
    if (rest.length > 1) {
      const hold = Number(rest[1]);
      if (!Number.isFinite(hold)) throw new ClientError("invalid_args", "hold_s must be a number");
      args.hold_s = hold;
    }
    printCmdShort(await postAndPoll(target, `/v1/devices/${encodeURIComponent(target.device)}/cmd`, { name: "mood", args }));
    return;
  }

  if (cmd === "act") {
    if (rest.length < 1) throw new ClientError("invalid_args", "act requires a gesture name");
    printCmdShort(await postAndPoll(target, `/v1/devices/${encodeURIComponent(target.device)}/cmd`, { name: "act", args: { action: rest[0] } }));
    return;
  }

  if (cmd === "buzz") {
    if (target.privateLink) {
      throw new ClientError("private_mode", "unsealed buzz is disabled on private links");
    }
    const args = { pattern: rest[0] || "double" };
    if (rest.length > 1) {
      const strength = Number(rest[1]);
      if (!Number.isInteger(strength)) throw new ClientError("invalid_args", "strength must be an integer");
      args.strength = strength;
    }
    printCmdShort(await postAndPoll(target, `/v1/devices/${encodeURIComponent(target.device)}/cmd`, { name: "buzz", args }));
    return;
  }

  if (cmd === "progress") {
    const args = {};
    if (rest[0] === "done") {
      args.done = true;
    } else {
      if (rest[0] && rest[0] !== "-") {
        const pct = Number(rest[0]);
        if (!Number.isFinite(pct)) throw new ClientError("invalid_args", "pct must be a number");
        args.pct = pct;
      }
      if (rest.length > 1) {
        if (target.privateLink) {
          throw new ClientError("private_mode", "unsealed progress step is disabled on private links");
        }
        args.step = rest[1];
      }
    }
    printCmdShort(await postAndPoll(target, `/v1/devices/${encodeURIComponent(target.device)}/cmd`, { name: "progress", args }));
    return;
  }

  if (cmd === "quick") {
    if (rest.length < 1) throw new ClientError("invalid_args", "quick requires a phrase id");
    if (target.privateLink) {
      throw new ClientError("private_mode", "quick phrases are disabled on private links");
    }
    const args = { id: rest[0] };
    if (opts.reply) args.in_reply_to = opts.reply;
    printCmdShort(await postAndPoll(target, `/v1/devices/${encodeURIComponent(target.device)}/cmd`, { name: "quick", args }));
    return;
  }

  throw new ClientError("invalid_args", `unknown command ${cmd}`);
}

main().catch((err) => {
  const code = err instanceof ClientError || err instanceof SealError ? err.code : "error";
  const out = { ok: false, error: code, message: err?.message || String(err) };
  if (err instanceof ClientError && err.relayError) out.relay_error = err.relayError;
  process.stderr.write(JSON.stringify(out) + "\n");
  process.exit(1);
});
