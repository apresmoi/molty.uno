#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// shots.mjs: build a skill's display and draw every screen as Molty would, to look at before anyone sees it.
//   shots.mjs <skill folder> [--no-build] [--out dir] [--t 0.4,3] [--screen <name> --params '<json>' --case <name>]
// Builds with molty-display (it stops on the first mistake, with the file, the line and the fix), then draws each
// screen with its full example (display.yaml) through the reference player at a few moments: early, the middle, near
// the end (a held screen: early and at 3 s; --t picks your own). Writes <out>/<screen>-<t>s.png (default
// <folder>/build/shots; a plain run clears the pictures there first, never subfolders). --screen with --params draws
// that screen with other inputs (lists at their max, the longest labels) into the subfolder <screen>-<case> (--case, default "custom").
// --no-build draws what is already built (a shipped skill, to look at without touching the repo).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { exampleParams, packagePath } from '../../../packages/tools/display/build.mjs';
import { loadSkill } from '../../../packages/tools/display/load.mjs';

const ROOT = resolve(new URL('../../../', import.meta.url).pathname);
const TOOLS = join(ROOT, 'packages/tools');
const argv = process.argv.slice(2);
const VALUED = ['--out', '--t', '--screen', '--params', '--case'];
const opt = (k) => { const i = argv.indexOf(k); return i < 0 ? undefined : argv[i + 1]; };
const target = argv.find((a, i) => !a.startsWith('--') && !VALUED.includes(argv[i - 1]));
if (!target) { console.error('usage: shots.mjs <skill folder> [--no-build] [--out dir] [--t 0.4,3] [--screen name --params json --case name]'); process.exit(2); }
const folder = resolve(target);

const run = (args) => execFileSync('node', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
if (!argv.includes('--no-build'))
  try {
    process.stdout.write(run([join(TOOLS, 'molty-display.mjs'), 'build', folder]));
  } catch (e) {
    process.stdout.write(e.stdout ?? '');
    process.stderr.write(e.stderr ?? '');
    console.error('shots: the build failed; fix what it says and run again');
    process.exit(1);
  }

const skill = loadSkill(folder);
const id = skill.doc?.package?.id;
if (!id) { console.error(`shots: no package id in ${folder}/display.yaml`); process.exit(1); }
const pkg = packagePath(folder, id);
const only = opt('--screen');
if (only && !skill.screens[only]) { console.error(`shots: no screen ${only} (screens: ${Object.keys(skill.screens).join(', ')})`); process.exit(1); }

let out = resolve(opt('--out') ?? join(folder, 'build/shots'));
if (only) out = join(out, `${only}-${opt('--case') ?? 'custom'}`);
mkdirSync(out, { recursive: true });
if (!only && !opt('--out')) for (const f of readdirSync(out, { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith('.png'))) rmSync(join(out, f.name));

let failed = 0;
for (const [name, { def }] of Object.entries(skill.screens)) {
  if (only && name !== only) continue;
  const params = only && opt('--params') ? JSON.parse(opt('--params')) : exampleParams(def);
  if (!params) { console.log(`FAIL   ${name}: an input has no example`); failed++; continue; }
  const seconds = typeof def.duration === 'number' ? def.duration : null;
  const times = opt('--t') ? opt('--t').split(',').map(Number) : seconds ? [0.4, seconds / 2, Math.max(0.5, seconds - 0.3)] : [0.4, 3];
  for (const t of [...new Set(times.map((x) => +x.toFixed(1)))]) {
    const file = join(out, `${name}-${t}s.png`);
    try {
      run([join(TOOLS, 'play.mjs'), pkg, name, '--params', JSON.stringify(params), '--t', String(t), '--hd', '-o', file]);
      console.log(`shot   ${file}`);
    } catch (e) {
      console.log(`FAIL   ${name} at ${t} s: ${(e.stderr || e.message).trim().split('\n')[0]}`);
      failed++;
    }
  }
}
if (failed) { console.error(`shots: ${failed} picture(s) failed`); process.exit(1); }
