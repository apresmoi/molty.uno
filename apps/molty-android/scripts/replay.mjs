#!/usr/bin/env node
// replay.mjs: the phone app's voice pipeline end to end, without Molty. It plays Molty's part on the direct
// voice link (docs/AGENT-LINK.md "Direct voice link"): each golden case's recorded mic audio goes up in real time,
// the app ends the turn, routes it, runs its skill or agent and speaks; this answers Molty's commands and takes
// the say frames. The app's turn log (followed over adb) gives what it heard, the route and the reply.
//
//   node scripts/replay.mjs                  every case in scripts/replay/cases.json, back to back
//   node scripts/replay.mjs --only en-chat   cases whose id starts with en-chat
//   node scripts/replay.mjs --quick          the first case of each conversation, about a quarter of the run
//   node scripts/replay.mjs --strict         exit 1 when any check fails
//   node scripts/replay.mjs --force          run even while Molty holds the direct link (it is off until the run ends)
//   node scripts/replay.mjs --hold 60        keep Molty off the direct link for 60 s and run nothing (a relay fallback test)
//
// Needs: the phone on adb with the voice box started, the app paired with Molty once (it keeps Molty's voice
// key), ffmpeg. Writes one JSON line per case to scripts/replay/runs/<time>.jsonl and prints the summary.
import { spawn, execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, appendFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = join(dirname(fileURLToPath(import.meta.url)), 'replay');
const APP = 'uno.molty.android', PORT = 47811, LABEL = 'molty-local-voice/1 ';
const FRAME = 2560, FRAME_MS = 80;   // 80 ms of PCM16 at 16 kHz, as the end-of-turn rule counts it
const SCENE = /^(scene\.play|atlas\.show|rhythm\.play|wave\.play)$/;
const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : '';
const strict = args.includes('--strict');
const quick = args.includes('--quick');

const adb = (...a) => execFileSync('adb', a, { encoding: 'utf8', maxBuffer: 1 << 26 });
const hmac = (key, ...parts) => parts.reduce((m, p) => m.update(p), createHmac('sha256', key)).digest();
const hkdf = (salt, key, info) => hmac(hmac(salt, key), Buffer.from(info), Buffer.from([1]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Molty's voice key as the app saved it at pairing; never printed. */
function voiceKey() {
  const prefs = adb('shell', `run-as ${APP} cat shared_prefs/voice.xml`);
  const device = prefs.match(/name="device">([^<]*)</)?.[1];
  const key = prefs.match(new RegExp(`name="voice_key:${device}">([0-9a-f]{64})<`))?.[1];
  if (!key) throw new Error('The app has no voice key for its Molty: pair it with Molty on Wi-Fi once');
  return Buffer.from(key, 'hex');
}

/** One sealed direct link, Molty's side (local_voice_proto.h). */
class Link {
  constructor(socket, tx, rx) {
    Object.assign(this, { socket, tx, rx, ntx: 0n, nrx: 0n, buf: Buffer.alloc(0), waiters: [], onText: null, onAudio: null });
    socket.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.drain(); });
  }
  static async open(key) {
    const socket = connect(PORT, '127.0.0.1');
    await new Promise((ok, fail) => { socket.once('connect', ok); socket.once('error', fail); });
    let buf = Buffer.alloc(0);
    const record = () => new Promise((ok) => {
      const take = () => {
        if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
          const n = buf.readUInt16BE(0), r = buf.subarray(2, 2 + n);
          buf = buf.subarray(2 + n); socket.off('data', more); ok(r); return true;
        }
        return false;
      };
      const more = (d) => { buf = Buffer.concat([buf, d]); take(); };
      if (!take()) socket.on('data', more);
    });
    const nm = randomBytes(16);
    Link.write(socket, Buffer.concat([Buffer.from('MLV1'), nm]));
    const reply = await record(), np = reply.subarray(0, 16);
    if (!hmac(key, Buffer.from(LABEL + 'phone'), nm, np).equals(reply.subarray(16, 48))) throw new Error('The phone does not know the key');
    Link.write(socket, hmac(key, Buffer.from(LABEL + 'molty'), nm, np));
    const salt = Buffer.concat([nm, np]);
    const link = new Link(socket, hkdf(salt, key, LABEL + 'm2p'), hkdf(salt, key, LABEL + 'p2m'));
    link.buf = buf;
    return link;
  }
  static write(socket, b) { const h = Buffer.alloc(2); h.writeUInt16BE(b.length); socket.write(Buffer.concat([h, b])); }
  static iv(n) { const iv = Buffer.alloc(12); iv.writeBigUInt64BE(n, 4); return iv; }
  seal(type, body) {
    const c = createCipheriv('aes-256-gcm', this.tx, Link.iv(this.ntx++));
    const out = Buffer.concat([c.update(Buffer.concat([Buffer.from([type]), body])), c.final(), c.getAuthTag()]);
    Link.write(this.socket, out);
  }
  text(m) { this.seal(84, Buffer.from(JSON.stringify(m))); }
  drain() {
    while (this.buf.length >= 2 && this.buf.length >= 2 + this.buf.readUInt16BE(0)) {
      const n = this.buf.readUInt16BE(0), rec = this.buf.subarray(2, 2 + n);
      this.buf = this.buf.subarray(2 + n);
      const d = createDecipheriv('aes-256-gcm', this.rx, Link.iv(this.nrx++));
      d.setAuthTag(rec.subarray(rec.length - 16));
      const plain = Buffer.concat([d.update(rec.subarray(0, rec.length - 16)), d.final()]);
      if (plain[0] === 84) this.onText?.(JSON.parse(plain.subarray(1).toString()));
      else {
        const nl = plain.indexOf(10);
        this.onAudio?.(JSON.parse(plain.subarray(1, nl).toString()), plain.length - nl - 1);
      }
    }
  }
  close() { this.socket.destroy(); }
}

