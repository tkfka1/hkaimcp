import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { HkaimcpError } from '../src/errors.ts';
import { isClientIdUrl } from '../src/oauth/cimd.ts';
import { createOAuthServer, type OAuthServer, type OAuthServerOptions, sqliteStore } from '../src/oauth/index.ts';
import type { Transport } from '../src/webhooks/index.ts';

const callback = 'http://127.0.0.1:47124/callback';
const DOC_URL = 'https://agent.muse.ai/oauth/client.json';

/** An MCP client that identifies itself with a client ID metadata document instead of registering. */
class DocAgent implements OAuthClientProvider {
  redirectUrl = callback;
  clientMetadataUrl: string;
  authorizationUrl?: URL;
  #client?: OAuthClientInformationMixed;
  #tokens?: OAuthTokens;
  #verifier = '';
  readonly clientMetadata: OAuthClientMetadata = {
    client_name: 'Muse',
    redirect_uris: [callback],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  constructor(url = DOC_URL) {
    this.clientMetadataUrl = url;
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

/** Documents served at public addresses (the SSRF guard sees 93.184.216.34), with fetch counts. */
const documents = new Map<string, { status?: number; body: string; headers?: Record<string, string> }>();
const fetched: string[] = [];
let resolvesTo = '93.184.216.34';
const transport: Transport = async ({ url, method, maxResponseBytes }) => {
  assert.equal(method, 'GET');
  fetched.push(url.href);
  const doc = documents.get(url.href);
  // Like nodeTransport: a larger body is refused.
  if (doc && Buffer.byteLength(doc.body) > maxResponseBytes) throw new HkaimcpError('response_too_large', 'too large');
  return doc ? { status: doc.status ?? 200, body: doc.body, headers: doc.headers ?? {} } : { status: 404, body: 'not found', headers: {} };
};
const serve = (url: string, document: Record<string, unknown>, headers: Record<string, string> = {}) =>
  documents.set(url, { body: JSON.stringify(document), headers });
const goodDocument = (url = DOC_URL) => ({
  client_id: url,
  client_name: 'Muse',
  redirect_uris: [callback],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
});

function harness(extra: Partial<OAuthServerOptions> = {}) {
  let server: Server;
  const ctx = { base: '', oauth: undefined as unknown as OAuthServer, clock: 1_765_000_000 };
  before(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = new Request(new URL(req.url ?? '/', ctx.base), {
        method: req.method ?? 'GET',
        headers: req.headers as Record<string, string>,
        ...(chunks.length && { body: Buffer.concat(chunks) }),
      });
      const answer = async () =>
        (await ctx.oauth.handle(request)) ??
        ((await ctx.oauth.authenticate(request.headers.get('authorization'))) ? new Response('{}') : ctx.oauth.unauthorized());
      const response = await answer().catch((error) => new Response(String(error), { status: 500 }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    ctx.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ctx.oauth = createOAuthServer({
      issuer: ctx.base,
      resource: `${ctx.base}/mcp`,
      consentUrl: 'https://app.example.com/oauth/consent',
      scopes: { read: 'Read', write: 'Write' },
      store: sqliteStore(new DatabaseSync(':memory:')),
      clientIdMetadataDocuments: { lookup: async () => [{ address: resolvesTo, family: 4 }], transport },
      now: () => ctx.clock,
      rateLimits: false,
      ...extra,
    });
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return ctx;
}

const authorizeUrl = (base: string, params: Record<string, string>) =>
  `${base}/authorize?${new URLSearchParams({
    response_type: 'code',
    redirect_uri: callback,
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256',
    ...params,
  })}`;

describe('OAuth Client ID Metadata Documents', () => {
  const ctx = harness();

  it('the SDK client signs in with its document URL as client_id, without registering', async () => {
    serve(DOC_URL, goodDocument());
    const meta = await (await fetch(`${ctx.base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(meta.client_id_metadata_document_supported, true);
    const agent = new DocAgent();
    assert.equal(await auth(agent, { serverUrl: `${ctx.base}/mcp` }), 'REDIRECT');
    assert.equal(agent.authorizationUrl?.searchParams.get('client_id'), DOC_URL);
    const response = await fetch(agent.authorizationUrl as URL, { redirect: 'manual' });
    assert.equal(response.status, 303);
    const id = new URL(response.headers.get('location') ?? '').searchParams.get('request') ?? '';
    const view = await ctx.oauth.pending(id);
    assert.equal(view?.clientName, 'Muse');
    assert.equal(view?.clientIdHost, 'agent.muse.ai');
    assert.equal(view?.platform, 'muse');
    const redirect = new URL((await ctx.oauth.approve(id, { subject: 'owner', scopes: ['read'] })) ?? '');
    assert.equal(
      await auth(agent, { serverUrl: `${ctx.base}/mcp`, authorizationCode: redirect.searchParams.get('code') ?? '' }),
      'AUTHORIZED',
    );
    const tokens = agent.tokens() as OAuthTokens;
    assert.equal((await ctx.oauth.authenticate(`Bearer ${tokens.access_token}`))?.clientId, DOC_URL);
    const [grant] = await ctx.oauth.grants('owner');
    assert.equal(grant?.clientName, 'Muse');
    // Refresh uses the stored client, even after the document is gone.
    documents.delete(DOC_URL);
    ctx.clock += 7 * 86_400;
    assert.equal(await auth(agent, { serverUrl: `${ctx.base}/mcp` }), 'AUTHORIZED');
    assert.notEqual((agent.tokens() as OAuthTokens).access_token, tokens.access_token);
  });

  it('refuses documents that do not describe themselves, carry secrets, or allow other redirects', async () => {
    const cases: [string, Record<string, unknown> | string, RegExp][] = [
      ['https://a.example/wrong-id.json', { ...goodDocument('https://a.example/other.json') }, /client_id is not its own URL/],
      [
        'https://a.example/secret.json',
        { ...goodDocument('https://a.example/secret.json'), client_secret: 'x' },
        /cannot carry a client secret/,
      ],
      [
        'https://a.example/basic.json',
        { ...goodDocument('https://a.example/basic.json'), token_endpoint_auth_method: 'client_secret_basic' },
        /Only public clients/,
      ],
      [
        'https://a.example/http.json',
        { ...goodDocument('https://a.example/http.json'), redirect_uris: ['http://evil.example/cb'] },
        /redirect_uris/,
      ],
      ['https://a.example/not-json.json', 'not json', /not JSON/],
      ['https://a.example/big.json', { ...goodDocument('https://a.example/big.json'), pad: 'x'.repeat(6000) }, /refused/],
    ];
    for (const [url, doc, message] of cases) {
      documents.set(url, { body: typeof doc === 'string' ? doc : JSON.stringify(doc) });
      const response = await fetch(authorizeUrl(ctx.base, { client_id: url }), { redirect: 'manual' });
      assert.equal(response.status, 400, url);
      assert.match(await response.text(), message, url);
    }
    // 404 and a redirect that is not in the document
    assert.match(await (await fetch(authorizeUrl(ctx.base, { client_id: 'https://a.example/missing.json' }))).text(), /HTTP 404/);
    serve('https://a.example/ok.json', goodDocument('https://a.example/ok.json'));
    const other = await fetch(authorizeUrl(ctx.base, { client_id: 'https://a.example/ok.json', redirect_uri: 'http://127.0.0.1:9/cb' }), {
      redirect: 'manual',
    });
    assert.equal(other.status, 400);
  });

  it('never fetches private addresses or non-HTTPS client ids', async () => {
    serve('https://internal.example/client.json', goodDocument('https://internal.example/client.json'));
    resolvesTo = '10.0.0.5';
    const count = fetched.length;
    const response = await fetch(authorizeUrl(ctx.base, { client_id: 'https://internal.example/client.json' }));
    resolvesTo = '93.184.216.34';
    assert.equal(response.status, 400);
    assert.match(await response.text(), /address is not allowed/);
    for (const id of [
      'http://a.example/client.json',
      'https://a.example/',
      'https://a.example/x#f',
      'https://u:p@a.example/x',
      'https://a.example/a/../b',
    ]) {
      const r = await fetch(authorizeUrl(ctx.base, { client_id: id }));
      assert.equal(r.status, 400, id);
      assert.match(await r.text(), /Unknown client_id/, id);
    }
    assert.equal(fetched.length, count, 'none of them were fetched');
  });

  it('caches a document for its max-age (at least 5 minutes, at most a day)', async () => {
    const url = 'https://cache.example/client.json';
    serve(url, goodDocument(url), { 'cache-control': 'max-age=600' });
    const count = () => fetched.filter((f) => f === url).length;
    const go = async () => {
      const response = await fetch(authorizeUrl(ctx.base, { client_id: url }), { redirect: 'manual' });
      await response.arrayBuffer();
      return response;
    };
    assert.equal((await go()).status, 303);
    assert.equal((await go()).status, 303);
    assert.equal(count(), 1, 'cached');
    ctx.clock += 601;
    assert.equal((await go()).status, 303);
    assert.equal(count(), 2, 'fetched again after max-age');
    // A document that is gone or broken after its cache time stops new sign-ins.
    documents.set(url, { body: '{}' });
    ctx.clock += 601;
    assert.equal((await go()).status, 400);
  });

  it('isClientIdUrl follows the draft', () => {
    assert.ok(isClientIdUrl('https://a.example/client.json'));
    assert.ok(isClientIdUrl('https://a.example/c?v=1'));
    for (const bad of [
      'https://a.example',
      'https://a.example/',
      'http://a.example/c',
      'https://a.example/c#x',
      'https://a.example/./c',
      'https://a.example/%2e%2e/c',
      'https://A.example/c',
    ])
      assert.equal(isClientIdUrl(bad), false, bad);
  });
});

describe('Client ID Metadata Documents are off by default', () => {
  const ctx = harness({ clientIdMetadataDocuments: false });
  it('does not advertise or fetch them', async () => {
    serve(DOC_URL, goodDocument());
    const count = fetched.length;
    const meta = await (await fetch(`${ctx.base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(meta.client_id_metadata_document_supported, undefined);
    const response = await fetch(authorizeUrl(ctx.base, { client_id: DOC_URL }));
    assert.equal(response.status, 400);
    assert.equal(fetched.length, count);
  });
});
