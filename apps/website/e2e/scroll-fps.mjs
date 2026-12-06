// Scroll smoothness against a running preview: the landing scrolled top to bottom and back at a
// steady reading speed (in-page, a step a frame, as a trackpad does), every frame's time kept with
// the section under the view's middle, and the long frames' scripts named (long animation frames).
// Prints per section the frames that missed 60 fps (>20 ms) and 30 fps (>34 ms), and the scripts
// that cost the most in long frames. Fails when more than MAX_SLOW of the frames miss 30 fps.
//   node e2e/scroll-fps.mjs [baseUrl=http://localhost:4330] [cpuSlowdown=1] [dpr=2]
import { chromium } from 'playwright';

const BASE = process.argv[2] ?? 'http://localhost:4330';
const RATE = Number(process.argv[3] ?? 1);
const DPR = Number(process.argv[4] ?? 2);
/** Page pixels a second: a steady read-and-scroll. */
const SPEED = 1400;
/** The share of frames allowed to miss 30 fps. */
const MAX_SLOW = 0.02;

// the GPU, as a visitor's browser has it (headless draws in software otherwise: SwiftShader)
const browser = await chromium.launch({ args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 1512, height: 900 }, deviceScaleFactor: DPR });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.error(`pageerror ${e.message}`));
if (RATE > 1) await (await ctx.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: RATE });
await page.addInitScript(() => {
  window.__loaf = [];
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries())
        window.__loaf.push({
          t: e.startTime,
          d: e.duration,
          scripts: e.scripts.map((s) => ({ d: s.duration, src: `${s.invoker} ${s.sourceFunctionName || ''} ${(s.sourceURL || '').split('/').pop()}` })),
        });
    }).observe({ type: 'long-animation-frame', buffered: true });
  } catch {}
});
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForTimeout(9000); // the opening is over, the hero's cat sits

const frames = await page.evaluate(
  (speed) =>
    new Promise((done) => {
      const sections = [...document.querySelectorAll('main section, section')];
      const label = () => {
        const mid = innerHeight / 2;
        const s = sections.find((x) => {
          const r = x.getBoundingClientRect();
          return r.top <= mid && r.bottom >= mid;
        });
        return s?.getAttribute('aria-label') || s?.getAttribute('aria-labelledby') || 'between';
      };
      document.documentElement.style.scrollBehavior = 'auto'; // a step lands at once
      const end = document.documentElement.scrollHeight - innerHeight;
      const t0 = performance.now();
      const out = [];
      let dir = 1;
      let prev = performance.now();
      const step = (now) => {
        const dt = now - prev;
        prev = now;
        out.push({ t: now, dt, at: label() });
        scrollBy(0, (dir * speed * Math.min(dt, 50)) / 1000);
        if (dir > 0 && scrollY >= end - 1) dir = -1;
        if ((dir < 0 && scrollY <= 0) || now - t0 > 60000) return done(out.slice(1));
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }),
  SPEED,
);
const loaf = await page.evaluate((from) => window.__loaf.filter((l) => l.t >= from), frames[0].t);
await browser.close();

const by = new Map();
for (const f of frames) {
  const s = by.get(f.at) ?? { n: 0, s60: 0, s30: 0, worst: 0 };
  s.n++;
  if (f.dt > 20) s.s60++;
  if (f.dt > 34) s.s30++;
  s.worst = Math.max(s.worst, f.dt);
  by.set(f.at, s);
}
const secs = (frames.at(-1).t - frames[0].t) / 1000;
console.log(`cpu x${RATE}, dpr ${DPR}: ${frames.length} frames in ${secs.toFixed(1)} s (${Math.round(frames.length / secs)} fps)`);
for (const [at, s] of by)
  console.log(`  ${at.padEnd(12)} ${String(s.n).padStart(4)} frames  >20ms ${String(s.s60).padStart(3)}  >34ms ${String(s.s30).padStart(3)}  worst ${Math.round(s.worst)}ms`);
const cost = new Map();
for (const l of loaf) for (const s of l.scripts) cost.set(s.src, (cost.get(s.src) ?? 0) + s.d);
console.log('  long frames:', loaf.length, ' scripts in them:');
for (const [src, d] of [...cost].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`    ${Math.round(d)}ms  ${src}`);
const slow = frames.filter((f) => f.dt > 34).length / frames.length;
if (slow > MAX_SLOW) {
  console.error(`FAIL ${(slow * 100).toFixed(1)}% of frames missed 30 fps (max ${MAX_SLOW * 100}%)`);
  process.exit(1);
}
console.log(`ok   ${(slow * 100).toFixed(1)}% of frames missed 30 fps`);
