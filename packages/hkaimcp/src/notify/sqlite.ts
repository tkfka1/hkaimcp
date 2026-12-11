import type { DatabaseSync } from 'node:sqlite';
import type { GrokPending, NotifyDelivery, NotifyEvent, NotifyStore, NotifyTarget, ReaderSettings, ReadPosition } from './store.ts';

/**
 * Notification store on `node:sqlite`. Creates its tables (prefixed `notify_`) if missing.
 * Columns used in queries are real columns; the rest of each row is JSON.
 */
export function sqliteNotifyStore(db: DatabaseSync): NotifyStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notify_targets (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL,
      verified INTEGER NOT NULL,
      expires_at INTEGER,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notify_targets_owner ON notify_targets(owner);
    CREATE TABLE IF NOT EXISTS notify_grok_pending (
      owner TEXT PRIMARY KEY,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notify_events (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_at TEXT,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notify_events_unread ON notify_events(owner, read_at, created_at);
    CREATE TABLE IF NOT EXISTS notify_deliveries (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      event_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      state TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notify_deliveries_due ON notify_deliveries(state, due_at);
    CREATE INDEX IF NOT EXISTS notify_deliveries_owner ON notify_deliveries(owner, state);
    CREATE TABLE IF NOT EXISTS notify_read_positions (
      owner TEXT NOT NULL,
      reader TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (owner, reader)
    );
    CREATE TABLE IF NOT EXISTS notify_readers (
      owner TEXT NOT NULL,
      reader TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (owner, reader)
    );
  `);
  // 0.3–0.5 tables have no dedupe column yet.
  const columns = db.prepare('PRAGMA table_info(notify_events)').all() as { name: string }[];
  if (!columns.some((column) => column.name === 'dedupe')) db.exec('ALTER TABLE notify_events ADD COLUMN dedupe TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS notify_events_dedupe ON notify_events(owner, dedupe)');
  const parse = <T>(row: unknown): T => JSON.parse((row as { data: string }).data) as T;
  const maybe = <T>(row: unknown): T | undefined => (row ? parse<T>(row) : undefined);
  const q = {
    target: db.prepare('SELECT data FROM notify_targets WHERE id = ?'),
    targets: db.prepare('SELECT data FROM notify_targets WHERE owner = ? ORDER BY rowid'),
    saveTarget: db.prepare(`INSERT INTO notify_targets (id, owner, kind, verified, expires_at, data) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, kind = excluded.kind, verified = excluded.verified,
      expires_at = excluded.expires_at, data = excluded.data`),
    deleteTarget: db.prepare('DELETE FROM notify_targets WHERE id = ?'),
    dropQueued: db.prepare("DELETE FROM notify_deliveries WHERE target_id = ? AND state = 'queued'"),
    receivers: db.prepare('SELECT data FROM notify_targets WHERE owner = ? AND verified = 1 AND (expires_at IS NULL OR expires_at > ?)'),
    pending: db.prepare('SELECT data FROM notify_grok_pending WHERE owner = ?'),
    setPending: db.prepare(
      'INSERT INTO notify_grok_pending (owner, data) VALUES (?, ?) ON CONFLICT(owner) DO UPDATE SET data = excluded.data',
    ),
    clearPending: db.prepare('DELETE FROM notify_grok_pending WHERE owner = ?'),
    addEvent: db.prepare('INSERT OR IGNORE INTO notify_events (id, owner, created_at, read_at, dedupe, data) VALUES (?, ?, ?, ?, ?, ?)'),
    recent: db.prepare('SELECT data FROM notify_events WHERE owner = ? ORDER BY created_at DESC, rowid DESC LIMIT ?'),
    event: db.prepare('SELECT data FROM notify_events WHERE id = ?'),
    unread: db.prepare('SELECT data FROM notify_events WHERE owner = ? AND read_at IS NULL ORDER BY created_at, rowid LIMIT ?'),
    markRead: db.prepare("UPDATE notify_events SET read_at = ?, data = json_set(data, '$.readAt', ?) WHERE id = ? AND read_at IS NULL"),
    addDelivery: db.prepare(
      'INSERT INTO notify_deliveries (id, owner, event_id, target_id, state, due_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
    due: db.prepare("SELECT data FROM notify_deliveries WHERE state = 'queued' AND due_at <= ? ORDER BY due_at LIMIT ?"),
    // One statement under SQLite's write lock, so two processes on the same file never take the same delivery.
    claim: db.prepare(`UPDATE notify_deliveries SET due_at = ?, data = json_set(data, '$.dueAt', ?)
      WHERE id IN (SELECT id FROM notify_deliveries WHERE state = 'queued' AND due_at <= ? ORDER BY due_at, rowid LIMIT ?)
      RETURNING data`),
    delivery: db.prepare('SELECT data FROM notify_deliveries WHERE id = ?'),
    updateDelivery: db.prepare('UPDATE notify_deliveries SET state = ?, due_at = ?, data = ? WHERE id = ?'),
    deliveries: db.prepare(
      `SELECT data FROM notify_deliveries WHERE owner = ? AND (? IS NULL OR state = ?) AND (? IS NULL OR target_id = ?)
       AND (? IS NULL OR event_id = ?) ORDER BY rowid DESC LIMIT ?`,
    ),
    removeOwner: [
      db.prepare('DELETE FROM notify_targets WHERE owner = ?'),
      db.prepare('DELETE FROM notify_grok_pending WHERE owner = ?'),
      db.prepare('DELETE FROM notify_events WHERE owner = ?'),
      db.prepare('DELETE FROM notify_deliveries WHERE owner = ?'),
      db.prepare('DELETE FROM notify_read_positions WHERE owner = ?'),
      db.prepare('DELETE FROM notify_readers WHERE owner = ?'),
    ],
    purgeDeliveries: db.prepare(
      `DELETE FROM notify_deliveries WHERE event_id IN (SELECT id FROM notify_events WHERE created_at < ?)
       AND event_id NOT IN (SELECT event_id FROM notify_deliveries WHERE state = 'queued')`,
    ),
    purgeEvents: db.prepare(
      "DELETE FROM notify_events WHERE created_at < ? AND id NOT IN (SELECT event_id FROM notify_deliveries WHERE state = 'queued')",
    ),
    purgeSubs: db.prepare("DELETE FROM notify_targets WHERE kind = 'subscription' AND expires_at <= ?"),
    position: db.prepare('SELECT data FROM notify_read_positions WHERE owner = ? AND reader = ?'),
    setPosition: db.prepare(`INSERT INTO notify_read_positions (owner, reader, updated_at, data) VALUES (?, ?, ?, ?)
      ON CONFLICT(owner, reader) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data`),
    purgePositions: db.prepare('DELETE FROM notify_read_positions WHERE updated_at < ?'),
    reader: db.prepare('SELECT data FROM notify_readers WHERE owner = ? AND reader = ?'),
    saveReader: db.prepare(
      'INSERT INTO notify_readers (owner, reader, data) VALUES (?, ?, ?) ON CONFLICT(owner, reader) DO UPDATE SET data = excluded.data',
    ),
    removeReader: [
      db.prepare('DELETE FROM notify_readers WHERE owner = ? AND reader = ?'),
      db.prepare('DELETE FROM notify_read_positions WHERE owner = ? AND reader = ?'),
    ],
  };
  // A savepoint, not BEGIN, so this also works inside the service's own transaction.
  const tx = <T>(work: () => T): T => {
    db.exec('SAVEPOINT hkaimcp_notify');
    try {
      const result = work();
      db.exec('RELEASE hkaimcp_notify');
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO hkaimcp_notify');
      db.exec('RELEASE hkaimcp_notify');
      throw error;
    }
  };
  const saveDelivery = (d: NotifyDelivery) => q.addDelivery.run(d.id, d.owner, d.eventId, d.targetId, d.state, d.dueAt, JSON.stringify(d));

  return {
    getTarget: (id) => maybe<NotifyTarget>(q.target.get(id)),
    listTargets: (owner) => q.targets.all(owner).map((row) => parse<NotifyTarget>(row)),
    saveTarget: (t) => void q.saveTarget.run(t.id, t.owner, t.kind, t.verifiedAt ? 1 : 0, t.expiresAt, JSON.stringify(t)),
    deleteTarget: (id) =>
      tx(() => {
        q.deleteTarget.run(id);
        q.dropQueued.run(id);
      }),
    receivers: (owner, type, now) =>
      q.receivers
        .all(owner, now)
        .map((row) => parse<NotifyTarget>(row))
        .filter((t) => t.events === null || t.events.includes(type)),
    getGrokPending: (owner) => maybe<GrokPending>(q.pending.get(owner)),
    setGrokPending(owner, value) {
      if (value) q.setPending.run(owner, JSON.stringify(value));
      else q.clearPending.run(owner);
    },
    addEvent: (event, list) =>
      tx(() => {
        const added = q.addEvent.run(
          event.id,
          event.owner,
          event.createdAt,
          event.readAt,
          event.dedupe ?? null,
          JSON.stringify(event),
        ).changes;
        if (!added) return false;
        for (const d of list) saveDelivery(d);
        return true;
      }),
    recentEvents: (owner, limit) => q.recent.all(owner, limit).map((row) => parse<NotifyEvent>(row)),
    getEvent: (id) => maybe<NotifyEvent>(q.event.get(id)),
    unread: (owner, limit) => q.unread.all(owner, limit).map((row) => parse<NotifyEvent>(row)),
    markRead: (ids, at) =>
      tx(() => {
        for (const id of ids) q.markRead.run(at, at, id);
      }),
    getReadPosition: (owner, reader) => maybe<ReadPosition>(q.position.get(owner, reader)),
    setReadPosition(owner, reader, position) {
      q.setPosition.run(owner, reader, position.updatedAt, JSON.stringify(position));
    },
    getReader: (owner, reader) => maybe<ReaderSettings>(q.reader.get(owner, reader)),
    saveReader(settings) {
      q.saveReader.run(settings.owner, settings.reader, JSON.stringify(settings));
    },
    removeReader: (owner, reader) =>
      tx(() => {
        for (const statement of q.removeReader) statement.run(owner, reader);
      }),
    dueDeliveries: (now, limit) => q.due.all(now, limit).map((row) => parse<NotifyDelivery>(row)),
    claimDue: (now, limit, leaseUntil) => q.claim.all(leaseUntil, leaseUntil, now, limit).map((row) => parse<NotifyDelivery>(row)),
    updateDelivery(id, change) {
      const current = maybe<NotifyDelivery>(q.delivery.get(id));
      if (!current) return;
      const next = { ...current, ...change };
      q.updateDelivery.run(next.state, next.dueAt, JSON.stringify(next), id);
    },
    deliveries: (owner, { state, targetId, eventId, limit }) =>
      q.deliveries
        .all(owner, state ?? null, state ?? null, targetId ?? null, targetId ?? null, eventId ?? null, eventId ?? null, limit)
        .map((row) => parse<NotifyDelivery>(row)),
    retryDelivery(owner, id, now) {
      const current = maybe<NotifyDelivery>(q.delivery.get(id));
      if (!current || current.owner !== owner || current.state !== 'failed') return false;
      const next: NotifyDelivery = { ...current, state: 'queued', attempts: 0, dueAt: now, updatedAt: new Date(now).toISOString() };
      q.updateDelivery.run(next.state, next.dueAt, JSON.stringify(next), id);
      return true;
    },
    removeOwner: (owner) =>
      tx(() => {
        for (const statement of q.removeOwner) statement.run(owner);
      }),
    purge: (before, now) =>
      tx(() => {
        q.purgeDeliveries.run(before);
        const removed = Number(q.purgeEvents.run(before).changes);
        q.purgeSubs.run(now);
        q.purgePositions.run(before);
        return removed;
      }),
  };
}
