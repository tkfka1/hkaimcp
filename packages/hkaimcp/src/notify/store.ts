/**
 * Storage for notifications. Every row belongs to an `owner` (a bot, a profile, a user — whatever your service
 * scopes data by). Times: ISO strings for display, Unix milliseconds for scheduling.
 */

export type TargetKind =
  /** One per owner and provider, set up by an agent or the owner: grok, paseo, bearer, discord. */
  | 'manual'
  /** Created by an MCP events client (OpenAI dots) through `events/subscribe`; expires unless renewed. */
  | 'subscription'
  /** Named, Standard Webhooks–signed endpoints the owner manages; many per owner. */
  | 'webhook';

export interface NotifyTarget {
  id: string;
  owner: string;
  kind: TargetKind;
  /** grok, paseo, bearer, discord, or mcp-events (subscriptions and signed webhooks). */
  provider: string;
  label: string | null;
  url: string;
  secret: string;
  previousSecret: string | null;
  previousSecretUntil: number | null;
  /** Event types delivered here; null means all. */
  events: string[] | null;
  /** The connection that created a subscription (`grant:<id>`, `key:<id>`…). */
  subscriber: string | null;
  /** Only verified targets receive events. */
  verifiedAt: string | null;
  /** A paused target keeps its setup but receives nothing. */
  paused?: boolean;
  /** Whatever the service wants to keep with the target (e.g. how its own screen labels it). */
  meta?: Record<string, unknown> | null;
  expiresAt: number | null;
  createdAt: string;
}

export interface NotifyEvent {
  id: string;
  owner: string;
  type: string;
  payload: Record<string, unknown>;
  /** One-line human summary (used by Discord). */
  text: string;
  createdAt: string;
  readAt: string | null;
  /** At most one event per owner and dedupe key (e.g. `budget:2026-12:food`). */
  dedupe?: string | null;
}

export type DeliveryState = 'queued' | 'delivered' | 'failed';

export interface NotifyDelivery {
  id: string;
  owner: string;
  eventId: string;
  targetId: string;
  attempts: number;
  dueAt: number;
  state: DeliveryState;
  lastStatus: number | null;
  updatedAt: string;
}

/** How far one reader (an MCP connection) has read the owner's events: the newest time it was given, and the ids at that time. */
export interface ReadPosition {
  at: string;
  ids: string[];
  updatedAt: string;
}

/**
 * What one polling reader (an MCP connection such as Meta Muse) wants from list_unread_activity. Kept until removed
 * (not purged), so a connection that pauses its schedule keeps its choice.
 */
export interface ReaderSettings {
  owner: string;
  reader: string;
  /** Event names this reader gets, or null for all. */
  events: string[] | null;
  /** The service's own data (e.g. which auto-trading profiles). */
  meta: Record<string, unknown> | null;
  updatedAt: string;
}

/** A new Grok routine or key, waiting for its first successful test. */
export interface GrokPending {
  owner: string;
  id: string;
  url: string;
  secret: string;
  label: string | null;
  createdAt: string;
}

type MaybePromise<T> = T | Promise<T>;

export interface NotifyStore {
  getTarget(id: string): MaybePromise<NotifyTarget | undefined>;
  listTargets(owner: string): MaybePromise<NotifyTarget[]>;
  /** Insert or replace by id. */
  saveTarget(target: NotifyTarget): MaybePromise<void>;
  /** Also drops the target's queued deliveries. */
  deleteTarget(id: string): MaybePromise<void>;
  /** Verified, unexpired targets of the owner that take this event type. */
  receivers(owner: string, type: string, now: number): MaybePromise<NotifyTarget[]>;

  getGrokPending(owner: string): MaybePromise<GrokPending | undefined>;
  setGrokPending(owner: string, pending: GrokPending | null): MaybePromise<void>;

