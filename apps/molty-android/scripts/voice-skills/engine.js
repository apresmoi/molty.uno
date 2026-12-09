// The phone's sky skills at the moment of the turn: what Molty shows and what it says about it, in English (0) or
// Rioplatense Spanish (1). package-skills.mjs bundles this after astronomy-engine and the molty-astro and molty-atlas
// skills' own modules (AstroSky, AtlasSky, AtlasWire), so the scenes are the agent skills' scenes.
// moltyPlan(request, transcript, lang, subject, nowMs) -> JSON {say, cmds, facts, subject, loads}; "astro chart <ISO>" is
// the chart for that moment (a birth: 1985-03-03T09:30-03:00)
// moltyAtlasLoads(nowMs, first) -> JSON [atlas.load cmds]: the ten kinds of tonight's atlas, the kind `first` first (its
// load resets Molty's store), so the screen can show once it is in and the other nine follow.

const SIGNS_ES = ["Aries", "Tauro", "Géminis", "Cáncer", "Leo", "Virgo", "Libra", "Escorpio", "Sagitario", "Capricornio", "Acuario", "Piscis"];
const BODY = {
  Sun: ["the Sun", "el Sol", ["sun"], ["sol"]], Moon: ["the Moon", "la Luna", ["moon"], ["luna"]],
  Mercury: ["Mercury", "Mercurio", ["mercury"], ["mercurio"]], Venus: ["Venus", "Venus", ["venus"], ["venus"]],
  Mars: ["Mars", "Marte", ["mars"], ["marte"]], Jupiter: ["Jupiter", "Júpiter", ["jupiter"], ["jupiter"]],
  Saturn: ["Saturn", "Saturno", ["saturn"], ["saturno"]], Uranus: ["Uranus", "Urano", ["uranus"], ["urano"]],
  Neptune: ["Neptune", "Neptuno", ["neptune"], ["neptuno"]], Pluto: ["Pluto", "Plutón", ["pluto"], ["pluton"]],
};
const NAMES_ES = { Orion: "Orión", Moon: "la Luna", "Ursa Major": "la Osa Mayor", "Ursa Minor": "la Osa Menor", Cassiopeia: "Casiopea",
  Gemini: "Géminis", Sagittarius: "Sagitario", Crux: "la Cruz del Sur", Cygnus: "el Cisne", Lyra: "la Lira", Ophiuchus: "Ofiuco",
  Scorpius: "Escorpio", Taurus: "Tauro", Leo: "Leo", Pleiades: "las Pléyades", Sirius: "Sirio", Polaris: "la Estrella Polar",
  Mercury: "Mercurio", Mars: "Marte", Jupiter: "Júpiter", Saturn: "Saturno", Uranus: "Urano", Neptune: "Neptuno" };
