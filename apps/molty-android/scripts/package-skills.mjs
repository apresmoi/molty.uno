import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const dirnameHere = dirname(fileURLToPath(import.meta.url));
const root = resolve(dirnameHere, "../../..");
const out = resolve(dirnameHere, "../android/app/src/main/assets/voice-skills");
mkdirSync(out, { recursive: true });

// Rhythm and waves: the agent skills' own commands, with what Molty says in English and Spanish. `idle` is said when a
// change or a stop finds nothing playing.
const lines = [
  ["rhythm", "samba", ["play", "samba"], ["Here's a samba at 100 beats a minute.", "Acá va una samba, a 100 pulsos por minuto."]],
  ["rhythm", "bossa-nova", ["play", "bossa-nova"], ["Here's a bossa nova at 100 beats a minute.", "Acá va una bossa nova, a 100 pulsos por minuto."]],
  ["rhythm", "slower", ["set", "--bpm", "80"], ["Slower now, %d beats a minute.", "Más lento, a %d pulsos por minuto."],
    ["Nothing is playing right now. Want me to start a samba?", "No está sonando nada. ¿Querés que toque una samba?"]],
  ["rhythm", "stop", ["stop"], ["Stopped.", "Listo, paré."], ["It already stopped.", "Ya terminó."]],
  ["waves", "major", ["play", "C", "major"], ["Here's a C major chord.", "Acá va un acorde de do mayor."]],
  ["waves", "minor", ["set", "--chord", "minor"], ["Now C minor.", "Ahora do menor."],
    ["No chord is playing right now. Want me to play C major?", "No hay ningún acorde sonando. ¿Querés que toque do mayor?"]],
  ["waves", "stop", ["stop"], ["Stopped.", "Listo, paré."], ["It already stopped.", "Ya terminó."]],
];
// every chord by name, major and minor on the twelve roots: "waves E minor" (SkillWords.chord finds them in what was said)
const ROOTS = [["C", "C", "do"], ["C#", "C sharp", "do sostenido"], ["D", "D", "re"], ["Eb", "E flat", "mi bemol"], ["E", "E", "mi"],
  ["F", "F", "fa"], ["F#", "F sharp", "fa sostenido"], ["G", "G", "sol"], ["Ab", "A flat", "la bemol"], ["A", "A", "la"],
  ["Bb", "B flat", "si bemol"], ["B", "B", "si"]];
