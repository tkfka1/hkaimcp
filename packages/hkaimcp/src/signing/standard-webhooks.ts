import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HkaimcpError } from '../errors.ts';

/**
 * Standard Webhooks (https://www.standardwebhooks.com), used by MCP events subscribers such as OpenAI dots.
 * Secret: `whsec_<base64>` of 24 to 64 bytes. Signature: `v1,<base64 HMAC-SHA256(key, "<id>.<timestamp>.<body>")>`.
 */

/** Decode a `whsec_` secret. Throws `invalid_secret` for a wrong prefix, non-canonical base64, or a key outside 24–64 bytes. */
export function parseWebhookSecret(secret: string): Buffer {
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret)?.[1] ?? '';
  const key = Buffer.from(encoded, 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    throw new HkaimcpError('invalid_secret', 'Webhook secret must be whsec_ followed by a base64 key of 24 to 64 bytes');
  }
  return key;
}

export function generateWebhookSecret(bytes = 32): string {
  return `whsec_${randomBytes(bytes).toString('base64')}`;
}

export interface StandardSignInput {
  id: string;
  body: string;
  /** Sign with each; the receiver accepts any. Put the newest first and keep the old one during a rotation. */
  secrets: readonly string[];
  /** Unix seconds. Defaults to now. */
  timestamp?: number;
}

export function signStandardWebhook({ id, body, secrets, timestamp = Math.floor(Date.now() / 1000) }: StandardSignInput) {
  const t = String(timestamp);
  return {
    'webhook-id': id,
    'webhook-timestamp': t,
    'webhook-signature': secrets
      .map((secret) => `v1,${createHmac('sha256', parseWebhookSecret(secret)).update(`${id}.${t}.${body}`).digest('base64')}`)
      .join(' '),
  };
}

export interface StandardVerifyInput {
  headers: Record<string, string | undefined>;
  body: string;
  secret: string;
  /** Seconds a timestamp may differ from now. Default 300. */
  toleranceSec?: number;
  now?: number;
}

/** Verify a Standard Webhooks request. Header names must be lower case (as in Node and fetch). */
export function verifyStandardWebhook({ headers, body, secret, toleranceSec = 300, now = Date.now() }: StandardVerifyInput): boolean {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signature = headers['webhook-signature'];
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > toleranceSec) return false;
  const expected = createHmac('sha256', parseWebhookSecret(secret)).update(`${id}.${timestamp}.${body}`).digest();
  return signature.split(' ').some((part) => {
    if (!part.startsWith('v1,')) return false;
    const given = Buffer.from(part.slice(3), 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
