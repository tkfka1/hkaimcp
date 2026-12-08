import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Open (or create) the database. Pass `:memory:` in tests. */
export function openDatabase(dataDir: string): DatabaseSync {
  let path = dataDir;
  if (dataDir !== ':memory:') {
    mkdirSync(dataDir, { recursive: true });
    path = join(dataDir, 'app.db');
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );

    -- Keys for clients that take a fixed Bearer token (Codex, Claude Code, Paseo).
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );

    -- Example domain. Replace with your own.
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Everything agents can be told about. read_at is for polling clients such as Meta Muse.
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_at TEXT
    );
    CREATE INDEX IF NOT EXISTS events_unread ON events(read_at, created_at);

    -- Where notifications go. Webhooks use the provider as id (one each); MCP events subscriptions use sub_….
    CREATE TABLE IF NOT EXISTS targets (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      previous_secret TEXT,
      previous_until INTEGER,
      event TEXT,
      subscriber TEXT,
      verified_at TEXT,
      expires_at INTEGER,
      created_at TEXT NOT NULL
    );

    -- A new Grok routine (or key) waiting for its first successful test.
    CREATE TABLE IF NOT EXISTS grok_replacements (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      last_status INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(state, due_at);
  `);
  return db;
}
