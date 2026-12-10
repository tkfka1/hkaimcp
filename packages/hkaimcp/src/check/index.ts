/**
 * Conformance check for a running MCP service: what Claude, ChatGPT (dots), Grok Bot, Codex and other MCP clients
 * rely on when they connect. Works against any service, whatever it is written in.
 *
 * By default it only reads (metadata) and sends requests that must be refused. `register` also registers a client
 * (it stays registered); `token` also connects over MCP and checks the tools.
 */

export type CheckLevel = 'must' | 'should';
export type CheckStatus = 'pass' | 'fail' | 'skip';

export interface CheckResult {
  id: string;
  level: CheckLevel;
  status: CheckStatus;
  /** What was checked, in a sentence. */
  title: string;
  /** Why it failed or was skipped. */
  detail?: string;
}

export interface CheckOptions {
  /** An access token or service key. Turns on the MCP checks (initialize, tools/list, events/list). */
  token?: string | undefined;
  /** Register a client (it stays registered) to check redirect validation and that PKCE is required. */
  register?: boolean | undefined;
  /** Redirect URI for the registered client. Default http://127.0.0.1:8976/callback (never called). */
  redirectUri?: string | undefined;
  /** Per request. Default 10 s. */
  timeoutMs?: number | undefined;
  fetch?: typeof fetch | undefined;
}

export interface CheckReport {
  url: string;
  results: CheckResult[];
  /** No `must` check failed. */
  ok: boolean;
}

/** MCP tool names: 1–128 of A–Z a–z 0–9 _ - . (MCP spec). */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
/** What OpenAI function calling (ChatGPT, dots) and most model APIs accept. */
const PORTABLE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const FOREIGN = 'https://hkaimcp-check.invalid/callback';
const PROTOCOL_VERSION = '2025-06-18';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const trimSlash = (value: string) => value.replace(/\/+$/, '');
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

/** https, or http on loopback (local development). */
function secureUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  } catch {
    return false;
  }
}

/** `resource_metadata="…"` and `error="…"` from a `WWW-Authenticate: Bearer …` header. */
export function parseBearerChallenge(header: string | null): { bearer: boolean; params: Record<string, string> } {
  if (!header) return { bearer: false, params: {} };
  const bearer = /^\s*bearer\b/i.test(header);
  const params: Record<string, string> = {};
  for (const m of header.matchAll(/([A-Za-z_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) {
    params[(m[1] as string).toLowerCase()] = m[2] ?? m[3] ?? '';
  }
  return { bearer, params };
}

/** RFC 8414 3.1: the well-known segment goes between the host and the issuer's path. */
export function authorizationServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = trimSlash(url.pathname);
  return [`${url.origin}/.well-known/oauth-authorization-server${path}`, `${url.origin}/.well-known/openid-configuration${path}`];
}

/** RFC 9728 3.1: the default protected resource metadata URL. */
export function protectedResourceMetadataUrl(resource: string): string {
  const url = new URL(resource);
  const path = trimSlash(url.pathname);
  return `${url.origin}/.well-known/oauth-protected-resource${path}`;
}

/** The JSON-RPC message with this id from a JSON or text/event-stream response. */
async function rpcResult(response: Response, id: number): Promise<Json | undefined> {
  const text = await response.text();
  const type = response.headers.get('content-type') ?? '';
  const messages: unknown[] = [];
  if (type.includes('text/event-stream')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) messages.push(JSON.parse(data));
    }
  } else if (text) {
    const parsed: unknown = JSON.parse(text);
    messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  }
  return messages.find((m): m is Json => isObject(m) && m.id === id);
}

