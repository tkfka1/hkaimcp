import { randomUUID } from 'node:crypto';
import { HkaimcpError } from '../errors.ts';
import { type EventDefinition, listEvents, parseSubscribeParams, refreshBefore, subscriptionId, verifyCallback } from '../events/index.ts';
import { getProvider, grok, mcpEvents, type PushProvider } from '../providers/index.ts';
import { generateWebhookSecret } from '../signing/standard-webhooks.ts';
import { type AddressPolicy, parseCallbackUrl } from '../webhooks/address.ts';
import { type PostOptions, postWebhook, resolveDestination } from '../webhooks/post.ts';
import { defaultRetryPolicy, deliveryOutcome, type RetryPolicy, retryDelay } from '../webhooks/retry.ts';
import type { NotifyDelivery, NotifyStore, NotifyTarget } from './store.ts';

/** Providers an agent or the owner sets up directly (one each per owner). OpenAI dots uses `events/subscribe`. */
export const MANUAL_PROVIDERS = ['grok', 'paseo', 'bearer', 'discord'] as const;
export type ManualProvider = (typeof MANUAL_PROVIDERS)[number];

/** A mistake the caller can fix (unknown target, missing setup…). The message is safe to show to an agent. */
export class NotifyError extends Error {
  override readonly name = 'NotifyError';
}

export interface NotifierOptions {
  store: NotifyStore;
  /** Events the service emits; `events/list` returns them and subscriptions must name one. */
  events: EventDefinition[];
  /** Shown in test notifications. */
  serviceName: string;
  /** `public` for hosted services, `local` for apps on the user's machine. Default `public`. */
  policy?: AddressPolicy;
  /** Overrides for `postWebhook` (tests route requests to a local server). */
  post?: PostOptions;
  retry?: RetryPolicy;
}

export interface TargetView {
  id: string;
  kind: NotifyTarget['kind'];
  provider: string;
  label: string | null;
  url: string;
  events: string[] | null;
  testedAt: string | null;
  expiresAt?: string;
  lastDelivery?: { status: number | null; state: string; at: string };
}

const iso = (ms = Date.now()) => new Date(ms).toISOString();
const SECRET_OVERLAP_MS = 5 * 60_000;
const VERIFIED_FOR_MS = 6 * 60 * 60_000;
const manualId = (owner: string, provider: string) => `${provider}:${owner}`;
const ok = (status: number) => status >= 200 && status < 300;

/**
 * Notifications to agents, per owner: an outbox with retries, Grok Bot routines (with key replacement),
 * Paseo Hub / Bearer / Discord webhooks, MCP events subscriptions (OpenAI dots), owner-managed signed webhooks,
 * and unread activity for polling clients (Meta Muse).
 */
