#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// show.mjs: a Molty skill's runner (made by molty-skill-maker: copy it into a skill's scripts/ and set PKG_URL only).
//   show.mjs <screen> '<params json>' [--ttl s] [--queue]   play a screen (the inputs exactly as build/display.md says)
//   show.mjs clear | install | status                        back to the creature | install the package | what Molty has
//   show.mjs store [<key> ['<json>' | --delete]]             the skill's saved data: all of it, one key, set, delete
// Add --dry-run to print the commands instead of sending them (`install --dry-run` shows the install too).
//
// As a module, for the skill's own script (it works out the numbers, then):
//   import { show, clear, ensure, store, dryRun } from './show.mjs';
//   if (process.argv.includes('--dry-run')) dryRun();
//   await show('timer', { left: '25' }, { ttl: 600 });   // { queue: true } plays it after the one showing
//   const s = store(); s.get('rounds', []); s.set('rounds', [...]);
//
// The skill's data lives where every Molty skill keeps it, by the package's id: <molty config>/skills/<id>/store.json
// (owner only). A skill never picks its own path. Pairing: the molty skill's ~/.config/molty/env + token
// (MOLTY_CONFIG_DIR, MOLTY_RELAY, MOLTY_DEVICE override). The package installs itself on first use: Molty asks your
// human with one tap, then downloads PKG_URL, the same file as the build here. Never prints the token.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Where Molty downloads the package: the raw GitHub URL of the built file, published. Its file name is the package id.
const PKG_URL = 'https://raw.githubusercontent.com/OWNER/REPO/main/PATH/build/ID.json';
const DEFAULT_RELAY = 'https://molty-relay.alicenet.workers.dev'; // the molty skill's default relay (MOLTY_RELAY overrides)

const HERE = dirname(fileURLToPath(import.meta.url));
const ID = PKG_URL.split('/').pop().replace(/\.json$/, '');
const CONFIG = process.env.MOLTY_CONFIG_DIR ?? join(homedir(), '.config/molty');
let dry = false;

/** A Molty error: `code` is what the relay or Molty said (not_paired, declined, unsupported, pending, ...). */
const fail = (code, message) => Object.assign(new Error(message), { code });

/** The built package: its id, version and the install command Molty needs. */
function built() {
  const file = [join(HERE, '../build', `${ID}.json`), join(HERE, '../../../packages', ID, `${ID}.json`)].find(existsSync);
  if (!file) throw fail('not_built', `no built package ${ID}.json: build this skill first`);
  const bytes = readFileSync(file), pkg = JSON.parse(bytes);
  if (pkg.id !== ID) throw fail('bad_url', `PKG_URL names ${ID}.json but the package id is ${pkg.id}`);
  return { version: pkg.version, install: { id: ID, url: PKG_URL, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, name: pkg.name, version: pkg.version } };
}

/** The skill's saved data, by its package id: get(key, fallback), set(key, value), delete(key), all(). */
export function store() {
  const dir = join(CONFIG, 'skills', ID), file = join(dir, 'store.json');
  const all = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
  const save = (data) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  return {
    all,
    get: (key, fallback = null) => all()[key] ?? fallback,
    set: (key, value) => save({ ...all(), [key]: value }),
    delete: (key) => { const d = all(); delete d[key]; save(d); },
  };
}

function config() {
  const env = {};
  if (existsSync(join(CONFIG, 'env'))) for (const l of readFileSync(join(CONFIG, 'env'), 'utf8').split('\n')) { const m = /^\s*(?:export\s+)?([A-Z_]+)=["']?([^"'\s]*)/.exec(l); if (m) env[m[1]] = m[2]; }
  const relay = (process.env.MOLTY_RELAY ?? env.MOLTY_RELAY ?? DEFAULT_RELAY).replace(/\/$/, ''), device = process.env.MOLTY_DEVICE ?? env.MOLTY_DEVICE;
  const token = existsSync(join(CONFIG, 'token')) ? readFileSync(join(CONFIG, 'token'), 'utf8').trim() : '';
  if (!device || !token) throw fail('not_paired', 'pair with the molty skill first (scripts/pair.sh <DEVICE> <CODE>)');
  return { relay, device, token };
}
const cfg = () => (cfg.v ??= config());
async function rest(path, init = {}) {
  const { relay, token } = cfg();
  return (await fetch(relay + path, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } })).json();
}

