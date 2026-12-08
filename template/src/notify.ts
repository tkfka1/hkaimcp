import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  type AddressPolicy,
  deliveryOutcome,
  type EventDefinition,
  getProvider,
  grok,
  HkaimcpError,
  listEvents,
  type PostOptions,
  type PushProvider,
  parseCallbackUrl,
  parseSubscribeParams,
  postWebhook,
  refreshBefore,
  resolveDestination,
  retryDelay,
  subscriptionId,
  verifyCallback,
} from 'hkaimcp';

/** Events this service emits. Agents subscribe to these names (OpenAI dots) or poll them (Meta Muse). */
export const EVENTS: EventDefinition[] = [
  {
    name: 'note.created',
    description: 'A note was added.',
    payloadSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, type: { const: 'note.created' }, noteId: { type: 'string' }, title: { type: 'string' } },
      required: ['id', 'type', 'noteId'],
    },
  },
  {
    name: 'note.deleted',
    description: 'A note was deleted.',
    payloadSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, type: { const: 'note.deleted' }, noteId: { type: 'string' }, title: { type: 'string' } },
      required: ['id', 'type', 'noteId'],
    },
  },
];
const eventNames = EVENTS.map((event) => event.name);

/** Webhook providers set up by hand or by an agent; dots uses `events/subscribe` instead. */
export const MANUAL_PROVIDERS = ['grok', 'paseo', 'bearer', 'discord'] as const;
export type ManualProvider = (typeof MANUAL_PROVIDERS)[number];

export class NotifyError extends Error {}

interface TargetRow {
  id: string;
  provider: string;
  url: string;
  secret: string;
  previous_secret: string | null;
  previous_until: number | null;
  event: string | null;
  subscriber: string | null;
  verified_at: string | null;
  expires_at: number | null;
  created_at: string;
}

interface EventRow {
  id: string;
  type: string;
  payload: string;
  text: string;
  created_at: string;
  read_at: string | null;
}

export interface NotifierOptions {
  serviceName: string;
  policy: AddressPolicy;
  /** Overrides for `postWebhook` (tests route requests to a local server). */
  post?: PostOptions;
}

const iso = (ms = Date.now()) => new Date(ms).toISOString();
const SECRET_OVERLAP_MS = 5 * 60_000;
const VERIFIED_FOR_MS = 6 * 60 * 60_000;

