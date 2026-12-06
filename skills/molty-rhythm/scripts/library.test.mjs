// SPDX-License-Identifier: MIT
// Rhythm library budget checks: keeps the wired library well below the board's 4,096 JSON-value cap.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIMITS, checkLibrary, countJsonValues, load, wireLibrary } from './library.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RHYTHM_SCRIPT = join(HERE, 'rhythm.mjs');

function makeRhythm(id, hitCount) {
  const hits = Array.from({ length: hitCount }, (_, i) => i + 1);
  return {
    id,
    name: `Test ${id}`,
    label: id.toUpperCase().slice(0, 12),
    status: 'unverified',
    region: 'basics',
    country: 'Test',
    steps: 32,
    tempo: { bpm: 120, per: 4 },
    beats: [1, 9, 17, 25],
    layers: {
      low: { name: 'Low', sound: 'low', hits },
      head: { name: 'Head', sound: 'head', hits },
      rim: { name: 'Rim', sound: 'rim', hits },
      bell: { name: 'Bell', sound: 'bell', hits },
    },
    source: 'synthetic test fixture for budget checks',
  };
}

function writeTempLib(rhythms) {
  const dir = mkdtempSync(join(tmpdir(), 'molty-rhythm-lib-'));
  for (const r of rhythms) {
    writeFileSync(join(dir, `${r.id}.json`), JSON.stringify(r), 'utf8');
  }
  return dir;
}

test('shipped rhythm library fits well within the 3,600 JSON-value budget', () => {
  const lib = load();
  assert.deepEqual(checkLibrary(lib), []);
  const wired = wireLibrary(lib);
  const values = countJsonValues(wired);
  assert.ok(values > 0 && values <= LIMITS.jsonValues, `expected 1..${LIMITS.jsonValues}, got ${values}`);

  const out = execFileSync(process.execPath, [RHYTHM_SCRIPT, 'check'], { encoding: 'utf8' });
  assert.match(out, new RegExp(`${values}/${LIMITS.jsonValues} JSON values`));
});

test('accepts a library at the exact 3,600 JSON-value limit and refuses 3,601', () => {
  // Build a library landing at exact 3,600 values by sizing the last rhythm's single-layer hits.
  const base = [];
  for (let i = 0; i < 20; i++) base.push(makeRhythm(`r-${i}`, 32));
  const baseCount = countJsonValues(wireLibrary(base));
  assert.ok(baseCount < LIMITS.jsonValues, `baseCount ${baseCount} should be < ${LIMITS.jsonValues}`);

  // A 1-layer rhythm with h hits adds a fixed base + h values.
  const makeTail = (h) => ({
    id: 'r-tail',
    name: 'Tail',
    label: 'TAIL',
    status: 'unverified',
    region: 'basics',
    country: 'Test',
    steps: 32,
    tempo: { bpm: 120, per: 4 },
    beats: [1],
    layers: { low: { name: 'Low', sound: 'low', hits: Array.from({ length: h }, (_, i) => i + 1) } },
    source: 'synthetic test fixture for exact boundary',
  });
  // Measure delta for 1 hit vs baseCount, then add as many full rhythms as needed to get within 32.
  const oneHitDelta = countJsonValues(wireLibrary([...base, makeTail(1)])) - baseCount;
  const maxOneTail = oneHitDelta + 31;
  while (LIMITS.jsonValues - countJsonValues(wireLibrary(base)) > maxOneTail) {
    base.push(makeRhythm(`r-${base.length}`, 20));
  }
  const rem = LIMITS.jsonValues - countJsonValues(wireLibrary(base));
  const exactHits = rem - (oneHitDelta - 1);
  assert.ok(exactHits >= 1 && exactHits <= 31, `exactHits=${exactHits} out of 1..31`);

  const atLimit = [...base, makeTail(exactHits)];
  const overLimit = [...base, makeTail(exactHits + 1)];

  assert.equal(countJsonValues(wireLibrary(atLimit)), LIMITS.jsonValues);
  assert.deepEqual(checkLibrary(atLimit), []);

  const okDir = writeTempLib(atLimit);
  try {
    const loaded = load(okDir);
    assert.equal(loaded.length, atLimit.length);
    const res = spawnSync(process.execPath, [RHYTHM_SCRIPT, 'check'], {
      env: { ...process.env, MOLTY_RHYTHM_DIR: okDir },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`${LIMITS.jsonValues}/${LIMITS.jsonValues} JSON values`));
  } finally {
    rmSync(okDir, { recursive: true, force: true });
  }

  // One value over (3,601): refused everywhere with a clear message.
  const badProblems = checkLibrary(overLimit);
  assert.equal(badProblems.length, 1);
  assert.match(badProblems[0], /3601 JSON values.*limit 3600/);
  assert.throws(() => wireLibrary(overLimit), /3601 JSON values.*limit 3600/);

  const badDir = writeTempLib(overLimit);
  try {
    assert.throws(() => load(badDir), /3601 JSON values.*limit 3600/);
    const res = spawnSync(process.execPath, [RHYTHM_SCRIPT, 'check'], {
      env: { ...process.env, MOLTY_RHYTHM_DIR: badDir },
      encoding: 'utf8',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /molty-rhythm:.*3601 JSON values.*limit 3600/);
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});

test('refuses a <= 96-rhythm, <= 32 KiB library that exceeds 3,600 JSON values (review scenario)', () => {
  const shipped = load();
  const busiest = shipped.find((r) => r.id === 'kuku');
  assert.ok(busiest, 'expected kuku rhythm in shipped library');

  const bloated = [...shipped];
  for (let i = 0; i < 29; i++) {
    bloated.push({ ...busiest, id: `kuku-copy-${i}` });
  }
  assert.equal(bloated.length, 96);
  const bad = checkLibrary(bloated);
  assert.ok(bad.some((m) => /JSON values.*limit 3600/.test(m)), `expected JSON values error, got: ${bad}`);
  assert.throws(() => wireLibrary(bloated), /JSON values.*limit 3600/);
});