/** The app's turn log, followed live: events by turn. */
function followLog() {
  const byTurn = new Map(), child = spawn('adb', ['shell', `run-as ${APP} tail -n 0 -f files/voice-turns.jsonl`]);
  let rest = '';
  child.stdout.on('data', (d) => {
    const lines = (rest + d).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        if (!byTurn.has(e.turn)) byTurn.set(e.turn, []);
        byTurn.get(e.turn).push({ ...e, at: Date.now() });
      } catch { /* a partial line */ }
    }
  });
  return { byTurn, stop: () => child.kill() };
}

function pcm(id) {
  return execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', join(HERE, 'audio', `${id}.flac`),
    '-f', 's16le', '-ar', '16000', '-ac', '1', '-'], { maxBuffer: 1 << 26 });
}

/** Where speech ends in a clip: the last 80 ms frame 12 dB over the running floor (VoiceProtocol.EndRule). */
function speechEndMs(audio) {
  let floor = NaN, last = 0;
  for (let f = 0; (f + 1) * FRAME <= audio.length; f++) {
    let sq = 0;
    for (let i = f * FRAME; i < (f + 1) * FRAME; i += 2) sq += (audio.readInt16LE(i) / 32768) ** 2;
    const db = 20 * Math.log10(Math.sqrt(sq / (FRAME / 2)) + 1e-9);
    floor = Number.isNaN(floor) ? db : Math.min(db, floor + 0.05);
    if (db > floor + 12 && db > -55) last = f + 1;
  }
  return last * FRAME_MS;
}

