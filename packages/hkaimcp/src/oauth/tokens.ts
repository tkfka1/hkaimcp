import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** `<prefix>_<kind>_<43 base64url chars>`; the prefix makes leaked tokens easy to spot and scan for. */
export function generateToken(prefix: string, kind: 'at' | 'rt' | 'ac' | 'cs' | 'key'): string {
  return `${prefix}_${kind}_${randomBytes(32).toString('base64url')}`;
}

export function isToken(value: string, prefix: string, kind: string): boolean {
  return value.length === prefix.length + kind.length + 45 && value.startsWith(`${prefix}_${kind}_`) && /^[A-Za-z0-9_-]+$/.test(value);
}

/** Tokens are stored only as SHA-256 hex. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** PKCE S256: base64url(SHA-256(verifier)). */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Read `Authorization: Bearer <token>`. */
export function bearerToken(header: string | null | undefined): string | undefined {
  return /^Bearer ([\x21-\x7e]{1,512})$/i.exec(header ?? '')?.[1];
}
