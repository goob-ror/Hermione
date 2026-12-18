import type { Message, MessageStats, Session } from '@hermione/protocol';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';

interface MessageRow {
  id: string;
  turn_id: string;
  role: Message['role'];
  text: string;
  thinking: string;
  status: Message['status'];
  error: string | null;
  model: string | null;
  stats: string | null;
  created_at: string;
}

export type StoredSession = Omit<Session, 'running'>;

export interface MessagePatch {
  text: string;
  thinking: string;
  status: Message['status'];
  error?: string | undefined;
  model?: string | undefined;
  stats?: MessageStats | undefined;
}

const SESSION_COLUMNS = 'id, title, created_at AS createdAt, updated_at AS updatedAt';
export const NEW_TITLE = 'New chat';

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    turnId: row.turn_id,
    role: row.role,
    text: row.text,
    thinking: row.thinking,
    status: row.status,
    ...(row.error ? { error: row.error } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.stats ? { stats: JSON.parse(row.stats) as MessageStats } : {}),
    createdAt: row.created_at,
  };
}

/** Sessions and messages in SQLite. */
export class ChatStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  list(): StoredSession[] {
    return this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY updated_at DESC, rowid DESC`).all() as unknown as StoredSession[];
  }

  get(id: string): StoredSession | undefined {
    return this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as unknown as StoredSession | undefined;
  }

  create(): StoredSession {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare('INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, NEW_TITLE, now, now);
    return this.get(id)!;
  }

  rename(id: string, title: string): void {
    this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  messages(sessionId: string): Message[] {
    const rows = this.db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId) as unknown as MessageRow[];
    return rows.map(toMessage);
  }

  addMessage(sessionId: string, turnId: string, role: Message['role'], text: string, status: Message['status']): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare('INSERT INTO messages (id, session_id, turn_id, role, text, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, sessionId, turnId, role, text, status, now);
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    return id;
  }

  saveMessage(id: string, m: MessagePatch): void {
    this.db
      .prepare('UPDATE messages SET text = ?, thinking = ?, status = ?, error = ?, model = ?, stats = ? WHERE id = ?')
      .run(m.text, m.thinking, m.status, m.error ?? null, m.model ?? null, m.stats ? JSON.stringify(m.stats) : null, id);
  }

  /** Replies still marked as streaming belong to a core that stopped without finishing them. */
  failInterrupted(): void {
    this.db
      .prepare("UPDATE messages SET status = 'failed', error = 'Hermione stopped before this reply was finished.' WHERE status = 'streaming'")
      .run();
  }
}
