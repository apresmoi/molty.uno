#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// check-skill.mjs: the agent skills (skills/*/) and their plugin packaging, checked
// against the repo (run by tools/scripts/hygiene.sh). The relay no longer serves the skill, so
// what its tests used to pin about the served text is checked here instead. Every skill:
//   1. SKILL.md frontmatter (name = its folder, description) and a short core
//   2. every reference is linked from SKILL.md; every relative link (and #anchor) resolves
//   3. no hard-coded relay host: curl examples use $MOLTY_RELAY; the official relay URL only
//      where MOLTY_RELAY's default is defined
//   8. a molty.json sidecar, if any: the caps it needs, and the packages it installs exist in packages/index.json
// The core skill (skills/molty/) also:
//   4. documents what the relay has: every command, mood, action and MCP tool, and the
//      api_version it targets equals the relay's API_VERSION
//   5. load-bearing rules are still stated (shake to talk, ack, no_speech, caps, …)
//   7. every place that names the skill's home agrees (relay redirect, MCP, console)
// And the packaging:
//   6. plugin manifests (Claude Code + Codex) agree; the plugin root (the repo) holds no
//      symlinks and no script/document >= 256 KiB (the plugin loaders refuse both)
// Exits non-zero listing every problem.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SKILL = join(ROOT, 'skills/molty');
const HOME = 'https://github.com/apresmoi/molty.uno/tree/main/skills/molty';
const RAW = 'https://raw.githubusercontent.com/apresmoi/molty.uno/main/skills/molty/SKILL.md';
const MAX_SKILL_CHARS = 7000;
const MAX_PLUGIN_FILE = 256 * 1024;

const problems = [];
const bad = (msg) => problems.push(msg);
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const rel = (p) => relative(ROOT, p);

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}
const SKILLS = readdirSync(join(ROOT, 'skills')).filter((n) => !n.startsWith('.')).sort();
if (!SKILLS.includes('molty')) bad('skills/ must hold the core skill: molty');
const DEFAULT_RELAY = /https:\/\/relay\.molty\.uno/;
// GitHub's anchors: lower case, punctuation dropped except - and _, spaces to -
const slug = (h) => h.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-');
const anchors = (text) => new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));
const texts = (dir) => Object.fromEntries(walk(dir).filter((p) => !p.includes('__pycache__') && !p.includes('/vendor/')).map((p) => [p, readFileSync(p, 'utf8')]));

