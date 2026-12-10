import type { DatabaseSync } from 'node:sqlite';
import type { Grant, OAuthClient, OAuthStore, PendingAuthorization } from './store.ts';

/**
 * OAuth store on Node's built-in `node:sqlite`. Creates its tables (prefixed `oauth_`) if missing.
 * SQLite serializes writes, so the conditional UPDATE/DELETE statements below are atomic.
 */
export function sqliteStore(db: DatabaseSync): OAuthStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_pending (
      id TEXT PRIMARY KEY,
      code_hash TEXT UNIQUE,
      expires_at INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_grants (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      access_hash TEXT NOT NULL UNIQUE,
      refresh_hash TEXT NOT NULL UNIQUE,
      refresh_expires_at INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_grants_subject ON oauth_grants(subject);
  `);
  const parse = <T>(row: unknown): T | undefined => (row ? (JSON.parse((row as { data: string }).data) as T) : undefined);
  const q = {
    getClient: db.prepare('SELECT data FROM oauth_clients WHERE id = ?'),
    saveClient: db.prepare('INSERT INTO oauth_clients (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'),
    savePending: db.prepare('INSERT INTO oauth_pending (id, code_hash, expires_at, data) VALUES (?, ?, ?, ?)'),
    getPending: db.prepare('SELECT data FROM oauth_pending WHERE id = ?'),
    approvePending: db.prepare('UPDATE oauth_pending SET code_hash = ?, expires_at = ?, data = ? WHERE id = ? AND code_hash IS NULL'),
    findCode: db.prepare('SELECT data FROM oauth_pending WHERE code_hash = ?'),
    consumeCode: db.prepare('DELETE FROM oauth_pending WHERE code_hash = ? RETURNING data'),
    deletePending: db.prepare('DELETE FROM oauth_pending WHERE id = ?'),
    saveGrant: db.prepare(
      'INSERT INTO oauth_grants (id, subject, access_hash, refresh_hash, refresh_expires_at, data) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    byAccess: db.prepare('SELECT data FROM oauth_grants WHERE access_hash = ?'),
    byRefresh: db.prepare('SELECT data FROM oauth_grants WHERE refresh_hash = ?'),
    getGrant: db.prepare('SELECT data FROM oauth_grants WHERE id = ? AND refresh_hash = ?'),
    rotate: db.prepare(
      'UPDATE oauth_grants SET access_hash = ?, refresh_hash = ?, refresh_expires_at = ?, data = ? WHERE id = ? AND refresh_hash = ?',
    ),
    list: db.prepare('SELECT data FROM oauth_grants WHERE subject = ? ORDER BY rowid'),
    deleteGrant: db.prepare('DELETE FROM oauth_grants WHERE id = ?'),
    purgePending: db.prepare('DELETE FROM oauth_pending WHERE expires_at <= ?'),
    purgeGrants: db.prepare('DELETE FROM oauth_grants WHERE refresh_expires_at <= ?'),
  };
  return {
    getClient: (id) => parse<OAuthClient>(q.getClient.get(id)),
    saveClient: (client) => void q.saveClient.run(client.id, JSON.stringify(client)),
    savePending: (p) => void q.savePending.run(p.id, p.codeHash, p.expiresAt, JSON.stringify(p)),
    getPending: (id) => parse<PendingAuthorization>(q.getPending.get(id)),
    approvePending(id, approval) {
      const current = parse<PendingAuthorization>(q.getPending.get(id));
      if (!current) return false;
      const next = { ...current, ...approval };
      return q.approvePending.run(approval.codeHash, approval.expiresAt, JSON.stringify(next), id).changes === 1;
    },
    findCode: (codeHash) => parse<PendingAuthorization>(q.findCode.get(codeHash)),
    consumeCode: (codeHash) => parse<PendingAuthorization>(q.consumeCode.get(codeHash)),
    deletePending: (id) => void q.deletePending.run(id),
    saveGrant: (g) => void q.saveGrant.run(g.id, g.subject, g.accessHash, g.refreshHash, g.refreshExpiresAt, JSON.stringify(g)),
    findGrantByAccess: (hash) => parse<Grant>(q.byAccess.get(hash)),
    findGrantByRefresh: (hash) => parse<Grant>(q.byRefresh.get(hash)),
    rotateRefresh(id, previous, next) {
      const current = parse<Grant>(q.getGrant.get(id, previous));
      if (!current) return false;
      const updated = { ...current, ...next };
      return q.rotate.run(next.accessHash, next.refreshHash, next.refreshExpiresAt, JSON.stringify(updated), id, previous).changes === 1;
    },
    listGrants: (subject) => q.list.all(subject).map((row) => parse<Grant>(row) as Grant),
    deleteGrant: (id) => void q.deleteGrant.run(id),
    purge(now) {
      q.purgePending.run(now);
      q.purgeGrants.run(now);
    },
  };
}