/** One relay command; follows a pending job to its end. Returns the result or throws {code}. */
export async function send(name, args, wait = false) {
  if (dry) { console.log(JSON.stringify({ name, args })); return name === 'pkg.list' ? { packages: [] } : {}; }
  let out = await rest(`/v1/devices/${cfg().device}/cmd`, { method: 'POST', body: JSON.stringify({ name, args, ...(wait ? { wait } : {}) }) });
  for (let i = 0; i < 40 && out.ok && ['pending', 'queued', 'running'].includes(out.result?.status); i++) {
    const job = await rest(`/v1/jobs/${out.result.job}?wait_s=8`);
    out = job.status === 'done' ? { ok: true, result: job.result ?? {} } : job.status === 'failed' ? { ok: false, error: job.error, message: job.detail } : { ok: true, result: job };
  }
  if (!out.ok) throw fail(out.error, `${name}: ${out.error}${out.message ? ` (${out.message})` : ''}`);
  return out.result;
}

/** The package on Molty at this version: installs it (one tap from your human) when missing or older. */
export async function ensure() {
  const want = built(), have = (await send('pkg.list', {})).packages?.find((p) => p.id === ID);
  if (have?.version === want.version) return;
  console.error(`Molty is asking your human to install ${want.install.name}: waiting for their tap (the question stays up 1 min)`);
  const r = await send('pkg.install', want.install, true);
  if (r.status === 'pending') throw fail('pending', 'still waiting for the tap on Molty; run status later');
}

/** Put a screen up (`queue`: after the one showing). ttl: seconds it may stay, 600 at most. */
export async function show(layout, params, { ttl = 60, queue = false } = {}) {
  const name = queue ? 'scene.queue' : 'scene.play', args = { pkg: ID, layout, params, ttl_s: Math.min(600, ttl) };
  try {
    return await send(name, args);
  } catch (e) {
    if (e.code !== 'not_installed' && e.code !== 'no_layout' && e.code !== 'update') throw e;
    await ensure();
    return send(name, args);
  }
}

/** The creature back. */
export const clear = () => send('scene.clear', {});

/** Print the commands instead of sending them (a script's own --dry-run). */
export const dryRun = (on = true) => { dry = on; };

// the command line, when run (not imported)
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  dry = argv.includes('--dry-run');
  const opt = (k, d) => { const i = argv.indexOf(k); return i < 0 ? d : argv[i + 1]; };
  const [what, a, b] = argv.filter((x, i) => !x.startsWith('--') && argv[i - 1] !== '--ttl');
  try {
    if (what === 'clear') await clear();
    else if (what === 'install') { if (dry) console.log(JSON.stringify({ name: 'pkg.install', args: built().install })); else await ensure(); }
    else if (what === 'status') console.log(JSON.stringify(await send('pkg.list', {})));
    else if (what === 'store') {
      const s = store();
      if (!a) console.log(JSON.stringify(s.all()));
      else if (argv.includes('--delete')) s.delete(a);
      else if (b !== undefined) s.set(a, JSON.parse(b));
      else console.log(JSON.stringify(s.get(a)));
    } else if (what && a) await show(what, JSON.parse(a), { ttl: +opt('--ttl', 60), queue: argv.includes('--queue') });
    else throw fail('usage', `show.mjs <screen> '<params json>' [--ttl s] [--queue] | clear | install | status | store [<key> ['<json>' | --delete]] [--dry-run]`);
  } catch (e) {
    console.error(`show: ${e.code ?? 'error'}: ${e.message}`);
    process.exit(1);
  }
}
