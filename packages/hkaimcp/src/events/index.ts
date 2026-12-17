import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { HkaimcpError } from '../errors.ts';
import { parseWebhookSecret, signStandardWebhook } from '../signing/standard-webhooks.ts';
import { type AddressPolicy, parseCallbackUrl } from '../webhooks/address.ts';
import { type PostOptions, postWebhook } from '../webhooks/post.ts';

/**
 * Server side of the MCP events extension (`events/list`, `events/subscribe`, `events/unsubscribe`), webhook delivery.
 *
 * Two versions are in use. ChatGPT (OpenAI dots) follows the draft: https://developers.openai.com/plugins/build/mcp-events.
 * The final extension is SEP-3415: https://github.com/modelcontextprotocol/ext-events. They differ in the error codes and
 * in `webhook-id`, so the server answers in the version the client declares (`usesFinalEvents`), the draft otherwise.
 */

/** The extension's identifier in `capabilities.extensions` (SEP-3415). */
export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
/** JSON-RPC error code for a callback that failed verification, in the draft ChatGPT uses. */
export const VERIFICATION_FAILED = -32015;
/** JSON-RPC error codes of the final extension (SEP-3415). */
export const EVENTS_ERROR = {
  notFound: -32023,
  forbidden: -32024,
  resourceExhausted: -32025,
  unsupported: -32026,
  callbackEndpoint: -32027,
} as const;

/** Whether the request comes from a client that declares the final extension in its per-request capabilities. */
export function usesFinalEvents(params: unknown): boolean {
  const at = (value: unknown, key: string) => (isObject(value) ? value[key] : undefined);
  const capabilities = at(at(params, '_meta'), 'io.modelcontextprotocol/clientCapabilities');
  return isObject(at(at(capabilities, 'extensions'), EVENTS_EXTENSION));
}

/** The body of a webhook event delivery: an `EventOccurrence`. A top-level `type` would mark a control message instead. */
export function eventOccurrence(event: { id: string; type: string; createdAt: string; data: Record<string, unknown> }) {
  return { eventId: event.id, name: event.type, timestamp: event.createdAt, data: event.data, cursor: null };
}
/** Subscriptions expire unless the client subscribes again within this time. */
export const MAX_SUBSCRIPTION_TTL_MS = 7 * 24 * 60 * 60_000;

export interface EventDefinition {
  name: string;
  description: string;
  /** JSON Schema of the event payload. */
  payloadSchema: object;
  /** JSON Schema of subscription `arguments`. Defaults to an empty object. */
  inputSchema?: object;
}

const emptyObject = { type: 'object', properties: {}, additionalProperties: false } as const;

/** Result for `events/list`. */
export function listEvents(events: readonly EventDefinition[]) {
  return {
    events: events.map(({ name, description, payloadSchema, inputSchema }) => ({
      name,
      description,
      delivery: ['webhook'],
      inputSchema: inputSchema ?? emptyObject,
      payloadSchema,
    })),
  };
}

export interface Subscription {
  name: string;
  arguments: Record<string, unknown>;
  url: URL;
  secret: string;
  ttlMs: number | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const invalid = (message: string) => new HkaimcpError('invalid_url', message);

/**
 * Validate `events/subscribe` (or `events/unsubscribe` with `requireSecret: false`) params.
 * `names` limits the event names a client may use.
 */
export function parseSubscribeParams(
  params: unknown,
  { names, policy = 'public', requireSecret = true }: { names: readonly string[]; policy?: AddressPolicy; requireSecret?: boolean },
): Subscription {
  if (!isObject(params)) throw invalid('Expected an object');
  const { name, arguments: args = {}, delivery, ttlMs = null } = params;
  if (typeof name !== 'string' || !names.includes(name)) throw invalid('Unknown event name');
  if (!isObject(args)) throw invalid('arguments must be an object');
  // The final extension's events/unsubscribe has only delivery.url; the draft also sends the mode.
  if (!isObject(delivery) || (delivery.mode !== 'webhook' && (requireSecret || delivery.mode !== undefined)))
    throw invalid('delivery.mode must be webhook');
  if (ttlMs !== null && (typeof ttlMs !== 'number' || !Number.isInteger(ttlMs) || ttlMs < 0))
    throw invalid('ttlMs must be a non-negative integer');
  const secret = requireSecret || delivery.secret !== undefined ? delivery.secret : '';
  if (typeof secret !== 'string' || secret.length > 128) throw new HkaimcpError('invalid_secret', 'delivery.secret is required');
  if (requireSecret) parseWebhookSecret(secret);
  return { name, arguments: args, url: parseCallbackUrl(delivery.url, policy), secret, ttlMs };
}

/** JSON with sorted object keys, so equal arguments give equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? 'null';
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`;
}

/** A stable subscription id for the same subscriber, callback, event and arguments. */
export function subscriptionId(subscriber: string, url: URL | string, name: string, args: Record<string, unknown> = {}): string {
  const key: unknown[] = [subscriber, String(url), name];
  if (Object.keys(args).length) key.push(canonical(args));
  return `sub_${createHash('sha256').update(JSON.stringify(key)).digest('hex')}`;
}

/** When the subscription expires: the requested TTL, clamped to between one minute and seven days. */
export function refreshBefore(ttlMs: number | null, now = Date.now()): string {
  return new Date(now + Math.max(60_000, Math.min(ttlMs ?? MAX_SUBSCRIPTION_TTL_MS, MAX_SUBSCRIPTION_TTL_MS))).toISOString();
}

/**
 * Prove the subscriber owns the callback: POST a signed `{type: "verification", challenge}` and expect the challenge back.
 * Throws `challenge_failed` or `timeout`; map either to JSON-RPC error `VERIFICATION_FAILED` with `{ reason }`.
 */
export async function verifyCallback(
  subscription: Pick<Subscription, 'url' | 'secret'> & { id: string },
  options: PostOptions = {},
): Promise<void> {
  const challenge = randomUUID();
  const body = JSON.stringify({ type: 'verification', challenge });
  const headers = {
    ...signStandardWebhook({ id: `verify_${randomUUID()}`, body, secrets: [subscription.secret] }),
    'X-MCP-Subscription-Id': subscription.id,
  };
  let returned: Buffer;
  try {
    const response = await postWebhook(subscription.url, body, headers, options);
    if (response.status < 200 || response.status >= 300) throw new Error(`Callback answered ${response.status}`);
    returned = Buffer.from(String((JSON.parse(response.body) as { challenge?: unknown }).challenge ?? ''));
  } catch (error) {
    // A refused URL or address, or a timeout, keeps its own code; anything else is a failed challenge.
    if (error instanceof HkaimcpError && error.code !== 'response_too_large') throw error;
    throw new HkaimcpError('challenge_failed', 'Webhook verification failed', { cause: error });
  }
  const expected = Buffer.from(challenge);
  if (returned.length !== expected.length || !timingSafeEqual(returned, expected)) {
    throw new HkaimcpError('challenge_failed', 'Webhook verification failed');
  }
}
