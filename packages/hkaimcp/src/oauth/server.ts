import { randomUUID } from 'node:crypto';
import { detectClient } from '../providers/index.ts';
import { type ClientMetadataDocumentOptions, ClientMetadataError, fetchClientMetadataDocument, isClientIdUrl } from './cimd.ts';
import { createRateLimiter, defaultRateLimits, type Limit, type LimitedEndpoint } from './rate-limit.ts';
import { isValidRedirectUri, redirectKind, redirectLabel } from './redirect.ts';
import type { Grant, OAuthClient, OAuthStore, PendingAuthorization } from './store.ts';
import { bearerToken, constantTimeEqual, hashToken, pkceChallenge, tokenFormat } from './tokens.ts';

export interface OAuthServerOptions {
  /** Origin of the host that serves `/mcp` and the OAuth endpoints, e.g. `https://mcp.example.com`. */
  issuer: string;
  /** The protected MCP endpoint, e.g. `https://mcp.example.com/mcp`. */
  resource: string;
  /** Your consent page. The server redirects there with `?request=<id>`; it may be on another origin. */
  consentUrl: string;
  /** Supported scopes and what each allows. */
  scopes: Record<string, string>;
  /** Scopes requested when the client asks for none. Default: all. */
  defaultScopes?: string[];
  store: OAuthStore;
  /** Token prefix, e.g. `hkm` → `hkm_at_…`. Letters and digits only. */
  tokenPrefix?: string;
  /**
   * Full prefixes per token kind, to keep the token format a service already issued (e.g. `{ access: 'ko_',
   * refresh: 'kr_', code: 'kc_' }`), so moving onto hkaimcp does not disconnect anyone. Overrides `tokenPrefix`.
   */
  tokenFormats?: { access?: string; refresh?: string; code?: string; clientSecret?: string };
  resourceName?: string;
  /**
   * More MCP endpoints on this origin that share the sign-in, e.g. one per tenant or connected site (`/kongroo/mcp`).
   * Return its display name (or `{}`) for a URL that exists, `undefined` otherwise; asked again on every use, so an
   * endpoint that goes away stops working at once. A token works only for the endpoint it was approved for: pass the
   * endpoint to `authenticate` and `unauthorized`. `PendingView.resource` says which one the consent page is for.
   */
  extraResources?: (resource: string) => { name?: string } | undefined | Promise<{ name?: string } | undefined>;
  /** Redirect URIs on these origins are refused (your web and MCP origins are added automatically). */
  blockedRedirectOrigins?: string[];
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  /**
   * Per-address limits for /register, /authorize, /token and /revoke. Default: the MCP SDK's
   * (20 registrations an hour, 100 authorizations / 50 token and revoke calls per 15 minutes).
   * Applies only when `handle` is given a `clientAddress`. `false` turns limits off.
   */
  rateLimits?: false | Partial<Record<LimitedEndpoint, Limit | false>>;
  /** Client authentication methods registration accepts. Default: none, client_secret_post, client_secret_basic. */
  authMethods?: Array<'none' | 'client_secret_post' | 'client_secret_basic'>;
  /**
   * Accept OAuth Client ID Metadata Documents (MCP 2025-11-25): a client whose client_id is an HTTPS URL is described
   * by the JSON at that URL, without registering. The server fetches it (public addresses only, 5 KB, cached) and
   * keeps it in the store as a client. Off by default; the store's client ids must allow URLs.
   */
  clientIdMetadataDocuments?: boolean | ClientMetadataDocumentOptions;
  /** Unix seconds; for tests. */
  now?: () => number;
}

export interface AccessInfo {
  subject: string;
  clientId: string;
  grantId: string;
  /** The MCP endpoint the token is for. */
  resource: string;
  scopes: string[];
  expiresAt: number;
  extra: Record<string, unknown> | null;
}

export interface PendingView {
  id: string;
  clientId: string;
  clientName: string | null;
  redirectLabel: string;
  redirectKind: 'web' | 'loopback' | 'app';
  /** A known agent platform, guessed from the redirect URI or client. */
  platform: 'grok' | 'muse' | undefined;
  /** For a client ID metadata document client: the host that published it. Show it so the person knows who asks. */
  clientIdHost: string | null;
  /** The MCP endpoint the client asks for: `resource`, or one of `extraResources`. */
  resource: string;
  scopes: { name: string; description: string }[];
  expiresAt: number;
}