export function createNotifier(options: NotifierOptions) {
  const { store } = options;
  const policy = options.policy ?? 'public';
  const post: PostOptions = { policy, ...options.post };
  const retry = options.retry ?? defaultRetryPolicy;
  const eventNames = options.events.map((event) => event.name);

  const providerOf = (target: Pick<NotifyTarget, 'provider'>): PushProvider => {
    const provider = getProvider(target.provider);
    if (!provider || provider.delivery !== 'push') throw new NotifyError(`Unknown provider ${target.provider}`);
    return provider;
  };

  const send = async (target: NotifyTarget, message: { id: string; payload: unknown; text: string }) => {
    const request = providerOf(target).request(
      { id: target.id, secret: target.secret, previousSecret: target.previousSecret, previousSecretUntil: target.previousSecretUntil },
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
    return { id, payload: { id, type: 'test', service: options.serviceName }, text: `${options.serviceName}: notification test` };
  };

  /** Check the URL and where it resolves when it is saved, so a bad URL fails right away. */
  const checkUrl = async (value: string) => {
    const url = parseCallbackUrl(value, policy);
    await resolveDestination(url, { policy, ...(post.lookup && { lookup: post.lookup }) });
    return url.href;
  };

  const ownTarget = async (owner: string, id: string) => {
    const target = await store.getTarget(id);
    if (!target || target.owner !== owner) throw new NotifyError('No such notification target');
    return target;
  };

  const resolveTarget = async (owner: string, ref: { provider?: string | undefined; targetId?: string | undefined }) => {
    if (ref.targetId) return ownTarget(owner, ref.targetId);
    if (!ref.provider) throw new NotifyError('Give a provider or a target id');
    const target = await store.getTarget(manualId(owner, ref.provider));
    if (!target) throw new NotifyError(ref.provider === 'grok' ? 'Call prepare_grok_webhook first' : 'Call set_notification_webhook first');
    return target;
  };

  const view = async (owner: string, target: NotifyTarget): Promise<TargetView> => {
    const [last] = await store.deliveries(owner, { targetId: target.id, limit: 1 });
    return {
      id: target.id,
      kind: target.kind,
      provider: target.provider,
      label: target.label,
      url: target.url,
      events: target.events,
      testedAt: target.verifiedAt,
      ...(target.expiresAt !== null && { expiresAt: iso(target.expiresAt) }),
      ...(last && { lastDelivery: { status: last.lastStatus, state: last.state, at: last.updatedAt } }),
    };
  };

  const blank = (owner: string, id: string, rest: Partial<NotifyTarget> & Pick<NotifyTarget, 'kind' | 'provider' | 'url' | 'secret'>) =>
    ({
      id,
      owner,
      label: null,
      previousSecret: null,
      previousSecretUntil: null,
      events: null,
      subscriber: null,
      verifiedAt: null,
      expiresAt: null,
      createdAt: iso(),
      ...rest,
    }) satisfies NotifyTarget;

  const checkEvents = (events: string[] | null | undefined) => {
    if (events && events.some((name) => !eventNames.includes(name))) throw new NotifyError(`Unknown event; use ${eventNames.join(', ')}`);
    return events && events.length ? [...new Set(events)] : null;
  };

  let timer: NodeJS.Timeout | undefined;
  let running = false;

  const notifier = {
    /** Result for `events/list`. */
    events: () => listEvents(options.events),

    /**
     * Record an event for the owner and queue it for every verified target that takes it.
     * `data` is merged into the payload `{ id, type, ...data, createdAt }`; `text` is the one-line summary.
     */
    async emit(owner: string, type: string, data: Record<string, unknown> = {}, text = type): Promise<string> {
      const id = randomUUID();
      const now = Date.now();
      const payload = { id, type, ...data, createdAt: iso(now) };
      const targets = await store.receivers(owner, type, now);
      const deliveries: NotifyDelivery[] = targets.map((target) => ({
        id: randomUUID(),
        owner,
        eventId: id,
        targetId: target.id,
        attempts: 0,
        dueAt: now,
        state: 'queued',
        lastStatus: null,
        updatedAt: iso(now),
      }));
      await store.addEvent({ id, owner, type, payload, text, createdAt: iso(now), readAt: null }, deliveries);
      return id;
    },

    /** Send what is due. `start` runs this on a timer; tests call it directly. Returns how many were tried. */
    async deliverDue(limit = 20): Promise<number> {
      if (running) return 0;
      running = true;
      try {
        const due = await store.dueDeliveries(Date.now(), limit);
        for (const delivery of due) {
          const target = await store.getTarget(delivery.targetId);
          const event = await store.getEvent(delivery.eventId);
          const attempts = delivery.attempts + 1;
          let status = 0;
          if (target && event) status = await send(target, { id: event.id, payload: event.payload, text: event.text });
          const outcome = target && event ? deliveryOutcome(status, attempts, retry) : 'failed';
          await store.updateDelivery(delivery.id, {
            attempts,
            state: outcome === 'retry' ? 'queued' : outcome,
            dueAt: Date.now() + (outcome === 'retry' ? retryDelay(attempts, retry) : 0),
            lastStatus: status || null,
            updatedAt: iso(),
          });
        }
        return due.length;
      } finally {
        running = false;
      }
    },

    start(intervalMs = 2000) {
      timer ??= setInterval(
        () => void notifier.deliverDue().catch((error) => console.error('hkaimcp: delivery failed', error)),
        intervalMs,
      );
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },

    /** Drop events older than `days` (nothing queued) and expired subscriptions. Returns events removed. */
    purge: (days = 30) => store.purge(iso(Date.now() - days * 86_400_000), Date.now()),

    /** Remove all of an owner's targets, events and deliveries (e.g. a deleted profile). */
    removeOwner: (owner: string) => store.removeOwner(owner),

    /** Where notifications go, for `get_notification_webhook` and settings screens. */
    async status(owner: string) {
      const targets = await store.listTargets(owner);
      const pending = await store.getGrokPending(owner);
      return {
        targets: await Promise.all(targets.map((target) => view(owner, target))),
        ...(pending && { grokReplacement: { replacementId: pending.id, url: pending.url } }),
        events: eventNames,
      };
    },

    /**
     * Grok Bot: this service makes the key, the bot stores it with the routine's set_sender_secret, and the first
     * successful test switches deliveries to the new routine. Asking again for the same routine returns the same key.
     */
    async prepareGrok(owner: string, input: { url: string; rotateSecret?: boolean | undefined; label?: string | undefined }) {
      const url = await checkUrl(input.url);
      const steps = [
        'Pass senderSecret to the Grok routine’s set_sender_secret operation without showing it in chat.',
        'Then call test_notification_webhook with provider grok and the replacementId if one was returned.',
      ];
      const saved = await store.getTarget(manualId(owner, 'grok'));
      if (saved && saved.url === url && !input.rotateSecret) return { url, testedAt: saved.verifiedAt, senderSecret: saved.secret, steps };
      const pending = await store.getGrokPending(owner);
      if (pending && pending.url === url && !input.rotateSecret) {
        return { url, testedAt: null, replacementId: pending.id, senderSecret: pending.secret, steps };
      }
      const replacement = {
        owner,
        id: randomUUID(),
        url,
        secret: grok.generateSecret?.() ?? '',
        label: input.label ?? null,
        createdAt: iso(),
      };
      await store.setGrokPending(owner, replacement);
      return { url, testedAt: null, replacementId: replacement.id, senderSecret: replacement.secret, steps };
    },

    /** Paseo Hub, any Bearer trigger, or Discord: the platform gives the URL (and key). Test it before it receives events. */
    async setWebhook(
      owner: string,
      input: {
        provider: Exclude<ManualProvider, 'grok'>;
        url: string;
        secret?: string | undefined;
        label?: string | undefined;
        events?: string[] | null | undefined;
      },
    ) {
      const provider = getProvider(input.provider);
      if (!provider || provider.delivery !== 'push' || input.provider === ('grok' as string))
        throw new NotifyError('Use paseo, bearer or discord');
      const url = await checkUrl(input.url);
      const secret = input.secret ?? '';
      provider.validateSecret(secret);
      const id = manualId(owner, input.provider);
      await store.saveTarget(
        blank(owner, id, {
          kind: 'manual',
          provider: input.provider,
          url,
          secret,
          label: input.label ?? null,
          events: checkEvents(input.events),
        }),
      );
      return {
        id,
        provider: input.provider,
        url,
        testedAt: null,
        next: 'Call test_notification_webhook to start receiving notifications.',
      };
    },

    /** Send a test. A 2xx marks the target verified, or applies a pending Grok replacement. */
    async test(owner: string, input: { provider?: string | undefined; targetId?: string | undefined; replacementId?: string | undefined }) {
      if (input.replacementId) {
        const pending = await store.getGrokPending(owner);
        if ((input.provider && input.provider !== 'grok') || !pending || pending.id !== input.replacementId) {
          throw new NotifyError('No matching Grok replacement');
        }
        const candidate = blank(owner, manualId(owner, 'grok'), {
          kind: 'manual',
          provider: 'grok',
          url: pending.url,
          secret: pending.secret,
        });
        const status = await send(candidate, testMessage());
        if (!ok(status)) return { status, testedAt: null };
        const testedAt = iso();
        const saved = await store.getTarget(candidate.id);
        await store.saveTarget({
          ...candidate,
          label: pending.label ?? saved?.label ?? null,
          events: saved?.events ?? null,
          verifiedAt: testedAt,
        });
        await store.setGrokPending(owner, null);
        return { status, testedAt };
      }
      const target = await resolveTarget(owner, input);
      const status = await send(target, testMessage());
      if (!ok(status)) return { status, testedAt: target.verifiedAt };
      const testedAt = iso();
      await store.saveTarget({ ...target, verifiedAt: testedAt });
      return { status, testedAt };
    },

    /** Stop sending to a provider or target. */
    async remove(owner: string, input: { provider?: string | undefined; targetId?: string | undefined }) {
      if (input.provider === 'grok' && !input.targetId) await store.setGrokPending(owner, null);
      const id = input.targetId ?? (input.provider ? manualId(owner, input.provider) : '');
      const target = id ? await store.getTarget(id) : undefined;
      if (!target || target.owner !== owner) return { removed: false };
      await store.deleteTarget(target.id);
      return { removed: true };
    },

    /** Deliveries that gave up (permanent error or too many tries), newest first. */
    async failures(
      owner: string,
      input: { provider?: string | undefined; targetId?: string | undefined; limit?: number | undefined } = {},
    ) {
      const rows = await store.deliveries(owner, { state: 'failed', limit: Math.min(input.limit ?? 20, 100) * 3 });
      const result = [];
      for (const row of rows) {
        const target = await store.getTarget(row.targetId);
        if (input.targetId && row.targetId !== input.targetId) continue;
        if (input.provider && target?.provider !== input.provider) continue;
        const event = await store.getEvent(row.eventId);
        result.push({
          failureId: row.id,
          targetId: row.targetId,
          provider: target?.provider ?? null,
          type: event?.type ?? null,
          status: row.lastStatus,
          attempts: row.attempts,
          failedAt: row.updatedAt,
        });
        if (result.length >= (input.limit ?? 20)) break;
      }
      return { failures: result };
    },

    /** Queue a failed delivery again. */
    async retry(owner: string, failureId: string) {
      const queued = await store.retryDelivery(owner, failureId, Date.now());
      if (!queued) throw new NotifyError('No such failed notification');
      return { queued };
    },

    /** Recent deliveries for a settings screen. */
    deliveries: (owner: string, input: { targetId?: string; limit?: number } = {}) =>
      store.deliveries(owner, { ...(input.targetId && { targetId: input.targetId }), limit: Math.min(input.limit ?? 20, 100) }),

    /** MCP events (OpenAI dots): prove the callback owns the secret, then store the subscription. */
    async subscribe(owner: string, subscriber: string, params: unknown) {
      const sub = parseSubscribeParams(params, { names: eventNames, policy });
      const id = subscriptionId(`${owner}\n${subscriber}`, sub.url, sub.name);
      const saved = await store.getTarget(id);
      const fresh = saved?.secret === sub.secret && saved.verifiedAt && Date.parse(saved.verifiedAt) > Date.now() - VERIFIED_FOR_MS;
      let verifiedAt = fresh ? saved.verifiedAt : null;
      if (!verifiedAt) {
        await verifyCallback({ id, url: sub.url, secret: sub.secret }, post);
        verifiedAt = iso();
      }
      const expires = refreshBefore(sub.ttlMs);
      const rotated = saved && saved.secret !== sub.secret;
      await store.saveTarget(
        blank(owner, id, {
          kind: 'subscription',
          provider: mcpEvents.id,
          url: sub.url.href,
          secret: sub.secret,
          previousSecret: rotated ? saved.secret : (saved?.previousSecret ?? null),
          previousSecretUntil: rotated ? Date.now() + SECRET_OVERLAP_MS : (saved?.previousSecretUntil ?? null),
          events: [sub.name],
          subscriber,
          verifiedAt,
          expiresAt: Date.parse(expires),
          createdAt: saved?.createdAt ?? iso(),
        }),
      );
      return { id, refreshBefore: expires, cursor: null, truncated: false };
    },

    async unsubscribe(owner: string, subscriber: string, params: unknown) {
      const sub = parseSubscribeParams(params, { names: eventNames, policy, requireSecret: false });
      const id = subscriptionId(`${owner}\n${subscriber}`, sub.url, sub.name);
      const target = await store.getTarget(id);
      if (target && target.owner === owner && target.subscriber === subscriber) await store.deleteTarget(id);
      return {};
    },

    /** Remove the subscriptions a connection made (call when its key or grant is revoked). */
    async removeSubscriber(owner: string, subscriber: string) {
      for (const target of await store.listTargets(owner)) {
        if (target.kind === 'subscription' && target.subscriber === subscriber) await store.deleteTarget(target.id);
      }
    },

    /** Owner-managed signed webhook (Standard Webhooks). Returns the secret once. */
    async addWebhook(
      owner: string,
      input: { url: string; label?: string | undefined; events?: string[] | null | undefined; secret?: string | undefined },
    ) {
      const url = await checkUrl(input.url);
      const secret = input.secret ?? generateWebhookSecret();
      mcpEvents.validateSecret(secret);
      const target = blank(owner, `wh_${randomUUID()}`, {
        kind: 'webhook',
        provider: mcpEvents.id,
        url,
        secret,
        label: input.label ?? null,
        events: checkEvents(input.events),
      });
      await store.saveTarget(target);
      return { ...(await view(owner, target)), secret };
    },

    /** Change a signed webhook. `rotateSecret` issues a new secret and signs with both for five minutes. */
    async updateWebhook(
      owner: string,
      id: string,
      input: {
        url?: string | undefined;
        label?: string | undefined;
        events?: string[] | null | undefined;
        rotateSecret?: boolean | undefined;
      },
    ) {
      const target = await ownTarget(owner, id);
      if (target.kind !== 'webhook') throw new NotifyError('Only signed webhooks can be edited here');
      const next = { ...target };
      if (input.url !== undefined && input.url !== target.url) Object.assign(next, { url: await checkUrl(input.url), verifiedAt: null });
      if (input.label !== undefined) next.label = input.label;
      if (input.events !== undefined) next.events = checkEvents(input.events);
      let secret: string | undefined;
      if (input.rotateSecret) {
        secret = generateWebhookSecret();
        Object.assign(next, { previousSecret: target.secret, previousSecretUntil: Date.now() + SECRET_OVERLAP_MS, secret });
      }
      await store.saveTarget(next);
      return { ...(await view(owner, next)), ...(secret && { secret }) };
    },

    /** For polling clients (Meta Muse scheduled tasks): the owner's unread events, oldest first. */
    async unread(owner: string, input: { limit?: number | undefined; markRead?: boolean | undefined } = {}) {
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
      const rows = await store.unread(owner, limit);
      if (input.markRead ?? true)
        await store.markRead(
          rows.map((row) => row.id),
          iso(),
        );
      const events: Array<Record<string, unknown> & { text: string }> = rows.map((row) => ({ ...row.payload, text: row.text }));
      return { events, more: rows.length === limit };
    },
  };
  return notifier;
}

export type Notifier = ReturnType<typeof createNotifier>;

/** A message an agent can act on, or undefined for unexpected errors (log those). */
export function describeError(error: unknown): string | undefined {
  if (error instanceof NotifyError) return error.message;
  if (error instanceof HkaimcpError) return `${error.code}: ${error.message}`;
  return undefined;
}
