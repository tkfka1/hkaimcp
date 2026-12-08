import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Grok Bot routine webhooks (https://docs.grok.com/grok-bot/routine-triggers).
 * Header: `X-Grokbot-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`.
 * The secret is any string; the sender creates it and the bot stores it with the routine's `set_sender_secret`.
 */
export const GROK_SIGNATURE_HEADER = 'X-Grokbot-Signature';

export function generateGrokSecret(): string {
  return randomBytes(32).toString('hex');
}

function digest(secret: string, timestamp: string, body: string | Buffer): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
}

/** Unix seconds default to now. */
export function signGrokWebhook(secret: string, body: string | Buffer, timestamp = Math.floor(Date.now() / 1000)): string {
  const t = String(timestamp);
  return `t=${t},v1=${digest(secret, t, body).toString('hex')}`;
}

export interface GrokVerifyOptions {
  /** Seconds a timestamp may differ from now. Default 300. */
  toleranceSec?: number;
  now?: number;
}

/** Verify a header value against one or more secrets (old and new during a rotation). */
export function verifyGrokWebhook(
  header: string | undefined,
  body: string | Buffer,
  secrets: string | readonly string[],
  { toleranceSec = 300, now = Date.now() }: GrokVerifyOptions = {},
): boolean {
  const signed = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!signed?.[1] || !signed[2] || Math.abs(now / 1000 - Number(signed[1])) > toleranceSec) return false;
  const given = Buffer.from(signed[2], 'hex');
  const t = signed[1];
  return (typeof secrets === 'string' ? [secrets] : secrets).some((secret) => secret && timingSafeEqual(given, digest(secret, t, body)));
}