const DIR_ES = { north: "norte", "north-east": "noreste", east: "este", "south-east": "sureste", south: "sur", "south-west": "suroeste", west: "oeste", "north-west": "noroeste" };
const MONTHS = [["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"]];
// a town per time zone: the phone knows its zone, never its position (at most a city, as molty-atlas keeps)
const ZONES = {
  "Europe/Berlin": [52.5, 13.4], "Europe/Vienna": [48.2, 16.4], "Europe/Zurich": [47.4, 8.5], "Europe/Amsterdam": [52.4, 4.9],
  "Europe/Brussels": [50.8, 4.4], "Europe/Paris": [48.9, 2.4], "Europe/Madrid": [40.4, -3.7], "Europe/Lisbon": [38.7, -9.1],
  "Europe/London": [51.5, -0.1], "Europe/Dublin": [53.3, -6.3], "Europe/Rome": [41.9, 12.5], "Europe/Prague": [50.1, 14.4],
  "Europe/Warsaw": [52.2, 21.0], "Europe/Copenhagen": [55.7, 12.6], "Europe/Stockholm": [59.3, 18.1], "Europe/Oslo": [59.9, 10.8],
  "America/Argentina/Buenos_Aires": [-34.6, -58.4], "America/Buenos_Aires": [-34.6, -58.4], "America/Montevideo": [-34.9, -56.2],
  "America/Santiago": [-33.4, -70.7], "America/Sao_Paulo": [-23.5, -46.6], "America/Lima": [-12.0, -77.0], "America/Bogota": [4.7, -74.1],
  "America/Mexico_City": [19.4, -99.1], "America/New_York": [40.7, -74.0], "America/Chicago": [41.9, -87.6], "America/Denver": [39.7, -105.0],
  "America/Los_Angeles": [34.1, -118.2], "Asia/Tokyo": [35.7, 139.7], "Australia/Sydney": [-33.9, 151.2],
};
const LANG_DATE = (d, lang) => lang ? `${d.getUTCDate()} de ${MONTHS[1][d.getUTCMonth()]} de ${d.getUTCFullYear()}`
  : `${MONTHS[0][d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const and = (xs, lang) => xs.length > 1 ? `${xs.slice(0, -1).join(", ")} ${lang ? "y" : "and"} ${xs.at(-1)}` : xs[0];
const plain = (s) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
const signName = (sign, lang) => lang ? SIGNS_ES[AstroSky.SIGNS.indexOf(sign)] : sign;
const degIn = (lon) => Math.floor((((lon % 360) + 360) % 360) % 30);
function asciiSafe(value) {
  if (typeof value === "string") return value.normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^\x20-\x7e]/g, "");
  if (Array.isArray(value)) return value.map(asciiSafe);
  if (value && typeof value === "object") { const out = {}; for (const k of Object.keys(value)) out[k] = asciiSafe(value[k]); return out; }
  return value;
}
// a scene's time on screen: its layout's own length, or the ttl given (the agent skill's: length plus 5 s, a held one 60 s)
const DUR = { globe: 2.5, saturn: 2.5, sign: 4, chart: 0, "sign-closeup": 0, "solar-eclipse": 6, "lunar-eclipse": 6 };
const scenes = (list) => list.map(([layout, params, ttl], i) => ({
  name: i ? "scene.queue" : "scene.play",
  args: { pkg: "astrology", layout, params, ttl_s: Math.ceil(ttl || (DUR[layout] ? DUR[layout] + 5 : 60)) },
}));

/** The body the person asked about, if any. */
function askedBody(transcript) {
  const words = plain(transcript || "").split(/[^a-z]+/);
  return Object.keys(BODY).find((b) => BODY[b][2].concat(BODY[b][3]).some((w) => words.includes(w))) || null;
}

function moonWords(m, lang) {
  const f = m.fraction, w = m.waxing, sign = signName(m.sign, lang);
  if (f < 0.03) return lang ? "Hay luna nueva, así que la noche está oscura." : "The Moon is new, so it's a dark night.";
  if (f > 0.97) return lang ? `Hay luna llena, en ${sign}.` : `The Moon is full, in ${sign}.`;
  if (f < 0.4) return lang ? `La Luna está ${w ? "creciente" : "menguante"}, en ${sign}.` : `The Moon is a ${w ? "waxing" : "waning"} crescent in ${sign}.`;
  if (f < 0.6) return lang ? `La Luna está en cuarto ${w ? "creciente" : "menguante"}, en ${sign}.` : `The Moon is half lit, ${w ? "waxing" : "waning"}, in ${sign}.`;
  return lang ? `La Luna está ${w ? "casi llena" : "menguando después de la llena"}, en ${sign}.` : `The Moon is ${w ? "almost full" : "just past full"}, in ${sign}.`;
}

/** Tonight: the Moon and its sign, then the bright planets far enough from the Sun to see, brightest first. */
function astroTonight(date, lang) {
  const plan = AstroSky.tonight(date), sky = AstroSky.sky(date), A = Astronomy;
  const PLANETS = ["Mercury", "Venus", "Mars", "Jupiter", "Saturn"];
  // up in the evening: east of the Sun, or far enough from it to be up most of the night
  const east = (p) => ((AstroSky.eclipticLon(p, date) - sky.sunLon) % 360 + 360) % 360 < 180;
  const seen = PLANETS.map((p, i) => ({ p, scene: plan.scenes[1 + i], elong: A.AngleFromSun(A.Body[p], date), mag: A.Illumination(A.Body[p], date).mag }))
    .filter((x) => x.elong >= (x.p === "Mercury" ? 18 : 25) && (east(x.p) || x.elong >= 100)).sort((a, b) => a.mag - b.mag).slice(0, 2);
  const names = seen.map((x) => BODY[x.p][lang]);
  const planets = !names.length ? (lang ? "No hay planetas brillantes a la vista." : "No bright planets are out tonight.")
    : lang ? `${and(names, 1)} se ${names.length > 1 ? "ven" : "ve"} fácil.` : `${and(names, 0)} ${names.length > 1 ? "are" : "is"} easy to spot.`;
  const say = `${lang ? "Este es el cielo de esta noche." : "Here's tonight's sky."} ${moonWords(sky.moon, lang)} ${planets}`;
  const list = [plan.scenes[0], ...(sky.moon.fraction < 0.03 ? [] : [plan.scenes[plan.scenes.length - 1]]), ...seen.map((x) => x.scene)];
  return { say, cmds: scenes(list), facts: { ...plan.facts, visible: seen.map((x) => x.p) } };
}

/** A chart for a given moment (a birth): its date, its local time as given, and where the Sun and the Moon were. */
function astroBorn(when, lang) {
  const date = new Date(when), plan = AstroSky.chart(date), sky = AstroSky.sky(date);
  const [, y, mo, d, hm] = when.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?/);
  const day = LANG_DATE(new Date(Date.UTC(+y, +mo - 1, +d)), lang) + (hm ? (lang ? `, a las ${hm.replace(/^0/, "")}` : ` at ${hm.replace(/^0/, "")}`) : "");
  const sign = (name) => signName(AstroSky.signOf(sky.bodies.find((b) => b.name === name).lon), lang);
  const say = lang ? `Esta es la carta del ${day}: el Sol en ${sign("Sun")} y la Luna en ${sign("Moon")}.`
    : `Here's the chart for ${day}: the Sun in ${sign("Sun")} and the Moon in ${sign("Moon")}.`;
  const facts = { ...plan.facts, when };
  delete facts.tap;
  return { say, cmds: scenes(plan.scenes), facts };
}

