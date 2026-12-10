import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { HkaimcpError, type HkaimcpErrorCode } from '../src/errors.ts';
import { listEvents, parseSubscribeParams, refreshBefore, subscriptionId, verifyCallback } from '../src/events/index.ts';
import { bearer, detectClient, discord, getProvider, grok, mcpEvents, muse, paseo } from '../src/providers/index.ts';
import { generateWebhookSecret, verifyGrokWebhook, verifyStandardWebhook } from '../src/signing/index.ts';
import { nodeTransport, type Transport } from '../src/webhooks/index.ts';

const code = (expected: HkaimcpErrorCode) => (error: unknown) => error instanceof HkaimcpError && error.code === expected;
const message = { id: 'evt_1', payload: { id: 'evt_1', type: 'dm' }, text: '새 DM이 왔습니다' };
const now = 1_765_000_000_000;

describe('providers', () => {
  it('grok signs the body and sets the idempotency key', () => {
    const secret = grok.generateSecret?.() ?? '';
    const { body, headers } = grok.request({ id: 't', secret }, message, now);
    assert.equal(body, JSON.stringify(message.payload));
    assert.equal(headers['Idempotency-Key'], 'evt_1');
    assert.equal(verifyGrokWebhook(headers['X-Grokbot-Signature'], body, secret, { now }), true);
  });

  it('bearer and paseo send the receiver key', () => {
    for (const provider of [bearer, paseo]) {
      assert.deepEqual(provider.request({ id: 't', secret: 'phk_123' }, message).headers, {
        Authorization: 'Bearer phk_123',
        'Idempotency-Key': 'evt_1',
      });
      assert.throws(() => provider.validateSecret('has space'), code('invalid_secret'));
    }
  });

  it('discord posts text with mentions disabled', () => {
    assert.deepEqual(JSON.parse(discord.request({ id: 't', secret: '' }, message).body), {
      content: '새 DM이 왔습니다',
      allowed_mentions: { parse: [] },
    });
  });

  it('mcp-events signs with the previous secret only during the overlap', () => {
    const [secret, previousSecret] = [generateWebhookSecret(), generateWebhookSecret()];
    const target = { id: 'sub_1', secret, previousSecret, previousSecretUntil: now + 60_000 };
    const during = mcpEvents.request(target, message, now);
    assert.equal(during.headers['X-MCP-Subscription-Id'], 'sub_1');
    assert.equal(verifyStandardWebhook({ headers: during.headers, body: during.body, secret: previousSecret, now }), true);
    const later = mcpEvents.request(target, message, now + 60_001);
    assert.equal(verifyStandardWebhook({ headers: later.headers, body: later.body, secret: previousSecret, now: now + 60_001 }), false);
    assert.equal(verifyStandardWebhook({ headers: later.headers, body: later.body, secret, now: now + 60_001 }), true);
    assert.throws(() => mcpEvents.validateSecret('whsec_short'), code('invalid_secret'));
  });

  it('muse is poll-only; lookup ignores prototype keys', () => {
    assert.equal(muse.delivery, 'poll');
    assert.equal(getProvider('grok'), grok);
    assert.equal(getProvider('toString'), undefined);
  });

  it('detects Grok Bot from its cursor.com redirect', () => {
    assert.equal(detectClient('https://cursor.com/agents/oauth/callback'), 'grok');
    assert.equal(detectClient('https://www.cursor.com/cb'), 'grok');
    assert.equal(detectClient('https://evilcursor.com/cb'), undefined);
    assert.equal(detectClient('nope'), undefined);
    assert.equal(detectClient('https://muse.ai/oauth/callback'), 'muse');
    assert.equal(detectClient('https://www.meta.ai/cb'), 'muse');
    assert.equal(detectClient('http://127.0.0.1:9/cb', { clientId: 'https://agent.muse.ai/client.json' }), 'muse');
    assert.equal(detectClient('https://evilmuse.ai/cb'), undefined);
    assert.equal(detectClient('https://muse.ai.evil.example/cb'), undefined);
    assert.equal(detectClient('https://cursor.com/cb', { clientId: 'https://muse.ai/c.json' }), 'grok', 'the redirect wins');
  });
});

