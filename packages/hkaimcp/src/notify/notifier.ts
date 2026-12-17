import { randomUUID } from 'node:crypto';
import { HkaimcpError } from '../errors.ts';
import {
  type EventDefinition,
  eventOccurrence,
  listEvents,
  parseSubscribeParams,
  refreshBefore,
  subscriptionId,
  usesFinalEvents,
  verifyCallback,
} from '../events/index.ts';
import { getProvider, grok, mcpEvents, type PushProvider } from '../providers/index.ts';
import { generateWebhookSecret } from '../signing/standard-webhooks.ts';
import { type AddressPolicy, parseCallbackUrl } from '../webhooks/address.ts';
import { type PostOptions, postWebhook, resolveDestination } from '../webhooks/post.ts';
import { defaultRetryPolicy, deliveryOutcome, type RetryPolicy, retryDelay } from '../webhooks/retry.ts';
import type { NotifyDelivery, NotifyEvent, NotifyStore, NotifyTarget, ReaderSettings } from './store.ts';

const STANDARD = 'mcp-events';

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
  /**
   * How long a delivery taken by `deliverDue` stays with this process (stores with `claimDue`). Longer than one send
   * (8 s timeout by default). Default 60 s.
   */
  leaseMs?: number;
  /** Most targets one owner may have (webhooks, subscriptions, providers). Default 20. */
  maxTargets?: number;
  /**
   * Build what a target receives for an event (tests included). Default: the event's payload and text.
   * Use it to keep private content out of webhook bodies, or to send a different shape to MCP events subscribers.
   */
  format?: (event: NotifyEvent, target: NotifyTarget) => { payload: unknown; text?: string };
  /** Whether a target takes an event, on top of its `events` list (e.g. kinds the owner turned off). Default: yes. */
  accept?: (event: NotifyEvent, target: NotifyTarget) => boolean;
  /** Extra headers on every delivery (e.g. a User-Agent). Signature and auth headers always win. */
  headers?: Record<string, string>;
  /** Called after every delivery attempt by `deliverDue` (e.g. to write an activity log). Errors are ignored. */
  onDelivery?: (attempt: {
    target: NotifyTarget;
    event: NotifyEvent;
    status: number;
    outcome: 'delivered' | 'retry' | 'failed';
    attempts: number;
  }) => void | Promise<void>;
}

export interface TargetView {
  id: string;
  kind: NotifyTarget['kind'];
  provider: string;
  label: string | null;
  url: string;
  events: string[] | null;
  testedAt: string | null;
  paused: boolean;
  meta: Record<string, unknown> | null;
  createdAt: string;
  expiresAt?: string;
  lastDelivery?: DeliveryView;
}

export interface DeliveryView extends NotifyDelivery {
  /** The event type, or `test` for test notifications. */
  type: string | null;
  /** When the event happened. */
  createdAt: string;
}

