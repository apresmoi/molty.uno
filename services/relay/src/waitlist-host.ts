// SPDX-License-Identifier: MIT
// Cloudflare host for the waitlist: the D1-backed WaitlistStore (binding WAITLIST,
// schema in migrations/) and the optional Turnstile check (secret TURNSTILE_SECRET).
// All rules live in src/core/waitlist.ts and src/surfaces/waitlist.ts.
import { WAITLIST_RATE, type HumanCheck, type WaitlistEntry, type WaitlistStore } from "./core/waitlist.js";

export class D1WaitlistStore implements WaitlistStore {
  constructor(private readonly db: D1Database) {}

  async add(e: WaitlistEntry) {
    const r = await this.db
      .prepare("INSERT INTO waitlist (email, created_at, source) VALUES (?1, ?2, ?3) ON CONFLICT(email) DO NOTHING")
      .bind(e.email, e.createdAt, e.source)
      .run();
    return r.meta.changes > 0 ? ("added" as const) : ("exists" as const);
  }

  async hit(key: string, windowStart: number) {
    const counted = await this.db.prepare(
      `INSERT INTO waitlist_rate (key, window_start, hits) VALUES (?1, ?2, 1)
       ON CONFLICT(key) DO UPDATE SET
         hits = CASE WHEN window_start = excluded.window_start THEN hits + 1 ELSE 1 END,
         window_start = excluded.window_start
       WHERE window_start < excluded.window_start OR (window_start = excluded.window_start AND hits < ?3)
       RETURNING hits`,
    ).bind(key, windowStart, WAITLIST_RATE.max).first<{ hits: number }>();
    return counted?.hits ?? WAITLIST_RATE.max + 1;
  }

  async prune(before: number) {
    await this.db.prepare("DELETE FROM waitlist_rate WHERE window_start < ?1").bind(before).run();
  }
}

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export function turnstileCheck(secret: string, hostname?: string): HumanCheck {
  return async (token, ip) => {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set("remoteip", ip);
    try {
      const res = await fetch(SITEVERIFY, { method: "POST", body, signal: AbortSignal.timeout(5000) });
      const out = (await res.json()) as { success?: boolean; hostname?: string };
      return out.success === true && (!hostname || out.hostname === hostname);
    } catch {
      return false;
    }
  };
}