/** The chart; asked about one body, that body's sign up close with it lit, then the chart. */
function astroChart(date, lang, transcript) {
  const plan = AstroSky.chart(date), sky = AstroSky.sky(date), body = askedBody(transcript);
  const facts = { ...plan.facts }; delete facts.tap;
  if (body) {
    const lon = sky.bodies.find((b) => b.name === body).lon, sign = AstroSky.signOf(lon), d = degIn(lon);
    const up = AstroSky.closeup(date, sign.toLowerCase()), [[layout, params]] = up.scenes, id = body.toLowerCase();
    const shown = `${body.toUpperCase()} ${d} DEG ${sign.toUpperCase()}`;
    const hold = 12;
    params.say = shown;
    params.bodies = params.bodies.map((b) => b.id === id ? { ...b, on: 0, off: hold } : { ...b, on: 0, off: 0 });
    const deg = `${d} ${lang ? (d === 1 ? "grado" : "grados") : d === 1 ? "degree" : "degrees"}`;
    const say = lang ? `${cap(BODY[body][1])} está a ${deg} de ${signName(sign, 1)}.` : `${cap(BODY[body][0])} is at ${deg} ${sign}.`;
    return { say, cmds: scenes([[layout, params, hold], plan.scenes[0]]), facts: { ...facts, asked: body, sign, degree: d } };
  }
  const groups = AstroSky.SIGNS.map((s) => sky.bodies.filter((b) => AstroSky.signOf(b.lon) === s).map((b) => b.name));
  const most = groups.reduce((a, b) => (b.length > a.length ? b : a), []), sign = AstroSky.SIGNS[groups.indexOf(most)];
  const who = and(most.map((b) => BODY[b][lang]), lang);
  const lead = lang ? "Este es el cielo ahora, en el zodíaco" : "Here's the sky on the zodiac right now";
  const say = most.length < 2 ? `${lead}.` : lang ? `${lead}: ${who} están en ${signName(sign, 1)}.`
    : `${lead}: ${who} are all in ${sign}.`;
  return { say, cmds: scenes(plan.scenes), facts };
}

const SOLAR_ES = { total: "total", annular: "anular", partial: "parcial", hybrid: "híbrido" };
/** The next eclipse, solar or total lunar, whichever comes first: its diagram twice, so it stays up long enough. */
function astroEclipse(date, lang) {
  const both = ["solar-eclipse", "lunar-eclipse"].map((k) => ({ k, ...AstroSky.EVENTS[k](date) }));
  const e = both.sort((a, b) => new Date(a.facts.when) - new Date(b.facts.when))[0], when = new Date(e.facts.when);
  const solar = e.k === "solar-eclipse", kind = solar ? e.facts.type : "total";
  const say = lang ? `El próximo eclipse es ${solar ? `un eclipse solar ${SOLAR_ES[kind] || kind}` : "un eclipse total de luna"}, el ${LANG_DATE(when, 1)}.`
    : `The next eclipse is ${solar ? `${kind === "annular" ? "an" : "a"} ${kind} solar eclipse` : "a total lunar eclipse"}, on ${LANG_DATE(when, 0)}.`;
  return { say, cmds: scenes([e.scenes[0], e.scenes[0]]), facts: e.facts };
}

// ---- the atlas: Molty's own sky screen, its objects loaded with tonight's paths for this zone's town
function atlasPlace() {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone, at = ZONES[tz];
  return at ? { name: "here", lat: at[0], lon: at[1], tz } : null;
}
const nameOf = (o, lang) => { const n = o.plain || o.name; return lang ? NAMES_ES[n] || n : o.body === "Moon" ? "the Moon" : n; };
const TARGETS = { orion: "con-ori", rigel: "star-rigel" };