const iso = (ms = Date.now()) => new Date(ms).toISOString();
/** On a subscription's `meta`: the client uses the final events extension (SEP-3415), not ChatGPT's draft. */
const FINAL_EVENTS = 'finalEvents';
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
  const leaseMs = options.leaseMs ?? 60_000;
  const maxTargets = options.maxTargets ?? 20;

  const providerOf = (target: Pick<NotifyTarget, 'provider'>): PushProvider => {
    const provider = getProvider(target.provider);
    if (!provider || provider.delivery !== 'push') throw new NotifyError(`Unknown provider ${target.provider}`);
    return provider;
  };

  /** MCP events subscribers get an event occurrence with the payload as `data`; other targets the payload itself. */
  const defaultBody = (event: NotifyEvent, target: NotifyTarget): unknown =>
    target.kind === 'subscription' ? eventOccurrence({ ...event, data: event.payload as Record<string, unknown> }) : event.payload;

  const send = async (target: NotifyTarget, event: NotifyEvent, deliveryId?: string) => {
    const shaped: { payload: unknown; text?: string } = options.format?.(event, target) ?? { payload: defaultBody(event, target) };
    // ChatGPT expects webhook-id to be the event id; the final extension forbids that and wants one per message.
    const messageId = deliveryId && target.meta?.[FINAL_EVENTS] ? `msg_${deliveryId}` : event.id;
    const request = providerOf(target).request(
      { id: target.id, secret: target.secret, previousSecret: target.previousSecret, previousSecretUntil: target.previousSecretUntil },
      { id: messageId, payload: shaped.payload, text: shaped.text ?? event.text },
    );
    try {
      return (await postWebhook(target.url, request.body, { ...options.headers, ...request.headers }, post)).status;
    } catch {
      return 0;
    }
  };

  /** A test notification, already read so polling clients never see it. */
  const testEvent = (owner: string): NotifyEvent => {
    const id = `test_${randomUUID()}`;
    const at = iso();
    return {
      id,
      owner,
      type: 'test',
      payload: { id, type: 'test', service: options.serviceName },
      text: `${options.serviceName}: notification test`,
      createdAt: at,
      readAt: at,
    };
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

  const withType = async (delivery: NotifyDelivery): Promise<DeliveryView> => {
    const event = await store.getEvent(delivery.eventId);
    return { ...delivery, type: event?.type ?? null, createdAt: event?.createdAt ?? delivery.updatedAt };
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
      paused: target.paused ?? false,
      meta: target.meta ?? null,
      createdAt: target.createdAt,
      ...(target.expiresAt !== null && { expiresAt: iso(target.expiresAt) }),
      ...(last && { lastDelivery: await withType(last) }),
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

  /** Refuse a new target past `maxTargets`; replacing an existing id is always fine. */
  const ensureRoom = async (owner: string, id: string) => {
    if (await store.getTarget(id)) return;
    if ((await store.listTargets(owner)).length >= maxTargets) throw new NotifyError(`At most ${maxTargets} notification targets`);
  };

  /** Keep a test in the delivery history. */
  const recordTest = async (target: NotifyTarget, event: NotifyEvent, status: number) => {
    const deliveryId = randomUUID();
    await store.addEvent(event, [
      {
        id: deliveryId,
        owner: target.owner,
        eventId: event.id,
        targetId: target.id,
        attempts: 1,
        dueAt: Date.now(),
        state: ok(status) ? 'delivered' : 'failed',
        lastStatus: status || null,
        updatedAt: iso(),
      },
    ]);
    return deliveryId;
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
    async emit(
      owner: string,
      type: string,
      data: Record<string, unknown> = {},
      text = type,
      { dedupe }: { dedupe?: string | undefined } = {},
    ): Promise<string | null> {
      const id = randomUUID();
      const now = Date.now();
      const payload = { id, type, ...data, createdAt: iso(now) };
      const event: NotifyEvent = { id, owner, type, payload, text, createdAt: iso(now), readAt: null, dedupe: dedupe ?? null };
      const targets = (await store.receivers(owner, type, now)).filter(
        (target) => !target.paused && (options.accept?.(event, target) ?? true),
      );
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
      return (await store.addEvent(event, deliveries)) === false ? null : id;
    },

    /** Send what is due. `start` runs this on a timer; tests call it directly. Returns how many were tried. */
    async deliverDue(limit = 20): Promise<number> {
      if (running) return 0;
      running = true;
      try {
        // With claimDue (built-in stores), take one delivery at a time under a lease, so several processes can deliver
        // without sending the same one twice. Without it, read the due list (one process only).
        const next = async (): Promise<NotifyDelivery[]> => {
          const now = Date.now();
          return store.claimDue ? store.claimDue(now, 1, now + leaseMs) : [];
        };
        const due = store.claimDue ? [] : await store.dueDeliveries(Date.now(), limit);
        let sent = 0;
        for (let i = 0; i < limit; i++) {
          const delivery = store.claimDue ? (await next())[0] : due[i];
          if (!delivery) break;
          sent++;
          const target = await store.getTarget(delivery.targetId);
          const event = await store.getEvent(delivery.eventId);
          const attempts = delivery.attempts + 1;
          let status = 0;
          if (target && event) status = await send(target, event, delivery.id);
          const outcome = target && event ? deliveryOutcome(status, attempts, retry) : 'failed';
          await store.updateDelivery(delivery.id, {
            attempts,
            state: outcome === 'retry' ? 'queued' : outcome,
            dueAt: Date.now() + (outcome === 'retry' ? retryDelay(attempts, retry) : 0),
            lastStatus: status || null,
            updatedAt: iso(),
          });
          if (target && event && options.onDelivery) {
            try {
              await options.onDelivery({ target, event, status, outcome, attempts });
            } catch (error) {
              console.error('hkaimcp: onDelivery failed', error);
            }
          }
        }
        return sent;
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
        meta?: Record<string, unknown> | null | undefined;
      },
    ) {
      const provider = getProvider(input.provider);
      if (!provider || provider.delivery !== 'push' || input.provider === ('grok' as string))
        throw new NotifyError('Use paseo, bearer or discord');
      const url = await checkUrl(input.url);
      const secret = input.secret ?? '';
      provider.validateSecret(secret);
      const id = manualId(owner, input.provider);
      await ensureRoom(owner, id);
      await store.saveTarget(
        blank(owner, id, {
          kind: 'manual',
          provider: input.provider,
          url,
          secret,
          label: input.label ?? null,
          events: checkEvents(input.events),
          meta: input.meta ?? null,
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
        const message = testEvent(owner);
        const status = await send(candidate, message);
        if (!ok(status)) return { status, testedAt: null };
        const testedAt = iso();
        const saved = await store.getTarget(candidate.id);
        if (!saved) await ensureRoom(owner, candidate.id);
        await store.saveTarget({
          ...candidate,
          label: pending.label ?? saved?.label ?? null,
          events: saved?.events ?? null,
          meta: saved?.meta ?? null,
          verifiedAt: testedAt,
        });
        await store.setGrokPending(owner, null);
        const deliveryId = await recordTest(candidate, message, status);
        return { status, testedAt, deliveryId };
      }
      const target = await resolveTarget(owner, input);
      if (target.paused) throw new NotifyError('This notification target is paused; resume it first');
      const message = testEvent(owner);
      const status = await send(target, message);
      const deliveryId = await recordTest(target, message, status);
      if (!ok(status)) return { status, testedAt: target.verifiedAt, deliveryId };
      const testedAt = iso();
      await store.saveTarget({ ...target, verifiedAt: testedAt });
      return { status, testedAt, deliveryId };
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

    /** Recent deliveries (newest first) with their event type, for a settings screen. */
    async deliveries(owner: string, input: { targetId?: string; limit?: number } = {}): Promise<DeliveryView[]> {
      const rows = await store.deliveries(owner, {
        ...(input.targetId && { targetId: input.targetId }),
        limit: Math.min(input.limit ?? 20, 100),
      });
      return Promise.all(rows.map(withType));
    },

    /** Label, pause or attach service data to any of the owner's targets. */
    async configure(
      owner: string,
      id: string,
      input: { label?: string | null | undefined; paused?: boolean | undefined; meta?: Record<string, unknown> | null | undefined },
    ) {
      const target = await ownTarget(owner, id);
      const next: NotifyTarget = {
        ...target,
        ...(input.label !== undefined && { label: input.label }),
        ...(input.paused !== undefined && { paused: input.paused }),
        ...(input.meta !== undefined && { meta: input.meta }),
      };
      await store.saveTarget(next);
      return view(owner, next);
    },

    /** MCP events (OpenAI dots): prove the callback owns the secret, then store the subscription. */
    async subscribe(owner: string, subscriber: string, params: unknown) {
      const sub = parseSubscribeParams(params, { names: eventNames, policy });
      // An event without an inputSchema takes no arguments; ignoring them would send events the client filtered out.
      if (Object.keys(sub.arguments).length && !options.events.find((event) => event.name === sub.name)?.inputSchema)
        throw new NotifyError(`${sub.name} takes no arguments`);
      const id = subscriptionId(`${owner}\n${subscriber}`, sub.url, sub.name, sub.arguments);
      const final = usesFinalEvents(params);
      const saved = await store.getTarget(id);
      if (!saved) await ensureRoom(owner, id);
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
          meta:
            final || Object.keys(sub.arguments).length
              ? { ...(final && { [FINAL_EVENTS]: true }), ...(Object.keys(sub.arguments).length && { arguments: sub.arguments }) }
              : null,
          verifiedAt,
          expiresAt: Date.parse(expires),
          createdAt: saved?.createdAt ?? iso(),
        }),
      );
      return { id, refreshBefore: expires, cursor: null, truncated: false };
    },

    async unsubscribe(owner: string, subscriber: string, params: unknown) {
      const sub = parseSubscribeParams(params, { names: eventNames, policy, requireSecret: false });
      const id = subscriptionId(`${owner}\n${subscriber}`, sub.url, sub.name, sub.arguments);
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

    /**
     * An owner-managed webhook; many per owner. The default provider signs with Standard Webhooks and
     * returns its generated secret once. grok, paseo, bearer and discord take the platform's key instead.
     */
    async addWebhook(
      owner: string,
      input: {
        url: string;
        provider?: string | undefined;
        label?: string | undefined;
        events?: string[] | null | undefined;
        secret?: string | undefined;
        meta?: Record<string, unknown> | null | undefined;
      },
    ) {
      const providerId = input.provider ?? STANDARD;
      const provider = getProvider(providerId);
      if (!provider || provider.delivery !== 'push') throw new NotifyError(`Unknown provider ${providerId}`);
      const url = await checkUrl(input.url);
      const secret = providerId === STANDARD ? (input.secret ?? generateWebhookSecret()) : (input.secret ?? '');
      provider.validateSecret(secret);
      const target = blank(owner, `wh_${randomUUID()}`, {
        kind: 'webhook',
        provider: providerId,
        url,
        secret,
        label: input.label ?? null,
        events: checkEvents(input.events),
        meta: input.meta ?? null,
      });
      await ensureRoom(owner, target.id);
      await store.saveTarget(target);
      return { ...(await view(owner, target)), ...(providerId === STANDARD && { secret }) };
    },

    /**
     * Change an owner-managed webhook. A new URL must pass a test again. `secret` replaces a platform key
     * (grok, paseo, bearer); `rotateSecret` issues a new Standard Webhooks secret and signs with both for five minutes.
     */
    async updateWebhook(
      owner: string,
      id: string,
      input: {
        url?: string | undefined;
        label?: string | undefined;
        events?: string[] | null | undefined;
        secret?: string | undefined;
        rotateSecret?: boolean | undefined;
      },
    ) {
      const target = await ownTarget(owner, id);
      if (target.kind !== 'webhook') throw new NotifyError('Only owner-managed webhooks can be edited here');
      const next = { ...target };
      if (input.url !== undefined && input.url !== target.url) Object.assign(next, { url: await checkUrl(input.url), verifiedAt: null });
      if (input.label !== undefined) next.label = input.label;
      if (input.events !== undefined) next.events = checkEvents(input.events);
      if (input.secret !== undefined) {
        if (target.provider === STANDARD) throw new NotifyError('Use rotateSecret for a signed webhook');
        providerOf(target).validateSecret(input.secret);
        next.secret = input.secret;
      }
      let secret: string | undefined;
      if (input.rotateSecret) {
        if (target.provider !== STANDARD) throw new NotifyError('Only signed webhooks have a generated secret');
        secret = generateWebhookSecret();
        Object.assign(next, { previousSecret: target.secret, previousSecretUntil: Date.now() + SECRET_OVERLAP_MS, secret });
      }
      await store.saveTarget(next);
      return { ...(await view(owner, next)), ...(secret && { secret }) };
    },

    /** One of the owner's events (e.g. for a tool that reads a notification by the id in an id-only body). */
    async getEvent(owner: string, id: string): Promise<NotifyEvent | undefined> {
      const event = await store.getEvent(id);
      return event && event.owner === owner ? event : undefined;
    },

    /** The owner's events, newest first, each with its deliveries. */
    async history(owner: string, input: { limit?: number | undefined } = {}) {
      const events = await store.recentEvents(owner, Math.min(Math.max(input.limit ?? 50, 1), 200));
      return Promise.all(
        events.map(async (event) => ({ ...event, deliveries: await store.deliveries(owner, { eventId: event.id, limit: 50 }) })),
      );
    },

    /** What a polling reader (an MCP connection) chose to receive, or the default (everything). */
    async getReader(owner: string, reader: string): Promise<ReaderSettings> {
      return (await store.getReader?.(owner, reader)) ?? { owner, reader, events: null, meta: null, updatedAt: '' };
    },

    /**
     * Choose what list_unread_activity gives this reader: `events` (names, null or empty for all) and the service's
     * own `meta` (e.g. auto-trading profiles). Fields left out keep their value.
     */
    async configureReader(
      owner: string,
      reader: string,
      input: { events?: string[] | null | undefined; meta?: Record<string, unknown> | null | undefined },
    ): Promise<ReaderSettings> {
      if (!store.getReader || !store.saveReader) throw new NotifyError('This store cannot keep reader settings');
      const current = (await store.getReader(owner, reader)) ?? { owner, reader, events: null, meta: null, updatedAt: '' };
      const next: ReaderSettings = {
        owner,
        reader,
        events: input.events !== undefined ? checkEvents(input.events) : current.events,
        meta: input.meta !== undefined ? input.meta : current.meta,
        updatedAt: iso(),
      };
      await store.saveReader(next);
      return next;
    },

    /** Forget a reader's choices and place (e.g. when its connection is revoked). */
    async removeReader(owner: string, reader: string): Promise<void> {
      await store.removeReader?.(owner, reader);
    },

    /**
     * For polling clients (Meta Muse scheduled tasks): the owner's unread events, oldest first.
     *
     * With a `reader` (the MCP connection, e.g. `grant:<id>`) each reader keeps its own place: it gets every event
     * once, and another app reading does not hide events from it. The place moves on every call, whatever `markRead`
     * says (Meta Muse calls with `markRead: false`); `markRead` only sets the owner-wide read mark. A reader's first call
     * starts at `since` (default one day back). Without a reader, or with a store that has no read positions, it is the
     * owner-wide unread list and `markRead: false` only peeks.
     *
     * `types` and `filter` choose which events to return; events left out still count as passed for that reader.
     */
    async unread(
      owner: string,
      input: {
        limit?: number | undefined;
        markRead?: boolean | undefined;
        reader?: string | null | undefined;
        types?: string[] | undefined;
        filter?: ((event: NotifyEvent) => boolean) | undefined;
        since?: string | undefined;
      } = {},
    ) {
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
      const want = (event: NotifyEvent) =>
        event.type !== 'test' && (!input.types?.length || input.types.includes(event.type)) && (input.filter?.(event) ?? true);
      const view = (rows: NotifyEvent[]): Array<Record<string, unknown> & { text: string }> =>
        rows.map((row) => ({ ...row.payload, text: row.text }));
      const markRead = async (rows: NotifyEvent[]) => {
        if ((input.markRead ?? true) && rows.length)
          await store.markRead(
            rows.map((row) => row.id),
            iso(),
          );
      };
      if (!input.reader || !store.getReadPosition || !store.setReadPosition) {
        const filtered = Boolean(input.types?.length || input.filter);
        const rows = (await store.unread(owner, filtered ? 500 : limit)).filter(want).slice(0, limit);
        await markRead(rows);
        return { events: view(rows), more: rows.length === limit };
      }
      const position = await store.getReadPosition(owner, input.reader);
      // What this reader chose to receive (configureReader), on top of the types asked for in this call.
      const saved = (await store.getReader?.(owner, input.reader))?.events ?? null;
      // Compare times, not strings: services write createdAt as `…Z` or `…+00:00`, with or without milliseconds.
      const time = (value: string) => Date.parse(value) || 0;
      const since = time(position?.at ?? input.since ?? iso(Date.now() - 86_400_000));
      const seen = new Set(position?.ids ?? []);
      // Newest first from the store; reversed it is oldest first, and events of the same time in the order they were added.
      const fresh = (await store.recentEvents(owner, 1000))
        .filter((event) => event.type !== 'test')
        .filter((event) => time(event.createdAt) > since || (time(event.createdAt) === since && !seen.has(event.id)))
        .reverse();
      const wanted = fresh.filter((event) => (!saved || saved.includes(event.type)) && want(event));
      const rows = wanted.slice(0, limit);
      const more = wanted.length > limit;
      await markRead(rows);
      if (fresh.length) {
        // Everything shown, and everything left out before it, is passed. With more to come, stop at the last shown.
        const upto = (more ? rows.at(-1) : fresh.at(-1)) as NotifyEvent;
        const at = time(upto.createdAt);
        const same = fresh
          .slice(0, fresh.indexOf(upto) + 1)
          .filter((event) => time(event.createdAt) === at)
          .map((event) => event.id);
        await store.setReadPosition(owner, input.reader, {
          at: iso(at),
          ids: position && at === since ? [...seen, ...same] : same,
          updatedAt: iso(),
        });
      }
      return { events: view(rows), more };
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
