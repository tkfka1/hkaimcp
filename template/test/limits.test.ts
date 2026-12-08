import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { OWNER } from '../src/notify.ts';
import { PASSWORD, startApp, startReceiver } from './helpers.ts';

/** Rate limits and retention: the parts that matter once the service is public and runs for months. */
for (const trustProxy of [false, true]) {
  describe(`template: limits (TRUST_PROXY=${trustProxy})`, () => {
    let app: Awaited<ReturnType<typeof startApp>>;
    let receiver: Awaited<ReturnType<typeof startReceiver>>;
    before(async () => {
      receiver = await startReceiver();
      app = await startApp(receiver.post, { trustProxy });
    });
    after(async () => {
      await app.close();
      await receiver.close();
    });

    const login = (password: string, forwardedFor: string) =>
      fetch(`${app.base}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { Origin: app.base, 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': forwardedFor },
        body: new URLSearchParams({ password, next: '/' }),
      });
    const register = (forwardedFor: string) =>
      fetch(`${app.base}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwardedFor },
        body: JSON.stringify({ redirect_uris: ['https://agent.example.com/cb'] }),
      });

    it(trustProxy ? 'login brake follows the proxy header' : 'a faked X-Forwarded-For does not dodge the login brake', async () => {
      // Without TRUST_PROXY each try fakes a new address; with it the proxy reports the same client every time.
      for (let i = 0; i < 5; i++) assert.equal((await login('wrong-password', `198.51.100.${trustProxy ? 0 : i}`)).status, 400);
      const sameAddress = await login(PASSWORD, '198.51.100.0');
      const otherAddress = await login(PASSWORD, '198.51.100.99');
      if (trustProxy) {
        assert.equal(sameAddress.status, 400, 'the proxy-reported address that failed is braked');
        assert.equal(otherAddress.status, 303, 'another client is not');
      } else {
        assert.equal(sameAddress.status, 400, 'all requests come from the same socket address');
        assert.equal(otherAddress.status, 400, 'changing the header does not help');
      }
    });

    it(trustProxy ? 'OAuth limits are per proxy-reported address' : 'OAuth registration is limited per real address', async () => {
      for (let i = 0; i < 20; i++) assert.equal((await register(`203.0.113.${trustProxy ? 1 : i}`)).status, 201);
      const blocked = await register(trustProxy ? '203.0.113.1' : '203.0.113.200');
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
      assert.equal((await register('203.0.113.2')).status, trustProxy ? 201 : 429);
    });

    it('drops old events but keeps ones still waiting for a retry', async () => {
      const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
      const event = (id: string, createdAt: string) =>
        app.db
          .prepare('INSERT INTO notify_events (id, owner, created_at, read_at, data) VALUES (?, ?, ?, NULL, ?)')
          .run(
            id,
            OWNER,
            createdAt,
            JSON.stringify({ id, owner: OWNER, type: 'note.created', payload: {}, text: 'x', createdAt, readAt: null }),
          );
      const delivery = (id: string, eventId: string, state: string) =>
        app.db
          .prepare('INSERT INTO notify_deliveries (id, owner, event_id, target_id, state, due_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, OWNER, eventId, 'grok:owner', state, Date.now() + 60_000, JSON.stringify({ id, owner: OWNER, eventId, state }));
      event('old-done', old);
      event('old-retrying', old);
      event('recent', new Date().toISOString());
      delivery('d1', 'old-retrying', 'queued');
      delivery('d2', 'old-done', 'delivered');
      assert.equal(await app.notifier.purge(30), 1);
      const left = (
        app.db.prepare("SELECT id FROM notify_events WHERE id IN ('old-done','old-retrying','recent') ORDER BY id").all() as {
          id: string;
        }[]
      ).map((r) => r.id);
      assert.deepEqual(left, ['old-retrying', 'recent']);
      assert.equal(
        app.db.prepare("SELECT COUNT(*) AS n FROM notify_deliveries WHERE id = 'd2'").get()?.n,
        0,
        'its delivery record went with it',
      );
    });
  });
}
