#!/usr/bin/env node
// Molty private CLI for skills: pair | show | ask (built on ./lib/seal.mjs & ./lib/client.mjs).
import { readFileSync } from "node:fs";
import {
  ClientError,
  DEFAULT_RELAY,
  createPrivateClient,
  legacyPair,
  privatePair,
  resolveTarget,
} from "./lib/client.mjs";
import { SealError } from "./lib/seal.mjs";

const USAGE = `Usage: molty.mjs <pair|show|say|ask> [options]

Commands:
  pair --device ID (--invite mi1.... | --invite-file PATH | --code CODE) --name NAME [--relay URL]
  show [text] [--wpm N] [--device ID] [--kid KID]
  say [text] [--wpm N] [--device ID] [--kid KID]
  ask --title TITLE --option LABEL [--option LABEL ...] [--timeout-ms N] [--device ID] [--kid KID]
`;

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
      case "name": opts.name = val; break;
      case "wpm": opts.wpm = Number(val); break;
      case "title": opts.title = val; break;
      case "option": opts.options.push(val); break;
      case "timeout-ms": opts.timeoutMs = Number(val); break;
      default: throw new ClientError("invalid_args", `unknown flag --${key}`);
    }
  }
  return opts;
}

function readStdin() {
  return readFileSync(0, "utf8");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || opts.pos.length === 0) {
    process.stdout.write(USAGE);
    process.exit(opts.help ? 0 : 1);
  }
  const [cmd, ...rest] = opts.pos;
  if (cmd === "pair") {
    const deviceId = opts.device || process.env.MOLTY_DEVICE || "";
    const relay = opts.relay || process.env.MOLTY_RELAY || DEFAULT_RELAY;
    const name = opts.name || "";
    let invite = opts.invite || process.env.MOLTY_INVITE || "";
    if (!invite && opts.inviteFile) {
      invite = readFileSync(opts.inviteFile, "utf8").trim();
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
    if (opts.code) {
      const out = await legacyPair({ code: opts.code, deviceId, name, relay });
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

  const target = resolveTarget({ deviceId: opts.device, kid: opts.kid, relay: opts.relay, token: opts.token });
  if (!target.privateLink) {
    throw new ClientError("not_paired", "no private link found; pair first with molty.mjs pair --invite ...");
  }
  const client = createPrivateClient({ link: target.privateLink, token: target.token });

  if (cmd === "show" || cmd === "say") {
    const text = rest.length > 0 ? rest.join(" ") : readStdin();
    const out = await (cmd === "say" ? client.say : client.show)(text, { wpm: Number.isFinite(opts.wpm) ? opts.wpm : undefined });
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  if (cmd === "ask") {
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

  throw new ClientError("invalid_args", `unknown command ${cmd}`);
}

main().catch((err) => {
  const code = err instanceof ClientError || err instanceof SealError ? err.code : "error";
  const out = { ok: false, error: code, message: err?.message || String(err) };
  if (err instanceof ClientError && err.relayError) out.relay_error = err.relayError;
  process.stderr.write(JSON.stringify(out) + "\n");
  process.exit(1);
});
