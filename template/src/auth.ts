import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bearerToken, constantTimeEqual, generateToken, hashToken, isToken } from 'hkaimcp';

const SESSION_SECONDS = 30 * 24 * 3600;

/** The owner signs in with OWNER_PASSWORD. Sessions are random tokens stored hashed. */
export function createSessions(db: DatabaseSync, password: string, secureCookie: boolean) {
  const cookieName = secureCookie ? '__Host-session' : 'session';
  const insert = db.prepare('INSERT INTO sessions (hash, expires_at) VALUES (?, ?)');
  const find = db.prepare('SELECT 1 FROM sessions WHERE hash = ? AND expires_at > ?');
  const remove = db.prepare('DELETE FROM sessions WHERE hash = ?');
  const purge = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  const passwordHash = hashToken(password);
  // Simple brute-force brake: 5 failures per address per 15 minutes.
  const failures = new Map<string, { count: number; until: number }>();

  const cookie = (value: string, maxAge: number) =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`;
  const read = (header: string | undefined) =>
    header
      ?.split(/;\s*/)
      .find((part) => part.startsWith(`${cookieName}=`))
      ?.slice(cookieName.length + 1);

  return {
    /** Returns a Set-Cookie value, or undefined for a wrong password or too many attempts. */
    login(given: string, address: string): string | undefined {
      const now = Date.now();
      const entry = failures.get(address);
      if (entry && entry.until > now && entry.count >= 5) return undefined;
      if (!constantTimeEqual(hashToken(given), passwordHash)) {
        failures.set(address, { count: (entry && entry.until > now ? entry.count : 0) + 1, until: now + 15 * 60_000 });
        return undefined;
      }
      failures.delete(address);
      const token = randomBytes(32).toString('base64url');
      insert.run(hashToken(token), Math.floor(now / 1000) + SESSION_SECONDS);
      purge.run(Math.floor(now / 1000));
      return cookie(token, SESSION_SECONDS);
    },
    isOwner(cookieHeader: string | undefined): boolean {
      const token = read(cookieHeader);
      return Boolean(token && find.get(hashToken(token), Math.floor(Date.now() / 1000)));
    },
    logout(cookieHeader: string | undefined): string {
      const token = read(cookieHeader);
      if (token) remove.run(hashToken(token));
      return cookie('', 0);
    },
  };
}

/** Fixed Bearer keys for clients without OAuth (Codex CLI, Claude Code, Paseo). They get every scope. */
export function createApiKeys(db: DatabaseSync, prefix: string) {
  const insert = db.prepare('INSERT INTO api_keys (id, name, hash, created_at) VALUES (?, ?, ?, ?)');
  const find = db.prepare('SELECT id, name FROM api_keys WHERE hash = ?');
  const touch = db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?');
  const list = db.prepare('SELECT id, name, created_at AS createdAt, last_used_at AS lastUsedAt FROM api_keys ORDER BY created_at DESC');
  const remove = db.prepare('DELETE FROM api_keys WHERE id = ?');
  return {
    create(name: string) {
      const clean = name.trim().slice(0, 60) || 'MCP key';
      const key = generateToken(prefix, 'key');
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      insert.run(id, clean, hashToken(key), createdAt);
      return { id, name: clean, key, createdAt };
    },
    authenticate(authorization: string | undefined): { id: string; name: string } | undefined {
      const token = bearerToken(authorization);
      if (!token || !isToken(token, prefix, 'key')) return undefined;
      const row = find.get(hashToken(token)) as { id: string; name: string } | undefined;
      if (row) touch.run(new Date().toISOString(), row.id);
      return row;
    },
    list: () => list.all(),
    remove: (id: string) => remove.run(id).changes > 0,
  };
}
