import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dirnameHere = dirname(fileURLToPath(import.meta.url));
const root = resolve(dirnameHere, "../../..");
const out = resolve(dirnameHere, "../android/app/src/main/assets/voice-skills");
mkdirSync(out, { recursive: true });

const lines = [
  ["atlas", "orion", "show", "orion"],
  ["atlas", "rigel", "show", "rigel"],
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
for (const [skill, id, ...args] of lines) {
  const script = resolve(root, `skills/molty-${skill}/scripts/${skill}.mjs`);
  const result = execFileSync(process.execPath, [script, ...args, "--dry-run"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).split("\n");
  const cmds = result.filter((line) => line.startsWith("{")).map(JSON.parse)
    .filter(({ name }) => /^(scene\.|atlas\.|rhythm\.|wave\.)/.test(name)).map(safe);
  const say = result.find((line) => line.startsWith("SAY: "))?.slice(5).trim();
  const facts = result.find((line) => line.startsWith("FACTS: "))?.slice(7);
  bundles[`${skill} ${id}`] = { cmds, say: say || (id === "minor" ? "C minor." : id === "stop" ? "Stopped." : ""),
    facts: facts ? JSON.parse(facts) : null };
}
writeFileSync(resolve(out, "commands.json"), JSON.stringify(bundles));

const astro = resolve(root, "skills/molty-astro/scripts");
const astronomy = readFileSync(resolve(astro, "vendor/astronomy.min.js"), "utf8");
const sky = readFileSync(resolve(astro, "sky.mjs"), "utf8").replace(/^import .*\n/m, "")
  .replace(/^const A = createRequire.*$/m, "const A = Astronomy;").replace(/^export /gm, "");
const wrapper = `
function moltyAstro(command) {
  const date = new Date();
  const result = command === "tonight" ? tonight(date) :
    command === "chart" ? chart(date) : EVENTS["solar-eclipse"](date);
  return JSON.stringify({
    say: result.say,
    facts: result.facts,
    cmds: result.scenes.map(([layout, params, ttl], i) => ({
      name: i === 0 ? "scene.play" : "scene.queue",
      args: {pkg: "astrology", layout, params, ttl_s: ttl || (layout === "chart" ? 60 : 8)}
    }))
  });
}
`;
writeFileSync(resolve(out, "astro.html"), `<!doctype html><meta charset="utf-8"><script>${astronomy}\n${sky}\n${wrapper}</script>`);
