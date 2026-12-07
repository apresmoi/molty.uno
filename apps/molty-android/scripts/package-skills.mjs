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

const lines = [
  ["atlas", "orion", "show", "orion"],
  ["atlas", "rigel", "show", "rigel"],
  ["atlas", "where", "show", "orion", "--where"],
  ["atlas", "tonight", "tonight"],
  ["rhythm", "samba", "play", "samba"],
  ["rhythm", "bossa-nova", "play", "bossa-nova"],
  ["rhythm", "slower", "set", "--bpm", "80"],
  ["rhythm", "stop", "stop"],
  ["waves", "major", "play", "C", "major"],
  ["waves", "minor", "set", "--chord", "minor"],
  ["waves", "stop", "stop"],
];
const safe = (value) => typeof value === "string" ? value.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]/gu, "") :
  Array.isArray(value) ? value.map(safe) : value && typeof value === "object" ?
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, safe(item)])) : value;
const bundles = {};
const placeDir = mkdtempSync(resolve(tmpdir(), "molty-skills-"));
try {
  const atlasScript = resolve(root, "skills/molty-atlas/scripts/atlas.mjs");
  execFileSync(process.execPath, [atlasScript, "place", "--name", "Berlin", "--lat", "52.52", "--lon", "13.40", "--tz", "Europe/Berlin"], {
    cwd: root, env: { ...process.env, MOLTY_CONFIG_DIR: placeDir }, stdio: "ignore",
  });
  for (const [skill, id, ...args] of lines) {
    const script = resolve(root, `skills/molty-${skill}/scripts/${skill}.mjs`);
    const result = execFileSync(process.execPath, [script, ...args, "--dry-run"], {
      cwd: root, env: { ...process.env, MOLTY_CONFIG_DIR: placeDir }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).split("\n");
    const cmds = result.filter((line) => line.startsWith("{")).map(JSON.parse)
      .filter(({ name }) => /^(scene\.|atlas\.|rhythm\.|wave\.)/.test(name)).map(safe);
    const say = result.find((line) => line.startsWith("SAY: "))?.slice(5).trim();
    const facts = result.find((line) => line.startsWith("FACTS: "))?.slice(7);
    bundles[`${skill} ${id}`] = { cmds, say: say || (id === "minor" ? "C minor." : id === "stop" ? "Stopped." : ""),
      facts: facts ? JSON.parse(facts) : null };
  }
} finally {
  rmSync(placeDir, { recursive: true, force: true });
}
writeFileSync(resolve(out, "commands.json"), JSON.stringify(bundles));

const astro = resolve(root, "skills/molty-astro/scripts");
const astronomy = readFileSync(resolve(astro, "vendor/astronomy.min.js"), "utf8");
const sky = readFileSync(resolve(astro, "sky.mjs"), "utf8").replace(/^import .*\n/m, "")
  .replace(/^const A = createRequire.*$/m, "const A = exports;").replace(/^export /gm, "");
const wrapper = `
function asciiSafe(value) {
  if (typeof value === "string") return value.normalize("NFKD").replace(/[\\u0300-\\u036f]/g, "").replace(/[^\\x20-\\x7e]/g, "");
  if (Array.isArray(value)) return value.map(asciiSafe);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value)) out[k] = asciiSafe(value[k]);
    return out;
  }
  return value;
}
function moltyAstro(command) {
  const date = new Date();
  const result = command === "tonight" ? tonight(date) :
    command === "chart" ? chart(date) : EVENTS["solar-eclipse"](date);
  return JSON.stringify({
    say: result.say,
    facts: result.facts,
    cmds: asciiSafe(result.scenes.map(([layout, params, ttl], i) => ({
      name: i === 0 ? "scene.play" : "scene.queue",
      args: {pkg: "astrology", layout, params, ttl_s: ttl || (layout === "chart" ? 60 : 8)}
    })))
  });
}
`;
const program = `const exports = {};\n${astronomy}\n${sky}\n${wrapper}`;
for (const command of ["tonight", "chart", "eclipse"]) {
  const plan = JSON.parse(runInNewContext(`${program}\nmoltyAstro(${JSON.stringify(command)})`));
  if (!plan.cmds.length || !plan.facts || !plan.say) throw new Error(`Invalid astronomy plan: ${command}`);
}
writeFileSync(resolve(out, "astro.html"), `<!doctype html><meta charset="utf-8"><script>${program}</script>`);