/** 1, 2, 3 and 8 for one skill folder; returns its texts. */
function checkSkill(name) {
  const dir = join(ROOT, 'skills', name), text = texts(dir), md = Object.keys(text).filter((p) => p.endsWith('.md')), skillMd = text[join(dir, 'SKILL.md')];
  if (!skillMd) { bad(`skills/${name}/SKILL.md is missing`); return text; }
  // 1. frontmatter + size
  const fm = /^---\nname: ([a-z0-9-]+)\ndescription: (.+)\n---\n/.exec(skillMd);
  if (!fm) bad(`skills/${name}/SKILL.md must start with ---/name/description/--- frontmatter`);
  else {
    if (fm[1] !== name) bad(`skills/${name}/SKILL.md name is ${fm[1]}, expected ${name}`);
    if (fm[2].length > 1024) bad(`skills/${name}/SKILL.md description is ${fm[2].length} chars (max 1024)`);
    // a plain YAML value: ": " or " #" inside it breaks the frontmatter (GitHub shows an error instead of the table)
    if (/: | #|^["'>|&*!%@`[{]/.test(fm[2])) bad(`skills/${name}/SKILL.md description must be plain YAML: no ": " or " #" in it, no quote or bracket first`);
  }
  if ([...skillMd].length > MAX_SKILL_CHARS) bad(`skills/${name}/SKILL.md is ${[...skillMd].length} chars: keep the core under ${MAX_SKILL_CHARS}, move detail to references/`);
  // 2. links
  for (const file of md) {
    for (const m of text[file].matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [path, anchor] = target.split('#');
      const dest = path ? resolve(dirname(file), path) : file;
      if (path && !dest.startsWith(dir)) { bad(`${rel(file)}: link ${target} leaves the skill (use a GitHub URL)`); continue; }
      if (!existsSync(dest)) { bad(`${rel(file)}: broken link ${target}`); continue; }
      if (anchor && dest.endsWith('.md') && !lstatSync(dest).isDirectory() && !anchors(readFileSync(dest, 'utf8')).has(anchor)) bad(`${rel(file)}: no heading #${anchor} in ${rel(dest)}`);
    }
    // TALKER.md: the voice front's card (services/molty-voice/MIND.md 3), for the talker, never the agent: small, unlinked
    if (file.endsWith('TALKER.md')) {
      if (file !== join(dir, 'TALKER.md') || [...text[file]].length > 800 || text[file].trim().split('\n').length > 10) bad(`${rel(file)}: a talker card is the skill folder's TALKER.md, at most 10 lines and 800 characters`);
      continue;
    }
    // scripts/README.md: the npm package page of the skill's CLI (molty-uno), for people, never the agent
    if (file === join(dir, 'scripts/README.md') && existsSync(join(dir, 'scripts/package.json'))) continue;
    if (!file.endsWith('SKILL.md') && !skillMd.includes(`](${relative(dir, file)})`)) bad(`${rel(file)} is not linked from SKILL.md's index`);
  }
  for (const m of skillMd.matchAll(/`([a-z_]+\.(?:sh|py|mjs))\b/g)) if (!existsSync(join(dir, 'scripts', m[1]))) bad(`skills/${name}/SKILL.md names scripts/${m[1]}, which does not exist`);
  // 3. relay hosts
  for (const [file, t] of Object.entries(text)) {
    t.split('\n').forEach((line, i) => {
      const at = `${rel(file)}:${i + 1}`;
      for (const m of line.matchAll(/(?:https?|wss?):\/\/([^\s/`'")]+)/g)) {
        const host = m[1];
        if (host.includes('<') || host.startsWith('…') || host.startsWith('$')) continue; // placeholder
        if (/^(github\.com|raw\.githubusercontent\.com|molty\.uno|example\.org)$/.test(host)) continue;
        if (file.endsWith('.svg') && host === 'www.w3.org') continue; // an SVG asset's namespace, not a place anything calls
        if (file.endsWith('.json') && !file.includes('/scripts/') && /^\s*"url":\s*"https?:\/\//.test(line)) continue; // a citation in a skill's data (a source's link), not a place anything calls
        if (DEFAULT_RELAY.test(m[0]) && /MOLTY_RELAY|DEFAULT_RELAY|default relay/i.test(line)) continue;
        bad(`${at}: hard-coded host ${host} (write $MOLTY_RELAY, or a <placeholder>)`);
      }
      if (file.endsWith('.md') && /\bcurl\b/.test(line) && /\/v1\//.test(line) && !/\$MOLTY_RELAY|<[^>]+>\.workers\.dev/.test(line)) bad(`${at}: curl to the relay without $MOLTY_RELAY`);
    });
  }
  // 8. what the skill needs from a Molty, and the packages it installs
  const side = join(dir, 'molty.json');
  if (existsSync(side)) {
    let m = {};
    try { m = JSON.parse(readFileSync(side, 'utf8')); } catch (e) { bad(`${rel(side)}: ${e.message}`); }
    const caps = commandsSrc.match(/export const \w+_CAP = "\w+"/g)?.map((c) => /"(\w+)"/.exec(c)[1]) ?? [];
    for (const c of m.requires ?? []) if (!caps.includes(c) && !['say', 'listen'].includes(c)) bad(`${rel(side)}: requires unknown cap ${c} (not a *_CAP in services/relay/src/core/commands.ts)`);
    const index = existsSync(join(ROOT, 'packages/index.json')) ? JSON.parse(read('packages/index.json')) : {};
    for (const p of m.packages ?? []) if (!index[p]) bad(`${rel(side)}: package ${p} is not in packages/index.json`);
    if (!['speech', 'none'].includes(m.fallback)) bad(`${rel(side)}: fallback must be speech or none`);
  }
  return text;
}
const commandsSrc = read('services/relay/src/core/commands.ts');
const allText = {};
for (const name of SKILLS) Object.assign(allText, checkSkill(name));
const skillMd = allText[join(SKILL, 'SKILL.md')] ?? '';
if (!existsSync(join(ROOT, 'device/console/src/agents/agents.ts')) || !DEFAULT_RELAY.test(read('device/console/src/agents/agents.ts'))) bad('the skill\'s default relay differs from the console\'s DEFAULT_RELAY');

// 4. documented vs implemented
const core = Object.fromEntries(Object.entries(allText).filter(([p]) => p.startsWith(SKILL + '/')));
const all = Object.values(core).join('\n');
const tsList = (src, name) => JSON.parse(`[${(new RegExp(`export const ${name} = \\[([^\\]]*)\\]`).exec(src) || [, ''])[1]}]`);
const commands = commandsSrc;
const api = allText[join(SKILL, 'references/api.md')] ?? '';
for (const c of tsList(commands, 'COMMANDS')) if (!api.includes(`| \`${c}\` |`)) bad(`api.md has no row for command ${c}`);
for (const m of tsList(commands, 'MOODS')) if (!api.includes(m)) bad(`api.md does not list mood ${m}`);
// actions: the relay's ACTIONS = the firmware's (cute_act.h) = the JS twin's (actions.js), each documented
const actions = tsList(commands, 'ACTIONS');
const fwActs = [...read('device/firmware/main/creature/cute_act.h').matchAll(/^\s*X\(\w+, "(\w+)", [\d.]+f\)/gm)].map((m) => m[1]);
const jsActs = Object.keys(Function(`return ${(/export const ACTIONS = (\{[^}]*\})/.exec(read('device/creatures/js/actions.js')) || [, '{}'])[1]}`)());
if (actions.length < 5) bad('could not read ACTIONS from services/relay/src/core/commands.ts');
if (actions.join() !== fwActs.join()) bad(`relay ACTIONS (${actions}) differ from the firmware's cute_act.h (${fwActs})`);
if (actions.join() !== jsActs.join()) bad(`relay ACTIONS (${actions}) differ from device/creatures/js/actions.js (${jsActs})`);
for (const x of actions) if (!api.includes(`\`${x}\``)) bad(`api.md does not list action ${x}`);
const tools = [...read('services/relay/src/surfaces/mcp.ts').matchAll(/name: "(molty_\w+)"/g)].map((m) => m[1]);
if (tools.length < 10) bad('could not read the MCP tool names from services/relay/src/surfaces/mcp.ts');
for (const t of tools) if (!api.includes(`\`${t}\``)) bad(`api.md does not list MCP tool ${t}`);
const relayApi = Number((/export const API_VERSION = (\d+);/.exec(read('services/relay/src/core/version.ts')) || [])[1]);
const skillApi = Number((/written for \*\*api_version (\d+)\*\*/.exec(all) || [])[1]);
if (!relayApi || relayApi !== skillApi) bad(`the skill targets api_version ${skillApi}, the relay speaks ${relayApi}`);
for (const [k, n] of [['MAX_ASK_LABEL', /1–(\d+) characters each/], ['MAX_ASK_OPTIONS', /"options": \[1\.\.(\d+) labels\]/], ['MAX_SAY_BYTES', /≤ (\d+) bytes; job done/]]) {
  const code = Number((new RegExp(`export const ${k} = (\\d+)`).exec(commands) || [])[1]);
  const doc = Number((n.exec(api) || [])[1]);
  if (code !== doc) bad(`api.md states ${k} = ${doc}, services/relay/src/core/commands.ts has ${code}`);
}

