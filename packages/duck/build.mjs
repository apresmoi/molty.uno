#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// duck.json is built from the duck's Molty folder (moltys/duck: molty.json and duck.glb; docs/MOLTY-FOLDER.md).
// This runs that build, so `make packages` and tools/scripts/check-packages.mjs rebuild it like every
// other package. It needs no Blender: duck.glb is written from duck.blend by tools/blender/molty_export.py
// when the duck changes, and committed.
import { fileURLToPath } from 'node:url';
import { build } from '../tools/creature/build.mjs';

const r = build(fileURLToPath(new URL('../../moltys/duck', import.meta.url)));
for (const e of r.errors) console.error(`${e.at}  ${e.message}`);
if (r.errors.length) process.exit(1);
console.log(r.report.join('\n'));