export interface GrantView {
  id: string;
  clientId: string;
  clientName: string | null;
  redirectLabel: string;
  resource: string;
  scopes: string[];
  createdAt: number;
  refreshExpiresAt: number;
  extra: Record<string, unknown> | null;
}

class OAuthError extends Error {
  readonly error: string;
  readonly status: number;
  constructor(error: string, description: string, status = 400) {
    super(description);
    this.error = error;
    this.status = status;
  }
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
  'Access-Control-Max-Age': '86400',
};
const noStore = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors, ...noStore, ...headers } });
}

function oauthError(error: OAuthError): Response {
  const headers: Record<string, string> = error.status === 401 ? { 'WWW-Authenticate': 'Basic realm="oauth"' } : {};
  return json({ error: error.error, error_description: error.message }, error.status, headers);
}

function plainError(status: number, message: string): Response {
  return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...noStore } });
}

const OFFLINE = 'offline_access';
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
const MAX_FORM = 16 * 1024;

async function readLimited(request: Request, limit: number): Promise<string> {
  const text = await request.text();
  if (Buffer.byteLength(text) > limit) throw new OAuthError('invalid_request', 'Request body is too large');
  return text;
}

/**
 * An OAuth 2.1 authorization server for one MCP resource (or several, see `extraResources`), following the MCP authorization spec:
 * RFC 9728 resource metadata, RFC 8414 server metadata, RFC 7591 dynamic registration, PKCE (S256 only),
 * RFC 8707 resource indicators, refresh token rotation and RFC 7009 revocation.
 *
 * Mount `handle` in front of your routes, render your own consent page, and call `approve` or `deny`.
 */