// 5. load-bearing rules (they used to be pinned by the relay's skill tests)
const FACTS = {
  'references/api.md': ['agent_token', 'pair_id', 'wait_s', '120 s', 'Authorization: Bearer', 'audio_busy', 'turn_claimed', 'firmware_too_old', 'listen_failed', 'A listen that broke is an error, never `no_speech`', '1–3 options are arcs of the rim', '4–5 are rows', '`timeout`', '`cancelled`', '`offline`', 'use **talk** when you', '{"label": "yes", "color": "green"}', 'green, red, amber, blue, violet, pink, cyan, white', 'green yes, red no', '"ack"?: true\\|false\\|"silent"'],
  'references/events.md': ['a shake means "I want to talk"', "**don't react to it**, the `utterance` follows", 'nothing at all when nobody spoke', 'The first agent to answer a turn claims it', '`409 turn_claimed`', '`timings.turn` `{id, reply, first_audio}`', '{{event.data.<field>}}', '{{event.data.ms.speech}}', '"events":["utterance"]', 'Molty-Signature: t=<unix ms>,v2=<hex hmac_sha256(secret, t \\n METHOD \\n path?query \\n body)>', 'never speak while the human talks', 'Nothing can wake an agent', 'Not an answer to a question', 'molty events', '--exec', '`409 human_speaking`', 'only when you ask', 'They are context, not a question'],
  'references/talking-fast.md': ['Act on the event payload directly', 'no lock files', 'fastest model for conversation', 'say one short line first', 'Short first sentence', 'Keep a warm session', 'Check `relay.caps`, not versions', 'Draft only what fits any ending', 'On `draft.used`, continue — don\'t repeat', 'On `draft.dropped`, answer the `utterance` as usual', 'Molty acknowledges the turn itself', 'go straight to your answer', 'Never leave the human in silence', 'After a wake, meet `no_speech` with one short line or nothing — never a burst', '{"say":"I\'m here.","listen":false}', "Don't call `mood` around talking"],
  'references/etiquette.md': ['acknowledge / dismiss (never yes / no)', 'Ask sparingly', 'behaviour ledger', 'Inline cues are the cheap way', 'One cue per sentence at most', "Don't fidget", 'molty_notes', 'no sound from you'],
  'references/updates.md': ['When your human asks to check Molty for updates (any wording', '**ask before updating**', 'firmware_too_old', '`firmware_update`', '`can_self_update`', 'read `relay.caps`'.replace('read ', ''), 'claude plugin update molty@molty', 'codex plugin add molty@molty', 'deprecated'],
  'references/voice.md': ['`relay.voice`', '[stt unavailable]', 'voice_box_offline'],
  'references/self-hosting.md': ['d1_databases', 'pnpm run deploy', 'relay_url', 'Tokens belong to the relay'],
  'SKILL.md': ['Never print', 'in_reply_to', '`relay.caps`', 'acknowledge / dismiss, never an answer', 'Never speak while they talk', '`human_speaking`'],
};
for (const [file, facts] of Object.entries(FACTS)) {
  const text = allText[join(SKILL, file)] ?? '';
  for (const f of facts) if (!text.includes(f)) bad(`${file} no longer states: ${f}`);
}
if (/accept\/reject = yes\/no|accept = yes/i.test(all)) bad('buttons are acknowledge / dismiss, never yes / no');
if (/skill_update|skill\.updated|\/skill\.md\b(?! is \*\*deprecated)/.test(all.replace(/`\$MOLTY_RELAY\/skill\.md` is \*\*deprecated\*\*/, '').replace(/old `\$MOLTY_RELAY\/skill\.md`/, ''))) bad('the skill still refers to the relay-served skill (skill_update / skill.updated / /skill.md)');

