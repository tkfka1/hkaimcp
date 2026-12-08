/** Fixed-window request counter per key (client address + endpoint). In memory: per process, reset on restart. */

export interface Limit {
  windowMs: number;
  max: number;
}

export type LimitedEndpoint = 'register' | 'authorize' | 'token' | 'revoke';

/** The MCP SDK's defaults, so moving from its Express router keeps the same limits. */
export const defaultRateLimits: Record<LimitedEndpoint, Limit> = {
  register: { windowMs: 60 * 60_000, max: 20 },
  authorize: { windowMs: 15 * 60_000, max: 100 },
  token: { windowMs: 15 * 60_000, max: 50 },
  revoke: { windowMs: 15 * 60_000, max: 50 },
};

const MAX_KEYS = 50_000;

export function createRateLimiter(limits: Partial<Record<LimitedEndpoint, Limit | false>>, now: () => number = Date.now) {
  const windows = new Map<string, { count: number; resetAt: number }>();
  return {
    /** Count one request. Returns the seconds to wait when over the limit, otherwise undefined. */
    hit(endpoint: LimitedEndpoint, address: string): number | undefined {
      const limit = limits[endpoint];
      if (!limit) return undefined;
      const time = now();
      const key = `${endpoint} ${address}`;
      let entry = windows.get(key);
      if (!entry || entry.resetAt <= time) {
        if (windows.size >= MAX_KEYS) {
          for (const [k, v] of windows) if (v.resetAt <= time) windows.delete(k);
          // Still full of live windows: drop the oldest entries rather than grow without bound.
          for (const k of windows.keys()) {
            if (windows.size < MAX_KEYS) break;
            windows.delete(k);
          }
        }
        entry = { count: 0, resetAt: time + limit.windowMs };
        windows.set(key, entry);
      }
      entry.count += 1;
      return entry.count > limit.max ? Math.ceil((entry.resetAt - time) / 1000) : undefined;
    },
  };
}