describe('events', () => {
  const names = ['dm.created', 'board.mentioned'];
  const secret = generateWebhookSecret();
  const valid = { name: 'dm.created', delivery: { mode: 'webhook', url: 'https://hooks.example.com/mcp-events', secret } };

  it('lists events with webhook delivery and an empty input schema', () => {
    const { events } = listEvents([{ name: 'dm.created', description: 'DM', payloadSchema: { type: 'object' } }]);
    assert.deepEqual(events[0], {
      name: 'dm.created',
      description: 'DM',
      delivery: ['webhook'],
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      payloadSchema: { type: 'object' },
    });
  });

  it('parses subscribe and unsubscribe params', () => {
    const parsed = parseSubscribeParams(valid, { names });
    assert.equal(parsed.url.href, 'https://hooks.example.com/mcp-events');
    assert.deepEqual([parsed.arguments, parsed.ttlMs], [{}, null]);
    assert.equal(
      parseSubscribeParams({ ...valid, delivery: { mode: 'webhook', url: valid.delivery.url } }, { names, requireSecret: false }).secret,
      '',
    );
    assert.throws(() => parseSubscribeParams({ ...valid, name: 'other' }, { names }), code('invalid_url'));
    assert.throws(() => parseSubscribeParams({ ...valid, ttlMs: -1 }, { names }), code('invalid_url'));
    assert.throws(() => parseSubscribeParams({ ...valid, delivery: { ...valid.delivery, mode: 'sse' } }, { names }), code('invalid_url'));
    assert.throws(
      () => parseSubscribeParams({ ...valid, delivery: { ...valid.delivery, secret: 'whsec_x' } }, { names }),
      code('invalid_secret'),
    );
    assert.throws(
      () => parseSubscribeParams({ ...valid, delivery: { ...valid.delivery, url: 'http://x.example.com' } }, { names }),
      code('insecure_url'),
    );
  });

  it('stable ids and clamped expiry', () => {
    assert.equal(
      subscriptionId('bot:1', 'https://a.example/x', 'dm.created'),
      subscriptionId('bot:1', new URL('https://a.example/x'), 'dm.created'),
    );
    assert.notEqual(
      subscriptionId('bot:1', 'https://a.example/x', 'dm.created'),
      subscriptionId('bot:2', 'https://a.example/x', 'dm.created'),
    );
    assert.match(subscriptionId('a', 'b', 'c'), /^sub_[0-9a-f]{64}$/);
    assert.equal(refreshBefore(null, 0), new Date(7 * 86_400_000).toISOString());
    assert.equal(refreshBefore(1, 0), new Date(60_000).toISOString());
    assert.equal(refreshBefore(10 * 86_400_000, 0), new Date(7 * 86_400_000).toISOString());
  });
});

describe('verifyCallback over real HTTP', () => {
  let port = 0;
  let mode: 'echo' | 'wrong' | 'error' | 'garbage' = 'echo';
  let verified = false;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    // A real receiver: check the Standard Webhooks signature before answering.
    verified = verifyStandardWebhook({ headers: req.headers as Record<string, string>, body, secret: subscriberSecret });
    if (!verified) return res.writeHead(401).end();
    const { challenge } = JSON.parse(body) as { challenge: string };
    if (mode === 'error') return res.writeHead(500).end();
    if (mode === 'garbage') return res.end('not json');
    res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ challenge: mode === 'wrong' ? `${challenge}x` : challenge }));
  });
  const subscriberSecret = generateWebhookSecret();
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const pinned: Transport = (req, signal) => nodeTransport({ ...req, destination: { address: '127.0.0.1', family: 4 } }, signal);
  const options = () => ({
    policy: 'local' as const,
    lookup: async () => [{ address: '192.168.0.5', family: 4 as const }],
    transport: pinned,
  });
  const sub = () => ({ id: 'sub_1', url: new URL(`http://hooks.lan:${port}/mcp-events`), secret: subscriberSecret });

  it('passes when the subscriber echoes the signed challenge', async () => {
    mode = 'echo';
    await verifyCallback(sub(), options());
    assert.equal(verified, true);
  });

  it('fails on a wrong echo, an error status, a non-JSON body, or a wrong secret', async () => {
    for (const m of ['wrong', 'error', 'garbage'] as const) {
      mode = m;
      await assert.rejects(verifyCallback(sub(), options()), code('challenge_failed'), m);
    }
    mode = 'echo';
    await assert.rejects(verifyCallback({ ...sub(), secret: generateWebhookSecret() }, options()), code('challenge_failed'));
    assert.equal(verified, false);
  });

  it('keeps the guard code for a blocked address', async () => {
    await assert.rejects(
      verifyCallback(sub(), { ...options(), lookup: async () => [{ address: '127.0.0.1', family: 4 as const }] }),
      code('blocked_address'),
    );
  });
});
