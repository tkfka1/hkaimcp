import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import pg from 'pg';
import { z } from 'zod';
import { registerNotificationTools } from '../src/mcp/index.ts';
import { createNotifier, memoryNotifyStore, type Notifier, type NotifyStore, sqliteNotifyStore } from '../src/notify/index.ts';
import { postgresNotifyStore } from '../src/postgres/index.ts';
import { pollRequest } from '../src/providers/index.ts';
import { generateWebhookSecret, verifyGrokWebhook, verifyStandardWebhook } from '../src/signing/index.ts';
import { nodeTransport } from '../src/webhooks/index.ts';
import { freshSchema, testPool } from './postgres-helper.ts';

interface Hit {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

const EVENTS = [
  { name: 'item.created', description: 'An item was added.', payloadSchema: { type: 'object' } },
  { name: 'item.deleted', description: 'An item was removed.', payloadSchema: { type: 'object' } },
];

/** A local receiver standing in for Grok, Paseo, Discord and dots. hooks.lan "resolves" to a private address. */
async function receiver() {
  const hits: Hit[] = [];
  let answer: (hit: Hit) => { status: number; body?: string } = () => ({ status: 200 });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const hit = { path: req.url ?? '/', headers: req.headers, body: Buffer.concat(chunks).toString() };
    hits.push(hit);
    const reply = answer(hit);
    res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(reply.body ?? '{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    hits,
    at: (path: string) => hits.filter((hit) => hit.path === path),
    url: (path: string) => `http://hooks.lan:${port}${path}`,
    reply: (fn: typeof answer) => {
      answer = fn;
    },
    post: {
      lookup: async () => [{ address: '192.168.77.7', family: 4 as const }],
      transport: (request: Parameters<typeof nodeTransport>[0], signal: AbortSignal) =>
        nodeTransport({ ...request, destination: { address: '127.0.0.1', family: 4 } }, signal),
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const notifyStores: [string, () => NotifyStore][] = [
  ['memory', memoryNotifyStore],
  ['sqlite', () => sqliteNotifyStore(new DatabaseSync(':memory:'))],
];
const pool = testPool;
if (pool) notifyStores.push(['postgres', () => postgresNotifyStore(pool, { schema: freshSchema() })]);
for (const [name, makeStore] of notifyStores) {
  describe(`notifier (${name} store)`, () => {
    let hooks: Awaited<ReturnType<typeof receiver>>;
    let store: NotifyStore;
    let notifier: Notifier;
    before(async () => {
      hooks = await receiver();
    });
    after(() => hooks.close());
    beforeEach(() => {
      store = makeStore();
      notifier = createNotifier({ store, events: EVENTS, serviceName: 'Test', policy: 'local', post: hooks.post });
      hooks.reply(() => ({ status: 200 }));
    });

    it('Grok: prepare, nothing sent before the test, signed deliveries after, key rotation waits for a test', async () => {
      const prepared = await notifier.prepareGrok('alice', { url: hooks.url('/grok-a') });
      assert.match(prepared.senderSecret, /^[0-9a-f]{64}$/);
      await notifier.emit('alice', 'item.created', { itemId: '1' });
      await notifier.deliverDue();
      assert.equal(hooks.at('/grok-a').length, 0, 'not before the test');

      assert.equal((await notifier.test('alice', { provider: 'grok', replacementId: prepared.replacementId })).status, 200);
      await notifier.emit('alice', 'item.created', { itemId: '2' }, 'New item');
      assert.equal(await notifier.deliverDue(), 1);
      const delivered = hooks.at('/grok-a').at(-1) as Hit;
      assert.equal(JSON.parse(delivered.body).itemId, '2');
      assert.ok(verifyGrokWebhook(delivered.headers['x-grokbot-signature'] as string, delivered.body, prepared.senderSecret));

      assert.equal((await notifier.prepareGrok('alice', { url: hooks.url('/grok-a') })).senderSecret, prepared.senderSecret);
      const rotated = await notifier.prepareGrok('alice', { url: hooks.url('/grok-a'), rotateSecret: true });
      await notifier.emit('alice', 'item.created', { itemId: '3' });
      await notifier.deliverDue();
      const during = hooks.at('/grok-a').at(-1) as Hit;
      assert.ok(
        verifyGrokWebhook(during.headers['x-grokbot-signature'] as string, during.body, prepared.senderSecret),
        'old key until tested',
      );
      await notifier.test('alice', { provider: 'grok', replacementId: rotated.replacementId });
      await notifier.emit('alice', 'item.created', { itemId: '4' });
      await notifier.deliverDue();
      const after = hooks.at('/grok-a').at(-1) as Hit;
      assert.ok(verifyGrokWebhook(after.headers['x-grokbot-signature'] as string, after.body, rotated.senderSecret));
    });

    it('Grok: a failed test keeps the previous routine and the pending replacement', async () => {
      const first = await notifier.prepareGrok('alice', { url: hooks.url('/grok-old') });
      await notifier.test('alice', { provider: 'grok', replacementId: first.replacementId });
      const next = await notifier.prepareGrok('alice', { url: hooks.url('/grok-new') });
      hooks.reply((hit) => ({ status: hit.path === '/grok-new' ? 500 : 200 }));
      const failed = await notifier.test('alice', { provider: 'grok', replacementId: next.replacementId });
      assert.deepEqual(failed, { status: 500, testedAt: null });
      const status = await notifier.status('alice');
      assert.equal(status.targets[0]?.url, hooks.url('/grok-old'));
      assert.equal(status.grokReplacement?.replacementId, next.replacementId, 'still waiting');
      await notifier.emit('alice', 'item.created', {});
      await notifier.deliverDue();
      assert.equal(JSON.parse((hooks.at('/grok-old').at(-1) as Hit).body).type, 'item.created', 'events keep going to the old routine');
    });

    it('keeps owners apart', async () => {
      await notifier.setWebhook('alice', { provider: 'paseo', url: hooks.url('/paseo-a'), secret: 'ka' });
      await notifier.test('alice', { provider: 'paseo' });
      await notifier.emit('bob', 'item.created', {});
      await notifier.deliverDue();
      assert.equal(hooks.at('/paseo-a').length, 1, 'only the test; bob’s event is not alice’s');
      const [target] = (await notifier.status('alice')).targets;
      await assert.rejects(notifier.test('bob', { targetId: target?.id }), /No such notification target/);
      assert.deepEqual(await notifier.remove('bob', { targetId: target?.id }), { removed: false });
      assert.equal((await notifier.status('bob')).targets.length, 0);
      assert.equal((await notifier.unread('alice')).events.length, 0);
      assert.equal((await notifier.unread('bob')).events.length, 1);
    });

    it('Paseo with an event filter, Discord with text', async () => {
      await notifier.setWebhook('alice', { provider: 'paseo', url: hooks.url('/paseo'), secret: 'phk_1', events: ['item.deleted'] });
      await notifier.setWebhook('alice', { provider: 'discord', url: hooks.url('/discord') });
      await notifier.test('alice', { provider: 'paseo' });
      await notifier.test('alice', { provider: 'discord' });
      await notifier.emit('alice', 'item.created', {}, 'created');
      await notifier.emit('alice', 'item.deleted', {}, 'deleted');
      await notifier.deliverDue();
      assert.deepEqual(
        hooks.at('/paseo').map((hit) => JSON.parse(hit.body).type),
        ['test', 'item.deleted'],
      );
      assert.equal(hooks.at('/paseo')[1]?.headers.authorization, 'Bearer phk_1');
      assert.deepEqual(
        hooks.at('/discord').map((hit) => JSON.parse(hit.body).content),
        ['Test: notification test', 'created', 'deleted'],
      );
      await assert.rejects(
        notifier.setWebhook('alice', { provider: 'paseo', url: hooks.url('/x'), secret: 'k', events: ['nope'] }),
        /Unknown event/,
      );
    });

    it('signed webhooks: add, verify, rotate with overlap, edit', async () => {
      const added = await notifier.addWebhook('alice', { url: hooks.url('/signed'), label: 'CI', events: ['item.created'] });
      const addedSecret = added.secret as string;
      await notifier.test('alice', { targetId: added.id });
      const first = hooks.at('/signed')[0] as Hit;
      assert.ok(verifyStandardWebhook({ headers: first.headers as Record<string, string>, body: first.body, secret: addedSecret }));
      const rotated = await notifier.updateWebhook('alice', added.id, { rotateSecret: true, label: 'CI 2' });
      assert.ok(rotated.secret && rotated.secret !== addedSecret);
      await notifier.emit('alice', 'item.created', {});
      await notifier.deliverDue();
      const signed = hooks.at('/signed').at(-1) as Hit;
      for (const secret of [addedSecret, rotated.secret as string]) {
        assert.ok(
          verifyStandardWebhook({ headers: signed.headers as Record<string, string>, body: signed.body, secret }),
          'both during overlap',
        );
      }
      assert.equal((await notifier.status('alice')).targets[0]?.label, 'CI 2');
      const moved = await notifier.updateWebhook('alice', added.id, { url: hooks.url('/signed-2') });
      assert.equal(moved.testedAt, null, 'a new URL must be tested again');
      await assert.rejects(notifier.updateWebhook('bob', added.id, { label: 'x' }), /No such notification target/);
    });

    it('MCP events: verified subscribe, delivery, unsubscribe, removeSubscriber', async () => {
      const secret = generateWebhookSecret();
      hooks.reply((hit) => {
        if (!verifyStandardWebhook({ headers: hit.headers as Record<string, string>, body: hit.body, secret })) return { status: 401 };
        const body = JSON.parse(hit.body);
        return { status: 200, body: body.type === 'verification' ? JSON.stringify({ challenge: body.challenge }) : '{}' };
      });
      const params = { name: 'item.created', delivery: { mode: 'webhook', url: hooks.url('/dots'), secret } };
      const sub = await notifier.subscribe('alice', 'grant:1', params);
      await notifier.emit('alice', 'item.created', { n: 1 });
      await notifier.deliverDue();
      const hit = hooks.at('/dots').at(-1) as Hit;
      assert.equal(hit.headers['x-mcp-subscription-id'], sub.id);
      const occurrence = JSON.parse(hit.body);
      assert.deepEqual(Object.keys(occurrence).sort(), ['cursor', 'data', 'eventId', 'name', 'timestamp'], 'no top-level type');
      assert.deepEqual([occurrence.name, occurrence.data.n, occurrence.data.type], ['item.created', 1, 'item.created']);
      assert.equal(hit.headers['webhook-id'], occurrence.eventId, 'ChatGPT: webhook-id is the event id');

      await notifier.unsubscribe('alice', 'grant:1', { name: 'item.created', delivery: { mode: 'webhook', url: hooks.url('/dots') } });
      assert.equal((await notifier.status('alice')).targets.length, 0);
      await notifier.subscribe('alice', 'grant:2', params);
      await notifier.removeSubscriber('alice', 'grant:2');
      assert.equal((await notifier.status('alice')).targets.length, 0);

      hooks.reply(() => ({ status: 200, body: '{"challenge":"wrong"}' }));
      await assert.rejects(notifier.subscribe('alice', 'grant:3', params), { code: 'challenge_failed' });
    });

    it('retries 5xx, gives up on 410, and retries on request', async () => {
      await notifier.setWebhook('alice', { provider: 'bearer', url: hooks.url('/flaky'), secret: 'k' });
      await notifier.test('alice', { provider: 'bearer' });
      hooks.reply(() => ({ status: 503 }));
      await notifier.emit('alice', 'item.created', {});
      await notifier.deliverDue();
      const [queued] = await notifier.deliveries('alice');
      assert.deepEqual([queued?.state, queued?.attempts], ['queued', 1]);
      assert.ok((queued?.dueAt ?? 0) > Date.now() + 10_000);

      hooks.reply(() => ({ status: 410 }));
      await store.updateDelivery(queued?.id as string, { ...(queued as NonNullable<typeof queued>), dueAt: 0 });
      await notifier.deliverDue();
      const { failures } = await notifier.failures('alice', { provider: 'bearer' });
      assert.deepEqual([failures[0]?.status, failures[0]?.attempts, failures[0]?.type], [410, 2, 'item.created']);
      assert.equal((await notifier.failures('bob')).failures.length, 0);
      await assert.rejects(notifier.retry('bob', failures[0]?.failureId as string), /No such failed notification/);

      hooks.reply(() => ({ status: 200 }));
      await notifier.retry('alice', failures[0]?.failureId as string);
      await notifier.deliverDue();
      assert.equal((await notifier.failures('alice')).failures.length, 0);
    });

    it('unread, purge, removeOwner', async () => {
      await notifier.emit('alice', 'item.created', { n: 1 });
      await notifier.emit('alice', 'item.deleted', { n: 2 });
      assert.deepEqual(
        (await notifier.unread('alice', { markRead: false })).events.map((e) => e.n),
        [1, 2],
      );
      assert.equal((await notifier.unread('alice')).events.length, 2);
      assert.equal((await notifier.unread('alice')).events.length, 0);
      assert.equal(await notifier.purge(-1), 2, 'a cutoff one day ahead covers events made this millisecond');
      await notifier.setWebhook('alice', { provider: 'paseo', url: hooks.url('/p'), secret: 'k' });
      await notifier.removeOwner('alice');
      assert.equal((await notifier.status('alice')).targets.length, 0);
    });

    it('unread per reader: each connection gets every event once, markRead=false still moves its place, types and filter', async () => {
      await notifier.unread('carol');
      await notifier.emit('carol', 'item.created', { n: 1 });
      await notifier.emit('carol', 'item.deleted', { n: 2 });
      await notifier.emit('carol', 'item.created', { n: 3 });
      const a = (await notifier.unread('carol', { reader: 'grant:a', markRead: false })).events.map((e) => e.n);
      assert.deepEqual(a, [1, 2, 3]);
      assert.equal((await notifier.unread('carol', { reader: 'grant:a', markRead: false })).events.length, 0, 'not again for a');
      assert.deepEqual(
        (await notifier.unread('carol', { reader: 'grant:b', types: ['item.deleted'] })).events.map((e) => e.n),
        [2],
        'b still gets them; a reading did not hide them',
      );
      assert.equal((await notifier.unread('carol', { reader: 'grant:b' })).events.length, 0, 'left-out types count as passed');
      assert.deepEqual(
        (await notifier.unread('carol', { markRead: false })).events.map((e) => e.n),
        [1, 3],
        'owner-wide: a peeked, b marked 2 read',
      );
      await notifier.emit('carol', 'item.created', { n: 4 });
      await notifier.emit('carol', 'item.created', { n: 5 });
      await notifier.emit('carol', 'item.created', { n: 6 });
      const page = await notifier.unread('carol', { reader: 'grant:a', limit: 2, filter: (e) => e.payload.n !== 5 });
      assert.deepEqual([page.events.map((e) => e.n), page.more], [[4, 6], false]);
      assert.equal((await notifier.unread('carol', { reader: 'grant:a' })).events.length, 0);
      await notifier.emit('carol', 'item.created', { n: 7 });
      await notifier.emit('carol', 'item.created', { n: 8 });
      await notifier.emit('carol', 'item.created', { n: 9 });
      const first = await notifier.unread('carol', { reader: 'grant:a', limit: 2 });
      assert.deepEqual([first.events.map((e) => e.n), first.more], [[7, 8], true]);
      assert.deepEqual(
        (await notifier.unread('carol', { reader: 'grant:a', limit: 2 })).events.map((e) => e.n),
        [9],
      );
      // Mixed time formats (a service writing +00:00 without milliseconds next to library events): compared as times.
      const store = memoryNotifyStore();
      const mixed = createNotifier({ store, events: EVENTS, serviceName: 's' });
      const ev = (id: string, n: number, createdAt: string) => ({
        id,
        owner: 'dave',
        type: 'item.created',
        payload: { n },
        text: '',
        createdAt,
        readAt: null,
      });
      await store.addEvent(ev('m1', 1, '2026-12-11T10:00:00.000Z'), []);
      await mixed.unread('dave', { reader: 'r', since: '2026-12-11T00:00:00Z' });
      // The same instant written as +00:00 sorts before …00.000Z as a string; as a time it is equal and not seen yet.
      await store.addEvent(ev('m2', 2, '2026-12-11T10:00:00+00:00'), []);
      await store.addEvent(ev('m3', 3, '2026-12-11T10:00:01+00:00'), []);
      assert.deepEqual(
        (await mixed.unread('dave', { reader: 'r' })).events.map((e) => e.n),
        [2, 3],
      );
      assert.equal((await mixed.unread('dave', { reader: 'r' })).events.length, 0);
      const late = await notifier.unread('carol', { reader: 'grant:new', since: new Date(Date.now() + 60_000).toISOString() });
      assert.equal(late.events.length, 0, 'a new reader starts at since');
    });

    it('reader settings: saved events apply to every call, meta is kept, removeReader forgets', async () => {
      await notifier.unread('erin', { reader: 'grant:m' });
      assert.deepEqual(await notifier.getReader('erin', 'grant:m'), {
        owner: 'erin',
        reader: 'grant:m',
        events: null,
        meta: null,
        updatedAt: '',
      });
      await notifier.configureReader('erin', 'grant:m', { events: ['item.deleted'], meta: { profiles: ['a'] } });
      await assert.rejects(notifier.configureReader('erin', 'grant:m', { events: ['nope'] }), /Unknown event/);
      await notifier.emit('erin', 'item.created', { n: 1 });
      await notifier.emit('erin', 'item.deleted', { n: 2 });
      assert.deepEqual(
        (await notifier.unread('erin', { reader: 'grant:m' })).events.map((e) => e.n),
        [2],
      );
      assert.deepEqual(
        (await notifier.unread('erin', { reader: 'grant:other' })).events.map((e) => e.n),
        [1, 2],
        'other readers get all',
      );
      const kept = await notifier.configureReader('erin', 'grant:m', { events: null });
      assert.deepEqual([kept.events, kept.meta], [null, { profiles: ['a'] }]);
      await notifier.removeReader('erin', 'grant:m');
      assert.equal((await notifier.getReader('erin', 'grant:m')).meta, null);
    });

    it('pauses targets, keeps tests in the history, and adds webhooks for any provider', async () => {
      const paseo = await notifier.addWebhook('alice', {
        provider: 'paseo',
        url: hooks.url('/pp'),
        secret: 'k1',
        meta: { screen: 'paseo' },
      });
      assert.equal(paseo.provider, 'paseo');
      assert.equal('secret' in paseo, false, 'a platform key is not echoed back');
      const grokKey = await notifier.addWebhook('alice', { provider: 'grok', url: hooks.url('/gk'), secret: 'routine-key' });
      const test = await notifier.test('alice', { targetId: grokKey.id });
      const hit = hooks.at('/gk')[0] as Hit;
      assert.ok(verifyGrokWebhook(hit.headers['x-grokbot-signature'] as string, hit.body, 'routine-key'), 'signed with the given key');
      const [history] = await notifier.deliveries('alice', { targetId: grokKey.id });
      assert.deepEqual([history?.id, history?.type, history?.state, history?.lastStatus], [test.deliveryId, 'test', 'delivered', 200]);
      assert.equal((await notifier.unread('alice')).events.length, 0, 'tests are not unread activity');

      await notifier.test('alice', { targetId: paseo.id });
      await notifier.configure('alice', paseo.id, { paused: true, label: 'Paseo' });
      await assert.rejects(notifier.test('alice', { targetId: paseo.id }), /paused/);
      await notifier.emit('alice', 'item.created', {});
      await notifier.deliverDue();
      assert.equal(hooks.at('/pp').length, 1, 'only the test before pausing');
      const view = (await notifier.status('alice')).targets.find((t) => t.id === paseo.id);
      assert.deepEqual([view?.paused, view?.label, view?.meta], [true, 'Paseo', { screen: 'paseo' }]);

      await notifier.updateWebhook('alice', paseo.id, { secret: 'k2' });
      await notifier.configure('alice', paseo.id, { paused: false });
      await notifier.test('alice', { targetId: paseo.id });
      assert.equal((hooks.at('/pp').at(-1) as Hit).headers.authorization, 'Bearer k2');
      await assert.rejects(notifier.updateWebhook('alice', paseo.id, { rotateSecret: true }), /generated secret/);
      await assert.rejects(notifier.addWebhook('alice', { provider: 'paseo', url: hooks.url('/x') }), { code: 'invalid_secret' });
    });

    it('limits targets per owner', async () => {
      const small = createNotifier({ store, events: EVENTS, serviceName: 'T', policy: 'local', post: hooks.post, maxTargets: 2 });
      await small.addWebhook('alice', { url: hooks.url('/1') });
      await small.setWebhook('alice', { provider: 'paseo', url: hooks.url('/2'), secret: 'k' });
      await assert.rejects(small.addWebhook('alice', { url: hooks.url('/3') }), /At most 2/);
      await small.setWebhook('alice', { provider: 'paseo', url: hooks.url('/2b'), secret: 'k' });
      await small.addWebhook('bob', { url: hooks.url('/4') });
    });

    it('dedupe, format, headers, onDelivery, getEvent and history', async () => {
      const attempts: { type: string; status: number; outcome: string }[] = [];
      const shaped = createNotifier({
        store,
        events: EVENTS,
        serviceName: 'T',
        policy: 'local',
        post: hooks.post,
        headers: { 'User-Agent': 'svc-notify' },
        // Webhooks get only the id and type; their text stays out of the body.
        format: (event, target) =>
          target.provider === 'paseo' ? { payload: { id: event.id, type: event.type } } : { payload: event.payload, text: event.text },
        onDelivery: ({ event, status, outcome }) => void attempts.push({ type: event.type, status, outcome }),
      });
      await shaped.setWebhook('alice', { provider: 'paseo', url: hooks.url('/shaped'), secret: 'k' });
      await shaped.test('alice', { provider: 'paseo' });
      const first = await shaped.emit('alice', 'item.created', { amount: 1000, secretNote: 'x' }, 'private', { dedupe: 'month:12' });
      const again = await shaped.emit('alice', 'item.created', { amount: 2000 }, 'private', { dedupe: 'month:12' });
      assert.ok(first);
      assert.equal(again, null, 'same dedupe key: skipped');
      assert.ok(await shaped.emit('bob', 'item.created', {}, 'x', { dedupe: 'month:12' }), 'keys are per owner');
      await shaped.deliverDue();
      const bodies = hooks.at('/shaped').map((hit) => JSON.parse(hit.body));
      assert.deepEqual(
        bodies.map((b) => Object.keys(b).sort()),
        [
          ['id', 'type'],
          ['id', 'type'],
        ],
        'test and event both shaped',
      );
      assert.equal(hooks.at('/shaped')[1]?.headers['user-agent'], 'svc-notify');
      assert.equal(hooks.at('/shaped')[1]?.headers.authorization, 'Bearer k', 'auth headers still set');
      assert.deepEqual(attempts, [{ type: 'item.created', status: 200, outcome: 'delivered' }], 'onDelivery for deliveries, not tests');

      assert.equal((await shaped.getEvent('alice', first as string))?.payload.secretNote, 'x');
      assert.equal(await shaped.getEvent('bob', first as string), undefined, 'not another owner’s event');
      const history = await shaped.history('alice');
      assert.equal(history[0]?.id, first, 'newest first');
      assert.equal(history[0]?.deliveries[0]?.state, 'delivered');
      assert.equal(history.find((e) => e.type === 'test')?.deliveries.length, 1);
    });

    it('accept: a target can turn down events at emit time', async () => {
      const picky = createNotifier({
        store,
        events: EVENTS,
        serviceName: 'T',
        policy: 'local',
        post: hooks.post,
        accept: (event, target) => target.kind === 'subscription' || event.payload.important === true,
      });
      await picky.setWebhook('alice', { provider: 'paseo', url: hooks.url('/picky'), secret: 'k' });
      await picky.test('alice', { provider: 'paseo' });
      await picky.emit('alice', 'item.created', { important: false });
      await picky.emit('alice', 'item.created', { important: true });
      await picky.deliverDue();
      assert.deepEqual(
        hooks.at('/picky').map((hit) => JSON.parse(hit.body).important),
        [undefined, true],
        'the test, then only the important event',
      );
      assert.equal((await picky.unread('alice')).events.length, 2, 'both are still recorded');
    });

    it('refuses unsafe URLs when saving', async () => {
      await assert.rejects(notifier.setWebhook('alice', { provider: 'paseo', url: 'http://127.0.0.1:9/x', secret: 'k' }), {
        code: 'blocked_address',
      });
      await assert.rejects(notifier.prepareGrok('alice', { url: 'ftp://hooks.lan/x' }), { code: 'invalid_url' });
      await assert.rejects(
        notifier.test('alice', { provider: 'grok', replacementId: crypto.randomUUID() }),
        /No matching Grok replacement/,
      );
    });
  });
}

describe('sqliteNotifyStore upgrade', () => {
  it('adds the dedupe column to a 0.5 table and keeps its events', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE notify_events (id TEXT PRIMARY KEY, owner TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT, data TEXT NOT NULL);
      INSERT INTO notify_events VALUES ('old', 'alice', '2026-12-08T00:00:00.000Z', NULL,
        '{"id":"old","owner":"alice","type":"item.created","payload":{"id":"old","type":"item.created"},"text":"x","createdAt":"2026-12-08T00:00:00.000Z","readAt":null}');`);
    const notifier = createNotifier({ store: sqliteNotifyStore(db), events: EVENTS, serviceName: 'T' });
    assert.deepEqual(
      (await notifier.unread('alice', { markRead: false })).events.map((e) => e.id),
      ['old'],
    );
    assert.ok(await notifier.emit('alice', 'item.created', {}, 'x', { dedupe: 'k' }));
    assert.equal(await notifier.emit('alice', 'item.created', {}, 'x', { dedupe: 'k' }), null);
  });
});

describe('sqliteNotifyStore inside an outer transaction', () => {
  it('emit works within the service’s own BEGIN … COMMIT', async () => {
    const db = new DatabaseSync(':memory:');
    const notifier = createNotifier({ store: sqliteNotifyStore(db), events: EVENTS, serviceName: 'T' });
    db.exec('BEGIN');
    await notifier.emit('alice', 'item.created', {});
    db.exec('ROLLBACK');
    assert.equal((await notifier.unread('alice')).events.length, 0, 'rolled back with the outer transaction');
    db.exec('BEGIN');
    await notifier.emit('alice', 'item.created', {});
    db.exec('COMMIT');
    assert.equal((await notifier.unread('alice')).events.length, 1);
  });
});

describe('registerNotificationTools', () => {
  async function connect(context: Parameters<typeof registerNotificationTools>[2], shared?: Notifier) {
    const notifier = shared ?? createNotifier({ store: memoryNotifyStore(), events: EVENTS, serviceName: 'T', policy: 'local' });
    const server = new McpServer({ name: 't', version: '1' });
    registerNotificationTools(server, notifier, context);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'c', version: '1' });
    await client.connect(b);
    return { client, notifier };
  }

  it('uses the kongroo-dot / hkwallet tool names, gated by read and write', async () => {
    const full = await connect({ owner: 'alice', subscriber: 'key:1' });
    assert.deepEqual((await full.client.listTools()).tools.map((t) => t.name).sort(), [
      'get_notification_webhook',
      'list_notification_webhook_failures',
      'list_unread_activity',
      'prepare_grok_webhook',
      'remove_notification_webhook',
      'retry_notification_webhook_delivery',
      'set_notification_webhook',
      'set_unread_activity_events',
      'test_notification_webhook',
    ]);
    const readOnly = await connect({ owner: 'alice', subscriber: 'key:1', write: false });
    assert.deepEqual((await readOnly.client.listTools()).tools.map((t) => t.name).sort(), [
      'get_notification_webhook',
      'list_notification_webhook_failures',
      'list_unread_activity',
    ]);
  });

  it('tells the service when an app polls (Meta Muse), and a failing hook does not break the tool', async () => {
    const polls: number[] = [];
    const { client, notifier } = await connect({ owner: 'alice', subscriber: 'grant:1', onPoll: () => polls.push(Date.now()) });
    await notifier.emit('alice', 'item.created', { n: 1 });
    await client.callTool({ name: 'list_unread_activity', arguments: {} });
    await client.callTool({ name: 'get_notification_webhook', arguments: {} });
    assert.equal(polls.length, 1, 'only list_unread_activity counts');
    const failing = await connect({
      owner: 'alice',
      subscriber: 'grant:2',
      onPoll: () => {
        throw new Error('db down');
      },
    });
    await failing.notifier.emit('alice', 'item.created', { n: 2 });
    const result = await failing.client.callTool({ name: 'list_unread_activity', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse((result.content as { text: string }[])[0]?.text ?? '').events[0].n, 2);
  });

  it('set_unread_activity_events: this connection chooses what it polls, other connections are unchanged', async () => {
    const m = await connect({ owner: 'gina', subscriber: 'grant:muse' });
    const other = await connect({ owner: 'gina', subscriber: 'grant:grok' }, m.notifier);
    for (const c of [m, other]) await c.client.callTool({ name: 'list_unread_activity', arguments: {} });
    const set = await m.client.callTool({ name: 'set_unread_activity_events', arguments: { events: ['item.deleted'] } });
    assert.deepEqual(JSON.parse((set.content as { text: string }[])[0]?.text ?? '').events, ['item.deleted']);
    await m.notifier.emit('gina', 'item.created', { n: 1 });
    await m.notifier.emit('gina', 'item.deleted', { n: 2 });
    const read = async (c: typeof m) =>
      JSON.parse(
        ((await c.client.callTool({ name: 'list_unread_activity', arguments: {} })).content as { text: string }[])[0]?.text ?? '',
      ).events.map((e: { n: number }) => e.n);
    assert.deepEqual(await read(m), [2]);
    assert.deepEqual(await read(other), [1, 2]);
    const bad = await m.client.callTool({ name: 'set_unread_activity_events', arguments: { events: ['nope'] } });
    assert.equal(bad.isError, true);
  });

  it('pollRequest: what the owner tells Meta Muse, with the right particle', () => {
    assert.equal(pollRequest('등용문'), '30분마다 등용문 커넥터의 list_unread_activity로 새 알림을 확인하고, 있으면 알려 줘');
    assert.equal(
      pollRequest('메모장', { minutes: 60, what: '새 메모' }),
      '60분마다 메모장 커넥터의 list_unread_activity로 새 메모를 확인하고, 있으면 알려 줘',
    );
    assert.match(pollRequest('X', { what: 'DM' }), /DM을\(를\) 확인/);
    assert.equal(
      pollRequest('Notes', { language: 'en' }),
      'Every 30 minutes, check new notifications with list_unread_activity on the Notes connector and tell me if there is anything new.',
    );
  });

  it('MCP events: answers the draft (ChatGPT) and the final extension (SEP-3415) each in its own version', async (t) => {
    const hooks = await receiver();
    const server = new McpServer({ name: 't', version: '1' });
    const events = [
      ...EVENTS,
      { name: 'order.paid', description: 'Paid.', payloadSchema: { type: 'object' }, inputSchema: { type: 'object' } },
    ];
    const notifier = createNotifier({ store: memoryNotifyStore(), events, serviceName: 'T', policy: 'local', post: hooks.post });
    registerNotificationTools(server, notifier, { owner: 'alice', subscriber: 'grant:1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'c', version: '1' });
    // The SDK client drops capabilities it does not know, so read initialize's result off the wire.
    const toClient = a.send.bind(a);
    let capabilities: Record<string, Record<string, unknown>> = {};
    a.send = (message, sendOptions) => {
      const result = (message as { result?: { capabilities?: typeof capabilities } }).result;
      if (result?.capabilities) capabilities = result.capabilities;
      return toClient(message, sendOptions);
    };
    t.after(() => hooks.close());
    await client.connect(b);
    assert.ok(capabilities.events, 'ChatGPT looks here');
    assert.ok(capabilities.extensions?.['io.modelcontextprotocol/events'], 'the final extension is declared here');

    const secret = generateWebhookSecret();
    const _meta = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } } };
    const call = (method: string, params: Record<string, unknown>) => client.request({ method, params } as never, z.looseObject({}));
    const codeOf = (p: Promise<unknown>) => p.then(() => 0).catch((error: McpError) => error.code);
    const webhook = (path: string) => ({ mode: 'webhook', url: hooks.url(path), secret });

    hooks.reply(() => ({ status: 200, body: '{"challenge":"wrong"}' }));
    assert.equal(await codeOf(call('events/subscribe', { name: 'item.created', delivery: webhook('/x') })), -32015);
    assert.equal(await codeOf(call('events/subscribe', { _meta, name: 'item.created', delivery: webhook('/x') })), -32027);
    assert.equal(await codeOf(call('events/subscribe', { name: 'nope', delivery: webhook('/x') })), -32602);
    assert.equal(await codeOf(call('events/subscribe', { _meta, name: 'nope', delivery: webhook('/x') })), -32023);

    hooks.reply((hit) => {
      const body = JSON.parse(hit.body);
      return { status: hit.path === '/retry' && body.eventId ? 503 : 200, body: JSON.stringify({ challenge: body.challenge }) };
    });
    const sub = await call('events/subscribe', { _meta, name: 'item.created', delivery: webhook('/final') });
    assert.equal(sub.resultType, 'complete');
    assert.equal((await call('events/list', { _meta })).resultType, 'complete');
    assert.equal((await call('events/list', {})).resultType, undefined);
    await notifier.emit('alice', 'item.created', { n: 1 });
    await notifier.deliverDue();
    const hit = hooks.at('/final').at(-1) as Hit;
    assert.ok(verifyStandardWebhook({ headers: hit.headers as Record<string, string>, body: hit.body, secret }));
    assert.match(String(hit.headers['webhook-id']), /^msg_[A-Za-z0-9-]+$/);
    assert.ok(!String(hit.headers['webhook-id']).includes(JSON.parse(hit.body).eventId), 'not derived from the event id');
    // Unsubscribing in the final extension sends only the URL.
    await call('events/unsubscribe', { _meta, name: 'item.created', delivery: { url: hooks.url('/final') } });
    assert.equal((await notifier.status('alice')).targets.length, 0);

    // Arguments are part of a subscription's identity, and refused where the event takes none.
    const eu = await call('events/subscribe', { name: 'order.paid', arguments: { region: 'eu', tier: 1 }, delivery: webhook('/o') });
    const same = await call('events/subscribe', { name: 'order.paid', arguments: { tier: 1, region: 'eu' }, delivery: webhook('/o') });
    const us = await call('events/subscribe', { name: 'order.paid', arguments: { region: 'us' }, delivery: webhook('/o') });
    assert.equal(eu.id, same.id);
    assert.notEqual(eu.id, us.id);
    assert.equal(await codeOf(call('events/subscribe', { name: 'item.created', arguments: { x: 1 }, delivery: webhook('/o') })), -32602);
  });

  it('acts for the given owner and maps errors', async () => {
    const { client, notifier } = await connect({ owner: 'alice', subscriber: 'key:1' });
    await notifier.emit('alice', 'item.created', { n: 1 });
    const unread = await client.callTool({ name: 'list_unread_activity', arguments: { content: true } });
    assert.equal(JSON.parse((unread.content as { text: string }[])[0]?.text ?? '').events[0].n, 1);
    const bad = await client.callTool({ name: 'test_notification_webhook', arguments: { provider: 'grok' } });
    assert.deepEqual([bad.isError, (bad.content as { text: string }[])[0]?.text], [true, 'Call prepare_grok_webhook first']);
    const blocked = await client.callTool({
      name: 'set_notification_webhook',
      arguments: { provider: 'paseo', url: 'ftp://x', secret: 'k' },
    });
    assert.match((blocked.content as { text: string }[])[0]?.text ?? '', /^invalid_url/);

    const list = await client.request({ method: 'events/list' }, z.looseObject({}));
    assert.deepEqual(
      (list.events as { name: string }[]).map((e) => e.name),
      ['item.created', 'item.deleted'],
    );
    const refused = await client
      .request(
        { method: 'events/subscribe', params: { name: 'nope', delivery: { mode: 'webhook', url: 'https://a.example/x', secret: 'x' } } },
        z.looseObject({}),
      )
      .catch((error) => error);
    assert.ok(refused instanceof McpError);
    assert.equal(refused.code, -32602);
  });
});

describe('several processes deliver each notification once (claimDue)', () => {
  const shared: [string, () => Promise<[NotifyStore, NotifyStore, () => Promise<void>]>][] = [
    [
      'sqlite file, two connections',
      async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hk-claim-'));
        const open = () => {
          const db = new DatabaseSync(join(dir, 'notify.db'));
          db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
          return db;
        };
        const a = open();
        const b = open();
        return [
          sqliteNotifyStore(a),
          sqliteNotifyStore(b),
          async () => {
            a.close();
            b.close();
          },
        ];
      },
    ],
  ];
  const pool = testPool;
  if (pool)
    shared.push([
      'postgres, two pools',
      async () => {
        const schema = freshSchema();
        const other = new pg.Pool({ connectionString: process.env.HKAIMCP_TEST_POSTGRES });
        return [postgresNotifyStore(pool, { schema }), postgresNotifyStore(other, { schema }), () => other.end()];
      },
    ]);

  for (const [name, make] of shared) {
    it(name, async () => {
      const hooks = await receiver();
      const [storeA, storeB, done] = await make();
      try {
        const a = createNotifier({ store: storeA, events: EVENTS, serviceName: 'A', policy: 'local', post: hooks.post });
        const b = createNotifier({ store: storeB, events: EVENTS, serviceName: 'B', policy: 'local', post: hooks.post });
        const added = await a.addWebhook('alice', { url: hooks.url('/multi'), provider: 'bearer', secret: 'bearer-key-0123456789' });
        const tested = await a.test('alice', { targetId: added.id });
        assert.equal(tested.status, 200);
        hooks.hits.length = 0;
        const ids: string[] = [];
        for (let n = 0; n < 20; n++) ids.push((await a.emit('alice', 'item.created', { n })) as string);
        let rounds = 0;
        while (rounds++ < 20) {
          const [x, y] = await Promise.all([a.deliverDue(5), b.deliverDue(5)]);
          if (!x && !y) break;
        }
        const got = hooks.at('/multi').map((hit) => JSON.parse(hit.body).id as string);
        assert.equal(got.length, 20, 'no notification sent twice');
        assert.deepEqual([...new Set(got)].sort(), [...ids].sort(), 'every notification sent');
      } finally {
        await done();
        await hooks.close();
      }
    });
  }
});
