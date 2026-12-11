import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  memoryNotifyStore,
  type NotifyDelivery,
  type NotifyEvent,
  type NotifyStore,
  type NotifyTarget,
  sqliteNotifyStore,
} from '../src/notify/index.ts';
import { type Grant, memoryStore, type OAuthStore, type PendingAuthorization, sqliteStore } from '../src/oauth/index.ts';
import { postgresNotifyStore, postgresStore } from '../src/postgres/index.ts';
import { freshSchema, testPool } from './postgres-helper.ts';

/** What every OAuthStore and NotifyStore must do, whatever database is under it (a custom store can run these too). */
const pool = testPool;
const oauthStores: [string, () => OAuthStore][] = [
  ['memory', memoryStore],
  ['sqlite', () => sqliteStore(new DatabaseSync(':memory:'))],
];
const notifyStores: [string, () => NotifyStore][] = [
  ['memory', memoryNotifyStore],
  ['sqlite', () => sqliteNotifyStore(new DatabaseSync(':memory:'))],
];
if (pool) {
  oauthStores.push(['postgres', () => postgresStore(pool, { schema: freshSchema() })]);
  notifyStores.push(['postgres', () => postgresNotifyStore(pool, { schema: freshSchema() })]);
}

const pending = (id: string, extra: Partial<PendingAuthorization> = {}): PendingAuthorization => ({
  id,
  clientId: 'c1',
  redirectUri: 'https://app.example/cb',
  state: null,
  codeChallenge: 'x'.repeat(43),
  scopes: ['read'],
  resource: 'https://mcp.example/mcp',
  expiresAt: 2_000,
  codeHash: null,
  subject: null,
  grantedScopes: null,
  extra: null,
  ...extra,
});
const grant = (id: string, subject: string, n: number, refreshExpiresAt = 9_000): Grant => ({
  id,
  clientId: 'c1',
  clientName: 'App',
  redirectLabel: 'app.example',
  subject,
  scopes: ['read'],
  resource: 'https://mcp.example/mcp',
  createdAt: n,
  extra: null,
  accessHash: `a${n}`,
  accessExpiresAt: 5_000,
  refreshHash: `r${n}`,
  refreshExpiresAt,
});

for (const [name, make] of oauthStores) {
  describe(`OAuthStore contract (${name})`, () => {
    it('clients: save replaces, get returns the latest', async () => {
      const store = make();
      const client = {
        id: 'https://agent.example/client.json',
        secretHash: null,
        name: 'A',
        redirectUris: ['https://a/cb'],
        authMethod: 'none' as const,
        scope: null,
        issuedAt: 1,
        metadata: {},
      };
      await store.saveClient(client);
      await store.saveClient({ ...client, name: 'B' });
      assert.equal((await store.getClient(client.id))?.name, 'B');
      assert.equal(await store.getClient('missing'), undefined);
    });

    it('pending: approve once, find without using, consume once', async () => {
      const store = make();
      await store.savePending(pending('p1'));
      assert.equal((await store.getPending('p1'))?.codeHash, null);
      const approval = { codeHash: 'h1', subject: 'owner', grantedScopes: ['read'], extra: { bot: 'b' }, expiresAt: 1_500 };
      assert.equal(await store.approvePending('p1', approval), true);
      assert.equal(await store.approvePending('p1', { ...approval, codeHash: 'h2' }), false, 'second approval');
      assert.equal(await store.approvePending('missing', approval), false);
      const found = await store.findCode?.('h1');
      if (store.findCode) assert.deepEqual([found?.subject, found?.extra], ['owner', { bot: 'b' }]);
      assert.equal((await store.consumeCode('h1'))?.subject, 'owner');
      assert.equal(await store.consumeCode('h1'), undefined, 'a code is used once');
      await store.savePending(pending('p2'));
      await store.deletePending('p2');
      assert.equal(await store.getPending('p2'), undefined);
    });

    it('grants: find by hash, rotate only from the current refresh token, list in order, delete, purge', async () => {
      const store = make();
      await store.saveGrant(grant('g1', 'alice', 1));
      await store.saveGrant(grant('g2', 'alice', 2, 100));
      await store.saveGrant(grant('g3', 'bob', 3));
      assert.equal((await store.findGrantByAccess('a1'))?.id, 'g1');
      assert.equal((await store.findGrantByRefresh('r1'))?.id, 'g1');
      const next = { accessHash: 'a1b', accessExpiresAt: 6_000, refreshHash: 'r1b', refreshExpiresAt: 9_500 };
      assert.equal(await store.rotateRefresh('g1', 'wrong', next), false, 'not from another refresh token');
      assert.equal(await store.rotateRefresh('g1', 'r1', next), true);
      assert.equal(await store.rotateRefresh('g1', 'r1', { ...next, refreshHash: 'r1c', accessHash: 'a1c' }), false, 'not twice');
      assert.equal(await store.findGrantByRefresh('r1'), undefined);
      const rotated = await store.findGrantByRefresh('r1b');
      assert.deepEqual([rotated?.accessHash, rotated?.clientName, rotated?.subject], ['a1b', 'App', 'alice'], 'other fields kept');
      assert.deepEqual(
        (await store.listGrants('alice')).map((g) => g.id),
        ['g1', 'g2'],
      );
      await store.deleteGrant('g3');
      assert.deepEqual(await store.listGrants('bob'), []);
      await store.savePending(pending('old', { expiresAt: 50 }));
      await store.purge?.(200);
      assert.equal(await store.getPending('old'), undefined, 'expired request purged');
      assert.deepEqual(
        (await store.listGrants('alice')).map((g) => g.id),
        ['g1'],
        'expired grant purged',
      );
    });
  });
}

