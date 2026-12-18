import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  createOAuthServer,
  hashToken,
  memoryStore,
  type OAuthServer,
  type OAuthStore,
  pkceChallenge,
  sqliteStore,
} from '../src/oauth/index.ts';
import { postgresStore } from '../src/postgres/index.ts';
import { freshSchema, testPool } from './postgres-helper.ts';

const callback = 'http://127.0.0.1:47123/callback';

/** What an MCP client (Claude, Codex, Grok…) does, through the official SDK. */
class Agent implements OAuthClientProvider {
  redirectUrl = callback;
  authorizationUrl?: URL;
  #client?: OAuthClientInformationMixed;
  #tokens?: OAuthTokens;
  #verifier = '';
  readonly clientMetadata: OAuthClientMetadata;
  constructor(clientMetadata: OAuthClientMetadata) {
    this.clientMetadata = clientMetadata;
  }
  clientInformation = () => this.#client;
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.#client = info;
  }
  tokens = () => this.#tokens;
  saveTokens(tokens: OAuthTokens) {
    this.#tokens = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.#verifier = verifier;
  }
  codeVerifier = () => this.#verifier;
}

const metadata = (method: string): OAuthClientMetadata => ({
  client_name: 'Test Agent',
  redirect_uris: [callback],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: method,
});

