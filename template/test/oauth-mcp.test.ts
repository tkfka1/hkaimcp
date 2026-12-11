import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { login, startApp, startReceiver } from './helpers.ts';

const callback = 'http://127.0.0.1:47999/callback';
const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text ?? '';

/** An agent that connects through OAuth with the official SDK, like Claude, ChatGPT or Grok Bot do. */
class Agent implements OAuthClientProvider {
  redirectUrl = callback;
  clientMetadata = {
    client_name: 'Test Agent',
    redirect_uris: [callback],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  authorizationUrl?: URL;
  #client?: OAuthClientInformationMixed;
  #tokens?: OAuthTokens;
  #verifier = '';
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

describe('template: OAuth + MCP end to end', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  let receiver: Awaited<ReturnType<typeof startReceiver>>;
  let cookie = '';
  before(async () => {
    receiver = await startReceiver();
    app = await startApp(receiver.post);
    cookie = await login(app.base);
  });
  after(async () => {
    await app.close();
    await receiver.close();
  });

  /** Connect the agent: SDK starts OAuth, the owner approves `scopes` on the consent page, the SDK finishes. */
  async function connect(scopes: string[]) {
    const agent = new Agent();
    const mcpUrl = new URL(`${app.base}/mcp`);
    let transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: agent });
    await assert.rejects(new Client({ name: 'agent', version: '1' }).connect(transport), /Unauthorized/);

    const authorize = await fetch(agent.authorizationUrl as URL, { redirect: 'manual' });
    assert.equal(authorize.status, 303);
    const consentUrl = new URL(authorize.headers.get('location') ?? '');
    assert.equal(consentUrl.pathname, '/oauth/consent');
    const page = await fetch(consentUrl, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Test Agent의 연결 요청/);
    assert.doesNotMatch(page.headers.get('content-security-policy') ?? '', /form-action/, 'approval must be able to redirect to the agent');

    const form = new URLSearchParams({ request: consentUrl.searchParams.get('request') ?? '', decision: 'approve' });
    for (const scope of scopes) form.append('scope', scope);
    const approved = await fetch(`${app.base}/oauth/consent`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, Origin: app.base, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    assert.equal(approved.status, 303);
    const back = new URL(approved.headers.get('location') ?? '');
    assert.equal(back.origin + back.pathname, callback);
    await transport.finishAuth(back.searchParams.get('code') ?? '');

    transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: agent });
    const client = new Client({ name: 'agent', version: '1' });
    await client.connect(transport);
    return { client, agent };
  }

  it('read-only approval hides write tools', async () => {
    const { client } = await connect(['read']);
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(tools, ['get_notification_webhook', 'list_notes', 'list_notification_webhook_failures', 'list_unread_activity']);
    const denied = await client.callTool({ name: 'add_note', arguments: { title: 'x' } });
    assert.equal(denied.isError, true);
    await client.close();
  });

  it('read+write approval can add notes, and the grant shows up for the owner', async () => {
    const { client } = await connect(['read', 'write']);
    assert.equal((await client.listTools()).tools.length, 12);
    const added = await client.callTool({ name: 'add_note', arguments: { title: '첫 메모', body: '본문' } });
    assert.equal(added.isError, undefined);
    const listed = JSON.parse(text(await client.callTool({ name: 'list_notes', arguments: {} })));
    assert.equal(listed[0].title, '첫 메모');
    const bad = await client.callTool({ name: 'add_note', arguments: { title: '   ' } });
    assert.deepEqual([bad.isError, text(bad)], [true, 'Title must be 1 to 200 characters']);

    const connections = await (await fetch(`${app.base}/api/connections`, { headers: { cookie } })).json();
    assert.ok(
      connections.grants.some(
        (grant: { clientName: string; scopes: string[] }) => grant.clientName === 'Test Agent' && grant.scopes.length === 2,
      ),
    );
    await client.close();
  });

  it('polling (Meta Muse): unread activity is returned once', async () => {
    const { client } = await connect(['read', 'write']);
    await client.callTool({ name: 'list_unread_activity', arguments: { limit: 100 } }); // drain earlier tests
    await client.callTool({ name: 'add_note', arguments: { title: '폴링용' } });
    const first = JSON.parse(text(await client.callTool({ name: 'list_unread_activity', arguments: {} })));
    assert.deepEqual(
      first.events.map((event: { type: string; title: string }) => [event.type, event.title]),
      [['note.created', '폴링용']],
    );
    const peek = JSON.parse(text(await client.callTool({ name: 'list_unread_activity', arguments: { markRead: false } })));
    assert.equal(peek.events.length, 0);
    await client.close();
  });

  it('polling: each connection keeps its own place (one app reading does not hide events from another)', async () => {
    const one = await connect(['read', 'write']);
    const two = await connect(['read']);
    await one.client.callTool({ name: 'list_unread_activity', arguments: { limit: 100 } });
    await two.client.callTool({ name: 'list_unread_activity', arguments: { limit: 100 } });
    await one.client.callTool({ name: 'add_note', arguments: { title: '둘 다' } });
    const read = async (c: typeof one, args: Record<string, unknown> = {}) =>
      JSON.parse(text(await c.client.callTool({ name: 'list_unread_activity', arguments: args }))).events.map(
        (e: { title: string }) => e.title,
      );
    assert.deepEqual(await read(one, { markRead: false }), ['둘 다']);
    assert.deepEqual(await read(one, { markRead: false }), [], 'markRead=false still moves this connection on (Meta Muse)');
    assert.deepEqual(await read(two, { types: ['note.created'] }), ['둘 다'], 'the other connection still gets it');
    await one.client.close();
    await two.client.close();
  });

  it('a revoked grant stops working', async () => {
    const { client, agent } = await connect(['read']);
    const { grants } = await (await fetch(`${app.base}/api/connections`, { headers: { cookie } })).json();
    for (const grant of grants) {
      const response = await fetch(`${app.base}/api/grants/${grant.id}`, {
        method: 'DELETE',
        headers: { cookie, Origin: app.base, 'Content-Type': 'application/json' },
      });
      assert.equal(response.status, 200);
    }
    const direct = await fetch(`${app.base}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agent.tokens()?.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(direct.status, 401);
    assert.match(direct.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
    await client.close().catch(() => {});
  });

  it('an API key (Codex, Claude Code) gets every tool', async () => {
    const created = await fetch(`${app.base}/api/keys`, {
      method: 'POST',
      headers: { cookie, Origin: app.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'codex' }),
    });
    assert.equal(created.status, 201);
    const { key } = await created.json();
    assert.match(key, /^app_key_/);
    const client = new Client({ name: 'codex', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${app.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }),
    );
    assert.equal((await client.listTools()).tools.length, 12);
    await client.close();
  });

  it('refuses unauthenticated MCP calls with a discoverable 401', async () => {
    const response = await fetch(`${app.base}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(response.status, 401);
    assert.equal(
      response.headers.get('www-authenticate'),
      `Bearer resource_metadata="${app.base}/.well-known/oauth-protected-resource/mcp"`,
    );
    const metadata = await (await fetch(`${app.base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.deepEqual(metadata.scopes_supported, ['read', 'write']);
  });

  it('guards the consent page and the web API', async () => {
    assert.equal((await fetch(`${app.base}/oauth/consent?request=x`, { redirect: 'manual' })).status, 303, 'signed out → login');
    const forged = await fetch(`${app.base}/oauth/consent`, {
      method: 'POST',
      headers: { cookie, Origin: 'https://evil.example.com', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request: crypto.randomUUID(), decision: 'approve', scope: 'write' }),
    });
    assert.equal(forged.status, 403);
    assert.equal((await fetch(`${app.base}/api/notes`)).status, 401);
    const noOrigin = await fetch(`${app.base}/api/notes`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: '{"title":"x"}',
    });
    assert.equal(noOrigin.status, 403);
    const wrong = await fetch(`${app.base}/login`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: 'nope' }),
    });
    assert.equal(wrong.status, 400);
    const page = await fetch(`${app.base}/`);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(await page.text(), /hkaiservice@v0\.4\.3/);
  });
});
