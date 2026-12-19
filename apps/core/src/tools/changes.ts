import type { FileChange, FileDiff, UndoResult } from '@hermione/protocol';
import { createTwoFilesPatch, structuredPatch } from 'diff';
import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Db } from '../db.ts';
import { ToolError, type Located } from './workspace.ts';

const MAX_DIFF_SOURCE = 400_000;
const MAX_UNDO_BYTES = 50 * 1024 * 1024;

export function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isText(bytes: Uint8Array): boolean {
  return !bytes.subarray(0, 8000).includes(0);
}

export async function readIfExists(abs: string): Promise<Buffer | undefined> {
  try {
    return await readFile(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new ToolError((err as NodeJS.ErrnoException).code === 'EISDIR' ? 'That is a folder, not a file.' : 'That file cannot be opened.');
  }
}

/** A unified diff and its line counts, or no diff for binary and very large files. */
export function diffOf(path: string, before: Uint8Array | undefined, after: Uint8Array): { diff: string; added: number; removed: number } {
  const old = before ?? new Uint8Array();
  if (!isText(old) || !isText(after) || old.length + after.length > MAX_DIFF_SOURCE) return { diff: '', added: 0, removed: 0 };
  const a = Buffer.from(old).toString('utf8').replace(/\r\n/g, '\n');
  const b = Buffer.from(after).toString('utf8').replace(/\r\n/g, '\n');
  const opts = { context: 3, timeout: 1000 };
  const patch = structuredPatch(path, path, a, b, '', '', opts);
  if (!patch) return { diff: '', added: 0, removed: 0 };
  const lines = patch.hunks.flatMap((h) => h.lines);
  return {
    diff: (createTwoFilesPatch(path, path, a, b, '', '', opts) ?? '').replace(/^=+\n/, ''),
    added: lines.filter((l) => l.startsWith('+')).length,
    removed: lines.filter((l) => l.startsWith('-')).length,
  };
}

interface Row {
  path: string;
  abs: string;
  before: Uint8Array | null;
  after_hash: string;
  diff: string;
  added: number;
  removed: number;
  undone: number;
}

export interface Changed {
  path: string;
  abs: string;
  hash: string;
}

/** What one turn did to files, kept so it can be shown and undone. */
export class Changes {
  private readonly db: Db;
  private readonly turnId: string;

  constructor(db: Db, turnId: string) {
    this.db = db;
    this.turnId = turnId;
  }

  private rows(): Row[] {
    return this.db.prepare('SELECT * FROM changes WHERE turn_id = ? ORDER BY rowid').all(this.turnId) as unknown as Row[];
  }

  /** Writes a file and remembers what was there. `expected` is the content the user approved
   * changing; if the file is different by now, nothing is written. */
  async write(at: Located, after: Uint8Array, expected: string | undefined): Promise<void> {
    const before = await readIfExists(at.abs);
    if ((before && hash(before)) !== expected) throw new ToolError(`${at.path} changed in the meantime. Read it again first.`);
    if (before && before.length > MAX_UNDO_BYTES) throw new ToolError(`${at.path} is too large to change safely.`);
    const earlier = this.rows().find((r) => r.abs === at.abs);
    const original = earlier ? (earlier.before ?? undefined) : before;
    const { diff, added, removed } = diffOf(at.path, original, after);

    // Recorded first: if the write fails halfway, the original is still there to restore.
    this.db
      .prepare(
        `INSERT INTO changes (turn_id, path, abs, before, after_hash, diff, added, removed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (turn_id, abs) DO UPDATE SET after_hash = excluded.after_hash, diff = excluded.diff, added = excluded.added, removed = excluded.removed, undone = 0`,
      )
      .run(this.turnId, at.path, at.abs, original ?? null, hash(after), diff, added, removed);
    await mkdir(dirname(at.abs), { recursive: true });
    await writeFile(at.abs, after);
  }

  list(): FileChange[] {
    return this.rows().map((r) => ({ path: r.path, created: r.before === null, added: r.added, removed: r.removed, undone: r.undone === 1 }));
  }

  /** The files as this turn left them. */
  files(): Changed[] {
    return this.rows()
      .filter((r) => !r.undone)
      .map((r) => ({ path: r.path, abs: r.abs, hash: r.after_hash }));
  }

  diffs(): FileDiff[] {
    return this.rows().map((r) => ({ path: r.path, diff: r.diff }));
  }

  /** Puts files back, leaving alone any that were edited after this turn. */
  async undo(): Promise<UndoResult> {
    const result: UndoResult = { restored: [], skipped: [] };
    for (const r of this.rows()) {
      if (r.undone) continue;
      const now = await readIfExists(r.abs).catch(() => undefined);
      if (!now || hash(now) !== r.after_hash) {
        result.skipped.push(r.path);
        continue;
      }
      if (r.before === null) await unlink(r.abs);
      else await writeFile(r.abs, r.before);
      this.db.prepare('UPDATE changes SET undone = 1 WHERE turn_id = ? AND abs = ?').run(this.turnId, r.abs);
      result.restored.push(r.path);
    }
    return result;
  }
}
