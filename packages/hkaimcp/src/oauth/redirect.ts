/**
 * Redirect URIs follow RFC 8252: HTTPS for web clients, loopback HTTP for local tools such as CLIs,
 * and a private-use scheme such as `cursor://` for installed apps.
 */
export type RedirectKind = 'web' | 'loopback' | 'app';

const loopbackHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);
const blockedSchemes = new Set([
  'http:',
  'javascript:',
  'data:',
  'file:',
  'blob:',
  'about:',
  'vbscript:',
  'filesystem:',
  'view-source:',
  'ws:',
  'wss:',
  'ftp:',
  'intent:',
  'chrome:',
  'mailto:',
  'tel:',
  'sms:',
]);

export function redirectKind(url: URL): RedirectKind | undefined {
  if (url.protocol === 'https:') return 'web';
  if (url.protocol === 'http:' && loopbackHosts.has(url.hostname)) return 'loopback';
  if (/^[a-z][a-z0-9+.-]{1,40}:$/.test(url.protocol) && !blockedSchemes.has(url.protocol)) return 'app';
  return undefined;
}

/** What a person sees as the destination on the consent screen: the host, "local app", or "<scheme> app". */
export function redirectLabel(url: URL): string {
  const kind = redirectKind(url);
  if (kind === 'loopback') return 'local app';
  if (kind === 'app') return `${url.protocol.slice(0, -1)} app`;
  return url.hostname;
}

/** Whether a URI may be registered. `blockedOrigins` should include your own web and MCP origins. */
export function isValidRedirectUri(value: unknown, blockedOrigins: readonly string[] = []): value is string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return Boolean(
    redirectKind(url) && !url.username && !url.password && !url.hash && url.hostname.length <= 253 && !blockedOrigins.includes(url.origin),
  );
}
