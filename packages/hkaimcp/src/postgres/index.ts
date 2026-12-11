import type { GrokPending, NotifyDelivery, NotifyEvent, NotifyStore, NotifyTarget, ReaderSettings, ReadPosition } from '../notify/store.ts';
import type { Grant, OAuthClient, OAuthStore, PendingAuthorization } from '../oauth/store.ts';

/**
 * PostgreSQL stores for the OAuth server and the notifier. No driver is bundled: pass anything with node-postgres'
 * `query(text, values)` (a `pg.Pool` is best: transactions take a client with `connect()`).
 *
 * Tables are created if missing (prefixed `oauth_` and `notify_`, like the SQLite stores), under an advisory lock so
 * several processes can start at once. Columns used in queries are real columns; the rest of each row is JSONB.
 */
export interface PgQueryable {
  // biome-ignore lint/suspicious/noExplicitAny: rows come back untyped from any driver
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface PgPool extends PgQueryable {
  /** A dedicated connection for a transaction (`pg.Pool`). Without it, transactions run on this connection. */
  connect?(): Promise<PgQueryable & { release(): void }>;
}

export interface PostgresStoreOptions {
  /** Put the tables in this schema (created if missing). Default: the connection's search path. */
  schema?: string;
}

function names(options: PostgresStoreOptions) {
  const { schema } = options;
  if (schema !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('schema must be a lowercase SQL identifier');
  return { schema, t: (name: string) => (schema ? `"${schema}".${name}` : name) };
}

/** Run `ddl` once per store, under a transaction-scoped advisory lock (concurrent CREATE ... IF NOT EXISTS can collide). */
function initializer(pool: PgPool, schema: string | undefined, ddl: string) {
  let ready: Promise<void> | undefined;
  return () =>
    (ready ??= transaction(pool, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext('hkaimcp_schema'))");
      if (schema) await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await db.query(ddl);
    }).catch((error: unknown) => {
      ready = undefined;
      throw error;
    }));
}

