import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { getConnInfo } from '@hono/node-server/conninfo';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createOAuthServer, type PostOptions, sqliteStore } from 'hkaimcp';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createApiKeys, createSessions } from './auth.ts';
import type { Config } from './config.ts';
import { type Caller, createMcpServer, SCOPES } from './mcp.ts';
import { createNotes, NoteError } from './notes.ts';
import { createAppNotifier, describeError, MANUAL_PROVIDERS, type ManualProvider, OWNER } from './notify.ts';
import { CONSENT_CSP, consentPage, loginPage, messagePage, PAGE_CSP } from './pages.ts';

const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const publicDir = new URL('../public/', import.meta.url);
const staticFiles: Record<string, string> = { '/': 'index.html', '/app.js': 'app.js' };
const types: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8' };

export function createApp(config: Config, db: DatabaseSync, options: { post?: PostOptions } = {}) {
  const notifier = createAppNotifier(db, {
    serviceName: config.serviceName,
    policy: config.webhookPolicy,
    ...(options.post && { post: options.post }),
  });
  const notes = createNotes(db, notifier);
  const keys = createApiKeys(db, config.tokenPrefix);
  const sessions = createSessions(db, config.ownerPassword, config.publicUrl.startsWith('https:'));
  const mcpUrl = `${config.publicUrl}/mcp`;
  const oauth = createOAuthServer({
    issuer: config.publicUrl,
    resource: mcpUrl,
    consentUrl: `${config.publicUrl}/oauth/consent`,
    scopes: SCOPES,
    store: sqliteStore(db),
    tokenPrefix: config.tokenPrefix,
    resourceName: config.serviceName,
    // Clients that identify with a client ID metadata document (MCP 2025-11-25) sign in without registering.
    clientIdMetadataDocuments: true,
  });

  const app = new Hono();

  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
  });

  // Who is calling, for rate limits. Proxy headers count only when TRUST_PROXY is on.
  const clientAddress = (c: Context): string => {
    if (config.trustProxy) {
      const forwarded = c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
      if (forwarded) return forwarded;
    }
    try {
      return getConnInfo(c).remote.address ?? 'unknown';
    } catch {
      return 'unknown'; // not running on @hono/node-server (e.g. app.fetch in a unit test)
    }
  };

  // OAuth: metadata, registration, authorize, token, revoke. Rate limited per address.
  app.use('*', async (c, next) => (await oauth.handle(c.req.raw, { clientAddress: clientAddress(c) })) ?? next());

  // MCP over Streamable HTTP, stateless: one server per request, JSON responses.
  app.all('/mcp', bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
    const authorization = c.req.header('authorization');
    const key = keys.authenticate(authorization);
    const grant = key ? undefined : await oauth.authenticate(authorization);
    if (!key && !grant) return oauth.unauthorized(Boolean(authorization));
    if (c.req.method !== 'POST') return c.body(null, 405, { Allow: 'POST' });
    const caller: Caller = key
      ? { subscriber: `key:${key.id}`, scopes: Object.keys(SCOPES) }
      : { subscriber: `grant:${grant?.grantId}`, scopes: grant?.scopes ?? [] };
    const server = createMcpServer({ name: config.serviceName, version, notes, notifier }, caller);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  });

  // Sign-in for the owner.
  const safeNext = (value: unknown) => (typeof value === 'string' && /^\/(?![/\\])/.test(value) ? value : '/');
  const html = (body: string, status: 200 | 400 | 403 | 404 | 429 = 200, csp = PAGE_CSP) =>
    new Response(body, {
      status,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp, 'Cache-Control': 'no-store' },
    });
  const sameOrigin = (origin: string | undefined) => origin === config.publicUrl;

  app.get('/login', (c) => html(loginPage(config.serviceName, safeNext(c.req.query('next')))));
  app.post('/login', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    if (!sameOrigin(c.req.header('origin')))
      return html(messagePage(config.serviceName, '요청을 처리할 수 없습니다', '다시 시도해 주세요.'), 403);
    const form = await c.req.parseBody();
    const next = safeNext(form.next);
    const cookie = sessions.login(String(form.password ?? ''), clientAddress(c));
    if (!cookie) return html(loginPage(config.serviceName, next, '비밀번호가 맞지 않거나 시도가 너무 많습니다.'), 400);
    return c.body(null, 303, { Location: next, 'Set-Cookie': cookie });
  });
  app.post('/logout', (c) => {
    if (!sameOrigin(c.req.header('origin'))) return c.body(null, 403);
    return c.body(null, 303, { Location: '/login', 'Set-Cookie': sessions.logout(c.req.header('cookie')) });
  });

  // The consent screen for an agent's OAuth request.
  app.get('/oauth/consent', async (c) => {
    const id = c.req.query('request') ?? '';
    if (!sessions.isOwner(c.req.header('cookie')))
      return c.redirect(`/login?next=${encodeURIComponent(`/oauth/consent?request=${id}`)}`, 303);
    const request = await oauth.pending(id);
    if (!request) return html(messagePage(config.serviceName, '만료된 요청입니다', '연결하려던 앱에서 다시 시도해 주세요.'), 404);
    return html(consentPage(config.serviceName, request), 200, CONSENT_CSP);
  });
  app.post('/oauth/consent', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    // Origin check first: a cross-site form post never reaches the approval.
    if (!sameOrigin(c.req.header('origin')) || !sessions.isOwner(c.req.header('cookie'))) {
      return html(messagePage(config.serviceName, '승인할 수 없습니다', '이 화면을 새로 열어 다시 시도해 주세요.'), 403);
    }
    const form = await c.req.parseBody({ all: true });
    const id = String(form.request ?? '');
    const picked = ([] as unknown[]).concat(form.scope ?? []).map(String);
    const request = await oauth.pending(id);
    if (!request) return html(messagePage(config.serviceName, '만료된 요청입니다', '연결하려던 앱에서 다시 시도해 주세요.'), 404);
    const scopes = request.scopes.map((s) => s.name).filter((name) => picked.includes(name));
    const target =
      form.decision === 'approve' && scopes.length ? await oauth.approve(id, { subject: OWNER, scopes }) : await oauth.deny(id);
    if (!target) return html(messagePage(config.serviceName, '만료된 요청입니다', '연결하려던 앱에서 다시 시도해 주세요.'), 404);
    return c.redirect(target, 303);
  });

  // JSON API for the web screen. Owner only; writes need a same-origin JSON request.
  const api = new Hono();
  api.use('*', async (c, next) => {
    if (!sessions.isOwner(c.req.header('cookie'))) return c.json({ error: '로그인이 필요합니다.' }, 401);
    if (c.req.method !== 'GET' && (!sameOrigin(c.req.header('origin')) || !c.req.header('content-type')?.startsWith('application/json'))) {
      return c.json({ error: '잘못된 요청입니다.' }, 403);
    }
    return next();
  });
  api.use('*', bodyLimit({ maxSize: 64 * 1024 }));
  api.onError((error, c) => {
    const message = error instanceof NoteError ? error.message : describeError(error);
    if (!message) console.error('API failed', error);
    return c.json({ error: message ?? '서버 오류입니다.' }, message ? 400 : 500);
  });
  const body = async (c: { req: { json: () => Promise<unknown> } }) =>
    ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  const provider = (value: string): ManualProvider => {
    if (!(MANUAL_PROVIDERS as readonly string[]).includes(value)) throw new NoteError('알 수 없는 알림 공급자입니다.');
    return value as ManualProvider;
  };

  api.get('/me', (c) => c.json({ serviceName: config.serviceName, mcpUrl, version }));
  api.get('/notes', (c) => c.json(notes.list()));
  api.post('/notes', async (c) => {
    const input = await body(c);
    return c.json(await notes.add({ title: String(input.title ?? ''), body: String(input.body ?? '') }), 201);
  });
  api.delete('/notes/:id', async (c) => c.json({ deleted: await notes.delete(c.req.param('id')) }));
  api.get('/connections', async (c) =>
    c.json({
      mcpUrl,
      grants: await oauth.grants(OWNER),
      keys: keys.list(),
      ...(await notifier.status(OWNER)),
      failures: (await notifier.failures(OWNER)).failures,
    }),
  );
  api.post('/keys', async (c) => c.json(keys.create(String((await body(c)).name ?? '')), 201));
  api.delete('/keys/:id', (c) => c.json({ removed: keys.remove(c.req.param('id')) }));
  api.delete('/grants/:id', async (c) => c.json({ removed: await oauth.revokeGrant(OWNER, c.req.param('id')) }));
  api.post('/webhooks/grok', async (c) =>
    c.json(await notifier.prepareGrok(OWNER, { url: String((await body(c)).url ?? ''), rotateSecret: true })),
  );
  api.post('/webhooks/:provider', async (c) => {
    const name = provider(c.req.param('provider'));
    if (name === 'grok') throw new NoteError('Grok은 /webhooks/grok을 씁니다.');
    const input = await body(c);
    return c.json(await notifier.setWebhook(OWNER, { provider: name, url: String(input.url ?? ''), secret: String(input.secret ?? '') }));
  });
  api.post('/webhooks/:provider/test', async (c) => {
    const input = await body(c);
    const replacementId = typeof input.replacementId === 'string' ? input.replacementId : undefined;
    return c.json(await notifier.test(OWNER, { provider: provider(c.req.param('provider')), replacementId }));
  });
  api.delete('/webhooks/:provider', async (c) => c.json(await notifier.remove(OWNER, { provider: provider(c.req.param('provider')) })));
  api.post('/failures/:id/retry', async (c) => c.json(await notifier.retry(OWNER, c.req.param('id'))));
  app.route('/api', api);

  app.get('/healthz', (c) => c.json({ ok: true }));

  // The web screen: plain HTML + JS, no build step.
  app.get('*', (c) => {
    const file = staticFiles[c.req.path];
    if (!file) return c.notFound();
    const type = types[file.split('.').pop() ?? ''] ?? 'application/octet-stream';
    return new Response(readFileSync(new URL(file, publicDir)), {
      headers: { 'Content-Type': type, 'Content-Security-Policy': PAGE_CSP, 'Cache-Control': 'no-cache' },
    });
  });

  return { app, oauth, notifier, notes, keys };
}