export function createNotifier(db: DatabaseSync, options: NotifierOptions) {
  const post: PostOptions = { policy: options.policy, ...options.post };
  const q = {
    target: db.prepare('SELECT * FROM targets WHERE id = ?'),
    targets: db.prepare('SELECT * FROM targets ORDER BY provider, created_at'),
    receivers: db.prepare(
      'SELECT id FROM targets WHERE verified_at IS NOT NULL AND (event IS NULL OR event = ?) AND (expires_at IS NULL OR expires_at > ?)',
    ),
    upsertManual: db.prepare(`INSERT INTO targets (id, provider, url, secret, verified_at, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET url = excluded.url, secret = excluded.secret, verified_at = excluded.verified_at,
      previous_secret = NULL, previous_until = NULL`),
    verify: db.prepare('UPDATE targets SET verified_at = ? WHERE id = ? AND url = ? AND secret = ?'),
    removeTarget: db.prepare('DELETE FROM targets WHERE id = ?'),
    insertEvent: db.prepare('INSERT INTO events (id, type, payload, text, created_at) VALUES (?, ?, ?, ?, ?)'),
    event: db.prepare('SELECT * FROM events WHERE id = ?'),
    unread: db.prepare('SELECT * FROM events WHERE read_at IS NULL ORDER BY created_at, rowid LIMIT ?'),
    markRead: db.prepare('UPDATE events SET read_at = ? WHERE id = ? AND read_at IS NULL'),
    enqueue: db.prepare("INSERT INTO deliveries (id, event_id, target_id, due_at, state, updated_at) VALUES (?, ?, ?, ?, 'queued', ?)"),
    due: db.prepare("SELECT * FROM deliveries WHERE state = 'queued' AND due_at <= ? ORDER BY due_at LIMIT 20"),
    finish: db.prepare('UPDATE deliveries SET attempts = ?, state = ?, due_at = ?, last_status = ?, updated_at = ? WHERE id = ?'),
    failures:
      db.prepare(`SELECT d.id, d.target_id AS targetId, t.provider, e.type, d.attempts, d.last_status AS status, d.updated_at AS failedAt
      FROM deliveries d JOIN events e ON e.id = d.event_id LEFT JOIN targets t ON t.id = d.target_id
      WHERE d.state = 'failed' ORDER BY d.updated_at DESC LIMIT ?`),
    retry: db.prepare("UPDATE deliveries SET state = 'queued', due_at = ?, attempts = 0, updated_at = ? WHERE id = ? AND state = 'failed'"),
    pendingGrok: db.prepare('SELECT * FROM grok_replacements LIMIT 1'),
    clearGrok: db.prepare('DELETE FROM grok_replacements'),
    saveGrok: db.prepare('INSERT INTO grok_replacements (id, url, secret, created_at) VALUES (?, ?, ?, ?)'),
    upsertSub: db.prepare(`INSERT INTO targets (id, provider, url, secret, event, subscriber, verified_at, expires_at, created_at)
      VALUES (?, 'mcp-events', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        previous_secret = CASE WHEN targets.secret <> excluded.secret THEN targets.secret ELSE targets.previous_secret END,
        previous_until = CASE WHEN targets.secret <> excluded.secret THEN ? ELSE targets.previous_until END,
        secret = excluded.secret, verified_at = excluded.verified_at, expires_at = excluded.expires_at`),
    removeSub: db.prepare("DELETE FROM targets WHERE id = ? AND provider = 'mcp-events' AND subscriber = ?"),
    purgeEvents: db.prepare(
      "DELETE FROM events WHERE created_at < ? AND id NOT IN (SELECT event_id FROM deliveries WHERE state = 'queued')",
    ),
    purgeSubs: db.prepare("DELETE FROM targets WHERE provider = 'mcp-events' AND expires_at <= ?"),
  };

  const send = async (
    provider: PushProvider,
    target: Pick<TargetRow, 'id' | 'url' | 'secret' | 'previous_secret' | 'previous_until'>,
    message: { id: string; payload: unknown; text: string },
  ) => {
    const request = provider.request(
      { id: target.id, secret: target.secret, previousSecret: target.previous_secret, previousSecretUntil: target.previous_until },
      message,
    );
    try {
      return (await postWebhook(target.url, request.body, request.headers, post)).status;
    } catch {
      return 0;
    }
  };

  const testMessage = () => {
    const id = `test_${randomUUID()}`;
    return { id, payload: { id, type: 'test', service: options.serviceName }, text: `${options.serviceName} 알림 연결 테스트` };
  };

  const view = (row: TargetRow) => ({
    id: row.id,
    provider: row.provider,
    url: row.url,
    event: row.event,
    testedAt: row.verified_at,
    ...(row.expires_at && { expiresAt: iso(row.expires_at) }),
  });

  /** Fail when saving, not on the first delivery: check the URL and where it resolves now. */
  const checkUrl = async (value: string) => {
    const url = parseCallbackUrl(value, options.policy);
    await resolveDestination(url, { policy: options.policy, ...(post.lookup && { lookup: post.lookup }) });
    return url.href;
  };

  let timer: NodeJS.Timeout | undefined;
  let running = false;

  const notifier = {
    events: () => listEvents(EVENTS),

    /** Record an event and queue it for every verified target that wants it. */
    emit(type: string, data: Record<string, unknown>, text: string): string {
      const id = randomUUID();
      const now = Date.now();
      const payload = { id, type, ...data, createdAt: iso(now) };
      q.insertEvent.run(id, type, JSON.stringify(payload), text, iso(now));
      for (const { id: target } of q.receivers.all(type, now) as { id: string }[]) q.enqueue.run(randomUUID(), id, target, now, iso(now));
      return id;
    },

    /** Send what is due. Runs on a timer; tests call it directly. */
    async deliverDue(): Promise<number> {
      if (running) return 0;
      running = true;
      try {
        const rows = q.due.all(Date.now()) as { id: string; event_id: string; target_id: string; attempts: number }[];
        for (const row of rows) {
          const target = q.target.get(row.target_id) as TargetRow | undefined;
          const event = q.event.get(row.event_id) as EventRow | undefined;
          const provider = target && getProvider(target.provider);
          const attempts = row.attempts + 1;
          if (!target || !event || !provider || provider.delivery !== 'push') {
            q.finish.run(attempts, 'failed', Date.now(), null, iso(), row.id);
            continue;
          }
          const status = await send(provider, target, { id: event.id, payload: JSON.parse(event.payload), text: event.text });
          const outcome = deliveryOutcome(status, attempts);
          const state = outcome === 'retry' ? 'queued' : outcome;
          q.finish.run(attempts, state, Date.now() + (outcome === 'retry' ? retryDelay(attempts) : 0), status || null, iso(), row.id);
        }
        return rows.length;
      } finally {
        running = false;
      }
    },

    start(intervalMs = 2000) {
      timer ??= setInterval(() => void notifier.deliverDue().catch((error) => console.error('delivery failed', error)), intervalMs);
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },

    status() {
      const pending = q.pendingGrok.get() as { id: string; url: string } | undefined;
      return {
        targets: (q.targets.all() as unknown as TargetRow[]).map(view),
        ...(pending && { grokReplacement: { replacementId: pending.id, url: pending.url } }),
      };
    },

    /**
     * Grok Bot: this service makes the key, the bot stores it with the routine's set_sender_secret,
     * and the first successful test switches deliveries to the new routine.
     */
    async prepareGrok(input: { url: string; rotateSecret?: boolean }) {
      const url = await checkUrl(input.url);
      const steps = [
        'Pass senderSecret to the Grok routine’s set_sender_secret operation without showing it in chat.',
        'Then call test_notification_webhook with provider grok' + ' and the replacementId if one was returned.',
      ];
      const saved = q.target.get('grok') as TargetRow | undefined;
      if (saved && saved.url === url && !input.rotateSecret) return { url, testedAt: saved.verified_at, senderSecret: saved.secret, steps };
      const pending = q.pendingGrok.get() as { id: string; url: string; secret: string } | undefined;
      if (pending && pending.url === url && !input.rotateSecret)
        return { url, testedAt: null, replacementId: pending.id, senderSecret: pending.secret, steps };
      const replacement = { id: randomUUID(), secret: grok.generateSecret?.() ?? '' };
      q.clearGrok.run();
      q.saveGrok.run(replacement.id, url, replacement.secret, iso());
      return { url, testedAt: null, replacementId: replacement.id, senderSecret: replacement.secret, steps };
    },

    /** Paseo Hub, any Bearer trigger, or Discord. The platform gives the URL and key. */
    async setWebhook(input: { provider: Exclude<ManualProvider, 'grok'>; url: string; secret?: string }) {
      const provider = getProvider(input.provider) as PushProvider;
      const url = await checkUrl(input.url);
      const secret = input.secret ?? '';
      provider.validateSecret(secret);
      q.upsertManual.run(input.provider, input.provider, url, secret, null, iso());
      return { provider: input.provider, url, testedAt: null, next: 'Call test_notification_webhook to start receiving notifications.' };
    },

    /** Send a test. A 2xx marks the target verified (or applies a pending Grok replacement). */
    async test(input: { provider: ManualProvider; replacementId?: string }) {
      const provider = getProvider(input.provider) as PushProvider;
      if (input.replacementId) {
        const pending = q.pendingGrok.get() as { id: string; url: string; secret: string } | undefined;
        if (input.provider !== 'grok' || !pending || pending.id !== input.replacementId)
          throw new NotifyError('No matching Grok replacement');
        const status = await send(
          provider,
          { id: 'grok', url: pending.url, secret: pending.secret, previous_secret: null, previous_until: null },
          testMessage(),
        );
        if (status < 200 || status >= 300) return { status, testedAt: null };
        const testedAt = iso();
        q.upsertManual.run('grok', 'grok', pending.url, pending.secret, testedAt, testedAt);
        q.clearGrok.run();
        return { status, testedAt };
      }
      const target = q.target.get(input.provider) as TargetRow | undefined;
      if (!target)
        throw new NotifyError(input.provider === 'grok' ? 'Call prepare_grok_webhook first' : 'Call set_notification_webhook first');
      const status = await send(provider, target, testMessage());
      if (status < 200 || status >= 300) return { status, testedAt: target.verified_at };
      const testedAt = iso();
      q.verify.run(testedAt, target.id, target.url, target.secret);
      return { status, testedAt };
    },

    remove(provider: ManualProvider) {
      if (provider === 'grok') q.clearGrok.run();
      return { removed: q.removeTarget.run(provider).changes > 0 };
    },

    failures: (limit = 20) => q.failures.all(Math.min(limit, 100)),
    retry: (id: string) => q.retry.run(Date.now(), iso(), id).changes > 0,

    /** MCP events (OpenAI dots): check the callback owns the secret, then store the subscription. */
    async subscribe(subscriber: string, params: unknown) {
      const sub = parseSubscribeParams(params, { names: eventNames, policy: options.policy });
      const id = subscriptionId(subscriber, sub.url, sub.name);
      const saved = q.target.get(id) as TargetRow | undefined;
      let verifiedAt =
        saved && saved.secret === sub.secret && saved.verified_at && Date.parse(saved.verified_at) > Date.now() - VERIFIED_FOR_MS
          ? saved.verified_at
          : null;
      if (!verifiedAt) {
        await verifyCallback({ id, url: sub.url, secret: sub.secret }, post);
        verifiedAt = iso();
      }
      const expires = refreshBefore(sub.ttlMs);
      q.upsertSub.run(
        id,
        sub.url.href,
        sub.secret,
        sub.name,
        subscriber,
        verifiedAt,
        Date.parse(expires),
        iso(),
        Date.now() + SECRET_OVERLAP_MS,
      );
      return { id, refreshBefore: expires, cursor: null, truncated: false };
    },

    unsubscribe(subscriber: string, params: unknown) {
      const sub = parseSubscribeParams(params, { names: eventNames, policy: options.policy, requireSecret: false });
      q.removeSub.run(subscriptionId(subscriber, sub.url, sub.name), subscriber);
      return {};
    },

    /**
     * Drop events (and their delivery records) older than `days`, and expired MCP events subscriptions.
     * Events still waiting for a retry are kept. Runs hourly from main.ts.
     */
    purge(days = 30) {
      const removed = q.purgeEvents.run(iso(Date.now() - days * 86_400_000)).changes;
      q.purgeSubs.run(Date.now());
      return Number(removed);
    },

    /** For polling clients (Meta Muse scheduled tasks): unread events, oldest first. */
    unread(input: { limit?: number; markRead?: boolean }) {
      const rows = q.unread.all(Math.min(Math.max(input.limit ?? 20, 1), 100)) as unknown as EventRow[];
      if (input.markRead ?? true) for (const row of rows) q.markRead.run(iso(), row.id);
      return { events: rows.map((row) => ({ ...JSON.parse(row.payload), text: row.text })), more: rows.length === (input.limit ?? 20) };
    },
  };
  return notifier;
}

export type Notifier = ReturnType<typeof createNotifier>;

/** Turn library errors into a message an agent can act on. */
export function describeError(error: unknown): string | undefined {
  if (error instanceof NotifyError) return error.message;
  if (error instanceof HkaimcpError) return `${error.code}: ${error.message}`;
  return undefined;
}