/** One turn: Molty's shake, its mic in real time, then its part in what the app does until the route is done. */
async function turn(link, log, c, n) {
  const audio = pcm(c.audio || c.id), quiet = Buffer.alloc(FRAME);
  for (let i = 0; i < FRAME; i += 2) quiet.writeInt16LE(Math.round((Math.random() - 0.5) * 20), i);
  const t = { cmds: [], says: [], firstSay: null };
  let job = null, stopped = false, seq = 0, off = 0;
  const pending = new Map();
  link.onText = (m) => {
    if (m.t !== 'cmd') return;
    t.cmds.push({ name: m.name, args: m.args, at: Date.now() });
    let result = {};
    if (m.name === 'listen') { job = m.args.job; result = { job, ms: 30000 }; }
    if (m.name === 'listen_stop' && !stopped) {   // Molty ends its stream at once
      stopped = true;
      t.stopAt = Date.now();
      link.seal(65, Buffer.from(JSON.stringify({ s: job, seq: seq++, kind: 'pcm16', rate: 16000, end: true, o: off }) + '\n'));
    }
    if (m.name === 'say') { pending.set(m.args.job, { text: m.args.text }); result = { job: m.args.job }; t.says.push(m.args.text); }
    if (m.name === 'status') result = { fw: 'replay', caps: ['scene', 'scene_turns'] };
    if (m.name === 'rhythm.play') result = { bpm: 100 };
    link.text({ t: 'res', id: m.id, ok: true, result });
  };
  link.onAudio = (h, bytes) => {
    if (!pending.has(h.s)) return;
    if (t.firstSay === null && bytes > 0) t.firstSay = Date.now();
    if (h.end) { pending.delete(h.s); link.text({ t: 'evt', name: 'say.done', data: { job: h.s } }); }
  };
  if (c.before) link.text({ t: 'evt', ...c.before });   // something Molty did on its own first, such as an auto-stop
  link.text({ t: 'evt', name: 'shake', data: { listen: `replay-${n}` } });
  for (let i = 0; !job && i < 100; i++) await sleep(20);
  if (!job) return { error: 'The app did not adopt the listen' };
  const start = Date.now(), frames = Math.ceil(audio.length / FRAME);
  t.speechEnd = start + speechEndMs(audio);
  for (let f = 0; !stopped && f < frames + 125; f++) {   // the clip, then up to 10 s of room noise
    const body = f < frames ? audio.subarray(f * FRAME, (f + 1) * FRAME) : quiet;
    link.seal(65, Buffer.concat([Buffer.from(JSON.stringify({ s: job, seq: seq++, kind: 'pcm16', rate: 16000, end: false, o: off }) + '\n'), body]));
    off += body.length;
    const due = start + (f + 1) * FRAME_MS - Date.now();
    if (due > 0) await sleep(due);
  }
  if (!stopped) {
    stopped = true;
    link.seal(65, Buffer.from(JSON.stringify({ s: job, seq: seq++, kind: 'pcm16', rate: 16000, end: true, o: off }) + '\n'));
  }
  const deadline = Date.now() + 45000;
  const done = () => (log.byTurn.get(job) || []).some((e) => e.event === 'route_done') && pending.size === 0;
  while (!done() && Date.now() < deadline) await sleep(50);
  await sleep(150);
  return { job, ...t, events: log.byTurn.get(job) || [], timedOut: !done() };
}

const words = (s) => (s.toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+(?:'[\p{L}]+)?/gu) || []);
function wordErrors(ref, hyp) {
  const r = words(ref), h = words(hyp);
  let row = [...Array(h.length + 1).keys()];
  for (let i = 1; i <= r.length; i++) {
    const next = [i];
    for (let j = 1; j <= h.length; j++) next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (r[i - 1] !== h[j - 1])));
    row = next;
  }
  return [row[h.length], r.length];
}

function score(c, r) {
  const data = (kind) => r.events.filter((e) => e.event === kind).map((e) => e.data || {});
  const routed = data('route')[0] || {};
  const route = routed.route === 'tool' ? 'skill' : routed.route || null;
  const heard = [...data('direct_out'), ...data('relay_out')].find((d) => d.t === 'stt.final')?.text ?? '';
  const gaps = data('delegate_gap').map((d) => d.text);
  const reply = r.says.filter((s) => !gaps.includes(s)).join(' ');
  const skill = (data('skill')[0]?.skill || '').split(' ');
  const skills = new Set([c.skill, ...(c.alternatives || []).map((a) => a[0])].filter(Boolean));
  const task = { events: 'eclipse', play: '', show: '', set: 'slower' }[c.arguments?.object || c.arguments?.chord || c.command || '']
    ?? (c.arguments?.object || c.arguments?.chord || c.command || '');
  const scene = r.cmds.find((m) => SCENE.test(m.name));
  const [errors, total] = wordErrors(c.text, heard);
  return {
    heard, errors, words: total, route, reply, gaps, skill: skill.join(' '), language: routed.language || null,
    first_audio_ms: r.firstSay && r.speechEnd ? r.firstSay - r.speechEnd : null,
    stop_ms: r.stopAt ? r.stopAt - r.speechEnd : null,
    scene_lead_ms: scene && r.firstSay ? r.firstSay - scene.at : null,
    checks: {
      route: route === c.route,
      language: routed.language === c.language,
      gap: gaps.length === (route === 'delegate' ? 1 : 0),
      replied: reply.length > 0,
      skill: c.skill ? skills.has(skill[0]) && (!task || skill.at(-1) === task || skill[0] !== c.skill) : null,
      recall: c.recall ? reply.toLowerCase().includes(c.recall.toLowerCase()) : null,
      claims: c.forbid ? !new RegExp(c.forbid, 'i').test(reply) : null,
      scene_first: c.route === 'skill' && scene ? scene.at <= (r.firstSay ?? Infinity) + 300 : null,
      fast: r.firstSay !== null && r.firstSay - r.speechEnd < 1000,
      done: !r.timedOut,
    },
  };
}

