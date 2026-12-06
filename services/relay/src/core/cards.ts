// SPDX-License-Identifier: MIT
// Talker cards (services/molty-voice/MIND.md 3): each skill's TALKER.md at the packages ref, read from GitHub and
// cached like the catalog: what the skill does, in the person's words, for the voice front's talker. The relay
// gives the box the molty card first, then those of the skills its packages play and the ones the agent names.

import { CATALOG_LIMITS, PACKAGES_RAW } from "./catalog.js";
import type { Clock } from "./store.js";

export const CARDS = { max: 6, card: 800, budget: 4000 } as const;
export const SKILL_NAME_RE = /^[a-z0-9-]{1,32}$/;

export class TalkerCards {
  private readonly pending = new Map<string, Promise<string | null>>();
  private readonly cache = new Map<string, { text: string | null; at: number }>();

  constructor(
    private readonly fetcher: (req: Request) => Promise<Response>,
    private readonly clock: Clock,
    private readonly ref: string,
  ) {}

  /** The cards of `skills` (molty first, each once, CARDS.max of them, CARDS.budget characters in all), one text. */
  async text(skills: string[]): Promise<string> {
    const names = [...new Set(["molty", ...skills])].filter((s) => SKILL_NAME_RE.test(s)).slice(0, CARDS.max);
    const out: string[] = [];
    let n = 0;
    for (const s of names) {
      const c = await this.card(s);
      if (!c || n + c.length > CARDS.budget) continue;
      out.push(c);
      n += c.length;
    }
    return out.join("\n\n");
  }

  private card(skill: string): Promise<string | null> {
    const existing = this.pending.get(skill);
    if (existing) return existing;
    if (this.pending.size >= 32) return Promise.resolve(null);
    const read = this.readCard(skill).finally(() => this.pending.delete(skill));
    this.pending.set(skill, read);
    return read;
  }

  private async readCard(skill: string): Promise<string | null> {
    const now = this.clock.now(), hit = this.cache.get(skill);
    if (hit && now - hit.at < (hit.text ? CATALOG_LIMITS.freshMs : CATALOG_LIMITS.failRetryMs)) return hit.text;
    let text: string | null = hit?.text ?? null;
    try {
      const res = await this.fetcher(new Request(`${PACKAGES_RAW}${this.ref}/skills/${skill}/TALKER.md`, { redirect: "manual", signal: AbortSignal.timeout(CATALOG_LIMITS.timeoutMs) }));
      text = res.ok ? (await res.text()).trim().slice(0, CARDS.card) || null : res.status === 404 ? null : text;
    } catch {
      // unreachable: keep the last card, try again after failRetryMs
    }
    this.cache.delete(skill);
    this.cache.set(skill, { text, at: now });
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
    return text;
  }
}