function atlasLine(o, n, place, lang, mode, now) {
  const name = nameOf(o, lang), Name = cap(name), at = (m) => AtlasSky.clock(new Date(now.getTime() + m * 60e3), place.tz);
  const dir = AtlasSky.dir(n.az), where = lang ? `al ${DIR_ES[dir]}, a ${Math.round(n.alt)} grados de altura` : `in the ${dir}, ${Math.round(n.alt)} degrees up`;
  if (n.never) return lang ? `${Name} no sale nunca desde acá.` : `${Name} never rises from here.`;
  if (!n.up) return lang ? `${Name} está bajo el horizonte. Sale a las ${at(n.rise)}.` : `${Name} is below the horizon. It rises at ${at(n.rise)}.`;
  if (mode === "where") return lang ? `Mirá al ${DIR_ES[dir]}, unos ${Math.round(n.alt)} grados hacia arriba: ahí está ${name}.`
    : `Face ${dir} and look ${Math.round(n.alt)} degrees up: that's ${name}.`;
  const when = n.high > 0 && n.highAlt > n.alt + 1 ? (lang ? `Llega a lo más alto a las ${at(n.high)}.` : `It's highest at ${at(n.high)}.`)
    : n.set != null ? (lang ? `Se pone a las ${at(n.set)}.` : `It sets at ${at(n.set)}.`) : (lang ? "Está arriba toda la noche." : "It's up all night.");
  if (mode === "rigel") return lang ? `La estrella más brillante de Orión es Rigel. Está ${where}.` : `Orion's brightest star is Rigel. It's ${where}.`;
  if (mode === "tonight") return lang ? `Esta noche buscá ${o.body ? "" : "a "}${name}: está ${where}. ${when}` : `Tonight, look for ${name}: it's ${where}. ${when}`;
  return `${Name} ${lang ? "está" : "is"} ${where}. ${when}`;
}

function atlas(what, lang, subject, now) {
  const place = atlasPlace(), W = AtlasWire;
  let o = W.byId.get(TARGETS[what] || subject || "con-ori");
  if (what === "tonight" && place) {
    const up = W.CAT.objects.filter((x) => x.kind !== "shower" && AtlasSky.pos(x, now, place).alt > 20).sort((a, b) => a.rank - b.rank || a.kind.localeCompare(b.kind));
    if (up.length) o = up[0];
  }
  const face = (what === "where" || what === "tonight") && place ? "where" : "drawing";
  const index = W.list(o.kind, "fame", now, place).findIndex((x) => x.id === o.id);
  const n = place ? AtlasSky.night(o, now, place) : null;
  const say = !place ? (lang ? `${cap(nameOf(o, 1))}. Decime más o menos dónde estás y te muestro dónde mirar.` : `${cap(nameOf(o, 0))}. Tell me roughly where you are and I'll show where to look.`)
    : atlasLine(o, n, place, lang, what === "orion" ? "show" : what, now);
  const cmds = [{ name: "scene.play", args: { pkg: "atlas", layout: "atlas", params: {}, ttl_s: 600 } },
    { name: "atlas.show", args: { kind: o.kind, level: "objects", index, face } }];
  const facts = { id: o.id, name: o.name, kind: o.kind, see: o.see, ...(n ? { direction: AtlasSky.dir(n.az), height: Math.round(n.alt), up: n.up } : {}) };
  return { say, cmds, facts, subject: o.id, loads: true };
}

function moltyAtlasLoads(nowMs, first) {
  const now = new Date(nowMs || Date.now()), place = atlasPlace(), all = AtlasWire.CAT.kinds;
  const kinds = [...all.filter((k) => k.id === first), ...all.filter((k) => k.id !== first)];
  return JSON.stringify(asciiSafe(kinds.map((k, i) => ({ name: "atlas.load", args: AtlasWire.load(k.id, now, place, "fame", i === 0) }))));
}

function moltyPlan(request, transcript, lang, subject, nowMs) {
  const [kind, what, when] = request.split(" "), date = new Date(nowMs || Date.now());
  const plan = kind === "atlas" ? atlas(what, lang, subject, date) : what === "tonight" ? astroTonight(date, lang)
    : what === "chart" ? (when ? astroBorn(when, lang) : astroChart(date, lang, transcript)) : astroEclipse(date, lang);
  return JSON.stringify({ ...plan, cmds: asciiSafe(plan.cmds) });
}