// 6. plugin manifests + plugin root constraints
const json = (p) => { try { return JSON.parse(read(p)); } catch (e) { bad(`${p}: ${e.message}`); return {}; } };
const claudeM = json('.claude-plugin/marketplace.json');
const claudeP = json('.claude-plugin/plugin.json');
const codexP = json('.codex-plugin/plugin.json');
const codexM = json('.agents/plugins/marketplace.json');
for (const [p, m] of [['.claude-plugin/plugin.json', claudeP], ['.codex-plugin/plugin.json', codexP]]) {
  if (m.name !== 'molty') bad(`${p}: name must be molty`);
  if (m.description !== claudeP.description) bad(`${p}: description differs from .claude-plugin/plugin.json`);
  if (m.repository !== 'https://github.com/apresmoi/molty.uno') bad(`${p}: repository must be the repo`);
  if ('version' in m) bad(`${p}: no version — installs follow the repo's commits (see docs/AGENT-LINK.md "Agent skill")`);
}
if (codexP.skills !== './skills/') bad('.codex-plugin/plugin.json: skills must be ./skills/');
for (const [p, m] of [['.claude-plugin/marketplace.json', claudeM], ['.agents/plugins/marketplace.json', codexM]]) {
  if (m.name !== 'molty' || m.plugins?.length !== 1 || m.plugins[0].name !== 'molty') bad(`${p}: one plugin molty in marketplace molty`);
  const src = m.plugins?.[0]?.source;
  if ((typeof src === 'string' ? src : src?.path) !== './') bad(`${p}: the plugin root is the repo root (source ./): Codex only finds skills under <root>/skills/<name>/`);
}
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
for (const f of tracked) {
  const p = join(ROOT, f);
  if (!existsSync(p) && !lstatSync(p, { throwIfNoEntry: false })) continue;
  const st = lstatSync(p);
  if (st.isSymbolicLink()) bad(`${f}: symlink in the plugin root (the plugin loaders refuse them)`);
  else if (!/\.(png|jpe?g|gif|webp|woff2?|bin|wasm|ico|glb|blend|flac|wav|ogg|mp3)$/i.test(f) && st.size >= MAX_PLUGIN_FILE) bad(`${f}: ${st.size} bytes; plugin loaders read scripts/documents only below 256 KiB`);
}

// 7. one home for the skill
const homes = {
  'services/relay/src/surfaces/skill.ts': RAW,
  'services/relay/src/surfaces/mcp.ts': HOME,
  'device/console/src/agents/agents.ts': HOME,
};
for (const [p, url] of Object.entries(homes)) if (!read(p).includes(`"${url}"`) && !read(p).includes(`'${url}'`)) bad(`${p} must name the skill at ${url}`);

if (problems.length) {
  for (const p of problems) console.log(`::error::skill: ${p}`);
  console.log(`check-skill: FAILED (${problems.length})`);
  process.exit(1);
}
console.log(`check-skill: ok (${SKILLS.join(', ')}: ${Object.keys(allText).filter((p) => p.endsWith('.md')).length} documents, ${tools.length} MCP tools, api_version ${relayApi})`);