const pct = (v, q) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null; };

async function main() {
  const seen = new Set();
  const cases = JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')).filter((c) => c.id.startsWith(only))
    .filter((c) => !quick || (!seen.has(c.conversation) && seen.add(c.conversation)));
  // The app keeps one direct link and the newest wins: replaying while Molty is linked would cut Molty off.
  const peers = adb('shell', 'cat /proc/net/tcp /proc/net/tcp6').split('\n').map((l) => l.trim().split(/\s+/))
    .filter((f) => f[1]?.endsWith(':' + PORT.toString(16).toUpperCase()) && f[3] === '01' && !/^(0100007F|0+FFFF00000100007F):/.test(f[2]));
  if (peers.length && !args.includes('--force')) {
    throw new Error('Molty is on the direct link now; replaying would cut it off. Stop that first or pass --force.');
  }
  adb('forward', `tcp:${PORT}`, `tcp:${PORT}`);
  const link = await Link.open(voiceKey());
  const hello = await new Promise((ok) => { link.onText = ok; link.drain(); });
  if (!hello.turns) throw new Error('The voice box is not ready to run turns (start it, and set its agent)');
  if (args.includes('--hold')) {
    await sleep(Number(args[args.indexOf('--hold') + 1]) * 1000);
    link.close();
    process.exit(0);
  }
  const log = followLog();
  await sleep(500);
  mkdirSync(join(HERE, 'runs'), { recursive: true });
  const out = join(HERE, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`), rows = [];
  const began = Date.now();
  for (const [i, c] of cases.entries()) {
    const r = await turn(link, log, c, i);
    const row = r.error ? { id: c.id, error: r.error } : { id: c.id, case: c, ...score(c, r) };
    rows.push(row);
    appendFileSync(out, JSON.stringify(row) + '\n');
    const failed = row.error ? [row.error] : Object.entries(row.checks).filter(([, v]) => v === false).map(([k]) => k);
    console.log(`${c.id.padEnd(22)} ${String(row.route).padEnd(8)} ${String(row.first_audio_ms ?? '-').padStart(5)} ms  `
      + `${failed.length ? 'FAIL ' + failed.join(',') : 'ok'}  | ${(row.heard || '').slice(0, 40)} -> ${(row.reply || '').slice(0, 50)}`);
  }
  log.stop();
  link.close();
  const scored = rows.filter((r) => r.checks);
  console.log(`\n${rows.length} cases in ${Math.round((Date.now() - began) / 1000)} s, results in ${out}`);
  for (const k of Object.keys(scored[0]?.checks || {})) {
    const v = scored.map((r) => r.checks[k]).filter((x) => x !== null);
    if (v.length) console.log(`  ${k.padEnd(12)} ${v.filter(Boolean).length}/${v.length}`);
  }
  const [e, w] = scored.reduce(([a, b], r) => [a + r.errors, b + r.words], [0, 0]);
  console.log(`  word error   ${(e / Math.max(1, w)).toFixed(3)}`);
  for (const route of ['answer', 'skill', 'delegate']) {
    const ms = scored.filter((r) => r.case.route === route && r.first_audio_ms !== null).map((r) => r.first_audio_ms);
    if (ms.length) console.log(`  first audio ${route.padEnd(8)} n=${ms.length} p50 ${pct(ms, 0.5)} p95 ${pct(ms, 0.95)} ms`);
  }
  const failures = rows.filter((r) => r.error || Object.values(r.checks).includes(false)).length;
  process.exit(strict && failures ? 1 : 0);
}

main().catch((e) => { console.error(e.message); process.exit(2); });