  /**
   * Store the event and its first deliveries together. Return false, storing nothing, when the owner already
   * has an event with the same `dedupe` key.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: stores written before dedupe return nothing
  addEvent(event: NotifyEvent, deliveries: NotifyDelivery[]): MaybePromise<boolean | void>;
  /** The owner's events, newest first. */
  recentEvents(owner: string, limit: number): MaybePromise<NotifyEvent[]>;
  getEvent(id: string): MaybePromise<NotifyEvent | undefined>;
  unread(owner: string, limit: number): MaybePromise<NotifyEvent[]>;
  markRead(ids: string[], at: string): MaybePromise<void>;
  /**
   * Each reader's place in the owner's events (per-connection unread). Optional: a store without these keeps the
   * owner-wide read mark only. The built-in stores have them. Removed by `removeOwner`, and by `purge` when not
   * updated since `before`.
   */
  getReadPosition?(owner: string, reader: string): MaybePromise<ReadPosition | undefined>;
  setReadPosition?(owner: string, reader: string, position: ReadPosition): MaybePromise<void>;
  /** Per-reader choices (optional; the built-in stores have them). `removeReader` drops the settings and the place. */
  getReader?(owner: string, reader: string): MaybePromise<ReaderSettings | undefined>;
  saveReader?(settings: ReaderSettings): MaybePromise<void>;
  removeReader?(owner: string, reader: string): MaybePromise<void>;

  dueDeliveries(now: number, limit: number): MaybePromise<NotifyDelivery[]>;
  /**
   * Take up to `limit` due deliveries for this process: in one atomic step, return them and set their `dueAt` to
   * `leaseUntil`, so another process does not take them too. If this process stops before updating them, they are due
   * again once the lease passes (delivery is at least once). Optional: without it, run `deliverDue` in one process.
   */
  claimDue?(now: number, limit: number, leaseUntil: number): MaybePromise<NotifyDelivery[]>;
  updateDelivery(id: string, change: Pick<NotifyDelivery, 'attempts' | 'state' | 'dueAt' | 'lastStatus' | 'updatedAt'>): MaybePromise<void>;
  /** Newest first. */
  deliveries(
    owner: string,
    filter: { state?: DeliveryState; targetId?: string; eventId?: string; limit: number },
  ): MaybePromise<NotifyDelivery[]>;
  /** Queue a failed delivery again. Returns false if it is not the owner's or not failed. */
  retryDelivery(owner: string, id: string, now: number): MaybePromise<boolean>;

  /** Remove everything that belongs to the owner. */
  removeOwner(owner: string): MaybePromise<void>;
  /** Remove events older than `before` (ISO) that have nothing queued, and subscriptions expired at `now` (ms). */
  purge(before: string, now: number): MaybePromise<number>;
}