function harness(makeStore: () => OAuthStore) {
  let clock = 1_765_000_000;
  let server: Server;
  let base = '';
  let oauth: OAuthServer;
  const ctx = {
    get base() {
      return base;
    },
    get oauth() {
      return oauth;
    },
    tick(seconds: number) {
      clock += seconds;
    },
  };
  before(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = new Request(new URL(req.url ?? '/', base), {
        method: req.method ?? 'GET',
        headers: req.headers as Record<string, string>,
        ...(chunks.length && { body: Buffer.concat(chunks) }),
      });
      const response = await respond(request).catch((error) => new Response(String(error), { status: 500 }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    const respond = async (request: Request) =>
      (await oauth.handle(request)) ??
      (new URL(request.url).pathname === '/mcp'
        ? (await oauth.authenticate(request.headers.get('authorization')))
          ? new Response('{}')
          : oauth.unauthorized(Boolean(request.headers.get('authorization')))
        : new Response('not found', { status: 404 }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    oauth = createOAuthServer({
      issuer: base,
      resource: `${base}/mcp`,
      consentUrl: 'https://app.example.com/oauth/consent',
      scopes: { read: 'Read notes', write: 'Change notes' },
      store: makeStore(),
      resourceName: 'Test',
      now: () => clock,
    });
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return ctx;
}

/** Run the SDK flow up to the consent page and return the pending request id. */
async function startFlow(ctx: { base: string }, agent: Agent, scope?: string) {
  assert.equal(await auth(agent, { serverUrl: `${ctx.base}/mcp`, ...(scope && { scope }) }), 'REDIRECT');
  const response = await fetch(agent.authorizationUrl as URL, { redirect: 'manual' });
  assert.equal(response.status, 303);
  const consent = new URL(response.headers.get('location') ?? '');
  assert.equal(consent.origin + consent.pathname, 'https://app.example.com/oauth/consent');
  return consent.searchParams.get('request') ?? '';
}

const stores: [string, () => OAuthStore][] = [
  ['memory store', memoryStore],
  ['sqlite store', () => sqliteStore(new DatabaseSync(':memory:'))],
];
const pool = testPool;
if (pool) stores.push(['postgres store', () => postgresStore(pool, { schema: freshSchema() })]);
for (const [name, makeStore] of stores) {
  describe(`OAuth with the MCP SDK client (${name})`, () => {
    const ctx = harness(makeStore);

    for (const method of ['client_secret_post', 'client_secret_basic', 'none']) {
      it(`registers, authorizes, exchanges and refreshes (${method})`, async () => {
        const agent = new Agent(metadata(method));
        const id = await startFlow(ctx, agent);
        const view = await ctx.oauth.pending(id);
        assert.equal(view?.clientName, 'Test Agent');
        assert.equal(view?.redirectLabel, 'local app');
        assert.deepEqual(
          view?.scopes.map((s) => s.name),
          ['read', 'write'],
        );

        const redirect = new URL((await ctx.oauth.approve(id, { subject: 'owner', scopes: ['read'], extra: { bot: 'b1' } })) ?? '');
        assert.equal(redirect.searchParams.get('iss'), ctx.base);
        assert.equal(
          await auth(agent, { serverUrl: `${ctx.base}/mcp`, authorizationCode: redirect.searchParams.get('code') ?? '' }),
          'AUTHORIZED',
        );

        const first = agent.tokens() as OAuthTokens;
        assert.equal(first.scope, 'read');
        assert.match(first.access_token, /^hkm_at_/);
        const info = await ctx.oauth.authenticate(`Bearer ${first.access_token}`);
        assert.deepEqual([info?.subject, info?.scopes, info?.extra], ['owner', ['read'], { bot: 'b1' }]);
        assert.equal((await fetch(`${ctx.base}/mcp`, { headers: { Authorization: `Bearer ${first.access_token}` } })).status, 200);

        // auth() with stored tokens refreshes them; the old pair stops working.
        assert.equal(await auth(agent, { serverUrl: `${ctx.base}/mcp` }), 'AUTHORIZED');
        const second = agent.tokens() as OAuthTokens;
        assert.notEqual(second.access_token, first.access_token);
        assert.equal(await ctx.oauth.authenticate(`Bearer ${first.access_token}`), undefined);
        assert.ok(await ctx.oauth.authenticate(`Bearer ${second.access_token}`));
        const reuse = await postForm(`${ctx.base}/token`, {
          grant_type: 'refresh_token',
          refresh_token: first.refresh_token ?? '',
          ...clientAuth(agent),
        });
        assert.equal(reuse.status, 400);
        assert.equal((await reuse.json()).error, 'invalid_grant');
      });
    }

    it('rejects a second concurrent refresh with the same token', async () => {
      const agent = new Agent(metadata('none'));
      const tokens = await authorize(ctx, agent);
      const body = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token ?? '', client_id: clientId(agent) };
      const results = await Promise.all([postForm(`${ctx.base}/token`, body), postForm(`${ctx.base}/token`, body)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    });

    it('expires access tokens and lets the owner list and revoke grants', async () => {
      const agent = new Agent(metadata('none'));
      const tokens = await authorize(ctx, agent);
      const grants = await ctx.oauth.grants('owner');
      assert.ok(grants.some((g) => g.clientName === 'Test Agent'));
      ctx.tick(3601);
      assert.equal(await ctx.oauth.authenticate(`Bearer ${tokens.access_token}`), undefined);
      const fresh = await refresh(ctx, agent, tokens);
      const grant = (await ctx.oauth.grants('owner')).find((g) => g.clientId === clientId(agent));
      assert.ok(grant);
      assert.equal(await ctx.oauth.revokeGrant('someone-else', grant.id), false);
      assert.equal(await ctx.oauth.revokeGrant('owner', grant.id), true);
      assert.equal(await ctx.oauth.authenticate(`Bearer ${fresh.access_token}`), undefined);
    });

    it('refuses a refresh token presented by another client', async () => {
      const agent = new Agent(metadata('none'));
      const thief = new Agent(metadata('none'));
      const tokens = await authorize(ctx, agent);
      await authorize(ctx, thief);
      const stolen = await postForm(`${ctx.base}/token`, {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token ?? '',
        client_id: clientId(thief),
      });
      assert.equal(stolen.status, 400);
      assert.equal((await stolen.json()).error, 'invalid_grant');
      assert.ok(await ctx.oauth.authenticate(`Bearer ${tokens.access_token}`), 'the owner keeps its tokens');
    });

    it('revokes through RFC 7009, only for the owning client', async () => {
      const agent = new Agent(metadata('none'));
      const other = new Agent(metadata('none'));
      const tokens = await authorize(ctx, agent);
      await authorize(ctx, other);
      const wrong = await postForm(`${ctx.base}/revoke`, { token: tokens.access_token, client_id: clientId(other) });
      assert.equal(wrong.status, 200);
      assert.ok(await ctx.oauth.authenticate(`Bearer ${tokens.access_token}`));
      assert.equal((await postForm(`${ctx.base}/revoke`, { token: tokens.refresh_token ?? '', client_id: clientId(agent) })).status, 200);
      assert.equal(await ctx.oauth.authenticate(`Bearer ${tokens.access_token}`), undefined);
    });
  });
}

describe('OAuth with a slow async store', () => {
  // A network database answers later; both refreshes read the grant before either rotates it.
  const ctx = harness(() => {
    const inner = memoryStore();
    const later = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 20));
    return { ...inner, findGrantByRefresh: async (hash) => later(await inner.findGrantByRefresh(hash)) };
  });

  it('lets only one of two concurrent refreshes win', async () => {
    const agent = new Agent(metadata('none'));
    const tokens = await authorize(ctx, agent);
    const body = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token ?? '', client_id: clientId(agent) };
    const results = await Promise.all([postForm(`${ctx.base}/token`, body), postForm(`${ctx.base}/token`, body)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    const winner = (await results.find((r) => r.status === 200)?.json()) as OAuthTokens;
    assert.ok(await ctx.oauth.authenticate(`Bearer ${winner.access_token}`), 'the issued token is the stored one');
  });
});

describe('OAuth endpoints and abuse cases', () => {
  const ctx = harness(memoryStore);

  it('serves metadata, CORS and a discoverable 401', async () => {
    const resource = await (await fetch(`${ctx.base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.deepEqual(resource, {
      resource: `${ctx.base}/mcp`,
      authorization_servers: [ctx.base],
      scopes_supported: ['read', 'write'],
      bearer_methods_supported: ['header'],
      resource_name: 'Test',
    });
    const server = await (await fetch(`${ctx.base}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
    assert.equal(server.registration_endpoint, `${ctx.base}/register`);
    const preflight = await fetch(`${ctx.base}/token`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    const denied = await fetch(`${ctx.base}/mcp`);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('www-authenticate'), `Bearer resource_metadata="${ctx.base}/.well-known/oauth-protected-resource/mcp"`);
    const invalid = await fetch(`${ctx.base}/mcp`, { headers: { Authorization: 'Bearer hkm_at_nope' } });
    assert.match(invalid.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
  });

  it('refuses unsafe client registrations', async () => {
    const register = (body: unknown) =>
      fetch(`${ctx.base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    for (const uris of [
      ['http://evil.example.com/cb'],
      ['javascript:alert(1)'],
      ['https://user:pw@a.example.com/cb'],
      ['https://a.example.com/cb#x'],
      [`${ctx.base}/cb`],
      ['https://app.example.com/cb'],
      [],
      Array(6).fill('https://a.example.com/cb'),
    ]) {
      const response = await register({ redirect_uris: uris });
      assert.equal(response.status, 400, JSON.stringify(uris));
      assert.equal((await response.json()).error, 'invalid_redirect_uri');
    }
    assert.equal((await register({ redirect_uris: [callback], token_endpoint_auth_method: 'private_key_jwt' })).status, 400);
    assert.equal((await register({ redirect_uris: [callback], grant_types: ['client_credentials'] })).status, 400);
    assert.equal((await register({ redirect_uris: [callback], scope: 'admin' })).status, 400);
    assert.equal((await fetch(`${ctx.base}/register`, { method: 'POST', body: 'x'.repeat(13_000) })).status, 400);
    const ok = await register({ redirect_uris: ['cursor://anysphere.cursor-retrieval/oauth/callback', 'https://cursor.com/cb'] });
    assert.equal(ok.status, 201);
    assert.ok((await ok.json()).client_secret.startsWith('hkm_cs_'));
  });

  it('shows errors itself for a bad client or redirect, and redirects for the rest', async () => {
    const client = await registered(ctx, ['https://a.example.com/one', 'https://a.example.com/two']);
    const challenge = pkceChallenge('v'.repeat(43));
    const authorize = (params: Record<string, string>) =>
      fetch(`${ctx.base}/authorize?${new URLSearchParams(params)}`, { redirect: 'manual' });
    const good = {
      client_id: client.client_id,
      redirect_uri: 'https://a.example.com/one',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's1',
    };
    assert.equal((await authorize({ ...good, client_id: crypto.randomUUID() })).status, 400);
    assert.equal((await authorize({ ...good, redirect_uri: 'https://a.example.com/three' })).status, 400);
    const { redirect_uri: _, ...noRedirect } = good;
    assert.equal((await authorize(noRedirect)).status, 400, 'two URIs registered, none given');

    const errorOf = async (params: Record<string, string>) => {
      const response = await authorize(params);
      assert.equal(response.status, 302);
      const url = new URL(response.headers.get('location') ?? '');
      assert.equal(url.origin + url.pathname, 'https://a.example.com/one');
      assert.equal(url.searchParams.get('state'), 's1');
      assert.equal(url.searchParams.get('iss'), ctx.base);
      return url.searchParams.get('error');
    };
    assert.equal(await errorOf({ ...good, response_type: 'token' }), 'unsupported_response_type');
    assert.equal(await errorOf({ ...good, code_challenge_method: 'plain' }), 'invalid_request');
    assert.equal(await errorOf({ ...good, code_challenge: 'short' }), 'invalid_request');
    assert.equal(await errorOf({ ...good, scope: 'read admin' }), 'invalid_scope');
    assert.equal(await errorOf({ ...good, resource: 'https://other.example.com/mcp' }), 'invalid_target');
    assert.equal((await authorize({ ...good, resource: `${ctx.base}/mcp`, scope: 'read' })).status, 303);
  });

  it('checks the code, verifier, client and redirect on exchange', async () => {
    const client = await registered(ctx, ['https://a.example.com/cb']);
    const other = await registered(ctx, ['https://a.example.com/cb']); // same redirect: only the client binding can refuse
    const verifier = 'x'.repeat(64);
    const begin = async () => {
      const response = await fetch(
        `${ctx.base}/authorize?${new URLSearchParams({
          client_id: client.client_id,
          response_type: 'code',
          code_challenge: pkceChallenge(verifier),
          code_challenge_method: 'S256',
        })}`,
        { redirect: 'manual' },
      );
      const id = new URL(response.headers.get('location') ?? '').searchParams.get('request') ?? '';
      const code = new URL((await ctx.oauth.approve(id, { subject: 'owner' })) ?? '').searchParams.get('code') ?? '';
      return { id, code };
    };
    const exchange = (code: string, extra: Record<string, string> = {}) =>
      postForm(`${ctx.base}/token`, {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: client.client_id,
        client_secret: client.client_secret,
        ...extra,
      });
    const errorOf = async (response: Response) => [response.status, (await response.json()).error];

    let { id, code } = await begin();
    assert.equal(await ctx.oauth.approve(id, { subject: 'owner' }), undefined, 'approve twice');
    assert.deepEqual(await errorOf(await exchange(code, { code_verifier: 'y'.repeat(64) })), [400, 'invalid_grant']);
    // Like the MCP SDK: a wrong verifier is refused without using the code up, so the real client still can.
    assert.equal((await exchange(code)).status, 200);
    assert.deepEqual(await errorOf(await exchange(code)), [400, 'invalid_grant'], 'but a used code is gone');

    ({ code } = await begin());
    assert.deepEqual(await errorOf(await exchange(code, { client_secret: 'hkm_cs_wrong' })), [400, 'invalid_client'], 'secret in the body');
    const viaBasic = await fetch(`${ctx.base}/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${client.client_id}:hkm_cs_wrong`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier }),
    });
    assert.deepEqual([viaBasic.status, viaBasic.headers.get('www-authenticate')], [401, 'Basic realm="oauth"'], 'Basic auth');
    assert.deepEqual(await errorOf(await exchange(code, { client_id: other.client_id, client_secret: other.client_secret })), [
      400,
      'invalid_grant',
    ]);

    ({ code } = await begin());
    assert.deepEqual(await errorOf(await exchange(code, { redirect_uri: 'https://a.example.com/other' })), [400, 'invalid_grant']);

    ({ code } = await begin());
    ctx.tick(301);
    assert.deepEqual(await errorOf(await exchange(code)), [400, 'invalid_grant'], 'code older than 5 minutes');

    ({ code } = await begin());
    const ok = await exchange(code, { redirect_uri: 'https://a.example.com/cb', resource: `${ctx.base}/mcp` });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal((await ok.json()).scope, 'read write');
    assert.deepEqual(await errorOf(await exchange(code)), [400, 'invalid_grant'], 'code reuse');

    assert.deepEqual(
      await errorOf(
        await postForm(`${ctx.base}/token`, { grant_type: 'password', client_id: client.client_id, client_secret: client.client_secret }),
      ),
      [400, 'unsupported_grant_type'],
    );
    const asJson = await fetch(`${ctx.base}/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(asJson.status, 400);
  });

  it('denies, narrows scopes, and expires pending requests', async () => {
    const client = await registered(ctx, ['https://a.example.com/cb']);
    const begin = async (scope?: string) => {
      const response = await fetch(
        `${ctx.base}/authorize?${new URLSearchParams({
          client_id: client.client_id,
          response_type: 'code',
          code_challenge: pkceChallenge('z'.repeat(43)),
          code_challenge_method: 'S256',
          state: 'st',
          ...(scope && { scope }),
        })}`,
        { redirect: 'manual' },
      );
      return new URL(response.headers.get('location') ?? '').searchParams.get('request') ?? '';
    };
    const denied = new URL((await ctx.oauth.deny(await begin())) ?? '');
    assert.deepEqual([denied.searchParams.get('error'), denied.searchParams.get('state')], ['access_denied', 'st']);

    const id = await begin('read');
    await assert.rejects(ctx.oauth.approve(id, { subject: 'owner', scopes: ['write'] }), /subset/);
    await assert.rejects(ctx.oauth.approve(id, { subject: 'owner', scopes: [] }), /subset/);

    const late = await begin();
    ctx.tick(601);
    assert.equal(await ctx.oauth.pending(late), undefined);
    assert.equal(await ctx.oauth.approve(late, { subject: 'owner' }), undefined);
    assert.equal(await ctx.oauth.pending('not-a-uuid'), undefined);
  });

  it('marks Grok Bot clients by their cursor.com redirect', async () => {
    const client = await registered(ctx, ['https://cursor.com/agents/oauth/callback']);
    const response = await fetch(
      `${ctx.base}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        response_type: 'code',
        code_challenge: pkceChallenge('g'.repeat(43)),
        code_challenge_method: 'S256',
      })}`,
      { redirect: 'manual' },
    );
    const view = await ctx.oauth.pending(new URL(response.headers.get('location') ?? '').searchParams.get('request') ?? '');
    assert.deepEqual([view?.platform, view?.redirectLabel, view?.redirectKind], ['grok', 'cursor.com', 'web']);
  });

  it('refuses bad configuration', () => {
    const base = { resource: 'https://m.example.com/mcp', consentUrl: '/c', scopes: { a: 'A' }, store: memoryStore() };
    assert.throws(() => createOAuthServer({ ...base, issuer: 'https://m.example.com/sub' }), /origin/);
    assert.throws(() => createOAuthServer({ ...base, issuer: 'https://m.example.com', tokenPrefix: 'a_b' }), /tokenPrefix/);
  });
});

// helpers

function postForm(url: string, body: Record<string, string>) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
}

function clientId(agent: Agent): string {
  return (agent.clientInformation() as { client_id: string }).client_id;
}

function clientAuth(agent: Agent): Record<string, string> {
  const info = agent.clientInformation() as { client_id: string; client_secret?: string };
  return { client_id: info.client_id, ...(info.client_secret && { client_secret: info.client_secret }) };
}

async function authorize(ctx: { base: string; oauth: OAuthServer }, agent: Agent): Promise<OAuthTokens> {
  const id = await startFlow(ctx, agent);
  const code = new URL((await ctx.oauth.approve(id, { subject: 'owner' })) ?? '').searchParams.get('code') ?? '';
  assert.equal(await auth(agent, { serverUrl: `${ctx.base}/mcp`, authorizationCode: code }), 'AUTHORIZED');
  return agent.tokens() as OAuthTokens;
}

async function refresh(ctx: { base: string }, agent: Agent, tokens: OAuthTokens): Promise<OAuthTokens> {
  const response = await postForm(`${ctx.base}/token`, {
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token ?? '',
    ...clientAuth(agent),
  });
  assert.equal(response.status, 200);
  return (await response.json()) as OAuthTokens;
}

async function registered(ctx: { base: string }, uris: string[]): Promise<{ client_id: string; client_secret: string }> {
  const response = await fetch(`${ctx.base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: uris, token_endpoint_auth_method: 'client_secret_post' }),
  });
  assert.equal(response.status, 201);
  return response.json();
}

describe('OAuth rate limits', () => {
  const register = (oauth: OAuthServer, clientAddress?: string) =>
    oauth.handle(
      new Request('https://m.example.com/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://a.example.com/cb'] }),
      }),
      clientAddress === undefined ? {} : { clientAddress },
    );
  const make = (rateLimits?: Parameters<typeof createOAuthServer>[0]['rateLimits']) => {
    let clock = 1_765_000_000;
    const oauth = createOAuthServer({
      issuer: 'https://m.example.com',
      resource: 'https://m.example.com/mcp',
      consentUrl: '/consent',
      scopes: { read: 'r' },
      store: memoryStore(),
      now: () => clock,
      ...(rateLimits !== undefined && { rateLimits }),
    });
    const tick = (seconds: number) => {
      clock += seconds;
    };
    return { oauth, tick };
  };

  it('uses the MCP SDK defaults: 20 registrations an hour per address', async () => {
    const { oauth, tick } = make();
    for (let i = 0; i < 20; i++) assert.equal((await register(oauth, '203.0.113.1'))?.status, 201);
    const blocked = await register(oauth, '203.0.113.1');
    assert.equal(blocked?.status, 429);
    assert.ok(blocked);
    assert.equal((await blocked.json()).error, 'too_many_requests');
    assert.equal(blocked.headers.get('retry-after'), '3600');
    assert.equal((await register(oauth, '203.0.113.2'))?.status, 201, 'other addresses are not affected');
    tick(3600);
    assert.equal((await register(oauth, '203.0.113.1'))?.status, 201, 'the window resets');
  });

  it('counts each endpoint separately and can be tuned or turned off', async () => {
    const { oauth } = make({ register: { windowMs: 60_000, max: 1 }, token: false });
    assert.equal((await register(oauth, 'a'))?.status, 201);
    assert.equal((await register(oauth, 'a'))?.status, 429);
    const token = () =>
      oauth.handle(new Request('https://m.example.com/token', { method: 'POST', body: 'grant_type=x' }), { clientAddress: 'a' });
    for (let i = 0; i < 60; i++) assert.notEqual((await token())?.status, 429, 'token limit is off');
    const metadata = await oauth.handle(new Request('https://m.example.com/.well-known/oauth-authorization-server'), {
      clientAddress: 'a',
    });
    assert.equal(metadata?.status, 200, 'metadata is never limited');

    const off = make(false).oauth;
    for (let i = 0; i < 25; i++) assert.equal((await register(off, 'a'))?.status, 201);
  });

  it('does not limit when no client address is given', async () => {
    const { oauth } = make({ register: { windowMs: 60_000, max: 1 } });
    for (let i = 0; i < 3; i++) assert.equal((await register(oauth))?.status, 201);
  });
});

describe('offline_access', () => {
  const ctx = harness(memoryStore);
  const begin = async (scope: string) => {
    const client = await registered(ctx, ['https://a.example.com/cb']);
    const verifier = 'o'.repeat(43);
    const response = await fetch(
      `${ctx.base}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        response_type: 'code',
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: 'S256',
        scope,
      })}`,
      { redirect: 'manual' },
    );
    assert.equal(response.status, 303, 'accepted, not invalid_scope');
    return { client, verifier, id: new URL(response.headers.get('location') ?? '').searchParams.get('request') ?? '' };
  };
  const exchange = async (client: { client_id: string; client_secret: string }, code: string, verifier: string) =>
    (await postForm(`${ctx.base}/token`, {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: client.client_id,
      client_secret: client.client_secret,
    }).then((r) => r.json())) as OAuthTokens;

  it('is accepted, hidden from the consent screen, and kept on the grant', async () => {
    const { client, verifier, id } = await begin('read offline_access');
    assert.deepEqual(
      (await ctx.oauth.pending(id))?.scopes.map((s) => s.name),
      ['read'],
    );
    const code = new URL((await ctx.oauth.approve(id, { subject: 'owner' })) ?? '').searchParams.get('code') ?? '';
    const tokens = await exchange(client, code, verifier);
    assert.equal(tokens.scope, 'read offline_access');
    const refreshed = await postForm(`${ctx.base}/token`, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
      scope: 'offline_access',
      client_id: client.client_id,
      client_secret: client.client_secret,
    });
    assert.equal(refreshed.status, 200, 'refresh asking only offline_access does not add scopes');
  });

  it('alone means the default scopes, and narrowing still works', async () => {
    const { client, verifier, id } = await begin('offline_access');
    assert.deepEqual(
      (await ctx.oauth.pending(id))?.scopes.map((s) => s.name),
      ['read', 'write'],
    );
    const code = new URL((await ctx.oauth.approve(id, { subject: 'owner', scopes: ['read'] })) ?? '').searchParams.get('code') ?? '';
    const tokens = await exchange(client, code, verifier);
    assert.equal(tokens.scope, 'read offline_access');
    const refreshed = await postForm(`${ctx.base}/token`, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
      scope: 'offline_access',
      client_id: client.client_id,
      client_secret: client.client_secret,
    });
    assert.equal(refreshed.status, 200, 'a narrowed grant can still refresh with offline_access');
  });
});

describe('tokenFormats: keep a service’s existing token format', () => {
  it('accepts grants issued before the move and issues new tokens in the same format', async () => {
    const store = memoryStore();
    const oauth = createOAuthServer({
      issuer: 'https://m.example.com',
      resource: 'https://m.example.com/mcp',
      consentUrl: '/consent',
      scopes: { kongroo: 'all' },
      store,
      tokenFormats: { access: 'ko_', refresh: 'kr_', code: 'kc_' },
    });
    // A grant written by the service's previous OAuth code: same SHA-256 hex hashes of the full token.
    const old = { access: `ko_${'a'.repeat(43)}`, refresh: `kr_${'b'.repeat(43)}` };
    const client = (await (
      await oauth.handle(
        new Request('https://m.example.com/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ redirect_uris: ['https://cursor.com/cb'], token_endpoint_auth_method: 'none' }),
        }),
      )
    )?.json()) as { client_id: string };
    const now = Math.floor(Date.now() / 1000);
    await store.saveGrant({
      id: crypto.randomUUID(),
      clientId: client.client_id,
      clientName: null,
      redirectLabel: 'cursor.com',
      subject: 'bot-1',
      scopes: ['kongroo'],
      resource: 'https://m.example.com/mcp',
      accessHash: hashToken(old.access),
      accessExpiresAt: now + 600,
      refreshHash: hashToken(old.refresh),
      refreshExpiresAt: now + 86_400,
      createdAt: now,
      extra: null,
    });
    assert.equal((await oauth.authenticate(`Bearer ${old.access}`))?.subject, 'bot-1');
    assert.equal(await oauth.authenticate(`Bearer hkm_at_${'a'.repeat(43)}`), undefined, 'the default format is not accepted');

    const refreshed = await oauth.handle(
      new Request('https://m.example.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: old.refresh, client_id: client.client_id }),
      }),
    );
    const tokens = (await refreshed?.json()) as OAuthTokens;
    assert.match(tokens.access_token, /^ko_[A-Za-z0-9_-]{43}$/);
    assert.match(tokens.refresh_token ?? '', /^kr_[A-Za-z0-9_-]{43}$/);
    assert.equal(await oauth.authenticate(`Bearer ${old.access}`), undefined, 'rotated away');
    assert.equal((await oauth.authenticate(`Bearer ${tokens.access_token}`))?.subject, 'bot-1');
  });
});

describe('authMethods and stores without findCode', () => {
  const base = { issuer: 'https://m.example.com', resource: 'https://m.example.com/mcp', consentUrl: '/c', scopes: { s: 'S' } };
  const register = (oauth: OAuthServer, body: Record<string, unknown>) =>
    oauth.handle(
      new Request('https://m.example.com/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://a.example.com/cb'], ...body }),
      }),
    );

  it('limits registration to the allowed methods and defaults to client_secret_post without basic', async () => {
    const oauth = createOAuthServer({ ...base, store: memoryStore(), authMethods: ['none', 'client_secret_post'] });
    assert.equal((await register(oauth, { token_endpoint_auth_method: 'client_secret_basic' }))?.status, 400);
    const plain = (await (await register(oauth, {}))?.json()) as { token_endpoint_auth_method: string };
    assert.equal(plain.token_endpoint_auth_method, 'client_secret_post');
    assert.deepEqual(oauth.metadata.server.token_endpoint_auth_methods_supported, ['none', 'client_secret_post']);
  });

  it('a store without findCode still uses the code up on a failed attempt', async () => {
    const { findCode: _drop, ...strict } = memoryStore();
    const oauth = createOAuthServer({ ...base, store: strict });
    const client = (await (await register(oauth, { token_endpoint_auth_method: 'none' }))?.json()) as { client_id: string };
    const verifier = 'v'.repeat(43);
    const started = await oauth.handle(
      new Request(
        `https://m.example.com/authorize?${new URLSearchParams({
          client_id: client.client_id,
          response_type: 'code',
          code_challenge: pkceChallenge(verifier),
          code_challenge_method: 'S256',
        })}`,
      ),
    );
    const id = new URL(started?.headers.get('location') ?? '', 'https://m.example.com').searchParams.get('request') ?? '';
    const code = new URL((await oauth.approve(id, { subject: 'o' })) ?? '').searchParams.get('code') ?? '';
    const exchange = (code_verifier: string) =>
      oauth.handle(
        new Request('https://m.example.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier, client_id: client.client_id }),
        }),
      );
    assert.equal((await exchange('w'.repeat(43)))?.status, 400);
    assert.equal((await exchange(verifier))?.status, 400, 'consumed by the failed attempt');
  });
});

describe('several MCP endpoints behind one sign-in', () => {
  const origin = 'https://m.example.com';
  const main = `${origin}/mcp`;
  const siteA = `${origin}/a/mcp`;
  const siteB = `${origin}/b/mcp`;
  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirect = 'https://client.example.com/cb';
  const setup = async () => {
    const names = new Map([
      [siteA, 'Site A'],
      [siteB, 'Site B'],
    ]);
    const oauth = createOAuthServer({
      issuer: origin,
      resource: main,
      consentUrl: '/consent',
      scopes: { read: 'Read' },
      store: memoryStore(),
      resourceName: 'Main',
      extraResources: async (url) => (names.has(url) ? { name: names.get(url) as string } : undefined),
    });
    const send = async (path: string, init?: RequestInit) => (await oauth.handle(new Request(new URL(path, origin), init))) as Response;
    const client = await (
      await send('/register', {
        method: 'POST',
        body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
      })
    ).json();
    const start = (resource?: string) => {
      const query = new URLSearchParams({
        client_id: client.client_id,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...(resource && { resource }),
      });
      return send(`/authorize?${query}`);
    };
    const code = async (resource?: string) => {
      const id = new URL((await start(resource)).headers.get('location') ?? '').searchParams.get('request') ?? '';
      const view = await oauth.pending(id);
      const url = new URL((await oauth.approve(id, { subject: 'owner' })) ?? '');
      return { view, code: url.searchParams.get('code') ?? '' };
    };
    const token = async (params: Record<string, string>) => {
      const body = new URLSearchParams({ client_id: client.client_id, ...params });
      const response = await send('/token', { method: 'POST', body });
      return (await response.json()) as Record<string, string>;
    };
    const exchange = (value: string, resource?: string) =>
      token({ grant_type: 'authorization_code', code: value, code_verifier: verifier, ...(resource && { resource }) });
    return { oauth, names, send, start, code, token, exchange };
  };

  it('describes each endpoint, and nothing that does not exist', async () => {
    const { oauth, send } = await setup();
    const at = async (path: string) =>
      (await (await send(`/.well-known/oauth-protected-resource${path}`)).json()) as Record<string, unknown>;
    assert.deepEqual([(await at('/a/mcp')).resource, (await at('/a/mcp')).resource_name], [siteA, 'Site A']);
    assert.deepEqual([(await at('/mcp')).resource, (await at('')).resource], [main, main]);
    assert.equal(await send('/.well-known/oauth-protected-resource/c/mcp'), undefined);
    assert.equal(await send('/.well-known/oauth-protected-resource//evil.example.com/mcp'), undefined);
    assert.match(
      oauth.unauthorized(false, siteA).headers.get('www-authenticate') ?? '',
      /resource_metadata="https:\/\/m\.example\.com\/\.well-known\/oauth-protected-resource\/a\/mcp"/,
    );
  });

  it('a token works only for the endpoint the person approved', async () => {
    const { oauth, code, exchange } = await setup();
    const asked = await code(siteA);
    assert.equal(asked.view?.resource, siteA);
    // Without `resource` on the token request the approved endpoint still applies, not the main one.
    const bearer = `Bearer ${(await exchange(asked.code)).access_token}`;
    assert.equal((await oauth.authenticate(bearer, siteA))?.resource, siteA);
    assert.equal(await oauth.authenticate(bearer, siteB), undefined);
    assert.equal(await oauth.authenticate(bearer), undefined);
    const plain = `Bearer ${(await exchange((await code()).code)).access_token}`;
    assert.ok(await oauth.authenticate(plain));
    assert.equal(await oauth.authenticate(plain, siteA), undefined);
    assert.deepEqual((await oauth.grants('owner')).map((grant) => grant.resource).sort(), [siteA, main].sort());
  });

  it('refuses to move a code or a refresh token to another endpoint', async () => {
    const { code, exchange, token, start } = await setup();
    assert.equal((await exchange((await code(siteA)).code, siteB)).error, 'invalid_target');
    const tokens = await exchange((await code(siteA)).code, siteA);
    const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token ?? '' };
    assert.equal((await token({ ...refresh, resource: main })).error, 'invalid_target');
    assert.ok((await token({ ...refresh, resource: siteA })).access_token);
    for (const unknown of [`${origin}/c/mcp`, `${siteA}?x=1`, 'https://other.example.com/a/mcp'])
      assert.equal(new URL((await start(unknown)).headers.get('location') ?? '').searchParams.get('error'), 'invalid_target');
  });

  it('never asks about URLs that cannot be an endpoint here', async () => {
    const asked: string[] = [];
    const oauth = createOAuthServer({
      issuer: origin,
      resource: main,
      consentUrl: '/consent',
      scopes: { read: 'Read' },
      store: memoryStore(),
      extraResources: (url) => {
        asked.push(url);
        return {};
      },
    });
    const body = JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
    const client = await ((await oauth.handle(new Request(`${origin}/register`, { method: 'POST', body }))) as Response).json();
    for (const resource of ['https://other.example.com/a/mcp', `${siteA}?x=1`, `${siteA}#x`]) {
      const query = new URLSearchParams({
        client_id: client.client_id,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource,
      });
      const response = (await oauth.handle(new Request(`${origin}/authorize?${query}`))) as Response;
      assert.equal(new URL(response.headers.get('location') ?? '').searchParams.get('error'), 'invalid_target', resource);
    }
    assert.deepEqual(asked, []);
  });

  it('an endpoint that goes away stops its tokens', async () => {
    const { oauth, names, code, exchange, token } = await setup();
    const tokens = await exchange((await code(siteA)).code);
    names.delete(siteA);
    assert.equal(await oauth.authenticate(`Bearer ${tokens.access_token}`, siteA), undefined);
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token ?? '' })).error, 'invalid_grant');
  });
});
