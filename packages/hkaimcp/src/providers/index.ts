import { HkaimcpError } from '../errors.ts';
import { GROK_SIGNATURE_HEADER, generateGrokSecret, signGrokWebhook } from '../signing/grok.ts';
import { generateWebhookSecret, parseWebhookSecret, signStandardWebhook } from '../signing/standard-webhooks.ts';

/** A saved delivery target. `previousSecret` is also signed with until `previousSecretUntil` (ms) during a rotation. */
export interface Target {
  id: string;
  secret: string;
  previousSecret?: string | null;
  previousSecretUntil?: number | null;
}

/** One notification. `id` doubles as the idempotency key; `text` is the human summary used by chat providers. */
export interface Message {
  id: string;
  payload: unknown;
  text?: string;
}

export interface OutgoingRequest {
  body: string;
  headers: Record<string, string>;
}

interface Base {
  id: string;
  label: string;
  docs: string;
}

/** The service sends HTTP requests to the agent platform. */
export interface PushProvider extends Base {
  delivery: 'push';
  /** Who creates the secret: the service (`sender`) or the agent platform (`receiver`). */
  secretFrom: 'sender' | 'receiver';
  generateSecret?(): string;
  /** Throws `invalid_secret` when the platform's secret has the wrong form. */
  validateSecret(secret: string): void;
  request(target: Target, message: Message, now?: number): OutgoingRequest;
}

/** The agent platform calls the MCP server on a schedule; nothing is pushed. */
export interface PollProvider extends Base {
  delivery: 'poll';
}

export type Provider = PushProvider | PollProvider;

const printable = /^[\x21-\x7e]{1,512}$/;
const anySecret = (secret: string) => {
  if (!printable.test(secret)) throw new HkaimcpError('invalid_secret', 'Secret must be 1 to 512 printable ASCII characters');
};
const json = (message: Message) => JSON.stringify(message.payload);
const secretsOf = (target: Target, now: number) =>
  target.previousSecret && (target.previousSecretUntil ?? 0) > now ? [target.secret, target.previousSecret] : [target.secret];

/** Grok Bot routine trigger. The service makes the secret; the bot stores it with `set_sender_secret`. */
export const grok: PushProvider = {
  id: 'grok',
  label: 'Grok Bot',
  docs: 'https://docs.grok.com/grok-bot/routine-triggers',
  delivery: 'push',
  secretFrom: 'sender',
  generateSecret: generateGrokSecret,
  validateSecret: anySecret,
  request(target, message, now = Date.now()) {
    const body = json(message);
    return {
      body,
      headers: { [GROK_SIGNATURE_HEADER]: signGrokWebhook(target.secret, body, Math.floor(now / 1000)), 'Idempotency-Key': message.id },
    };
  },
};

/** Any trigger that takes `Authorization: Bearer <key>`, such as Paseo Hub's `webhook.received`. */
export const bearer: PushProvider = {
  id: 'bearer',
  label: 'Bearer webhook',
  docs: 'https://paseo.sh/docs/hub/triggers/webhooks',
  delivery: 'push',
  secretFrom: 'receiver',
  validateSecret: anySecret,
  request(target, message) {
    return { body: json(message), headers: { Authorization: `Bearer ${target.secret}`, 'Idempotency-Key': message.id } };
  },
};

export const paseo: PushProvider = { ...bearer, id: 'paseo', label: 'Paseo Hub' };

/** Discord channel webhook. The URL is the secret, so `secret` is unused. Sends `text` (or the JSON) as content. */
export const discord: PushProvider = {
  id: 'discord',
  label: 'Discord',
  docs: 'https://discord.com/developers/docs/resources/webhook#execute-webhook',
  delivery: 'push',
  secretFrom: 'receiver',
  validateSecret: () => {},
  request(_target, message) {
    const content = (message.text ?? json(message)).slice(0, 2000);
    return { body: JSON.stringify({ content, allowed_mentions: { parse: [] } }), headers: {} };
  },
};

/**
 * MCP events subscribers (OpenAI dots and other clients of the MCP events extension).
 * The client sends a `whsec_` secret in `events/subscribe`; deliveries use Standard Webhooks signatures.
 */
export const mcpEvents: PushProvider = {
  id: 'mcp-events',
  label: 'MCP events (OpenAI dots)',
  docs: 'https://developers.openai.com/plugins/build/mcp-events',
  delivery: 'push',
  secretFrom: 'receiver',
  generateSecret: generateWebhookSecret,
  validateSecret: (secret) => void parseWebhookSecret(secret),
  request(target, message, now = Date.now()) {
    const body = json(message);
    const signed = signStandardWebhook({ id: message.id, body, secrets: secretsOf(target, now), timestamp: Math.floor(now / 1000) });
    return { body, headers: { ...signed, 'X-MCP-Subscription-Id': target.id } };
  },
};

/** Meta Muse: add the remote MCP URL as a custom connector and have a scheduled task read unread activity. */
export const muse: PollProvider = {
  id: 'muse',
  label: 'Meta Muse',
  docs: 'https://www.meta.com/help/superintelligence/',
  delivery: 'poll',
};

export const providers = { grok, bearer, paseo, discord, 'mcp-events': mcpEvents, muse } as const;

/**
 * What the owner tells an app that cannot receive webhooks (Meta Muse) so it checks on a schedule. Muse does not read
 * MCP instructions and treats tool results as data, so this has to come from the person: show it on the consent page
 * and next to the connection. Unread events stay until read, so nothing between two checks is lost.
 */
export function pollRequest(
  serviceName: string,
  { minutes = 30, what, language = 'ko' }: { minutes?: number; what?: string; language?: 'ko' | 'en' } = {},
): string {
  if (language === 'en') {
    return `Every ${minutes} minutes, check ${what ?? 'new notifications'} with list_unread_activity on the ${serviceName} connector and tell me if there is anything new.`;
  }
  const thing = what ?? '새 알림';
  const last = thing.charCodeAt(thing.length - 1);
  // 을 after a final consonant, 를 after a vowel; 을(를) when the last letter is not Hangul.
  const particle = last >= 0xac00 && last <= 0xd7a3 ? ((last - 0xac00) % 28 ? '을' : '를') : '을(를)';
  return `${minutes}분마다 ${serviceName} 커넥터의 list_unread_activity로 ${thing}${particle} 확인하고, 있으면 알려 줘`;
}
export type ProviderId = keyof typeof providers;

export function getProvider(id: string): Provider | undefined {
  return Object.hasOwn(providers, id) ? providers[id as ProviderId] : undefined;
}

/**
 * Guess the agent platform from an OAuth client: only to tailor instructions, never to grant anything.
 * Grok Bot runs on Cursor's agent platform, so its connector returns to cursor.com.
 * Meta Muse is recognised by a muse.ai / meta.ai / meta.com redirect or client ID document. Names are not used: any
 * client can call itself anything, and the result may be shown on the consent page.
 */
export function detectClient(redirectUri: string, client: { clientId?: string | null } = {}): 'grok' | 'muse' | undefined {
  const hostOf = (value: string | null | undefined) => {
    if (!value) return '';
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      return '';
    }
  };
  const on = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);
  const redirectHost = hostOf(redirectUri);
  if (on(redirectHost, 'cursor.com')) return 'grok';
  const hosts = [redirectHost, hostOf(client.clientId)];
  if (hosts.some((host) => on(host, 'muse.ai') || on(host, 'meta.ai') || on(host, 'meta.com'))) return 'muse';
  return undefined;
}