for (const [note, en, es] of ROOTS) {
  for (const [quality, esQuality] of [["major", "mayor"], ["minor", "menor"]]) {
    lines.push(["waves", `${note} ${quality}`, ["play", note, quality],
      [`Here's ${/^[AEF]/.test(en) ? "an" : "a"} ${en} ${quality} chord.`, `Acá va un acorde de ${es} ${esQuality}.`]]);
  }
}
const safe = (value) => typeof value === "string" ? value.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]/gu, "") :
  Array.isArray(value) ? value.map(safe) : value && typeof value === "object" ?
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, safe(item)])) : value;
const bundles = {};
const placeDir = mkdtempSync(resolve(tmpdir(), "molty-skills-"));
try {
  const run = (skill, args) => execFileSync(process.execPath, [resolve(root, `skills/molty-${skill}/scripts/${skill}.mjs`), ...args, "--dry-run"], {
    cwd: root, env: { ...process.env, MOLTY_CONFIG_DIR: placeDir }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).split("\n");
  for (const [skill, id, args, say, idle] of lines) {
    const result = run(skill, args);
    const cmds = result.filter((line) => line.startsWith("{")).map(JSON.parse)
      .filter(({ name }) => /^(scene\.|rhythm\.|wave\.)/.test(name)).map(safe);
    const facts = result.find((line) => line.startsWith("FACTS: "))?.slice(7);
    bundles[`${skill} ${id}`] = { cmds, say, ...(idle ? { idle } : {}), facts: facts ? JSON.parse(facts) : null };
  }
} finally {
  rmSync(placeDir, { recursive: true, force: true });
}
// a change brings its screen back (in place when it is up; older firmware ended it with the line); a stop clears it
for (const kind of ["rhythm", "waves"]) {
  const screen = bundles[`${kind} ${kind === "rhythm" ? "samba" : "major"}`].cmds.find(({ name }) => name === "scene.play");
  bundles[`${kind} ${kind === "rhythm" ? "slower" : "minor"}`].cmds.push(screen);
  bundles[`${kind} stop`].cmds.push({ name: "scene.clear", args: {} });
}
bundles["screen clear"] = { cmds: [{ name: "scene.clear", args: {} }], say: ["Done.", "Listo."], facts: null };
writeFileSync(resolve(out, "commands.json"), JSON.stringify(bundles));

// The sky: astronomy-engine and the molty-astro and molty-atlas skills' modules as they are, each in its own scope,
// then the phone's engine (voice-skills/engine.js). Runs in the app's WebView at the moment of the turn.
const read = (path) => readFileSync(resolve(root, path), "utf8");
function module(path, edits) {
  let src = read(path);
  for (const [from, to] of edits) {
    if (!from.test(src)) throw new Error(`${path}: ${from} not found`);
    src = src.replace(from, to);
  }
  const names = [...src.matchAll(/^export (?:async )?(?:function|const|let|class) (\w+)/gm)].map(([, name]) => name);
  return `(() => {\n${src.replace(/^import .*\n/gm, "").replace(/^export /gm, "")}\nreturn { ${names.join(", ")} };\n})()`;
}
const base64 = "const base64 = (bytes) => { const c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'; let s = '';"
  + " for (let i = 0; i < bytes.length; i += 3) { const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);"
  + " s += c[n >> 18] + c[(n >> 12) & 63] + (i + 1 < bytes.length ? c[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? c[n & 63] : '='); } return s; };\n";
const program = [
  `const exports = {};\n${read("skills/molty-astro/scripts/vendor/astronomy.min.js")}\nconst Astronomy = exports;`,
  `const AstroSky = ${module("skills/molty-astro/scripts/sky.mjs", [[/^const A = createRequire.*$/m, "const A = Astronomy;"]])};`,
  `const AtlasSky = ${module("skills/molty-atlas/scripts/sky.mjs", [[/^export const A = createRequire.*$/m, "export const A = Astronomy;"]])};`,
  `const CATALOG = ${JSON.stringify(JSON.parse(read("skills/molty-atlas/data/catalog.json")))};`,
  `const AtlasWire = ${module("skills/molty-atlas/scripts/wire.mjs", [
    [/^export const CAT = .*$/m, "const sky = AtlasSky;\n" + base64 + "export const CAT = CATALOG;"],
    [/const bytes = Buffer\.from\(/, "const bytes = ("], [/bytes\.toString\('base64'\)/, "base64(bytes)"],
  ])};`,
  read("apps/molty-android/scripts/voice-skills/engine.js"),
].join("\n");
// every sky turn shows a scene and says a spoken line about it (never screen copy); a body asked about on the chart is
// named with its degree and sign, up close, then the chart
const now = Date.now(), check = (ok, what) => { if (!ok) throw new Error(`Invalid sky plan: ${what}`); };
const ASKED = [/^Mars is at \d+ degrees? \w+\.$/, /^Marte está a \d+ grados? de \S+\.$/];
for (const [request, words] of [["astro tonight", ""], ["astro chart", ""], ["astro chart 1985-03-03T09:30-03:00", ""], ["astro chart", "what sign is mars in"], ["astro eclipse", ""],
  ["atlas orion", ""], ["atlas rigel", ""], ["atlas where", ""], ["atlas tonight", ""]]) {
  for (const lang of [0, 1]) {
    const plan = JSON.parse(runInNewContext(`${program}\nmoltyPlan(${JSON.stringify(request)}, ${JSON.stringify(words)}, ${lang}, null, ${now})`));
    check(plan.cmds[0]?.name === "scene.play" && plan.facts && plan.say && !/tap|toc/i.test(plan.say), `${request} ${lang}`);
    if (words) check(ASKED[lang].test(plan.say) && plan.cmds.map((c) => c.args.layout).join() === "sign-closeup,chart", `${request} ${words} ${lang}: ${plan.say}`);
  }
}
if (JSON.parse(runInNewContext(`${program}\nmoltyAtlasLoads(${now})`)).length !== 10) throw new Error("Invalid atlas loads");
// The shown kind loads first and resets Molty's store, so the screen need not wait for the other nine.
for (const request of ["atlas orion", "atlas rigel"]) {
  const plan = JSON.parse(runInNewContext(`${program}\nmoltyPlan(${JSON.stringify(request)}, "", 0, null, ${now})`));
  const kind = plan.cmds.find((c) => c.name === "atlas.show").args.kind;
  const loads = JSON.parse(runInNewContext(`${program}\nmoltyAtlasLoads(${now}, ${JSON.stringify(kind)})`));
  check(loads.length === 10 && loads[0].args.kind === kind && loads[0].args.kinds && !loads[1].args.kinds, `${request} loads ${kind} first`);
}
writeFileSync(resolve(out, "sky.html"), `<!doctype html><meta charset="utf-8"><script>${program}</script>`);
rmSync(resolve(out, "astro.html"), { force: true });
