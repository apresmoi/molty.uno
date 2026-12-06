// SPDX-License-Identifier: MIT
// The skill's newest version: the first "## <version>" heading of skills/molty/CHANGES.md at the
// packages ref, read from GitHub in the background and cached like the catalog. Agents compare it
// with the version their own copy states and re-read what changed (skills/molty/SKILL.md).

import { CATALOG_LIMITS, PACKAGES_RAW } from "./catalog.js";
import type { Clock, KV } from "./store.js";

const VERSION_RE = /^## (\d{4}\.\d{2}\.\d{2})\s*$/m;

export class SkillVersion {
  private value: string | undefined;
  private at = -Infinity;
  private atFailure = -Infinity;
  private reading?: Promise<void>;
  private loaded?: Promise<void>;

  constructor(
    private readonly fetcher: (req: Request) => Promise<Response>,
    private readonly clock: Clock,
    private readonly ref: string,
    private readonly store?: KV,
  ) {}

  get url(): string {
    return `${PACKAGES_RAW}${this.ref}/skills/molty/CHANGES.md`;
  }

  async load() {
    this.loaded ??= this.hydrate();
    await this.loaded;
  }

  private async hydrate() {
    const saved = await this.store?.get<{ value?: string; at?: number; failedAt?: number }>("skill");
    this.value = saved?.value;
    this.at = saved?.at ?? -Infinity;
    this.atFailure = saved?.failedAt ?? -Infinity;
  }

  /** The last version read (undefined until one is); never waits on GitHub, refreshes behind. */
  peek(keepAlive?: (work: Promise<void>) => void): string | undefined {
    const now = this.clock.now();
    if (!this.reading && now - this.at >= CATALOG_LIMITS.freshMs && now - this.atFailure >= CATALOG_LIMITS.failRetryMs) {
      this.reading = this.refresh().finally(() => { this.reading = undefined; });
      keepAlive?.(this.reading);
    }
    return this.value;
  }

  private async refresh() {
    await this.read();
    await this.store?.put("skill", {
      value: this.value,
      at: Number.isFinite(this.at) ? this.at : undefined,
      failedAt: Number.isFinite(this.atFailure) ? this.atFailure : undefined,
    });
  }

  private async read(): Promise<void> {
    try {
      const res = await this.fetcher(new Request(this.url, { redirect: "manual", signal: AbortSignal.timeout(CATALOG_LIMITS.timeoutMs) }));
      const m = res.ok ? VERSION_RE.exec(await res.text()) : null;
      if (m) {
        this.value = m[1];
        this.at = this.clock.now();
        return;
      }
    } catch {
      // Keep the last version during backoff.
    }
    this.atFailure = this.clock.now();
  }
}
