import { HkaimcpError } from '../errors.ts';
import { getUrl, type PostOptions } from '../webhooks/post.ts';

/**
 * OAuth Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document, MCP 2025-11-25):
 * the client_id is an HTTPS URL, and the document at that URL describes the client. No registration needed.
 */
export interface ClientMetadataDocumentOptions extends Pick<PostOptions, 'policy' | 'lookup' | 'transport' | 'timeoutMs'> {
  /** Cache a document at least this long, whatever its Cache-Control says. Default 300 s. */
  minCacheSec?: number;
  /** And at most this long. Default 86 400 s. */
  maxCacheSec?: number;
}

export interface ClientMetadataDocument {
  clientId: string;
  name: string | null;
  redirectUris: string[];
  scope: string | null;
  document: Record<string, unknown>;
  /** Unix seconds until which the document may be used without fetching it again. */
  expiresAt: number;
}

export class ClientMetadataError extends Error {}

/** An HTTPS URL with a path, no fragment, no credentials and no dot segments. */
export function isClientIdUrl(value: string): boolean {
  if (!/^https:\/\//i.test(value) || value.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.pathname === '/' || url.href !== value) return false;
  // new URL() already removed dot segments, so href !== value catches them; check the raw path too.
  return !value
    .slice(url.origin.length)
    .split(/[/?]/)
    .some((segment) => segment === '.' || segment === '..' || segment.toLowerCase() === '%2e' || segment.toLowerCase() === '%2e%2e');
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

function maxAge(cacheControl: string | undefined): number | null {
  if (!cacheControl) return null;
  if (/\b(no-store|no-cache)\b/i.test(cacheControl)) return 0;
  const match = /\bmax-age\s*=\s*(\d+)/i.exec(cacheControl);
  return match ? Number(match[1]) : null;
}

/**
 * Fetch and check a client ID metadata document. `isRedirectAllowed` applies the server's redirect URI rules.
 * Throws `ClientMetadataError` with a message fit to show on the authorization error page.
 */
export async function fetchClientMetadataDocument(
  clientId: string,
  isRedirectAllowed: (uri: unknown) => boolean,
  now: number,
  options: ClientMetadataDocumentOptions = {},
): Promise<ClientMetadataDocument> {
  if (!isClientIdUrl(clientId)) throw new ClientMetadataError('client_id is not a valid client ID metadata document URL');
  let response: Awaited<ReturnType<typeof getUrl>>;
  try {
    response = await getUrl(clientId, { Accept: 'application/json' }, { maxResponseBytes: 5_120, ...options });
  } catch (error) {
    const reason =
      error instanceof HkaimcpError
        ? error.code === 'response_too_large'
          ? 'it is larger than 5 KB'
          : error.code === 'timeout'
            ? 'it did not load in time'
            : 'its address is not allowed'
        : 'it could not be loaded';
    throw new ClientMetadataError(`The client's metadata document was refused: ${reason}`);
  }
  if (response.status !== 200) throw new ClientMetadataError(`The client's metadata document answered HTTP ${response.status}`);
  let document: unknown;
  try {
    document = JSON.parse(response.body);
  } catch {
    throw new ClientMetadataError("The client's metadata document is not JSON");
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document))
    throw new ClientMetadataError("The client's metadata document is not a JSON object");
  const doc = document as Record<string, unknown>;
  if (doc.client_id !== clientId) throw new ClientMetadataError("The document's client_id is not its own URL");
  if ('client_secret' in doc || 'client_secret_expires_at' in doc)
    throw new ClientMetadataError('A client metadata document cannot carry a client secret');
  const method = doc.token_endpoint_auth_method ?? 'none';
  if (method !== 'none') throw new ClientMetadataError('Only public clients (token_endpoint_auth_method none) are supported');
  const uris = doc.redirect_uris;
  if (!strings(uris) || uris.length < 1 || uris.length > 10 || !uris.every(isRedirectAllowed))
    throw new ClientMetadataError('The document needs 1 to 10 allowed redirect_uris');
  const grantTypes = doc.grant_types ?? ['authorization_code'];
  if (!strings(grantTypes) || !grantTypes.every((type) => type === 'authorization_code' || type === 'refresh_token'))
    throw new ClientMetadataError('Only authorization_code and refresh_token grants are supported');
  const responseTypes = doc.response_types ?? ['code'];
  if (!strings(responseTypes) || responseTypes.some((type) => type !== 'code'))
    throw new ClientMetadataError('Only the code response type is supported');
  const min = options.minCacheSec ?? 300;
  const max = options.maxCacheSec ?? 86_400;
  const age = Math.min(Math.max(maxAge(response.headers?.['cache-control']) ?? 3_600, min), max);
  return {
    clientId,
    name: typeof doc.client_name === 'string' ? doc.client_name.slice(0, 100) : null,
    redirectUris: uris,
    scope: typeof doc.scope === 'string' ? doc.scope : null,
    document: doc,
    expiresAt: now + age,
  };
}