export function createOAuthServer(options: OAuthServerOptions) {
  const issuer = new URL(options.issuer);
  if (issuer.pathname !== '/' || issuer.search || issuer.hash) throw new Error('issuer must be an origin without a path');
  const origin = issuer.origin;
  const resource = new URL(options.resource).href;
  const prefix = options.tokenPrefix ?? 'hkm';
  if (!/^[a-z0-9]{1,16}$/i.test(prefix)) throw new Error('tokenPrefix must be 1 to 16 letters or digits');
  const formats = {
    access: tokenFormat(options.tokenFormats?.access ?? `${prefix}_at_`),
    refresh: tokenFormat(options.tokenFormats?.refresh ?? `${prefix}_rt_`),
    code: tokenFormat(options.tokenFormats?.code ?? `${prefix}_ac_`),
    clientSecret: tokenFormat(options.tokenFormats?.clientSecret ?? `${prefix}_cs_`),
  };
  const supported = Object.keys(options.scopes);
  const defaults = options.defaultScopes ?? supported;
  const { store } = options;
  const accessTtl = options.accessTokenTtlSec ?? 3600;
  const refreshTtl = options.refreshTokenTtlSec ?? 30 * 24 * 3600;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const authMethods = options.authMethods ?? ['none', 'client_secret_post', 'client_secret_basic'];
  // RFC 7591's default is client_secret_basic; a service that does not accept it gets client_secret_post.
  const defaultAuthMethod = authMethods.includes('client_secret_basic') ? 'client_secret_basic' : 'client_secret_post';
  const limiter =
    options.rateLimits === false ? undefined : createRateLimiter({ ...defaultRateLimits, ...options.rateLimits }, () => now() * 1000);
  const limited: Record<string, LimitedEndpoint> = {
    '/register': 'register',
    '/authorize': 'authorize',
    '/token': 'token',
    '/revoke': 'revoke',
  };
  const consentUrl = new URL(options.consentUrl, origin);
  const blocked = [origin, consentUrl.origin, ...(options.blockedRedirectOrigins ?? [])];
  const wellKnown = '/.well-known/oauth-protected-resource';
  const metadataUrl = (of: string) => {
    const { pathname } = new URL(of);
    return `${origin}${wellKnown}${pathname === '/' ? '' : pathname}`;
  };
  const resourceMetadataUrl = metadataUrl(resource);
  const cimd =
    options.clientIdMetadataDocuments === true ? {} : options.clientIdMetadataDocuments ? options.clientIdMetadataDocuments : undefined;

  const describeResource = (url: string, name: string | undefined) => ({
    resource: url,
    authorization_servers: [origin],
    scopes_supported: supported,
    bearer_methods_supported: ['header'],
    ...(name && { resource_name: name }),
  });
  const resourceMetadata = describeResource(resource, options.resourceName);

  /** An endpoint of this server: the main one or an extra one on the same origin, without a query. */
  const findResource = async (url: string): Promise<{ name?: string | undefined } | undefined> => {
    if (url === resource) return { name: options.resourceName };
    const parsed = new URL(url);
    if (!options.extraResources || parsed.origin !== origin || parsed.search || parsed.hash) return undefined;
    return options.extraResources(url);
  };
  const serverMetadata = {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    revocation_endpoint: `${origin}/revoke`,
    scopes_supported: supported,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: authMethods,
    revocation_endpoint_auth_methods_supported: authMethods,
    authorization_response_iss_parameter_supported: true,
    ...(cimd && { client_id_metadata_document_supported: true }),
  };

  const isRegisteredId = (id: string) => /^[0-9a-f-]{36}$/.test(id);

  /**
   * A registered client, or a client ID metadata document client. `fresh` (authorization) fetches the document again
   * once its cache time is over; token and revocation calls use the stored copy, so a grant keeps working.
   */
  async function loadClient(id: string, fresh: boolean): Promise<OAuthClient | undefined> {
    if (isRegisteredId(id)) return store.getClient(id);
    if (!cimd || !isClientIdUrl(id)) return undefined;
    const cached = await store.getClient(id);
    const expiresAt = Number(cached?.metadata?.expiresAt ?? 0);
    if (cached && (!fresh || expiresAt > now())) return cached;
    const doc = await fetchClientMetadataDocument(id, (uri) => isValidRedirectUri(uri, blocked), now(), cimd);
    let scope: string | null = null;
    try {
      scope = parseScopes(doc.scope)?.join(' ') ?? null;
    } catch {
      scope = null; // Unknown scopes in the document: ask for the defaults.
    }
    const client: OAuthClient = {
      id,
      secretHash: null,
      name: doc.name,
      redirectUris: doc.redirectUris,
      authMethod: 'none',
      scope,
      issuedAt: cached?.issuedAt ?? now(),
      metadata: { source: 'client_id_metadata_document', fetchedAt: now(), expiresAt: doc.expiresAt, document: doc.document },
    };
    await store.saveClient(client);
    return client;
  }

  // `offline_access` (asked for by some clients, e.g. ChatGPT) is accepted and kept on the grant, never shown
  // as a permission: refresh tokens are always issued anyway.
  const parseScopes = (value: string | null | undefined, fillDefaults = true): string[] | undefined => {
    if (value == null || value.trim() === '') return undefined;
    const scopes = [...new Set(value.trim().split(/\s+/))];
    if (scopes.some((scope) => scope !== OFFLINE && !supported.includes(scope))) throw new OAuthError('invalid_scope', 'Unsupported scope');
    return scopes.some((scope) => scope !== OFFLINE) || !fillDefaults ? scopes : [...defaults, ...scopes];
  };

  /** The endpoint a `resource` parameter (RFC 8707) names, or `undefined` when the client sent none. */
  const readResource = async (value: string | null): Promise<string | undefined> => {
    if (value === null || value === '') return undefined;
    let given: string;
    try {
      given = new URL(value).href;
    } catch {
      throw new OAuthError('invalid_target', 'Invalid resource');
    }
    if (!(await findResource(given))) throw new OAuthError('invalid_target', 'Unknown resource');
    return given;
  };

  function redirectWith(uri: string, params: Record<string, string | null>): string {
    const url = new URL(uri);
    for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
    url.searchParams.set('iss', origin);
    return url.href;
  }

  // RFC 7591
  async function register(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'invalid_request', error_description: 'Use POST' }, 405);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(await readLimited(request, 12_000));
    } catch (error) {
      if (error instanceof OAuthError) throw error;
      throw new OAuthError('invalid_client_metadata', 'Body must be JSON');
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body))
      throw new OAuthError('invalid_client_metadata', 'Body must be an object');
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every((uri) => isValidRedirectUri(uri, blocked))) {
      throw new OAuthError('invalid_redirect_uri', 'Use 1 to 5 HTTPS, loopback (http://127.0.0.1, localhost) or app-scheme redirect URIs');
    }
    const authMethod = (body.token_endpoint_auth_method ?? defaultAuthMethod) as OAuthClient['authMethod'];
    if (!authMethods.includes(authMethod)) {
      throw new OAuthError('invalid_client_metadata', `token_endpoint_auth_method must be one of ${authMethods.join(', ')}`);
    }
    const grantTypes = body.grant_types ?? ['authorization_code', 'refresh_token'];
    if (!Array.isArray(grantTypes) || !grantTypes.every((type) => type === 'authorization_code' || type === 'refresh_token')) {
      throw new OAuthError('invalid_client_metadata', 'Only authorization_code and refresh_token grants are supported');
    }
    const responseTypes = body.response_types ?? ['code'];
    if (!Array.isArray(responseTypes) || responseTypes.some((type) => type !== 'code')) {
      throw new OAuthError('invalid_client_metadata', 'Only the code response type is supported');
    }
    const scope = typeof body.scope === 'string' ? (parseScopes(body.scope)?.join(' ') ?? null) : null;
    const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : null;
    const secret = authMethod === 'none' ? null : formats.clientSecret.generate();
    const client: OAuthClient = {
      id: randomUUID(),
      secretHash: secret && hashToken(secret),
      name,
      redirectUris: uris as string[],
      authMethod,
      scope,
      issuedAt: now(),
      metadata: body,
    };
    await store.saveClient(client);
    return json(
      {
        ...body,
        client_id: client.id,
        client_id_issued_at: client.issuedAt,
        ...(secret && { client_secret: secret, client_secret_expires_at: 0 }),
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: authMethod,
        grant_types: grantTypes,
        response_types: responseTypes,
        ...(scope && { scope }),
        ...(name && { client_name: name }),
      },
      201,
    );
  }

  async function authorize(request: Request): Promise<Response> {
    const params =
      request.method === 'POST' ? new URLSearchParams(await readLimited(request, MAX_FORM)) : new URL(request.url).searchParams;
    const clientId = params.get('client_id') ?? '';
    let client: OAuthClient | undefined;
    try {
      client = await loadClient(clientId, true);
    } catch (error) {
      if (error instanceof ClientMetadataError) return plainError(400, error.message);
      throw error;
    }
    // Without a valid client and redirect URI, show the error here instead of redirecting (RFC 6749 4.1.2.1).
    if (!client) return plainError(400, 'Unknown client_id. Register the client again.');
    const requested = params.get('redirect_uri');
    const redirectUri = requested ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
    if (!redirectUri || !client.redirectUris.includes(redirectUri))
      return plainError(400, 'redirect_uri does not match the registered URIs.');
    const state = params.get('state');
    const fail = (error: string, description: string) =>
      Response.redirect(redirectWith(redirectUri, { error, error_description: description, state }), 302);
    if (params.get('response_type') !== 'code') return fail('unsupported_response_type', 'Use response_type=code');
    const challenge = params.get('code_challenge') ?? '';
    if (params.get('code_challenge_method') !== 'S256' || !challengePattern.test(challenge)) {
      return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    if (state && Buffer.byteLength(state) > 2000) return fail('invalid_request', 'state is too long');
    let scopes: string[];
    let target: string;
    try {
      target = (await readResource(params.get('resource'))) ?? resource;
      scopes = parseScopes(params.get('scope')) ?? parseScopes(client.scope) ?? defaults;
    } catch (error) {
      if (error instanceof OAuthError) return fail(error.error, error.message);
      throw error;
    }
    const pending: PendingAuthorization = {
      id: randomUUID(),
      clientId: client.id,
      redirectUri,
      state,
      codeChallenge: challenge,
      scopes,
      resource: target,
      expiresAt: now() + 600,
      codeHash: null,
      subject: null,
      grantedScopes: null,
      extra: null,
    };
    await store.savePending(pending);
    const consent = new URL(consentUrl);
    consent.searchParams.set('request', pending.id);
    return new Response(null, { status: 303, headers: { Location: consent.href, ...noStore } });
  }

  async function authenticateClient(params: URLSearchParams, request: Request): Promise<OAuthClient> {
    let id = params.get('client_id');
    let secret = params.get('client_secret');
    const basic = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (basic) {
      const decoded = Buffer.from(basic, 'base64').toString();
      const colon = decoded.indexOf(':');
      if (colon < 0) throw new OAuthError('invalid_client', 'Malformed client credentials', 401);
      id = decodeURIComponent(decoded.slice(0, colon));
      secret = decodeURIComponent(decoded.slice(colon + 1));
    }
    // RFC 6749 5.2: 401 when the client authenticated with the Authorization header, otherwise 400 (as the MCP SDK does).
    const status = basic ? 401 : 400;
    let client: OAuthClient | undefined;
    try {
      client = id ? await loadClient(id, false) : undefined;
    } catch (error) {
      if (error instanceof ClientMetadataError) throw new OAuthError('invalid_client', error.message, status);
      throw error;
    }
    if (!client) throw new OAuthError('invalid_client', 'Unknown client', status);
    if (client.secretHash && !(secret && constantTimeEqual(hashToken(secret), client.secretHash))) {
      throw new OAuthError('invalid_client', 'Client authentication failed', status);
    }
    return client;
  }

  async function issue(grant: Omit<Grant, 'accessHash' | 'accessExpiresAt' | 'refreshHash' | 'refreshExpiresAt'>, rotateFrom?: string) {
    const accessToken = formats.access.generate();
    const refreshToken = formats.refresh.generate();
    const tokens = {
      accessHash: hashToken(accessToken),
      accessExpiresAt: now() + accessTtl,
      refreshHash: hashToken(refreshToken),
      refreshExpiresAt: now() + refreshTtl,
    };
    if (rotateFrom) {
      if (!(await store.rotateRefresh(grant.id, rotateFrom, tokens)))
        throw new OAuthError('invalid_grant', 'Refresh token was already used');
    } else {
      await store.saveGrant({ ...grant, ...tokens });
    }
    return json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: accessTtl,
      refresh_token: refreshToken,
      scope: grant.scopes.join(' '),
    });
  }

  async function token(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'invalid_request', error_description: 'Use POST' }, 405);
    if (!(request.headers.get('content-type') ?? '').includes('application/x-www-form-urlencoded')) {
      throw new OAuthError('invalid_request', 'Use application/x-www-form-urlencoded');
    }
    const params = new URLSearchParams(await readLimited(request, MAX_FORM));
    const client = await authenticateClient(params, request);
    const target = await readResource(params.get('resource'));
    const grantType = params.get('grant_type');

    if (grantType === 'authorization_code') {
      const code = params.get('code') ?? '';
      const verifier = params.get('code_verifier') ?? '';
      if (!formats.code.matches(code)) throw new OAuthError('invalid_grant', 'Invalid authorization code');
      const codeHash = hashToken(code);
      type Approved = PendingAuthorization & { subject: string; grantedScopes: string[] };
      const check = (pending: PendingAuthorization | undefined): Approved => {
        if (!pending || pending.clientId !== client.id || pending.expiresAt <= now() || !pending.subject || !pending.grantedScopes) {
          throw new OAuthError('invalid_grant', 'Authorization code expired or already used');
        }
        if (target !== undefined && target !== pending.resource) {
          throw new OAuthError('invalid_target', 'The code was approved for another resource');
        }
        const redirectUri = params.get('redirect_uri') ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
        if (redirectUri !== pending.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri does not match');
        if (!verifierPattern.test(verifier) || !constantTimeEqual(pkceChallenge(verifier), pending.codeChallenge)) {
          throw new OAuthError('invalid_grant', 'PKCE verification failed');
        }
        return pending as Approved;
      };
      // With findCode, a wrong verifier or client is refused before the code is used up (as the MCP SDK does),
      // so the real client can still exchange it. consumeCode then makes the exchange single-use.
      if (store.findCode) check(await store.findCode(codeHash));
      const pending = check(await store.consumeCode(codeHash));
      return issue({
        id: randomUUID(),
        clientId: client.id,
        clientName: client.name,
        redirectLabel: redirectLabel(new URL(pending.redirectUri)),
        subject: pending.subject,
        scopes: pending.grantedScopes,
        resource: pending.resource,
        createdAt: now(),
        extra: pending.extra,
      });
    }

    if (grantType === 'refresh_token') {
      const refresh = params.get('refresh_token') ?? '';
      if (!formats.refresh.matches(refresh)) throw new OAuthError('invalid_grant', 'Invalid refresh token');
      const hash = hashToken(refresh);
      const grant = await store.findGrantByRefresh(hash);
      if (!grant || grant.clientId !== client.id || grant.refreshExpiresAt <= now() || !(await findResource(grant.resource))) {
        throw new OAuthError('invalid_grant', 'Refresh token expired or already used');
      }
      if (target !== undefined && target !== grant.resource) {
        throw new OAuthError('invalid_target', 'The token was approved for another resource');
      }
      const asked = parseScopes(params.get('scope'), false);
      if (asked?.some((scope) => scope !== OFFLINE && !grant.scopes.includes(scope))) {
        throw new OAuthError('invalid_scope', 'Cannot add scopes on refresh');
      }
      return issue(grant, hash);
    }

    throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
  }

  // RFC 7009: answer 200 whether or not the token existed.
  async function revoke(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'invalid_request', error_description: 'Use POST' }, 405);
    const params = new URLSearchParams(await readLimited(request, MAX_FORM));
    const client = await authenticateClient(params, request);
    const value = params.get('token') ?? '';
    const hash = hashToken(value);
    const grant = formats.access.matches(value)
      ? await store.findGrantByAccess(hash)
      : formats.refresh.matches(value)
        ? await store.findGrantByRefresh(hash)
        : undefined;
    if (grant && grant.clientId === client.id) await store.deleteGrant(grant.id);
    return json({});
  }

  const routes: Record<string, (request: Request) => Promise<Response>> = {
    [new URL(resourceMetadataUrl).pathname]: async () => json(resourceMetadata),
    [wellKnown]: async () => json(resourceMetadata),
    '/.well-known/oauth-authorization-server': async () => json(serverMetadata),
    '/.well-known/openid-configuration': async () => json(serverMetadata),
    '/register': register,
    '/authorize': authorize,
    '/token': token,
    '/revoke': revoke,
  };

  /** Metadata of an extra endpoint: its path after the well-known prefix (RFC 9728 3.1). */
  async function extraMetadata(pathname: string): Promise<Response | undefined> {
    if (!options.extraResources || !pathname.startsWith(`${wellKnown}/`)) return undefined;
    const url = `${origin}${pathname.slice(wellKnown.length)}`;
    const found = await findResource(url);
    return found && json(describeResource(url, found.name));
  }

  return {
    resourceMetadataUrl,
    metadata: { resource: resourceMetadata, server: serverMetadata },
    /** Paths `handle` answers; route these to it (with `extraResources`, also everything under the resource metadata path). */
    paths: Object.keys(routes),

    /**
     * Answer an OAuth request, or return `undefined` if the path is not an OAuth endpoint.
     * Pass the caller's address (from the socket, or a header your trusted proxy sets) to apply rate limits.
     */
    async handle(request: Request, info: { clientAddress?: string } = {}): Promise<Response | undefined> {
      const url = new URL(request.url);
      const route = routes[url.pathname];
      if (!route) {
        const extra = await extraMetadata(url.pathname);
        return extra && request.method === 'OPTIONS' ? new Response(null, { status: 204, headers: cors }) : extra;
      }
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      const endpoint = limited[url.pathname];
      const wait = endpoint && info.clientAddress ? limiter?.hit(endpoint, info.clientAddress) : undefined;
      if (wait !== undefined) {
        return json({ error: 'too_many_requests', error_description: 'Too many requests; try again later' }, 429, {
          'Retry-After': String(wait),
        });
      }
      try {
        return await route(request);
      } catch (error) {
        if (error instanceof OAuthError) return oauthError(error);
        throw error;
      }
    },

    /** The pending request behind a consent page, or `undefined` if it is unknown, expired or already answered. */
    async pending(id: string): Promise<PendingView | undefined> {
      const request = /^[0-9a-f-]{36}$/.test(id) ? await store.getPending(id) : undefined;
      if (!request || request.codeHash || request.expiresAt <= now()) return undefined;
      const client = await store.getClient(request.clientId);
      const url = new URL(request.redirectUri);
      return {
        id,
        clientId: request.clientId,
        clientName: client?.name ?? null,
        redirectLabel: redirectLabel(url),
        redirectKind: redirectKind(url) ?? 'web',
        platform: detectClient(request.redirectUri, { clientId: request.clientId }),
        clientIdHost: isRegisteredId(request.clientId) ? null : URL.canParse(request.clientId) ? new URL(request.clientId).host : null,
        resource: request.resource,
        scopes: request.scopes.filter((name) => name !== OFFLINE).map((name) => ({ name, description: options.scopes[name] ?? name })),
        expiresAt: request.expiresAt,
      };
    },

    /**
     * The person approved. `scopes` may narrow what the client asked for. `extra` is stored with the grant
     * and returned by `authenticate`. Returns the URL to send the browser to.
     */
    async approve(
      id: string,
      approval: { subject: string; scopes?: string[]; extra?: Record<string, unknown> },
    ): Promise<string | undefined> {
      const request = /^[0-9a-f-]{36}$/.test(id) ? await store.getPending(id) : undefined;
      if (!request || request.codeHash || request.expiresAt <= now()) return undefined;
      const asked = request.scopes.filter((scope) => scope !== OFFLINE);
      const chosen = (approval.scopes ?? asked).filter((scope) => scope !== OFFLINE);
      if (!chosen.length || chosen.some((scope) => !asked.includes(scope)))
        throw new Error('Approved scopes must be a non-empty subset of the request');
      const scopes = request.scopes.includes(OFFLINE) ? [...chosen, OFFLINE] : chosen;
      const code = formats.code.generate();
      const stored = await store.approvePending(id, {
        codeHash: hashToken(code),
        subject: approval.subject,
        grantedScopes: scopes,
        extra: approval.extra ?? null,
        expiresAt: now() + 300,
      });
      if (!stored) return undefined;
      return redirectWith(request.redirectUri, { code, state: request.state });
    },

    /** The person declined. Returns the URL to send the browser to. */
    async deny(id: string): Promise<string | undefined> {
      const request = /^[0-9a-f-]{36}$/.test(id) ? await store.getPending(id) : undefined;
      if (!request || request.codeHash) return undefined;
      await store.deletePending(id);
      return redirectWith(request.redirectUri, {
        error: 'access_denied',
        error_description: 'The request was declined',
        state: request.state,
      });
    },

    /**
     * Check `Authorization: Bearer <access token>`. Returns `undefined` for a missing, unknown or expired token, and for
     * one approved for another endpoint. Pass the endpoint that was called when it is one of `extraResources`.
     */
    async authenticate(authorization: string | null | undefined, endpoint: string = resource): Promise<AccessInfo | undefined> {
      const value = bearerToken(authorization);
      if (!value || !formats.access.matches(value)) return undefined;
      const grant = await store.findGrantByAccess(hashToken(value));
      if (!grant || grant.accessExpiresAt <= now() || grant.resource !== endpoint) return undefined;
      if (endpoint !== resource && !(await findResource(endpoint))) return undefined;
      return {
        subject: grant.subject,
        clientId: grant.clientId,
        grantId: grant.id,
        resource: grant.resource,
        scopes: grant.scopes,
        expiresAt: grant.accessExpiresAt,
        extra: grant.extra,
      };
    },

    /** 401 telling MCP clients where to start OAuth. Pass `invalid` when a token was sent but rejected, and the endpoint when it is an extra one. */
    unauthorized(invalid = false, endpoint: string = resource): Response {
      const error = invalid ? ', error="invalid_token", error_description="The access token is invalid or expired"' : '';
      return new Response(JSON.stringify({ error: invalid ? 'invalid_token' : 'unauthorized' }), {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer resource_metadata="${metadataUrl(endpoint)}"${error}`,
          ...cors,
        },
      });
    },

    /** 403 for a valid token that lacks a scope. */
    insufficientScope(scopes: string[], endpoint: string = resource): Response {
      return new Response(JSON.stringify({ error: 'insufficient_scope' }), {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${scopes.join(' ')}", resource_metadata="${metadataUrl(endpoint)}"`,
          ...cors,
        },
      });
    },

    async grants(subject: string): Promise<GrantView[]> {
      return (await store.listGrants(subject))
        .filter((grant) => grant.refreshExpiresAt > now())
        .map(({ id, clientId, clientName, redirectLabel, resource, scopes, createdAt, refreshExpiresAt, extra }) => ({
          id,
          clientId,
          clientName,
          redirectLabel,
          resource,
          scopes,
          createdAt,
          refreshExpiresAt,
          extra,
        }));
    },

    /** Disconnect one of the subject's grants. */
    async revokeGrant(subject: string, grantId: string): Promise<boolean> {
      const grant = (await store.listGrants(subject)).find((item) => item.id === grantId);
      if (!grant) return false;
      await store.deleteGrant(grant.id);
      return true;
    },

    purge: () => store.purge(now()),
  };
}

export type OAuthServer = ReturnType<typeof createOAuthServer>;