/** In-memory store for tests and demos. */
export function memoryNotifyStore(): NotifyStore {
  const targets = new Map<string, NotifyTarget>();
  const pending = new Map<string, GrokPending>();
  const positions = new Map<string, ReadPosition>();
  const readers = new Map<string, ReaderSettings>();
  const events = new Map<string, NotifyEvent>();
  const deliveries = new Map<string, NotifyDelivery>();
  const copy = <T>(value: T): T => structuredClone(value);
  return {
    getTarget: (id) => (targets.has(id) ? copy(targets.get(id) as NotifyTarget) : undefined),
    listTargets: (owner) => [...targets.values()].filter((t) => t.owner === owner).map(copy),
    saveTarget: (target) => void targets.set(target.id, copy(target)),
    deleteTarget(id) {
      targets.delete(id);
      for (const [key, d] of deliveries) if (d.targetId === id && d.state === 'queued') deliveries.delete(key);
    },
    receivers: (owner, type, now) =>
      [...targets.values()]
        .filter(
          (t) =>
            t.owner === owner &&
            t.verifiedAt &&
            (t.events === null || t.events.includes(type)) &&
            (t.expiresAt === null || t.expiresAt > now),
        )
        .map(copy),
    getGrokPending: (owner) => (pending.has(owner) ? copy(pending.get(owner) as GrokPending) : undefined),
    setGrokPending(owner, value) {
      if (value) pending.set(owner, copy(value));
      else pending.delete(owner);
    },
    addEvent(event, list) {
      if (event.dedupe && [...events.values()].some((e) => e.owner === event.owner && e.dedupe === event.dedupe)) return false;
      events.set(event.id, copy(event));
      for (const d of list) deliveries.set(d.id, copy(d));
      return true;
    },
    recentEvents: (owner, limit) =>
      [...events.values()]
        .filter((e) => e.owner === owner)
        .reverse()
        .slice(0, limit)
        .map(copy),
    getEvent: (id) => (events.has(id) ? copy(events.get(id) as NotifyEvent) : undefined),
    unread: (owner, limit) =>
      [...events.values()]
        .filter((e) => e.owner === owner && !e.readAt)
        .slice(0, limit)
        .map(copy),
    markRead(ids, at) {
      for (const id of ids) {
        const event = events.get(id);
        if (event && !event.readAt) event.readAt = at;
      }
    },
    getReadPosition: (owner, reader) => {
      const p = positions.get(`${owner}\u0000${reader}`);
      return p ? copy(p) : undefined;
    },
    setReadPosition(owner, reader, position) {
      positions.set(`${owner}\u0000${reader}`, copy(position));
    },
    getReader: (owner, reader) => {
      const r = readers.get(`${owner}\u0000${reader}`);
      return r ? copy(r) : undefined;
    },
    saveReader(settings) {
      readers.set(`${settings.owner}\u0000${settings.reader}`, copy(settings));
    },
    removeReader(owner, reader) {
      readers.delete(`${owner}\u0000${reader}`);
      positions.delete(`${owner}\u0000${reader}`);
    },
    dueDeliveries: (now, limit) =>
      [...deliveries.values()]
        .filter((d) => d.state === 'queued' && d.dueAt <= now)
        .sort((a, b) => a.dueAt - b.dueAt)
        .slice(0, limit)
        .map(copy),
    claimDue: (now, limit, leaseUntil) =>
      [...deliveries.values()]
        .filter((d) => d.state === 'queued' && d.dueAt <= now)
        .sort((a, b) => a.dueAt - b.dueAt)
        .slice(0, limit)
        .map((d) => {
          d.dueAt = leaseUntil;
          return copy(d);
        }),
    updateDelivery(id, change) {
      const d = deliveries.get(id);
      if (d) Object.assign(d, change);
    },
    deliveries: (owner, { state, targetId, eventId, limit }) =>
      [...deliveries.values()]
        .filter(
          (d) =>
            d.owner === owner &&
            (!state || d.state === state) &&
            (!targetId || d.targetId === targetId) &&
            (!eventId || d.eventId === eventId),
        )
        .reverse()
        .slice(0, limit)
        .map(copy),
    retryDelivery(owner, id, now) {
      const d = deliveries.get(id);
      if (!d || d.owner !== owner || d.state !== 'failed') return false;
      Object.assign(d, { state: 'queued', attempts: 0, dueAt: now, updatedAt: new Date(now).toISOString() });
      return true;
    },
    removeOwner(owner) {
      for (const [k, v] of targets) if (v.owner === owner) targets.delete(k);
      for (const [k, v] of events) if (v.owner === owner) events.delete(k);
      for (const [k, v] of deliveries) if (v.owner === owner) deliveries.delete(k);
      pending.delete(owner);
      for (const k of positions.keys()) if (k.startsWith(`${owner}\u0000`)) positions.delete(k);
      for (const k of readers.keys()) if (k.startsWith(`${owner}\u0000`)) readers.delete(k);
    },
    purge(before, now) {
      let removed = 0;
      const queued = new Set([...deliveries.values()].filter((d) => d.state === 'queued').map((d) => d.eventId));
      for (const [id, e] of events) {
        if (e.createdAt < before && !queued.has(id)) {
          events.delete(id);
          for (const [k, d] of deliveries) if (d.eventId === id) deliveries.delete(k);
          removed++;
        }
      }
      for (const [id, t] of targets) if (t.kind === 'subscription' && t.expiresAt !== null && t.expiresAt <= now) targets.delete(id);
      for (const [k, p] of positions) if (p.updatedAt < before) positions.delete(k);
      return removed;
    },
  };
}