async function transaction<T>(pool: PgPool, work: (db: PgQueryable) => Promise<T>): Promise<T> {
  const client = pool.connect ? await pool.connect() : undefined;
  const db = client ?? pool;
  try {
    await db.query('BEGIN');
    try {
      const result = await work(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  } finally {
    client?.release();
  }
}

const json = (value: unknown) => JSON.stringify(value);

/** OAuth store on PostgreSQL. */
export function postgresStore(pool: PgPool, options: PostgresStoreOptions = {}): OAuthStore {
  const { schema, t } = names(options);
  const ready = initializer(
    pool,
    schema,
    `CREATE TABLE IF NOT EXISTS ${t('oauth_clients')} (id TEXT PRIMARY KEY, data JSONB NOT NULL);
     CREATE TABLE IF NOT EXISTS ${t('oauth_pending')} (
       id TEXT PRIMARY KEY, code_hash TEXT UNIQUE, expires_at BIGINT NOT NULL, data JSONB NOT NULL);
     CREATE TABLE IF NOT EXISTS ${t('oauth_grants')} (
       id TEXT PRIMARY KEY, seq BIGSERIAL, subject TEXT NOT NULL, access_hash TEXT NOT NULL UNIQUE,
       refresh_hash TEXT NOT NULL UNIQUE, refresh_expires_at BIGINT NOT NULL, data JSONB NOT NULL);
     CREATE INDEX IF NOT EXISTS oauth_grants_subject ON ${t('oauth_grants')} (subject);`,
  );
  const one = async <T>(text: string, values: unknown[]): Promise<T | undefined> => {
    await ready();
    return (await pool.query(text, values)).rows[0]?.data as T | undefined;
  };
  const run = async (text: string, values: unknown[]) => {
    await ready();
    return (await pool.query(text, values)).rowCount ?? 0;
  };
  return {
    getClient: (id) => one<OAuthClient>(`SELECT data FROM ${t('oauth_clients')} WHERE id = $1`, [id]),
    saveClient: async (client) =>
      void (await run(`INSERT INTO ${t('oauth_clients')} (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`, [
        client.id,
        json(client),
      ])),
    savePending: async (p) =>
      void (await run(`INSERT INTO ${t('oauth_pending')} (id, code_hash, expires_at, data) VALUES ($1, $2, $3, $4)`, [
        p.id,
        p.codeHash,
        p.expiresAt,
        json(p),
      ])),
    getPending: (id) => one<PendingAuthorization>(`SELECT data FROM ${t('oauth_pending')} WHERE id = $1`, [id]),
    // One statement: only one of two concurrent approvals finds code_hash still NULL.
    approvePending: async (id, approval) =>
      (await run(
        `UPDATE ${t('oauth_pending')} SET code_hash = $1, expires_at = $2, data = data || $3::jsonb WHERE id = $4 AND code_hash IS NULL`,
        [approval.codeHash, approval.expiresAt, json(approval), id],
      )) === 1,
    findCode: (codeHash) => one<PendingAuthorization>(`SELECT data FROM ${t('oauth_pending')} WHERE code_hash = $1`, [codeHash]),
    consumeCode: (codeHash) =>
      one<PendingAuthorization>(`DELETE FROM ${t('oauth_pending')} WHERE code_hash = $1 RETURNING data`, [codeHash]),
    deletePending: async (id) => void (await run(`DELETE FROM ${t('oauth_pending')} WHERE id = $1`, [id])),
    saveGrant: async (g) =>
      void (await run(
        `INSERT INTO ${t('oauth_grants')} (id, subject, access_hash, refresh_hash, refresh_expires_at, data) VALUES ($1, $2, $3, $4, $5, $6)`,
        [g.id, g.subject, g.accessHash, g.refreshHash, g.refreshExpiresAt, json(g)],
      )),
    findGrantByAccess: (hash) => one<Grant>(`SELECT data FROM ${t('oauth_grants')} WHERE access_hash = $1`, [hash]),
    findGrantByRefresh: (hash) => one<Grant>(`SELECT data FROM ${t('oauth_grants')} WHERE refresh_hash = $1`, [hash]),
    // Conditional on the previous refresh hash: of two concurrent refreshes only one rotates.
    rotateRefresh: async (id, previous, next) =>
      (await run(
        `UPDATE ${t('oauth_grants')} SET access_hash = $1, refresh_hash = $2, refresh_expires_at = $3, data = data || $4::jsonb
         WHERE id = $5 AND refresh_hash = $6`,
        [next.accessHash, next.refreshHash, next.refreshExpiresAt, json(next), id, previous],
      )) === 1,
    listGrants: async (subject) => {
      await ready();
      return (await pool.query(`SELECT data FROM ${t('oauth_grants')} WHERE subject = $1 ORDER BY seq`, [subject])).rows.map(
        (row) => row.data as Grant,
      );
    },
    deleteGrant: async (id) => void (await run(`DELETE FROM ${t('oauth_grants')} WHERE id = $1`, [id])),
    purge: async (now) => {
      await run(`DELETE FROM ${t('oauth_pending')} WHERE expires_at <= $1`, [now]);
      await run(`DELETE FROM ${t('oauth_grants')} WHERE refresh_expires_at <= $1`, [now]);
    },
  };
}

/**
 * Notification store on PostgreSQL. Several processes can run `deliverDue` (or `start`): each takes deliveries with
 * `claimDue` (FOR UPDATE SKIP LOCKED), so a delivery is sent by one of them.
 */
export function postgresNotifyStore(pool: PgPool, options: PostgresStoreOptions = {}): NotifyStore {
  const { schema, t } = names(options);
  const ready = initializer(
    pool,
    schema,
    `CREATE TABLE IF NOT EXISTS ${t('notify_targets')} (
       id TEXT PRIMARY KEY, seq BIGSERIAL, owner TEXT NOT NULL, kind TEXT NOT NULL, verified BOOLEAN NOT NULL,
       expires_at BIGINT, data JSONB NOT NULL);
     CREATE INDEX IF NOT EXISTS notify_targets_owner ON ${t('notify_targets')} (owner);
     CREATE TABLE IF NOT EXISTS ${t('notify_grok_pending')} (owner TEXT PRIMARY KEY, data JSONB NOT NULL);
     CREATE TABLE IF NOT EXISTS ${t('notify_events')} (
       id TEXT PRIMARY KEY, seq BIGSERIAL, owner TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT, dedupe TEXT,
       data JSONB NOT NULL);
     CREATE INDEX IF NOT EXISTS notify_events_unread ON ${t('notify_events')} (owner, read_at, created_at);
     CREATE UNIQUE INDEX IF NOT EXISTS notify_events_dedupe ON ${t('notify_events')} (owner, dedupe);
     CREATE TABLE IF NOT EXISTS ${t('notify_deliveries')} (
       id TEXT PRIMARY KEY, seq BIGSERIAL, owner TEXT NOT NULL, event_id TEXT NOT NULL, target_id TEXT NOT NULL,
       state TEXT NOT NULL, due_at BIGINT NOT NULL, data JSONB NOT NULL);
     CREATE INDEX IF NOT EXISTS notify_deliveries_due ON ${t('notify_deliveries')} (state, due_at);
     CREATE INDEX IF NOT EXISTS notify_deliveries_owner ON ${t('notify_deliveries')} (owner, state);
     CREATE TABLE IF NOT EXISTS ${t('notify_read_positions')} (
       owner TEXT NOT NULL, reader TEXT NOT NULL, updated_at TEXT NOT NULL, data JSONB NOT NULL, PRIMARY KEY (owner, reader));
     CREATE TABLE IF NOT EXISTS ${t('notify_readers')} (
       owner TEXT NOT NULL, reader TEXT NOT NULL, data JSONB NOT NULL, PRIMARY KEY (owner, reader));`,
  );
  const rows = async <T>(text: string, values: unknown[]): Promise<T[]> => {
    await ready();
    return (await pool.query(text, values)).rows.map((row) => row.data as T);
  };
  const first = async <T>(text: string, values: unknown[]) => (await rows<T>(text, values))[0];
  const run = async (text: string, values: unknown[], db: PgQueryable = pool) => {
    await ready();
    return (await db.query(text, values)).rowCount ?? 0;
  };
  const tx = async <T>(work: (db: PgQueryable) => Promise<T>) => {
    await ready();
    return transaction(pool, work);
  };
  const insertDelivery = (db: PgQueryable, d: NotifyDelivery) =>
    db.query(
      `INSERT INTO ${t('notify_deliveries')} (id, owner, event_id, target_id, state, due_at, data) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [d.id, d.owner, d.eventId, d.targetId, d.state, d.dueAt, json(d)],
    );

  return {
    getTarget: (id) => first<NotifyTarget>(`SELECT data FROM ${t('notify_targets')} WHERE id = $1`, [id]),
    listTargets: (owner) => rows<NotifyTarget>(`SELECT data FROM ${t('notify_targets')} WHERE owner = $1 ORDER BY seq`, [owner]),
    saveTarget: async (target) =>
      void (await run(
        `INSERT INTO ${t('notify_targets')} (id, owner, kind, verified, expires_at, data) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET owner = EXCLUDED.owner, kind = EXCLUDED.kind, verified = EXCLUDED.verified,
         expires_at = EXCLUDED.expires_at, data = EXCLUDED.data`,
        [target.id, target.owner, target.kind, Boolean(target.verifiedAt), target.expiresAt, json(target)],
      )),
    deleteTarget: (id) =>
      tx(async (db) => {
        await db.query(`DELETE FROM ${t('notify_targets')} WHERE id = $1`, [id]);
        await db.query(`DELETE FROM ${t('notify_deliveries')} WHERE target_id = $1 AND state = 'queued'`, [id]);
      }),
    receivers: async (owner, type, now) =>
      (
        await rows<NotifyTarget>(
          `SELECT data FROM ${t('notify_targets')} WHERE owner = $1 AND verified AND (expires_at IS NULL OR expires_at > $2) ORDER BY seq`,
          [owner, now],
        )
      ).filter((target) => target.events === null || target.events.includes(type)),
    getGrokPending: (owner) => first<GrokPending>(`SELECT data FROM ${t('notify_grok_pending')} WHERE owner = $1`, [owner]),
    setGrokPending: async (owner, value) =>
      void (value
        ? await run(
            `INSERT INTO ${t('notify_grok_pending')} (owner, data) VALUES ($1, $2) ON CONFLICT (owner) DO UPDATE SET data = EXCLUDED.data`,
            [owner, json(value)],
          )
        : await run(`DELETE FROM ${t('notify_grok_pending')} WHERE owner = $1`, [owner])),
    addEvent: (event, list) =>
      tx(async (db) => {
        const added = await db.query(
          `INSERT INTO ${t('notify_events')} (id, owner, created_at, read_at, dedupe, data) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT DO NOTHING`,
          [event.id, event.owner, event.createdAt, event.readAt, event.dedupe ?? null, json(event)],
        );
        if (!added.rowCount) return false;
        for (const delivery of list) await insertDelivery(db, delivery);
        return true;
      }),
    recentEvents: (owner, limit) =>
      rows<NotifyEvent>(`SELECT data FROM ${t('notify_events')} WHERE owner = $1 ORDER BY created_at DESC, seq DESC LIMIT $2`, [
        owner,
        limit,
      ]),
    getEvent: (id) => first<NotifyEvent>(`SELECT data FROM ${t('notify_events')} WHERE id = $1`, [id]),
    unread: (owner, limit) =>
      rows<NotifyEvent>(`SELECT data FROM ${t('notify_events')} WHERE owner = $1 AND read_at IS NULL ORDER BY created_at, seq LIMIT $2`, [
        owner,
        limit,
      ]),
    markRead: async (ids, at) =>
      void (await run(
        `UPDATE ${t('notify_events')} SET read_at = $1, data = jsonb_set(data, '{readAt}', to_jsonb($1::text))
         WHERE id = ANY($2::text[]) AND read_at IS NULL`,
        [at, ids],
      )),
    getReadPosition: (owner, reader) =>
      first<ReadPosition>(`SELECT data FROM ${t('notify_read_positions')} WHERE owner = $1 AND reader = $2`, [owner, reader]),
    setReadPosition: async (owner, reader, position) =>
      void (await run(
        `INSERT INTO ${t('notify_read_positions')} (owner, reader, updated_at, data) VALUES ($1, $2, $3, $4)
         ON CONFLICT (owner, reader) DO UPDATE SET updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
        [owner, reader, position.updatedAt, json(position)],
      )),
    getReader: (owner, reader) =>
      first<ReaderSettings>(`SELECT data FROM ${t('notify_readers')} WHERE owner = $1 AND reader = $2`, [owner, reader]),
    saveReader: async (settings) =>
      void (await run(
        `INSERT INTO ${t('notify_readers')} (owner, reader, data) VALUES ($1, $2, $3)
         ON CONFLICT (owner, reader) DO UPDATE SET data = EXCLUDED.data`,
        [settings.owner, settings.reader, json(settings)],
      )),
    removeReader: (owner, reader) =>
      tx(async (db) => {
        await db.query(`DELETE FROM ${t('notify_readers')} WHERE owner = $1 AND reader = $2`, [owner, reader]);
        await db.query(`DELETE FROM ${t('notify_read_positions')} WHERE owner = $1 AND reader = $2`, [owner, reader]);
      }),
    dueDeliveries: (now, limit) =>
      rows<NotifyDelivery>(
        `SELECT data FROM ${t('notify_deliveries')} WHERE state = 'queued' AND due_at <= $1 ORDER BY due_at, seq LIMIT $2`,
        [now, limit],
      ),
    claimDue: (now, limit, leaseUntil) =>
      rows<NotifyDelivery>(
        `UPDATE ${t('notify_deliveries')} SET due_at = $3, data = jsonb_set(data, '{dueAt}', to_jsonb($3::bigint))
         WHERE id IN (SELECT id FROM ${t('notify_deliveries')} WHERE state = 'queued' AND due_at <= $1
                      ORDER BY due_at, seq LIMIT $2 FOR UPDATE SKIP LOCKED)
         RETURNING data`,
        [now, limit, leaseUntil],
      ),
    updateDelivery: async (id, change) =>
      void (await run(`UPDATE ${t('notify_deliveries')} SET state = $1, due_at = $2, data = data || $3::jsonb WHERE id = $4`, [
        change.state,
        change.dueAt,
        json(change),
        id,
      ])),
    deliveries: (owner, { state, targetId, eventId, limit }) =>
      rows<NotifyDelivery>(
        `SELECT data FROM ${t('notify_deliveries')} WHERE owner = $1 AND ($2::text IS NULL OR state = $2)
         AND ($3::text IS NULL OR target_id = $3) AND ($4::text IS NULL OR event_id = $4) ORDER BY seq DESC LIMIT $5`,
        [owner, state ?? null, targetId ?? null, eventId ?? null, limit],
      ),
    retryDelivery: async (owner, id, now) =>
      (await run(
        `UPDATE ${t('notify_deliveries')} SET state = 'queued', due_at = $1, data = data || $2::jsonb
         WHERE id = $3 AND owner = $4 AND state = 'failed'`,
        [now, json({ state: 'queued', attempts: 0, dueAt: now, updatedAt: new Date(now).toISOString() }), id, owner],
      )) === 1,
    removeOwner: (owner) =>
      tx(async (db) => {
        for (const table of [
          'notify_targets',
          'notify_grok_pending',
          'notify_events',
          'notify_deliveries',
          'notify_read_positions',
          'notify_readers',
        ])
          await db.query(`DELETE FROM ${t(table)} WHERE owner = $1`, [owner]);
      }),
    purge: (before, now) =>
      tx(async (db) => {
        await db.query(
          `DELETE FROM ${t('notify_deliveries')} WHERE event_id IN (SELECT id FROM ${t('notify_events')} WHERE created_at < $1)
           AND event_id NOT IN (SELECT event_id FROM ${t('notify_deliveries')} WHERE state = 'queued')`,
          [before],
        );
        const removed = await db.query(
          `DELETE FROM ${t('notify_events')} WHERE created_at < $1
           AND id NOT IN (SELECT event_id FROM ${t('notify_deliveries')} WHERE state = 'queued')`,
          [before],
        );
        await db.query(`DELETE FROM ${t('notify_targets')} WHERE kind = 'subscription' AND expires_at <= $1`, [now]);
        await db.query(`DELETE FROM ${t('notify_read_positions')} WHERE updated_at < $1`, [before]);
        return removed.rowCount ?? 0;
      }),
  };
}
