import { PackageCatalog } from "./catalog.js";
import { TalkerCards } from "./cards.js";
import { SkillVersion } from "./skill-version.js";
import type { Clock, KV } from "./store.js";

export interface GithubMetadata {
  packages(): ReturnType<PackageCatalog["entries"]>;
  skill(): Promise<string | undefined>;
  cards(skills: string[]): Promise<string>;
}

export function githubMetadata(
  fetcher: (request: Request) => Promise<Response>,
  clock: Clock,
  ref?: string,
  keepAlive?: (work: Promise<void>) => void,
  store?: KV,
): GithubMetadata {
  const catalog = new PackageCatalog(fetcher, clock, ref, store);
  const version = new SkillVersion(fetcher, clock, catalog.ref, store);
  const cards = new TalkerCards(fetcher, clock, catalog.ref);
  return {
    packages: () => catalog.entries(),
    async skill() {
      if (store) await version.load();
      return version.peek(keepAlive);
    },
    async cards(skills) {
      const current = await catalog.entries();
      const names = new Set(current.ok ? current.result.packages.flatMap((p) => (p.skills as string[] | undefined) ?? []) : []);
      return cards.text(skills.filter((name) => names.has(name)));
    },
  };
}
