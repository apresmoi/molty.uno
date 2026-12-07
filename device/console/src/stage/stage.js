// The round Molty screen for the setup flow while no Molty is on it: the viewer's fluid
// engine (sim, blob and text targets, glyph renderer, pastel palette), imported via
// @viewer, never copied. The Moltys themselves are the device's creature packages, so a
// chosen one is shown from the device (src/ui/screen.ts), not here.
import { FluidSim } from '@viewer/fluid/sim.js';
import { BlobTarget, TextTarget } from '@viewer/fluid/targets.js';
import { GlyphRenderer } from '@viewer/fluid/render.js';
import { GlyphRamps } from '@viewer/fluid/synth.js';

const W = 52, H = 32, STEP = 1 / 60;
const RATES = { blob: [1.6, 2.0], text: [7, 2.4] };
const DRAW = { ramp: GlyphRamps.Fade, palette: 'pastel', braille: 'all', edges: 1 };
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
const MOODS = {
  idle:       { cA: hex('#ffb3c7'), cB: hex('#b9a4ff'), period: 4.0, swell: 0.05, bg: 0.20, shimmer: 0.12, vibe: 0.0,  rot: 0.0,  osc: 0.0  },
  listening:  { cA: hex('#6ef5be'), cB: hex('#b9a4ff'), period: 2.8, swell: 0.07, bg: 0.24, shimmer: 0.22, vibe: 0.25, rot: 0.0,  osc: 0.15 },
  thinking:   { cA: hex('#9fc0ff'), cB: hex('#c29eff'), period: 3.2, swell: 0.06, bg: 0.23, shimmer: 0.36, vibe: 0.85, rot: 0.65, osc: 0.0  },
  speaking:   { cA: hex('#ffb3c7'), cB: hex('#9fe8c4'), period: 2.3, swell: 0.08, bg: 0.24, shimmer: 0.20, vibe: 0.15, rot: 0.0,  osc: 0.85 },
  connecting: { cA: hex('#ffcf7a'), cB: hex('#b9a4ff'), period: 3.0, swell: 0.06, bg: 0.18, shimmer: 0.24, vibe: 0.30, rot: 0.25, osc: 0.0  },
  sleeping:   { cA: hex('#8778b8'), cB: hex('#5e6e94'), period: 6.4, swell: 0.07, bg: 0.11, shimmer: 0.06, vibe: 0.0,  rot: 0.0,  osc: 0.0  },
};

