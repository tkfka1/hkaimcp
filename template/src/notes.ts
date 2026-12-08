import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { type Notifier, OWNER } from './notify.ts';

/** The example domain: short notes. Replace this file with your service's own data. */
export interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: string;
}

export class NoteError extends Error {}

export function createNotes(db: DatabaseSync, notifier: Notifier) {
  const list = db.prepare('SELECT id, title, body, created_at AS createdAt FROM notes ORDER BY created_at DESC, rowid DESC LIMIT ?');
  const get = db.prepare('SELECT id, title, body, created_at AS createdAt FROM notes WHERE id = ?');
  const insert = db.prepare('INSERT INTO notes (id, title, body, created_at) VALUES (?, ?, ?, ?)');
  const remove = db.prepare('DELETE FROM notes WHERE id = ?');

  return {
    list: (limit = 50) => list.all(Math.min(Math.max(limit, 1), 200)) as unknown as Note[],
    get: (id: string) => get.get(id) as unknown as Note | undefined,
    async add(input: { title: string; body?: string }): Promise<Note> {
      const title = input.title.trim();
      if (!title || title.length > 200) throw new NoteError('Title must be 1 to 200 characters');
      const body = (input.body ?? '').slice(0, 10_000);
      const note = { id: randomUUID(), title, body, createdAt: new Date().toISOString() };
      insert.run(note.id, note.title, note.body, note.createdAt);
      await notifier.emit(OWNER, 'note.created', { noteId: note.id, title: note.title }, `새 메모: ${note.title}`);
      return note;
    },
    async delete(id: string): Promise<boolean> {
      const note = get.get(id) as unknown as Note | undefined;
      if (!note) return false;
      remove.run(id);
      await notifier.emit(OWNER, 'note.deleted', { noteId: id, title: note.title }, `메모 삭제: ${note.title}`);
      return true;
    },
  };
}

export type Notes = ReturnType<typeof createNotes>;
