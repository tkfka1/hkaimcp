import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import {
  authorizationServerMetadataUrls,
  type CheckReport,
  checkService,
  formatReport,
  parseBearerChallenge,
  protectedResourceMetadataUrl,
} from '../src/check/index.ts';
import { registerNotificationTools } from '../src/mcp/index.ts';
import { createNotifier, memoryNotifyStore } from '../src/notify/index.ts';
import { createOAuthServer, memoryStore } from '../src/oauth/index.ts';

const BASE = 'http://localhost:7781';
const KEY = 'check-test-key';

interface Variant {
  /** Change a response before the checker sees it. */
  response?: (request: Request, response: Response) => Response | Promise<Response>;
  /** Answer a request instead of the server. */
  request?: (request: Request) => Response | undefined;
  /** Add tools to the MCP server. */
  tools?: (server: McpServer) => void;
  sessions?: boolean;
}

/** A service built like the template: hkaimcp OAuth, the MCP SDK, notification tools and events. */
function service(variant: Variant = {}): typeof fetch {
  const oauth = createOAuthServer({
    issuer: BASE,
    resource: `${BASE}/mcp`,
    consentUrl: `${BASE}/oauth/consent`,
    scopes: { read: 'Read', write: 'Write' },
    store: memoryStore(),
    clientIdMetadataDocuments: true,
  });
  const notifier = createNotifier({
    store: memoryNotifyStore(),
    serviceName: 'Check',
    events: [{ name: 'note.created', description: 'A note was created.', payloadSchema: { type: 'object' } }],
  });
  const connect = async () => {
    const server = new McpServer({ name: 'check', version: '1' });
    server.registerTool('list_notes', { description: 'List notes.', annotations: { readOnlyHint: true } }, () => ({ content: [] }));
    server.registerTool(
      'add_note',
      { description: 'Add a note.', inputSchema: { text: z.string() }, annotations: { readOnlyHint: false } },
      () => ({ content: [] }),
    );
    registerNotificationTools(server, notifier, { owner: 'owner', subscriber: 'key:1' });
    variant.tools?.(server);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: !variant.sessions,
      ...(variant.sessions && { sessionIdGenerator: () => 'session-1' }),
    });
    await server.connect(transport);
    return transport;
  };
  let session: Promise<WebStandardStreamableHTTPServerTransport> | undefined;
  const handle = async (request: Request): Promise<Response> => {
    const early = variant.request?.(request);
    if (early) return early;
    const handled = await oauth.handle(request);
    if (handled) return handled;
    if (new URL(request.url).pathname !== '/mcp') return new Response('not found', { status: 404 });
    const authorization = request.headers.get('authorization');
    if (authorization !== `Bearer ${KEY}` && !(await oauth.authenticate(authorization))) return oauth.unauthorized(Boolean(authorization));
    if (variant.sessions) {
      // A stateful server keeps its transport between requests.
      session ??= connect();
      return (await session).handleRequest(request);
    }
    return (await connect()).handleRequest(request);
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await handle(request.clone());
    return variant.response ? variant.response(request, response) : response;
  }) as typeof fetch;
}

const statusOf = (report: CheckReport, id: string) => report.results.find((r) => r.id === id)?.status;
const failed = (report: CheckReport) => report.results.filter((r) => r.status === 'fail').map((r) => r.id);

/** Replace the JSON body of a response. */
const editJson = async (response: Response, edit: (body: Record<string, unknown>) => void) => {
  const body = (await response.json()) as Record<string, unknown>;
  edit(body);
  return new Response(JSON.stringify(body), { status: response.status, headers: { 'Content-Type': 'application/json' } });
};