export class MoltyStage {
  constructor(px = 260) {
    this.el = document.createElement('canvas');
    this.el.className = 'molty-screen';
    this.renderer = new GlyphRenderer(this.el); this.renderer.resize(1);
    if (px > 0) this.setSize(px);
    this.sim = new FluidSim(W, H, 412 / W, 412 / H);
    this.blobT = new BlobTarget();
    this.textT = new TextTarget(this.sim); this.textT.mode = 'plain';
    this.cur = { name: 'blob', target: this.blobT };
    this.mood = 'idle'; this.level = 0; this.pulseAcc = 0;
    this.curBg = MOODS.idle.bg; this.curShimmer = MOODS.idle.shimmer;
    this.t = 0; this.stateT = 0; this.acc = 0; this.breathPh = 0; this.overlay = []; this.meltT = 9;
    let down = null;
    const pos = (e) => {
      const r = this.el.getBoundingClientRect();
      return [((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1];
    };
    this.el.addEventListener('pointerdown', (e) => {
      try { this.el.setPointerCapture(e.pointerId); } catch {}
      down = pos(e);
      this.sim.impulse(down[0], down[1], 1.6, 0.09);
    });
    this.el.addEventListener('pointermove', (e) => {
      if (!down) return;
      const p = pos(e), dx = p[0] - down[0], dy = p[1] - down[1];
      if (Math.hypot(dx, dy) < 0.03) return;
      this.sim.push(p[0], p[1], dx * this.sim.W * 5, dy * this.sim.W * 5, 0.16);
      this.sim.impulse(p[0], p[1], 0.45, 0.06);
      down = p;
    });
    const up = () => { down = null; };
    this.el.addEventListener('pointerup', up);
    this.el.addEventListener('pointercancel', up);
    this.last = performance.now();
    requestAnimationFrame((n) => this.frame(n));
  }
  setSize(px) { this.el.style.width = this.el.style.height = `${px}px`; }
  blob() { this.set('blob'); }
  setMood(mood, level = 0) {
    const next = MOODS[mood] ? mood : 'idle';
    const prev = this.mood;
    this.mood = next;
    this.level = clamp01(Number(level) || 0);
    if (prev !== next) {
      if (next === 'listening') this.sim.impulse(0, 0, 1.1, 0.16);
      else if (next === 'thinking') this.sim.swirlKick = Math.max(this.sim.swirlKick, 2.4);
      else if (next === 'speaking') this.sim.impulse(0, 0.08, 1.3, 0.16);
      else if (next === 'connecting') this.sim.impulse(0, 0, 0.8, 0.2);
    }
  }
  /** The pairing code, condensed out of the fluid; uniform, no speed-reader ORP accent:
   *  a fractional pivot centres the code and matches no letter, so none is highlighted. */
  word(w) {
    const tok = { word: w, orp: (w.length - 1) / 2, core: w, para: false };
    this.textT.setSentence([tok]);
    this.textT.setWord(tok);
    this.set('text');
  }

  set(name) {
    const sim = this.sim, from = this.cur.name;
    if (from === name && name !== 'text') return;
    let sx = 0, sy = 0, s = 0; // break the old shape up from its centroid
    for (let k = 0; k < sim.N; k++) { const w = sim.ink[k]; sx += sim.X[k] * w; sy += sim.Y[k] * w; s += w; }
    sim.swirlKick = Math.max(sim.swirlKick, 3);
    sim.impulse(s > 1 ? sx / s : 0, s > 1 ? sy / s : 0, 0.6, 0.2);
    this.cur = { name, target: name === 'text' ? this.textT : this.blobT };
    if (name !== 'text') sim.BGM.fill(1);
    if (from === 'text' && name !== 'text') this.meltT = 0;
    sim.edgeW = 0;
    [sim.p.relaxUp, sim.p.relaxDown] = RATES[name];
    this.stateT = 0;
  }

  frame(now) {
    requestAnimationFrame((n) => this.frame(n));
    if (!this.el.isConnected) { this.last = now; return; }
    const sim = this.sim, rdt = Math.min(0.1, (now - this.last) / 1000); this.last = now;
    this.t += rdt; this.stateT += rdt;
    const m = MOODS[this.mood] || MOODS.idle;
    const k = 1 - Math.exp(-rdt * 3.5);
    for (let i = 0; i < 3; i++) {
      this.blobT.cA[i] = lerp(this.blobT.cA[i], m.cA[i], k);
      this.blobT.cB[i] = lerp(this.blobT.cB[i], m.cB[i], k);
    }
    this.curBg = lerp(this.curBg, m.bg, k);
    this.curShimmer = lerp(this.curShimmer, m.shimmer, k);
    sim.p.bgLevel = this.curBg;
    sim.rotate = lerp(sim.rotate, m.rot, k);
    const speechWave = this.mood === 'speaking'
      ? 0.45 + 0.55 * Math.pow(0.5 + 0.5 * Math.sin(this.t * 7.2 + Math.sin(this.t * 2.9)), 1.4)
      : 0;
    sim.osc.x = 0;
    sim.osc.y = this.mood === 'speaking' ? 0.1 : 0;
    sim.osc.freq = this.mood === 'speaking' ? 3.8 : 2.6;
    sim.osc.amp = lerp(sim.osc.amp, m.osc * (this.mood === 'speaking' ? speechWave : 0.4 + 0.6 * this.level), k * 1.4);
    sim.vibe.freq = this.mood === 'thinking' ? 9.5 : 8.0;
    sim.vibe.amp = lerp(sim.vibe.amp, m.vibe + (this.mood === 'listening' ? this.level * 1.15 : 0), k * 1.4);
    this.pulseAcc += rdt;
    if (this.mood === 'listening' && this.pulseAcc > 0.28) {
      this.pulseAcc = 0;
      const e = 0.25 + this.level * 0.95;
      const a = this.t * 2.3;
      sim.impulse(Math.cos(a) * 0.45, Math.sin(a) * 0.45, 0.35 + e * 0.6, 0.08);
    } else if (this.mood === 'connecting' && this.pulseAcc > 1.35) {
      this.pulseAcc = 0;
      sim.impulse(0, 0, 0.65, 0.16);
    }
    this.breathPh += rdt / m.period;
    const breath = 0.5 - 0.5 * Math.cos(this.breathPh * Math.PI * 2);
    const swell = 1 + (m.swell + (this.mood === 'listening' ? this.level * 0.05 : 0)) * (breath * 2 - 1);
    const name = this.cur.name;
    const q = name === 'text' ? clamp01((this.stateT - 0.2) / 0.4) : clamp01((this.stateT - 0.7) / 1.0);
    sim.p.hold = q * q * (3 - 2 * q); sim.p.tintRate = 3 + 9 * sim.p.hold;
    this.cur.target.fill(sim, this.t, swell);
    sim.applyBackground(this.t, breath);
    this.acc += rdt; let n = 0;
    while (this.acc >= STEP && n < 4) { sim.step(STEP); this.acc -= STEP; n++; }
    if (n === 4) this.acc = 0;
    sim.computeView(null);
    let melt = 0;
    if (name === 'text') this.overlay = this.textT.letters;
    else { this.meltT += rdt; melt = this.meltT; if (this.meltT > 0.8) this.overlay = []; }
    this.renderer.draw(sim, { ...DRAW, time: this.t, shimmer: this.curShimmer + (this.mood === 'listening' ? this.level * 0.28 : 0), letters: this.overlay, melt });
  }
}
