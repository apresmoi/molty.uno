#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// duckling.json is built from the duckling's Molty folder (moltys/duckling: molty.json and duckling.glb; docs/MOLTY-FOLDER.md).
// This runs that build, so `make packages` and tools/scripts/check-packages.mjs rebuild it like every
// other package. It needs no Blender: duckling.glb is written from duckling.blend by tools/blender/molty_export.py
// when the duckling changes, and committed.
import { fileURLToPath } from 'node:url';
import { build } from '../tools/creature/build.mjs';

const r = build(fileURLToPath(new URL('../../moltys/duckling', import.meta.url)));
for (const e of r.errors) console.error(`${e.at}  ${e.message}`);
if (r.errors.length) process.exit(1);
console.log(r.report.join('\n'));
