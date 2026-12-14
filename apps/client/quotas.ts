import { readAgyQuota } from '../../packages/agents/agy.js';
import { readCodexQuota } from '../../packages/agents/codex.js';
import { quotaWindows } from '../../packages/agents/metrics.js';
import type { HarnessQuota, QuotaWindow } from '../../packages/protocol/jobs.js';
import { now, type Jobs } from '../../packages/storage/jobs.js';

type Source = { executable?: string; supports_steer?: boolean };
type Probe = (executable: string, cwd: string) => Promise<QuotaWindow[]>;
type Cache = {
  lastAttempt?: number;
  pending?: Promise<void>;
  snapshot?: { observed: number; windows: QuotaWindow[] };
  failed?: boolean;
};

// Per-workstation cache shared by every browser. Polling and refreshes from
// multiple tabs must never spawn concurrent probes for the same provider.
export class Quotas {
  private cache = new Map<string, Cache>();
  constructor(
    private jobs: Jobs,
    private cwd: string,
    private probes: Record<string, Probe> = { codex: readCodexQuota, agy: readAgyQuota },
  ) {}

  async read(agent: string, source: Source, refresh: boolean): Promise<HarnessQuota> {
    const cache = this.cache.get(agent) ?? {};
    this.cache.set(agent, cache);
    const probe = Object.hasOwn(this.probes, agent) ? this.probes[agent] : undefined;
    const { executable } = source;
    const ttl = refresh ? 10 : cache.failed ? 60 : 180;
    if (
      probe &&
      executable &&
      (agent !== 'codex' || source.supports_steer) &&
      !cache.pending &&
      now() - (cache.lastAttempt ?? 0) >= ttl
    ) {
      const observed = now();
      cache.pending = (async () => {
        try {
          const windows = quotaWindows(await probe(executable, this.cwd));
          cache.failed = !windows.length;
          if (windows.length) cache.snapshot = { observed, windows };
        } catch {
          cache.failed = true;
        } finally {
          cache.lastAttempt = now();
        }
      })().finally(() => {
        cache.pending = undefined;
      });
    }
    await cache.pending;
    // A task can report fresher limits while a slower CLI query is in flight.
    const snapshot = cache.snapshot;
    const windows = new Map(snapshot?.windows.map((entry) => [entry.label, entry]));
    let updated_at = snapshot?.observed;
    let stale = !!cache.failed;
    const time = now();
    for (const { window, observed } of this.jobs.quotaEvents(agent)) {
      if (observed <= (snapshot?.observed ?? 0)) break;
      windows.set(window.label, window);
      updated_at = Math.max(updated_at ?? 0, observed);
      if (time - observed > 300) stale = true;
    }
    if (!windows.size) return { windows: [] };
    for (const window of windows.values()) {
      if (window.reset_at != null && window.reset_at <= time) stale = true;
    }
    return { windows: [...windows.values()], updated_at, stale };
  }
}
