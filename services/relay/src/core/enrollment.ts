import type { KV } from "./store.js";

const HOUR_MS = 60 * 60 * 1000;
const PER_IP = 3;
const SHARED = 100;

interface Window {
  start: number;
  total: number;
  byIp: Record<string, number>;
}

/** All new device claims share one durable budget across hosts and locations. */
export function admitEnrollment(kv: KV, ipHash: string, now: number): Promise<boolean> {
  const start = Math.floor(now / HOUR_MS) * HOUR_MS;
  return kv.update<Window, boolean>("enrollments", (saved) => {
    const window = saved?.start === start ? saved : { start, total: 0, byIp: {} };
    const used = window.byIp[ipHash] ?? 0;
    if (window.total >= SHARED || used >= PER_IP) return { result: false };
    window.total++;
    window.byIp[ipHash] = used + 1;
    return { next: window, result: true };
  });
}
