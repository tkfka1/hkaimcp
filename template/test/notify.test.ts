import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { generateWebhookSecret, verifyGrokWebhook, verifyStandardWebhook } from 'hkaimcp';
import { z } from 'zod';
import { OWNER } from '../src/notify.ts';
import { login, type Received, startApp, startReceiver } from './helpers.ts';

/** Notifications to every provider, set up the way an agent does it: through MCP tools. */
describe('template: notifications', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  let receiver: Awaited<ReturnType<typeof startReceiver>>;
  let client: Client;
  const dotsSecret = generateWebhookSecret();
  let answer: (hit: Received) => { status: number; body?: string } = () => ({ status: 200 });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]?.text ?? '';
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  const hitsTo = (path: string) => receiver.hits.filter((hit) => hit.path === path);

  before(async () => {
    receiver = await startReceiver((hit) => answer(hit));
    app = await startApp(receiver.post);
    const cookie = await login(app.base);
    const { key } = await (
      await fetch(`${app.base}/api/keys`, {
        method: 'POST',
        headers: { cookie, Origin: app.base, 'Content-Type': 'application/json' },
        body: '{"name":"t"}',
      })
    ).json();
    client = new Client({ name: 'agent', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${app.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }),
    );
  });
  after(async () => {
    await client.close();
    await app.close();
    await receiver.close();
  });
  beforeEach(() => {
    answer = () => ({ status: 200 });
  });

  it('Grok Bot: prepare → set_sender_secret → test → signed deliveries', async () => {
    const prepared = await call('prepare_grok_webhook', { url: receiver.url('/grok') });
    assert.ok(prepared.replacementId);
    assert.match(prepared.senderSecret, /^[0-9a-f]{64}$/);

    // Before the test passes, nothing is delivered to the new routine.
    await call('add_note', { title: '테스트 전' });
    await app.notifier.deliverDue();
    assert.equal(hitsTo('/grok').length, 0);

    const tested = await call('test_notification_webhook', { provider: 'grok', replacementId: prepared.replacementId });
    assert.equal(tested.status, 200);
    const [test] = hitsTo('/grok');
    assert.equal(JSON.parse(test?.body ?? '{}').type, 'test');
    assert.ok(verifyGrokWebhook(test?.headers['x-grokbot-signature'] as string, test?.body ?? '', prepared.senderSecret));

    await call('add_note', { title: '그록에게' });
    assert.equal(await app.notifier.deliverDue(), 1);
    const delivered = hitsTo('/grok')[1];
    const payload = JSON.parse(delivered?.body ?? '{}');
    assert.deepEqual([payload.type, payload.title], ['note.created', '그록에게']);
    assert.equal(delivered?.headers['idempotency-key'], payload.id);
    assert.ok(verifyGrokWebhook(delivered?.headers['x-grokbot-signature'] as string, delivered?.body ?? '', prepared.senderSecret));

    // Asking again for the same routine returns the same key (the bot may have lost it); rotating makes a new one.
    assert.equal((await call('prepare_grok_webhook', { url: receiver.url('/grok') })).senderSecret, prepared.senderSecret);
    const rotated = await call('prepare_grok_webhook', { url: receiver.url('/grok'), rotateSecret: true });
    assert.notEqual(rotated.senderSecret, prepared.senderSecret);
    await call('add_note', { title: '교체 중' });
    await app.notifier.deliverDue();
    assert.ok(
      verifyGrokWebhook(
        hitsTo('/grok').at(-1)?.headers['x-grokbot-signature'] as string,
        hitsTo('/grok').at(-1)?.body ?? '',
        prepared.senderSecret,
      ),
      'old key until the test passes',
    );
    await call('test_notification_webhook', { provider: 'grok', replacementId: rotated.replacementId });
    await call('remove_notification_webhook', { provider: 'grok' });
  });

  it('Paseo Hub: Bearer key, test, delivery', async () => {
    await call('set_notification_webhook', { provider: 'paseo', url: receiver.url('/paseo'), secret: 'phk_secret_1' });
    assert.equal((await call('test_notification_webhook', { provider: 'paseo' })).status, 200);
    await call('add_note', { title: '파세오' });
    await app.notifier.deliverDue();
    const hits = hitsTo('/paseo');
    assert.equal(hits.length, 2);
    for (const hit of hits) assert.equal(hit.headers.authorization, 'Bearer phk_secret_1');
    await call('remove_notification_webhook', { provider: 'paseo' });
  });

  it('Discord: chat text with mentions off', async () => {
    await call('set_notification_webhook', { provider: 'discord', url: receiver.url('/discord') });
    await call('test_notification_webhook', { provider: 'discord' });
    await call('add_note', { title: '디스코드' });
    await app.notifier.deliverDue();
    assert.deepEqual(JSON.parse(hitsTo('/discord').at(-1)?.body ?? '{}'), {
      content: '새 메모: 디스코드',
      allowed_mentions: { parse: [] },
    });
    await call('remove_notification_webhook', { provider: 'discord' });
  });

  it('OpenAI dots: events/list, verified events/subscribe, Standard Webhooks delivery', async () => {
    const anything = z.looseObject({});
    const list = await client.request({ method: 'events/list' }, anything);
    assert.deepEqual(
      (list.events as { name: string }[]).map((event) => event.name),
      ['note.created', 'note.deleted'],
    );

    answer = (hit) => {
      if (!verifyStandardWebhook({ headers: hit.headers as Record<string, string>, body: hit.body, secret: dotsSecret }))
        return { status: 401 };
      const body = JSON.parse(hit.body);
      return { status: 200, body: body.type === 'verification' ? JSON.stringify({ challenge: body.challenge }) : '{}' };
    };
    const params = { name: 'note.created', delivery: { mode: 'webhook', url: receiver.url('/dots'), secret: dotsSecret } };
    const subscribed = await client.request({ method: 'events/subscribe', params }, anything);
    assert.match(subscribed.id as string, /^sub_/);

    await call('add_note', { title: '닷츠' });
    await app.notifier.deliverDue();
    const delivered = hitsTo('/dots').at(-1);
    assert.equal(delivered?.headers['x-mcp-subscription-id'], subscribed.id);
    assert.ok(
      verifyStandardWebhook({ headers: delivered?.headers as Record<string, string>, body: delivered?.body ?? '', secret: dotsSecret }),
    );
    const occurrence = JSON.parse(delivered?.body ?? '{}');
    assert.deepEqual([occurrence.name, occurrence.data.title], ['note.created', '닷츠']);
    assert.equal(occurrence.type, undefined, 'a top-level type would mark a control message');

    // A callback that does not echo the challenge is refused with the extension's error code.
    answer = () => ({ status: 200, body: '{"challenge":"wrong"}' });
    const refused = await client
      .request(
        { method: 'events/subscribe', params: { ...params, delivery: { ...params.delivery, url: receiver.url('/dots-bad') } } },
        anything,
      )
      .catch((error) => error);
    assert.ok(refused instanceof McpError);
    assert.deepEqual([refused.code, (refused.data as { reason: string }).reason], [-32015, 'challenge_failed']);

    await client.request(
      { method: 'events/unsubscribe', params: { name: 'note.created', delivery: { mode: 'webhook', url: receiver.url('/dots') } } },
      anything,
    );
    const before = hitsTo('/dots').length;
    await call('add_note', { title: '구독 해지 뒤' });
    await app.notifier.deliverDue();
    assert.equal(hitsTo('/dots').length, before);
  });

  it('retries 5xx, stops on 410, and lets the owner retry a failure', async () => {
    await call('set_notification_webhook', { provider: 'bearer', url: receiver.url('/flaky'), secret: 'k' });
    await call('test_notification_webhook', { provider: 'bearer' });
    answer = () => ({ status: 503 });
    await call('add_note', { title: '재시도' });
    await app.notifier.deliverDue();
    const [row] = await app.notifier.deliveries(OWNER, { targetId: 'bearer:owner', limit: 1 });
    assert.deepEqual([row?.state, row?.attempts], ['queued', 1]);
    assert.ok((row?.dueAt ?? 0) > Date.now() + 10_000, 'waits before the next attempt');

    answer = () => ({ status: 410 });
    app.db.prepare("UPDATE notify_deliveries SET due_at = 0 WHERE target_id = 'bearer:owner'").run();
    await app.notifier.deliverDue();
    const {
      failures: [failure],
    } = await call('list_notification_webhook_failures', { provider: 'bearer' });
    assert.deepEqual([failure.provider, failure.status, failure.attempts], ['bearer', 410, 2]);

    answer = () => ({ status: 200 });
    assert.deepEqual(await call('retry_notification_webhook_delivery', { failureId: failure.failureId }), { queued: true });
    await app.notifier.deliverDue();
    assert.equal((await call('list_notification_webhook_failures')).failures.length, 0);
  });

  it('the web screen sets up Grok and Paseo through the same API it uses', async () => {
    const cookie = await login(app.base);
    const post = (path: string, body: unknown) =>
      fetch(`${app.base}/api${path}`, {
        method: 'POST',
        headers: { cookie, Origin: app.base, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    const grok = await (await post('/webhooks/grok', { url: receiver.url('/web-grok') })).json();
    assert.match(grok.senderSecret, /^[0-9a-f]{64}$/);
    const grokTest = await (await post('/webhooks/grok/test', { replacementId: grok.replacementId })).json();
    assert.equal(grokTest.status, 200);
    assert.ok(
      verifyGrokWebhook(
        hitsTo('/web-grok')[0]?.headers['x-grokbot-signature'] as string,
        hitsTo('/web-grok')[0]?.body ?? '',
        grok.senderSecret,
      ),
    );

    const saved = await post('/webhooks/paseo', { url: receiver.url('/web-paseo'), secret: 'phk_web' });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).url, receiver.url('/web-paseo'));
    assert.equal((await (await post('/webhooks/paseo/test', {})).json()).status, 200);
    assert.equal(hitsTo('/web-paseo')[0]?.headers.authorization, 'Bearer phk_web');

    const bad = await post('/webhooks/paseo', { url: 'http://127.0.0.1:9/x', secret: 'k' });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /blocked_address/);

    const status = await (await fetch(`${app.base}/api/connections`, { headers: { cookie } })).json();
    assert.deepEqual(
      status.targets
        .filter((t: { provider: string; testedAt: string | null }) => t.testedAt && ['grok', 'paseo'].includes(t.provider))
        .map((t: { provider: string }) => t.provider)
        .sort(),
      ['grok', 'paseo'],
    );
    for (const provider of ['grok', 'paseo']) {
      await fetch(`${app.base}/api/webhooks/${provider}`, {
        method: 'DELETE',
        headers: { cookie, Origin: app.base, 'Content-Type': 'application/json' },
      });
    }
  });

  it('refuses unsafe webhook URLs', async () => {
    await assert.rejects(
      call('set_notification_webhook', { provider: 'paseo', url: 'http://127.0.0.1:9/x', secret: 'k' }),
      /blocked_address|insecure/,
    );
    await assert.rejects(call('set_notification_webhook', { provider: 'paseo', url: 'ftp://hooks.lan/x', secret: 'k' }), /invalid_url/);
    await assert.rejects(
      call('test_notification_webhook', { provider: 'grok', replacementId: crypto.randomUUID() }),
      /No matching Grok replacement/,
    );
  });
});