describe('hkaimcp check', () => {
  it('a service built with hkaimcp passes everything, with registration and a token', async () => {
    const report = await checkService(`${BASE}/mcp`, { fetch: service(), register: true, token: KEY });
    assert.deepEqual(failed(report), [], formatReport(report));
    assert.equal(report.ok, true);
    for (const id of [
      'register',
      'register-rejects-http',
      'pkce-required',
      'authorize',
      'mcp-initialize',
      'tools-list',
      'tool-read-only-hints',
      'events-list',
    ])
      assert.equal(statusOf(report, id), 'pass', id);
    assert.equal(report.results.filter((r) => r.status === 'skip').length, 0);
  });

  it('works with SSE answers and sessions', async () => {
    const report = await checkService(`${BASE}/mcp`, { fetch: service({ sessions: true }), token: KEY });
    assert.deepEqual(failed(report), [], formatReport(report));
    assert.equal(statusOf(report, 'tools-list'), 'pass');
  });

  it('without a token or --register it only reads', async () => {
    const seen: string[] = [];
    const inner = service();
    const report = await checkService(`${BASE}/mcp`, {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        seen.push(`${request.method} ${new URL(request.url).pathname}`);
        return inner(request);
      }) as typeof fetch,
    });
    assert.equal(report.ok, true);
    assert.ok(!seen.some((s) => s.endsWith('/register')), 'no client registered');
    assert.equal(statusOf(report, 'mcp-initialize'), undefined);
  });

  it('a 401 without WWW-Authenticate fails, and discovery falls back to the default metadata URL', async () => {
    const report = await checkService(`${BASE}/mcp`, {
      fetch: service({
        response: (request, response) =>
          new URL(request.url).pathname === '/mcp' && response.status === 401 ? new Response('{}', { status: 401 }) : response,
      }),
    });
    assert.equal(report.ok, false);
    assert.equal(statusOf(report, 'www-authenticate'), 'fail');
    assert.equal(statusOf(report, 'invalid-token-error'), 'fail');
    assert.equal(statusOf(report, 'resource-metadata'), 'pass', 'found at the RFC 9728 default URL');
  });

  it('a service that only takes keys passes, with one should failure saying OAuth is not offered', async () => {
    const report = await checkService(`${BASE}/mcp`, {
      register: true,
      token: KEY,
      fetch: service({
        // No OAuth: the metadata path falls through to an HTML page, and the 401 names no metadata.
        request: (request) =>
          new URL(request.url).pathname.startsWith('/.well-known/')
            ? new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })
            : undefined,
        response: (request, response) =>
          new URL(request.url).pathname === '/mcp' && response.status === 401
            ? new Response('{}', { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="Keys"' } })
            : response,
      }),
    });
    assert.equal(report.ok, true, formatReport(report));
    assert.deepEqual(failed(report).sort(), ['invalid-token-error', 'oauth-offered']);
    for (const id of ['www-authenticate', 'resource-metadata', 'as-metadata', 'register', 'no-open-redirect'])
      assert.equal(statusOf(report, id), undefined, id);
    assert.equal(statusOf(report, 'tools-list'), 'pass');
  });

  it('metadata for another resource, or without S256, fails', async () => {
    const report = await checkService(`${BASE}/mcp`, {
      fetch: service({
        response: (request, response) => {
          const path = new URL(request.url).pathname;
          if (path.startsWith('/.well-known/oauth-protected-resource'))
            return editJson(response, (b) => {
              b.resource = `${BASE}/other`;
            });
          if (path === '/.well-known/oauth-authorization-server')
            return editJson(response, (b) => {
              b.code_challenge_methods_supported = ['plain'];
              delete b.revocation_endpoint;
            });
          return response;
        },
      }),
    });
    assert.deepEqual(failed(report).sort(), ['pkce-s256', 'resource-matches', 'revocation']);
    assert.equal(report.ok, false);
  });

  it('an authorization endpoint that follows any redirect_uri fails', async () => {
    const report = await checkService(`${BASE}/mcp`, {
      fetch: service({
        request: (request) => {
          const url = new URL(request.url);
          if (url.pathname !== '/authorize') return undefined;
          return new Response(null, { status: 302, headers: { Location: `${url.searchParams.get('redirect_uri')}?code=x` } });
        },
      }),
    });
    assert.deepEqual(failed(report), ['no-open-redirect']);
  });

  it('an authorization endpoint that does not require PKCE fails', async () => {
    const report = await checkService(`${BASE}/mcp`, {
      register: true,
      fetch: service({
        request: (request) => {
          const url = new URL(request.url);
          if (url.pathname !== '/authorize' || url.searchParams.get('client_id')?.startsWith('hkaimcp-check')) return undefined;
          return new Response(null, { status: 302, headers: { Location: `${BASE}/oauth/consent?request=1` } });
        },
      }),
    });
    assert.deepEqual(failed(report), ['pkce-required']);
  });

  it('tool problems: spec names are must, portable names and hints are should', async () => {
    const report = await checkService(`${BASE}/mcp`, {
      token: KEY,
      fetch: service({
        tools: (server) => {
          server.registerTool('notes.search', { description: 'Search.' }, () => ({ content: [] }));
        },
        response: async (request, response) => {
          const body = await request.clone().text();
          if (!body.includes('"tools/list"')) return response;
          return editJson(response, (b) => {
            const tools = (b.result as { tools: Record<string, unknown>[] }).tools;
            tools.push({ name: 'bad name', description: '', inputSchema: { type: 'string' } });
          });
        },
      }),
    });
    assert.deepEqual(failed(report).sort(), [
      'tool-descriptions',
      'tool-names',
      'tool-names-portable',
      'tool-read-only-hints',
      'tool-schemas',
    ]);
    assert.match(formatReport(report), /not portable: notes\.search/);
    assert.equal(report.ok, false);
  });

  it('a token the service refuses fails initialize, and the rest is skipped', async () => {
    const report = await checkService(`${BASE}/mcp`, { token: 'wrong', fetch: service() });
    assert.equal(statusOf(report, 'mcp-initialize'), 'fail');
    assert.equal(statusOf(report, 'tools-list'), undefined);
  });

  it('an unreachable service fails without hanging', async () => {
    const report = await checkService('http://127.0.0.1:9/mcp', { timeoutMs: 2000 });
    assert.equal(report.ok, false);
    assert.equal(statusOf(report, 'unauthenticated-401'), 'fail');
  });

  it('helpers follow RFC 9728, RFC 8414 and RFC 6750', () => {
    assert.equal(protectedResourceMetadataUrl('https://a.example/mcp'), 'https://a.example/.well-known/oauth-protected-resource/mcp');
    assert.equal(protectedResourceMetadataUrl('https://a.example/'), 'https://a.example/.well-known/oauth-protected-resource');
    assert.deepEqual(authorizationServerMetadataUrls('https://a.example/tenant/1'), [
      'https://a.example/.well-known/oauth-authorization-server/tenant/1',
      'https://a.example/.well-known/openid-configuration/tenant/1',
    ]);
    assert.deepEqual(parseBearerChallenge('Bearer realm="x, y", error="invalid_token", resource_metadata="https://a/m"'), {
      bearer: true,
      params: { realm: 'x, y', error: 'invalid_token', resource_metadata: 'https://a/m' },
    });
    assert.equal(parseBearerChallenge('Basic realm="x"').bearer, false);
  });

  it('the CLI: usage errors exit 2, failed checks exit 1', () => {
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(run().status, 2);
    assert.equal(run('check').status, 2);
    assert.equal(run('check', 'not a url').status, 2);
    assert.equal(run('check', 'http://127.0.0.1:9/mcp', '--nope').status, 2);
    assert.equal(run('check', '--help').status, 0);
    const down = run('check', 'http://127.0.0.1:9/mcp', '--json');
    assert.equal(down.status, 1);
    assert.equal((JSON.parse(down.stdout) as CheckReport).ok, false);
  });
});
