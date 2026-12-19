import type { FileRef, Message, MessageStats, PermissionMode, Session, Step } from '@hermione/protocol';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import { Changes } from '../tools/changes.ts';
import type { ChatMessage } from './model.ts';
import type { OldMessage } from './recall.ts';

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
  steps: string;
  files: string;
  transcript: string | null;
  created_at: string;
}

export type StoredSession = Omit<Session, 'running'>;

export interface MessagePatch {
  text: string;
  thinking: string;
  steps: Step[];
  /** The model's own record of the turn: its messages, tool calls and their results. */
  transcript?: ChatMessage[];
  status: Message['status'];
  error?: string | undefined;
  model?: string | undefined;
  stats?: MessageStats | undefined;
}

const SESSION_COLUMNS = 'id, title, folder, mode, created_at AS createdAt, updated_at AS updatedAt';
export const NEW_TITLE = 'New chat';

/** One earlier exchange, as the model should see it. */
export type Exchange = ChatMessage[];

function toMessage(row: MessageRow, db: Db): Message {
  return {
    id: row.id,
    turnId: row.turn_id,
    role: row.role,
    text: row.text,
    thinking: row.thinking,
    steps: JSON.parse(row.steps) as Step[],
    changes: row.role === 'assistant' ? new Changes(db, row.turn_id).list() : [],
    files: JSON.parse(row.files) as FileRef[],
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

  create(folder: string, mode: PermissionMode = 'ask'): StoredSession {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare('INSERT INTO sessions (id, title, folder, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, NEW_TITLE, folder, mode, now, now);
    return this.get(id)!;
  }

  rename(id: string, title: string): void {
    this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id);
  }

  setFolder(id: string, folder: string): void {
    this.db.prepare('UPDATE sessions SET folder = ? WHERE id = ?').run(folder, id);
  }

  setMode(id: string, mode: PermissionMode): void {
    this.db.prepare('UPDATE sessions SET mode = ? WHERE id = ?').run(mode, id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM changes WHERE turn_id IN (SELECT turn_id FROM messages WHERE session_id = ?)').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  messages(sessionId: string): Message[] {
    const rows = this.db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId) as unknown as MessageRow[];
    return rows.map((r) => toMessage(r, this.db));
  }

  /** The finished turns of a session, oldest first, each with everything the model needs. */
  exchanges(sessionId: string): Exchange[] {
    const rows = this.db.prepare('SELECT role, text, transcript, files FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId) as unknown as MessageRow[];
    const out: Exchange[] = [];
    for (const r of rows) {
      if (r.role === 'user') out.push([{ role: 'user', content: withFiles(r.text, JSON.parse(r.files) as FileRef[]) }]);
      else if (r.transcript) out.at(-1)?.push(...(JSON.parse(r.transcript) as ChatMessage[]));
      else if (r.text) out.at(-1)?.push({ role: 'assistant', content: r.text });
    }
    return out;
  }

  /** Everything said in other chats, oldest first. This chat too once its start was summed up,
   * because she no longer sees that part. Never the running turn. */
  said(sessionId: string, turnId: string): OldMessage[] {
    return this.db
      .prepare(
        `SELECT s.title, m.role, m.text, m.created_at AS at FROM messages m JOIN sessions s ON s.id = m.session_id
         WHERE m.text <> '' AND m.turn_id <> ? AND (m.session_id <> ? OR EXISTS (SELECT 1 FROM summaries WHERE session_id = ?))
         ORDER BY m.rowid`,
      )
      .all(turnId, sessionId, sessionId) as unknown as OldMessage[];
  }

  /** What replaces the first `upto` exchanges in requests. The user still sees them all. */
  summary(sessionId: string): { upto: number; text: string } | undefined {
    return this.db.prepare('SELECT upto, text FROM summaries WHERE session_id = ?').get(sessionId) as { upto: number; text: string } | undefined;
  }

  saveSummary(sessionId: string, upto: number, text: string): void {
    this.db
      .prepare('INSERT INTO summaries (session_id, upto, text) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET upto = excluded.upto, text = excluded.text')
      .run(sessionId, upto, text);
  }

  changes(sessionId: string, turnId: string): Changes | undefined {
    const known = this.db.prepare('SELECT 1 FROM messages WHERE session_id = ? AND turn_id = ?').get(sessionId, turnId);
    return known ? new Changes(this.db, turnId) : undefined;
  }

  newChanges(turnId: string): Changes {
    return new Changes(this.db, turnId);
  }

  audit(sessionId: string, turnId: string, step: Step, decision: string): void {
    this.db
      .prepare('INSERT INTO audit (at, session_id, turn_id, tool, title, preview, decision) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), sessionId, turnId, step.tool, step.title, step.preview ?? null, decision);
  }

  addMessage(sessionId: string, turnId: string, role: Message['role'], text: string, status: Message['status'], files: FileRef[] = []): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare('INSERT INTO messages (id, session_id, turn_id, role, text, status, files, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, sessionId, turnId, role, text, status, JSON.stringify(files), now);
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    return id;
  }

  saveMessage(id: string, m: MessagePatch): void {
    this.db
      .prepare('UPDATE messages SET text = ?, thinking = ?, steps = ?, transcript = ?, status = ?, error = ?, model = ?, stats = ? WHERE id = ?')
      .run(m.text, m.thinking, JSON.stringify(m.steps), m.transcript?.length ? JSON.stringify(m.transcript) : null, m.status, m.error ?? null, m.model ?? null, m.stats ? JSON.stringify(m.stats) : null, id);
  }

  /** Replies still marked as streaming belong to a core that stopped without finishing them. */
  failInterrupted(): void {
    const open = this.db.prepare("SELECT id, steps FROM messages WHERE status = 'streaming'").all() as unknown as Array<{ id: string; steps: string }>;
    for (const { id, steps } of open) {
      const closed = (JSON.parse(steps) as Step[]).map((s) => (s.status === 'waiting' || s.status === 'running' ? { ...s, status: 'failed' } : s));
      this.db.prepare('UPDATE messages SET steps = ? WHERE id = ?').run(JSON.stringify(closed), id);
    }
    this.db
      .prepare("UPDATE messages SET status = 'failed', error = 'Hermione stopped before this reply was finished.' WHERE status = 'streaming'")
      .run();
  }
}

/** Tells the model which files came with a message, and where its tools can find them. */
export function withFiles(text: string, files: FileRef[]): string {
  return files.length ? `${text}\n\n[Attached: ${files.map((f) => f.path).join(', ')}]` : text;
}