export async function checkService(mcpUrl: string, options: CheckOptions = {}): Promise<CheckReport> {
  const url = new URL(mcpUrl).href;
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const results: CheckResult[] = [];
  const add = (id: string, level: CheckLevel, ok: boolean | null, title: string, detail?: string) => {
    results.push({ id, level, status: ok === null ? 'skip' : ok ? 'pass' : 'fail', title, ...(detail && { detail }) });
    return ok === true;
  };
  const skip = (id: string, level: CheckLevel, title: string, detail: string) => add(id, level, null, title, detail);

  /** fetch with a timeout; never follows redirects. A ref'd timer, so a slow server cannot let the process exit early. */
  const request = async (target: string, init: RequestInit = {}): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
    try {
      const response = await doFetch(target, { redirect: 'manual', ...init, signal: controller.signal });
      return response;
    } finally {
      clearTimeout(timer);
    }
  };
  const getJson = async (target: string): Promise<{ status: number; json?: Json; error?: string }> => {
    try {
      const response = await request(target, { headers: { Accept: 'application/json' } });
      const text = await response.text();
      try {
        const json: unknown = JSON.parse(text);
        return isObject(json) ? { status: response.status, json } : { status: response.status, error: 'not a JSON object' };
      } catch {
        return { status: response.status, error: `not JSON (HTTP ${response.status})` };
      }
    } catch (error) {
      return { status: 0, error: (error as Error).message };
    }
  };
  const initialize = (id: number) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'hkaimcp-check', version: '1' } },
    });
  const mcpHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

  // ---- 1. Unauthenticated request: 401 pointing at the resource metadata (MCP authorization, RFC 9728 5.1) ----
  let challengeHeader: string | null = null;
  try {
    const response = await request(url, { method: 'POST', headers: mcpHeaders, body: initialize(1) });
    await response.body?.cancel();
    add('unauthenticated-401', 'must', response.status === 401, 'An MCP request without a token gets 401', `HTTP ${response.status}`);
    challengeHeader = response.headers.get('www-authenticate');
  } catch (error) {
    add('unauthenticated-401', 'must', false, 'An MCP request without a token gets 401', (error as Error).message);
  }
  const challenge = parseBearerChallenge(challengeHeader);

  // ---- 2. Protected resource metadata (RFC 9728) ----
  const resourceMetadataUrl = challenge.params.resource_metadata || protectedResourceMetadataUrl(url);
  const prm = await getJson(resourceMetadataUrl);
  // Authorization is optional in MCP: a service that only takes keys (Codex, Claude Code) publishes neither.
  const oauth = Boolean(challenge.params.resource_metadata) || (prm.status === 200 && Boolean(prm.json));
  if (!oauth) {
    add(
      'oauth-offered',
      'should',
      false,
      'OAuth sign-in is offered (ChatGPT, Grok Bot and Claude.ai need it; Codex and Claude Code can use a key)',
      `no resource_metadata in the 401 and no metadata at ${resourceMetadataUrl}; the OAuth checks were skipped`,
    );
  } else {
    add(
      'www-authenticate',
      'must',
      challenge.bearer && Boolean(challenge.params.resource_metadata),
      'The 401 has WWW-Authenticate: Bearer resource_metadata="…" so clients find the authorization server',
      challengeHeader ?? 'no WWW-Authenticate header',
    );
  }
  const authServers = strings(prm.json?.authorization_servers);
  if (oauth) {
    add(
      'resource-metadata',
      'must',
      prm.status === 200 && authServers.length > 0,
      'Protected resource metadata lists an authorization server',
      prm.error ?? (prm.status !== 200 ? `HTTP ${prm.status} from ${resourceMetadataUrl}` : 'authorization_servers is empty'),
    );
    if (prm.json) {
      add(
        'resource-matches',
        'must',
        typeof prm.json.resource === 'string' && trimSlash(prm.json.resource) === trimSlash(url),
        'Its "resource" is this MCP URL (clients reject metadata for another resource)',
        `resource is ${JSON.stringify(prm.json.resource)}`,
      );
    }
  }

  // ---- 3. Authorization server metadata (RFC 8414) ----
  let as: Json | undefined;
  const issuer = authServers[0];
  if (issuer) {
    let last = '';
    for (const candidate of authorizationServerMetadataUrls(issuer)) {
      const r = await getJson(candidate);
      if (r.status === 200 && r.json) {
        as = r.json;
        break;
      }
      last = r.error ?? `HTTP ${r.status} from ${candidate}`;
    }
    add('as-metadata', 'must', Boolean(as), 'Authorization server metadata is published', last);
  }
  if (as && issuer) {
    add(
      'issuer-matches',
      'must',
      typeof as.issuer === 'string' && trimSlash(as.issuer) === trimSlash(issuer),
      'Its "issuer" is the authorization server named by the resource',
      `issuer is ${JSON.stringify(as.issuer)}, expected ${issuer}`,
    );
    add(
      'pkce-s256',
      'must',
      strings(as.code_challenge_methods_supported).includes('S256'),
      'PKCE S256 is advertised (MCP clients refuse servers without it)',
      `code_challenge_methods_supported: ${JSON.stringify(as.code_challenge_methods_supported ?? null)}`,
    );
    add(
      'response-type-code',
      'must',
      strings(as.response_types_supported).includes('code'),
      'The authorization code flow is supported',
      `response_types_supported: ${JSON.stringify(as.response_types_supported ?? null)}`,
    );
    add(
      'endpoints',
      'must',
      secureUrl(as.authorization_endpoint) && secureUrl(as.token_endpoint),
      'Authorization and token endpoints are HTTPS (or http on localhost)',
      `authorization_endpoint ${JSON.stringify(as.authorization_endpoint)}, token_endpoint ${JSON.stringify(as.token_endpoint)}`,
    );
    add(
      'client-registration',
      'should',
      secureUrl(as.registration_endpoint) || as.client_id_metadata_document_supported === true,
      'Clients can register themselves (dynamic registration or client ID metadata documents)',
      'no registration_endpoint and client_id_metadata_document_supported is not true',
    );
    add(
      'client-id-metadata-documents',
      'should',
      as.client_id_metadata_document_supported === true,
      'Clients can sign in with a client ID metadata document, without registering (MCP 2025-11-25)',
      'client_id_metadata_document_supported is not true',
    );
    add(
      'refresh-token',
      'should',
      strings(as.grant_types_supported).includes('refresh_token'),
      'Refresh tokens are offered, so agents stay connected',
      `grant_types_supported: ${JSON.stringify(as.grant_types_supported ?? null)}`,
    );
    add('revocation', 'should', secureUrl(as.revocation_endpoint), 'Tokens can be revoked (RFC 7009)', 'no revocation_endpoint');
    add(
      'scopes',
      'should',
      strings(as.scopes_supported).length > 0 || strings(prm.json?.scopes_supported).length > 0,
      'Scopes are listed, so clients can ask for what they need',
      'no scopes_supported',
    );
  }

  // ---- 4. A token that is not valid: 401 invalid_token ----
  try {
    const response = await request(url, {
      method: 'POST',
      headers: { ...mcpHeaders, Authorization: 'Bearer hkaimcp-check-not-a-token' },
      body: initialize(1),
    });
    await response.body?.cancel();
    add('invalid-token-401', 'must', response.status === 401, 'A token that is not valid gets 401', `HTTP ${response.status}`);
    add(
      'invalid-token-error',
      'should',
      parseBearerChallenge(response.headers.get('www-authenticate')).params.error === 'invalid_token',
      'The 401 says error="invalid_token", so clients refresh or sign in again',
      response.headers.get('www-authenticate') ?? 'no WWW-Authenticate header',
    );
  } catch (error) {
    add('invalid-token-401', 'must', false, 'A token that is not valid gets 401', (error as Error).message);
  }

  // ---- 5. Token endpoint: a code that does not exist gets an OAuth error ----
  if (as && typeof as.token_endpoint === 'string') {
    try {
      const response = await request(as.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: 'hkaimcp-check-not-a-code',
          redirect_uri: 'http://127.0.0.1:8976/callback',
          client_id: 'hkaimcp-check-not-a-client',
          code_verifier: 'hkaimcp-check-verifier-0000000000000000000000000',
        }),
      });
      const text = await response.text();
      let error: unknown;
      try {
        error = (JSON.parse(text) as Json).error;
      } catch {}
      add(
        'token-error',
        'must',
        (response.status === 400 || response.status === 401) && typeof error === 'string',
        'A code that does not exist gets an OAuth error (400 or 401 with {"error": …})',
        `HTTP ${response.status} ${text.slice(0, 120)}`,
      );
    } catch (error) {
      add('token-error', 'must', false, 'A code that does not exist gets an OAuth error', (error as Error).message);
    }
  }

  // ---- 6. No open redirect: an unknown client's redirect_uri is never followed ----
  if (as && typeof as.authorization_endpoint === 'string') {
    const authorize = new URL(as.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: 'code',
      client_id: 'hkaimcp-check-not-a-client',
      redirect_uri: FOREIGN,
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
      state: 'hkaimcp-check',
    }).toString();
    try {
      const response = await request(authorize.href);
      await response.body?.cancel();
      const location = response.headers.get('location') ?? '';
      const followed = location.startsWith(new URL(FOREIGN).origin);
      add(
        'no-open-redirect',
        'must',
        !followed,
        "An unknown client's redirect_uri is never followed",
        `HTTP ${response.status} → ${location}`,
      );
    } catch (error) {
      add('no-open-redirect', 'must', false, "An unknown client's redirect_uri is never followed", (error as Error).message);
    }
  }

  // ---- 7. Optional: register a client ----
  if (options.register && oauth) {
    const endpoint = as?.registration_endpoint;
    if (typeof endpoint !== 'string') {
      skip('register', 'must', 'Dynamic client registration', 'no registration_endpoint');
    } else {
      const redirectUri = options.redirectUri ?? 'http://127.0.0.1:8976/callback';
      const register = (redirect: string) =>
        request(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            client_name: 'hkaimcp check',
            redirect_uris: [redirect],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        });
      let clientId: string | undefined;
      try {
        const response = await register(redirectUri);
        const body = (await response.json().catch(() => ({}))) as Json;
        clientId = typeof body.client_id === 'string' ? body.client_id : undefined;
        add(
          'register',
          'must',
          (response.status === 201 || response.status === 200) && Boolean(clientId),
          'A public client can register',
          `HTTP ${response.status}`,
        );
      } catch (error) {
        add('register', 'must', false, 'A public client can register', (error as Error).message);
      }
      try {
        const response = await register('http://hkaimcp-check.invalid/callback');
        await response.body?.cancel();
        add(
          'register-rejects-http',
          'must',
          response.status === 400,
          'A plain-http redirect URI that is not localhost is refused',
          `HTTP ${response.status}`,
        );
      } catch (error) {
        add('register-rejects-http', 'must', false, 'A plain-http redirect URI that is not localhost is refused', (error as Error).message);
      }
      if (clientId && typeof as?.authorization_endpoint === 'string') {
        const authorize = (extra: Record<string, string>) => {
          const target = new URL(as?.authorization_endpoint as string);
          target.search = new URLSearchParams({
            response_type: 'code',
            client_id: clientId as string,
            redirect_uri: redirectUri,
            state: 'hkaimcp-check',
            ...extra,
          }).toString();
          return request(target.href);
        };
        const refused = (response: Response) => {
          const location = response.headers.get('location');
          if (response.status >= 400 && response.status < 500) return true;
          if (!location?.startsWith(redirectUri)) return false;
          const params = new URL(location).searchParams;
          return params.has('error') && !params.has('code');
        };
        try {
          const response = await authorize({});
          await response.body?.cancel();
          add(
            'pkce-required',
            'must',
            refused(response),
            'An authorization request without PKCE is refused (OAuth 2.1)',
            `HTTP ${response.status} → ${response.headers.get('location') ?? ''}`,
          );
        } catch (error) {
          add('pkce-required', 'must', false, 'An authorization request without PKCE is refused', (error as Error).message);
        }
        try {
          const response = await authorize({
            code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
            code_challenge_method: 'S256',
          });
          await response.body?.cancel();
          add(
            'authorize',
            'must',
            !refused(response) && response.status < 500,
            'A correct authorization request goes on to sign-in or consent',
            `HTTP ${response.status} → ${response.headers.get('location') ?? ''}`,
          );
        } catch (error) {
          add('authorize', 'must', false, 'A correct authorization request goes on to sign-in or consent', (error as Error).message);
        }
      }
    }
  }

  // ---- 8. Optional: MCP with a token ----
  if (options.token) {
    let session: string | null = null;
    let nextId = 1;
    const rpc = async (method: string, params?: Json, notification = false) => {
      const id = nextId++;
      const response = await request(url, {
        method: 'POST',
        headers: {
          ...mcpHeaders,
          Authorization: `Bearer ${options.token}`,
          ...(method !== 'initialize' && { 'MCP-Protocol-Version': PROTOCOL_VERSION }),
          ...(session && { 'Mcp-Session-Id': session }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...(!notification && { id }), method, ...(params && { params }) }),
      });
      session = response.headers.get('mcp-session-id') ?? session;
      if (notification) {
        await response.body?.cancel();
        return { status: response.status };
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        return { status: response.status };
      }
      return { status: response.status, message: await rpcResult(response, id) };
    };
    let capabilities: Json = {};
    let initialized = false;
    try {
      const r = await rpc('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'hkaimcp-check', version: '1' },
      });
      const result = r.message?.result;
      initialized = add(
        'mcp-initialize',
        'must',
        isObject(result) && typeof result.protocolVersion === 'string' && isObject(result.serverInfo),
        'initialize answers with a protocol version and server info',
        r.message?.error ? JSON.stringify(r.message.error) : `HTTP ${r.status}`,
      );
      if (isObject(result) && isObject(result.capabilities)) capabilities = result.capabilities;
    } catch (error) {
      add('mcp-initialize', 'must', false, 'initialize answers with a protocol version and server info', (error as Error).message);
    }
    if (initialized) {
      await rpc('notifications/initialized', undefined, true).catch(() => undefined);
      const tools: Json[] = [];
      let listed = false;
      let detail = '';
      try {
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const r = await rpc('tools/list', cursor ? { cursor } : undefined);
          const result = r.message?.result;
          if (!isObject(result) || !Array.isArray(result.tools)) {
            detail = r.message?.error ? JSON.stringify(r.message.error) : `HTTP ${r.status}`;
            break;
          }
          tools.push(...result.tools.filter(isObject));
          cursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
          if (!cursor) {
            listed = true;
            break;
          }
        }
      } catch (error) {
        detail = (error as Error).message;
      }
      add('tools-list', 'must', listed, `tools/list answers (${tools.length} tools)`, detail);
      if (listed) {
        const names = tools.map((t) => String(t.name ?? ''));
        const bad = names.filter((n) => !TOOL_NAME.test(n));
        add(
          'tool-names',
          'must',
          bad.length === 0,
          'Tool names follow the MCP spec (A–Z a–z 0–9 _ - ., up to 128)',
          `bad: ${bad.join(', ')}`,
        );
        const notPortable = names.filter((n) => TOOL_NAME.test(n) && !PORTABLE_TOOL_NAME.test(n));
        add(
          'tool-names-portable',
          'should',
          notPortable.length === 0,
          'Tool names also work with OpenAI and other model APIs (no dots, up to 64)',
          `not portable: ${notPortable.join(', ')}`,
        );
        const dupes = names.filter((n, i) => names.indexOf(n) !== i);
        add('tool-names-unique', 'must', dupes.length === 0, 'Tool names are unique', `repeated: ${[...new Set(dupes)].join(', ')}`);
        const noSchema = tools.filter((t) => !isObject(t.inputSchema) || t.inputSchema.type !== 'object').map((t) => String(t.name));
        add(
          'tool-schemas',
          'must',
          noSchema.length === 0,
          'Every tool has an inputSchema of type "object"',
          `missing: ${noSchema.join(', ')}`,
        );
        const noDescription = tools.filter((t) => typeof t.description !== 'string' || !t.description.trim()).map((t) => String(t.name));
        add(
          'tool-descriptions',
          'should',
          noDescription.length === 0,
          'Every tool has a description',
          `missing: ${noDescription.join(', ')}`,
        );
        const noHint = tools
          .filter((t) => !isObject(t.annotations) || typeof t.annotations.readOnlyHint !== 'boolean')
          .map((t) => String(t.name));
        add(
          'tool-read-only-hints',
          'should',
          noHint.length === 0,
          'Every tool says whether it only reads (annotations.readOnlyHint), so clients know which need confirmation',
          `missing: ${noHint.join(', ')}`,
        );
      }
      if (isObject(capabilities.events)) {
        try {
          const r = await rpc('events/list');
          const result = r.message?.result;
          const events = isObject(result) && Array.isArray(result.events) ? result.events.filter(isObject) : null;
          add(
            'events-list',
            'should',
            Boolean(events?.length && events.every((e) => typeof e.name === 'string')),
            'The events capability answers events/list with named events',
            r.message?.error ? JSON.stringify(r.message.error) : 'no events',
          );
        } catch (error) {
          add('events-list', 'should', false, 'The events capability answers events/list', (error as Error).message);
        }
      }
      if (session) {
        await request(url, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${options.token}`, 'Mcp-Session-Id': session, 'MCP-Protocol-Version': PROTOCOL_VERSION },
        })
          .then((r) => r.body?.cancel())
          .catch(() => undefined);
      }
    }
  }

  return { url, results, ok: results.every((r) => r.level !== 'must' || r.status !== 'fail') };
}

/** A plain-text report, one line per check. */
export function formatReport(report: CheckReport): string {
  const mark = { pass: '✓', fail: '✗', skip: '–' } as const;
  const lines = [`hkaimcp check ${report.url}`, ''];
  for (const r of report.results) {
    lines.push(`${mark[r.status]} ${r.level.padEnd(6)} ${r.id.padEnd(22)} ${r.title}`);
    if (r.status !== 'pass' && r.detail) lines.push(`${' '.repeat(31)}${r.detail}`);
  }
  const count = (status: CheckStatus, level?: CheckLevel) =>
    report.results.filter((r) => r.status === status && (!level || r.level === level)).length;
  lines.push(
    '',
    `${count('pass')} passed, ${count('fail', 'must')} must failed, ${count('fail', 'should')} should failed, ${count('skip')} skipped`,
  );
  return lines.join('\n');
}