const target = (id: string, owner: string, extra: Partial<NotifyTarget> = {}): NotifyTarget => ({
  id,
  owner,
  kind: 'webhook',
  provider: 'standard-webhooks',
  label: null,
  url: `https://hooks.example/${id}`,
  secret: 'whsec_x',
  previousSecret: null,
  previousSecretUntil: null,
  events: null,
  subscriber: null,
  verifiedAt: '2026-12-01T00:00:00.000Z',
  paused: false,
  meta: null,
  expiresAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...extra,
});
const event = (id: string, owner: string, createdAt: string, dedupe: string | null = null): NotifyEvent => ({
  id,
  owner,
  type: 'item.created',
  payload: { id },
  text: id,
  createdAt,
  readAt: null,
  dedupe,
});
const delivery = (id: string, owner: string, eventId: string, targetId: string, dueAt: number): NotifyDelivery => ({
  id,
  owner,
  eventId,
  targetId,
  attempts: 0,
  dueAt,
  state: 'queued',
  lastStatus: null,
  updatedAt: '2026-12-01T00:00:00.000Z',
});

for (const [name, make] of notifyStores) {
  describe(`NotifyStore contract (${name})`, () => {
    it('targets: save replaces, list in order, receivers are verified, unexpired and listening', async () => {
      const store = make();
      await store.saveTarget(target('t1', 'alice'));
      await store.saveTarget(target('t2', 'alice', { verifiedAt: null }));
      await store.saveTarget(target('t3', 'alice', { events: ['other.thing'] }));
      await store.saveTarget(target('t4', 'alice', { kind: 'subscription', expiresAt: 1_000 }));
      await store.saveTarget(target('t1', 'alice', { label: 'renamed' }));
      assert.deepEqual(
        (await store.listTargets('alice')).map((t) => t.id),
        ['t1', 't2', 't3', 't4'],
      );
      assert.equal((await store.getTarget('t1'))?.label, 'renamed');
      assert.deepEqual((await store.receivers('alice', 'item.created', 500)).map((t) => t.id).sort(), ['t1', 't4']);
      assert.deepEqual(
        (await store.receivers('alice', 'item.created', 2_000)).map((t) => t.id),
        ['t1'],
        'expired subscription',
      );
      await store.setGrokPending('alice', { owner: 'alice', id: 'g', url: 'https://x/y', secret: 's', label: null, createdAt: 'now' });
      assert.equal((await store.getGrokPending('alice'))?.id, 'g');
      await store.setGrokPending('alice', null);
      assert.equal(await store.getGrokPending('alice'), undefined);
    });

    it('events: one per dedupe key, unread oldest first, mark read, recent newest first', async () => {
      const store = make();
      assert.notEqual(
        await store.addEvent(event('e1', 'alice', '2026-12-01T00:00:01Z', 'k1'), [delivery('d1', 'alice', 'e1', 't1', 10)]),
        false,
      );
      assert.equal(
        await store.addEvent(event('e2', 'alice', '2026-12-01T00:00:02Z', 'k1'), [delivery('d2', 'alice', 'e2', 't1', 10)]),
        false,
      );
      assert.equal(await store.getEvent('e2'), undefined, 'nothing stored for a repeat');
      assert.deepEqual(await store.deliveries('alice', { eventId: 'e2', limit: 10 }), [], 'no deliveries for a repeat');
      await store.addEvent(event('e3', 'alice', '2026-12-01T00:00:03Z', 'k1-other-owner'), []);
      await store.addEvent(event('e4', 'bob', '2026-12-01T00:00:01Z', 'k1'), []);
      await store.addEvent(event('e5', 'alice', '2026-12-01T00:00:04Z'), []);
      await store.addEvent(event('e6', 'alice', '2026-12-01T00:00:05Z'), []);
      assert.deepEqual(
        (await store.unread('alice', 10)).map((e) => e.id),
        ['e1', 'e3', 'e5', 'e6'],
      );
      await store.markRead(['e1', 'e5'], '2026-12-02T00:00:00Z');
      assert.equal((await store.getEvent('e1'))?.readAt, '2026-12-02T00:00:00Z');
      assert.deepEqual(
        (await store.unread('alice', 10)).map((e) => e.id),
        ['e3', 'e6'],
      );
      assert.deepEqual(
        (await store.recentEvents('alice', 2)).map((e) => e.id),
        ['e6', 'e5'],
      );
    });

    it('read positions: per owner and reader, replace, removeOwner, purge by updatedAt', async () => {
      const store = make();
      assert.ok(store.getReadPosition && store.setReadPosition, 'built-in stores keep read positions');
      assert.equal(await store.getReadPosition('alice', 'grant:a'), undefined);
      await store.setReadPosition('alice', 'grant:a', { at: '2026-12-01T00:00:01Z', ids: ['e1'], updatedAt: '2026-12-01T00:00:00Z' });
      await store.setReadPosition('alice', 'grant:a', { at: '2026-12-01T00:00:02Z', ids: ['e2', 'e3'], updatedAt: '2026-12-03T00:00:00Z' });
      await store.setReadPosition('alice', 'grant:b', { at: '2026-12-01T00:00:01Z', ids: [], updatedAt: '2026-12-01T00:00:00Z' });
      await store.setReadPosition('bob', 'grant:a', { at: '2026-12-01T00:00:09Z', ids: ['x'], updatedAt: '2026-12-03T00:00:00Z' });
      assert.deepEqual(await store.getReadPosition('alice', 'grant:a'), {
        at: '2026-12-01T00:00:02Z',
        ids: ['e2', 'e3'],
        updatedAt: '2026-12-03T00:00:00Z',
      });
      assert.equal((await store.getReadPosition('bob', 'grant:a'))?.at, '2026-12-01T00:00:09Z');
      await store.purge('2026-12-02T00:00:00Z', Date.now());
      assert.equal(await store.getReadPosition('alice', 'grant:b'), undefined, 'not updated since before');
      assert.ok(await store.getReadPosition('alice', 'grant:a'));
      await store.removeOwner('alice');
      assert.equal(await store.getReadPosition('alice', 'grant:a'), undefined);
      assert.ok(await store.getReadPosition('bob', 'grant:a'));
    });

    it('readers: save replaces, per owner, removeReader drops settings and place, kept by purge', async () => {
      const store = make();
      assert.ok(store.getReader && store.saveReader && store.removeReader, 'built-in stores keep reader settings');
      const r = (owner: string, reader: string, events: string[] | null) => ({
        owner,
        reader,
        events,
        meta: { p: 1 },
        updatedAt: '2026-12-01T00:00:00Z',
      });
      await store.saveReader(r('alice', 'grant:a', ['x']));
      await store.saveReader(r('alice', 'grant:a', ['x', 'y']));
      await store.saveReader(r('bob', 'grant:a', null));
      assert.deepEqual(await store.getReader('alice', 'grant:a'), r('alice', 'grant:a', ['x', 'y']));
      await store.setReadPosition?.('alice', 'grant:a', { at: '2026-12-01T00:00:01Z', ids: [], updatedAt: '2026-12-01T00:00:00Z' });
      await store.purge('2026-12-02T00:00:00Z', Date.now());
      assert.ok(await store.getReader('alice', 'grant:a'), 'settings are not purged');
      await store.removeReader('alice', 'grant:a');
      assert.equal(await store.getReader('alice', 'grant:a'), undefined);
      assert.ok(await store.getReader('bob', 'grant:a'));
      await store.removeOwner('bob');
      assert.equal(await store.getReader('bob', 'grant:a'), undefined);
    });

    it('claimDue: takes due deliveries once, until the lease passes', async () => {
      const store = make();
      assert.ok(store.claimDue, 'the built-in stores claim');
      const claim = store.claimDue.bind(store);
      await store.addEvent(event('e1', 'alice', '2026-12-01T00:00:00Z'), [
        delivery('d1', 'alice', 'e1', 't1', 10),
        delivery('d2', 'alice', 'e1', 't1', 20),
        delivery('d3', 'alice', 'e1', 't1', 30),
        delivery('d4', 'alice', 'e1', 't1', 5_000),
      ]);
      const [first, second] = await Promise.all([claim(100, 2, 1_000), claim(100, 2, 1_000)]);
      const taken = [...(first ?? []), ...(second ?? [])].map((d) => d.id).sort();
      assert.deepEqual(taken, ['d1', 'd2', 'd3'], 'each due delivery once, d4 is not due');
      assert.equal((first ?? [])[0]?.dueAt, 1_000, 'returned with the lease');
      assert.deepEqual(await claim(900, 10, 2_000), [], 'nothing while leased');
      assert.deepEqual(
        (await store.dueDeliveries(900, 10)).map((d) => d.id),
        [],
      );
      await store.updateDelivery('d1', { attempts: 1, state: 'delivered', dueAt: 1_000, lastStatus: 200, updatedAt: 'x' });
      assert.deepEqual(
        (await claim(1_000, 10, 2_000)).map((d) => d.id).sort(),
        ['d2', 'd3'],
        'after the lease the unfinished ones are due again; delivered ones are not',
      );
    });

    it('deliveries: due in order, update keeps the rest, retry only failed ones of the owner, filters, delete and purge', async () => {
      const store = make();
      await store.saveTarget(target('t1', 'alice'));
      await store.addEvent(event('e1', 'alice', '2026-11-01T00:00:00Z'), [
        delivery('d1', 'alice', 'e1', 't1', 30),
        delivery('d2', 'alice', 'e1', 't2', 10),
      ]);
      await store.addEvent(event('e2', 'alice', '2026-12-05T00:00:00Z'), [delivery('d3', 'alice', 'e2', 't1', 20)]);
      assert.deepEqual(
        (await store.dueDeliveries(25, 10)).map((d) => d.id),
        ['d2', 'd3'],
      );
      await store.updateDelivery('d2', { attempts: 8, state: 'failed', dueAt: 10, lastStatus: 404, updatedAt: 'later' });
      const failed = (await store.deliveries('alice', { state: 'failed', limit: 10 }))[0];
      assert.deepEqual([failed?.id, failed?.attempts, failed?.lastStatus, failed?.eventId, failed?.targetId], ['d2', 8, 404, 'e1', 't2']);
      assert.equal(await store.retryDelivery('bob', 'd2', 50), false, "another owner's");
      assert.equal(await store.retryDelivery('alice', 'd1', 50), false, 'not failed');
      assert.equal(await store.retryDelivery('alice', 'd2', 50), true);
      const retried = (await store.deliveries('alice', { targetId: 't2', limit: 10 }))[0];
      assert.deepEqual([retried?.state, retried?.attempts, retried?.dueAt], ['queued', 0, 50]);
      assert.deepEqual(
        (await store.deliveries('alice', { eventId: 'e2', limit: 10 })).map((d) => d.id),
        ['d3'],
      );
      assert.deepEqual(
        (await store.deliveries('alice', { limit: 2 })).map((d) => d.id),
        ['d3', 'd2'],
        'newest first',
      );
      await store.deleteTarget('t1');
      assert.equal(await store.getTarget('t1'), undefined);
      assert.deepEqual(
        (await store.deliveries('alice', { targetId: 't1', limit: 10 })).map((d) => d.id),
        [],
        'queued deliveries of a removed target are dropped',
      );
      // e1 still has a queued delivery (d2), so it stays; nothing else is old enough.
      assert.equal(await store.purge('2026-12-01T00:00:00Z', 0), 0);
      await store.updateDelivery('d2', { attempts: 1, state: 'delivered', dueAt: 50, lastStatus: 200, updatedAt: 'x' });
      assert.equal(await store.purge('2026-12-01T00:00:00Z', 0), 1, 'old event without queued deliveries');
      assert.equal(await store.getEvent('e1'), undefined);
      await store.removeOwner('alice');
      assert.deepEqual(await store.unread('alice', 10), []);
    });
  });
}
