import type { Note } from '@hermione/protocol';
import { Type } from '@sinclair/typebox';
import type { Db } from '../db.ts';
import { tool, type Tool } from '../tools/types.ts';
import { ToolError } from '../tools/workspace.ts';

const MAX_NOTE = 300;
/** What all notes may take, in characters. They are sent with every request. */
const ROOM = 4000;
/** Catches the obvious; the description tells her the rest. */
const SECRET = /\b(?:sk|pk|rk|ghp|gho|github_pat|xox[a-z]|glpat|AKIA)[-_]?[A-Za-z0-9_-]{14,}|\b(?:password|passcode|passphrase|api key|secret key)\b\s*(?:is|[:=])\s*\S/i;

/** Short facts about the user, known in every chat. */
export class Notes {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  list(): Note[] {
    return this.db.prepare('SELECT id, text, created_at AS createdAt FROM notes ORDER BY id').all() as unknown as Note[];
  }

  delete(id: number): boolean {
    return Number(this.db.prepare('DELETE FROM notes WHERE id = ?').run(id).changes) > 0;
  }

  /** Says why a change is not possible, before anybody is asked about it. */
  check(input: string, replaces: number[]): { text: string; gone: Note[] } {
    const text = input.replace(/\s+/g, ' ').trim();
    const all = this.list();
    const gone = all.filter((n) => replaces.includes(n.id));
    if (gone.length < new Set(replaces).size) throw new ToolError(`There is no note with that number. There are: ${all.map((n) => n.id).join(', ') || 'none'}.`);
    if (!text && !gone.length) throw new ToolError('Give a note, or the numbers of notes to remove.');
    if (text.length > MAX_NOTE) throw new ToolError(`Keep it under ${MAX_NOTE} characters.`);
    if (SECRET.test(text)) throw new ToolError('Passwords and keys are never kept in notes. Tell the user.');
    const left = all.filter((n) => !gone.includes(n));
    if (text && left.some((n) => n.text === text)) throw new ToolError('There is already a note that says this.');
    if (text && left.reduce((n, x) => n + x.text.length, text.length) > ROOM) throw new ToolError('The notes are full. Replace some with one shorter note.');
    return { text, gone };
  }

  save(input: string, replaces: number[]): void {
    const { text, gone } = this.check(input, replaces);
    this.db.exec('BEGIN');
    try {
      for (const n of gone) this.delete(n.id);
      if (text) this.db.prepare('INSERT INTO notes (text, created_at) VALUES (?, ?)').run(text, new Date().toISOString());
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

/** The tool for keeping notes. They last, so once she has read anything from outside the chat,
 * which could be trying to plant one, a new note needs a yes. */
export function rememberTool(notes: Notes, outside: () => boolean, saved: () => void): Tool {
  return tool({
    name: 'remember',
    pack: 'core',
    group: 'other',
    description:
      'Keep a short fact about the user for all later chats: when they ask, or tell you something lasting about themselves or how they like things. Never passwords or keys. Not for details of one task.',
    parameters: Type.Object({
      note: Type.Optional(Type.String()),
      replaces: Type.Optional(Type.Array(Type.Integer(), { description: 'Numbers of notes that are no longer right. Without a note, they are just removed.' })),
    }),
    async prepare({ note = '', replaces = [] }) {
      const { text, gone } = notes.check(note, replaces);
      const said = [...gone.map((n) => `Removed: ${n.text}`), ...(text ? [`Saved: ${text}`] : [])].join('\n');
      const approval = {
        reason: 'She would know this in every later chat. Check that it is right: she has read files, pages or other output in this chat.',
        preview: said,
        key: `remember:${said}`,
        risk: 'check' as const,
      };
      return {
        title: text ? `Remember: ${text.length > 80 ? `${text.slice(0, 79)}…` : text}` : 'Forget a note',
        ...(outside() ? { approval } : {}),
        async run() {
          notes.save(text, replaces);
          saved();
          return { text: said };
        },
      };
    },
  });
}
