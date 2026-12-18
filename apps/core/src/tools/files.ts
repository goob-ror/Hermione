import { Type } from '@sinclair/typebox';
import { opendir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { isDocument, readDocument } from '../documents/read.ts';
import { diffOf, hash, isText, readIfExists } from './changes.ts';
import { tool, type PreparedCall, type ToolContext } from './types.ts';
import { fileRef, ToolError, type Located } from './workspace.ts';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.next', '.venv', 'venv', '__pycache__', '.hermione', '.cache']);
const MAX_CHARS = 24_000;
const MAX_FILE = 50 * 1024 * 1024;

/** Files under `dir`, skipping folders that hold generated or downloaded code. */
async function* walk(dir: string, prefix: string, signal: AbortSignal): AsyncGenerator<{ abs: string; path: string; folder: boolean }> {
  const entries = [];
  try {
    for await (const e of await opendir(dir)) entries.push(e);
  } catch {
    return; // not allowed to open it
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    signal.throwIfAborted();
    const path = prefix ? `${prefix}/${e.name}` : e.name;
    const abs = join(dir, e.name);
    if (e.isDirectory()) {
      yield { abs, path, folder: true };
      if (!SKIP.has(e.name)) yield* walk(abs, path, signal);
    } else if (e.isFile()) {
      yield { abs, path, folder: false };
    }
  }
}

/** Shows part of a long text by lines and says how to get the rest. */
export function page(text: string, offset = 1, limit = 2000, maxChars = MAX_CHARS): string {
  const lines = text.split('\n');
  const start = Math.max(1, offset);
  const out: string[] = [];
  let size = 0;
  let i = start - 1;
  for (; i < lines.length && out.length < limit; i++) {
    const line = lines[i]!.length > 4000 ? `${lines[i]!.slice(0, 4000)}… [line cut]` : lines[i]!;
    if (size + line.length > maxChars && out.length) break;
    size += line.length + 1;
    out.push(line);
  }
  if (!out.length) return `[The file has ${lines.length} lines; nothing at line ${start}.]`;
  const more = i < lines.length ? `\n[Lines ${start}-${i} of ${lines.length}. Continue with offset ${i + 1}.]` : '';
  return out.join('\n') + more;
}

export const fsList = tool({
  name: 'fs_list',
  pack: 'core',
  group: 'read',
  description: 'List files and folders. Set recursive for the whole tree.',
  parameters: Type.Object({ path: Type.Optional(Type.String()), recursive: Type.Optional(Type.Boolean()) }),
  async prepare({ path = '.', recursive = false }, ctx) {
    const at = await ctx.workspace.locate(path);
    return {
      title: at.path === '.' ? 'Look through the folder' : `Look in ${at.path}`,
      async run() {
        if (!(await stat(at.abs).catch(() => undefined))?.isDirectory()) throw new ToolError(`There is no folder ${at.path}.`);
        const out: string[] = [];
        for await (const e of walk(at.abs, '', ctx.signal)) {
          if (!recursive && e.path.includes('/')) continue;
          if (out.length >= 400) {
            out.push('[More files not shown. List a subfolder.]');
            break;
          }
          out.push(e.folder ? `${e.path}/` : e.path);
        }
        return { text: out.join('\n') || '[Empty folder]' };
      },
    };
  },
});

/** Models often get the folder wrong. Says where a file with the same name is, if anywhere. */
async function elsewhere(ctx: ToolContext, at: Located): Promise<string> {
  const name = at.path.split('/').at(-1)!.toLowerCase();
  const found: string[] = [];
  let looked = 0;
  for (const [dir, prefix] of [[ctx.workspace.folder, ''], [ctx.workspace.attachments, 'attachments']] as const) {
    for await (const f of walk(dir, prefix, ctx.signal)) {
      if (!f.folder && f.path.toLowerCase().split('/').at(-1) === name) found.push(f.path);
      if (++looked > 5000 || found.length >= 5) break;
    }
  }
  return found.length ? ` Found instead: ${found.join(', ')}` : '';
}

export const fsRead = tool({
  name: 'fs_read',
  pack: 'core',
  group: 'read',
  description: 'Read a text file, or the text of a PDF, DOCX, XLSX or PPTX. Long files come in parts: use offset (line) to continue.',
  parameters: Type.Object({
    path: Type.String(),
    offset: Type.Optional(Type.Integer({ minimum: 1 })),
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
  }),
  async prepare({ path, offset, limit }, ctx) {
    const at = await ctx.workspace.locate(path);
    return {
      title: `Read ${at.path}`,
      ...(at.sensitive ? { approval: { reason: 'This file may hold passwords or keys, and its text would be sent to the model.', key: `read:${at.abs}`, risk: 'high' } } : {}),
      async run() {
        const info = await stat(at.abs).catch(() => undefined);
        if (!info) throw new ToolError(`There is no file ${at.path}.${await elsewhere(ctx, at)}`);
        if (info.isDirectory()) throw new ToolError(`${at.path} is a folder. Use fs_list.`);
        if (info.size > MAX_FILE) throw new ToolError(`${at.path} is too large to read (${Math.round(info.size / 1e6)} MB).`);
        const bytes = (await readIfExists(at.abs))!;
        ctx.seen.set(at.abs, hash(bytes));
        if (isDocument(at.abs)) {
          const text = await readDocument(at.abs, ctx.signal);
          return { text: page(text, offset, limit), files: [fileRef(at, info.size)] };
        }
        if (!isText(bytes)) throw new ToolError(`${at.path} is not a text file.`);
        return { text: page(bytes.toString('utf8').replace(/\r\n/g, '\n'), offset, limit) };
      },
    };
  },
});

export const fsSearch = tool({
  name: 'fs_search',
  pack: 'core',
  group: 'read',
  description: 'Find files by name, or lines containing a text (not a regex, case ignored).',
  parameters: Type.Object({
    text: Type.Optional(Type.String({ description: 'Text to find inside files' })),
    name: Type.Optional(Type.String({ description: 'Part of the file name, e.g. ".tsx"' })),
    path: Type.Optional(Type.String()),
  }),
  async prepare({ text, name, path = '.' }, ctx) {
    if (!text && !name) throw new ToolError('Give text, name, or both.');
    const at = await ctx.workspace.locate(path);
    return {
      title: text ? `Search for "${text.slice(0, 60)}"` : `Find files named "${name!.slice(0, 60)}"`,
      async run() {
        const needle = text?.toLowerCase();
        const out: string[] = [];
        let size = 0;
        for await (const f of walk(at.abs, at.path === '.' ? '' : at.path, ctx.signal)) {
          if (f.folder || (name && !f.path.toLowerCase().includes(name.toLowerCase()))) continue;
          if (!needle) {
            out.push(f.path);
          } else {
            // Secret files are only read through fs_read, which asks first.
            if ((await ctx.workspace.locate(f.abs).catch(() => undefined))?.sensitive !== false && !f.path.startsWith('attachments/')) continue;
            if (((await stat(f.abs).catch(() => undefined))?.size ?? Infinity) > 1_000_000) continue;
            const bytes = await readIfExists(f.abs).catch(() => undefined);
            if (!bytes || !isText(bytes)) continue;
            bytes
              .toString('utf8')
              .split('\n')
              .forEach((line, i) => {
                if (line.toLowerCase().includes(needle)) out.push(`${f.path}:${i + 1}: ${line.trim().slice(0, 240)}`);
              });
          }
          size = out.reduce((n, l) => n + l.length, 0);
          if (out.length >= 200 || size > MAX_CHARS) return { text: `${out.slice(0, 200).join('\n').slice(0, MAX_CHARS)}\n[More matches not shown. Narrow the search.]` };
        }
        return { text: out.join('\n') || 'No matches.' };
      },
    };
  },
});

/** A change to a file, shown as a diff before it happens. Used by every tool that writes. */
export async function prepareWrite(ctx: ToolContext, at: Located, after: Uint8Array, opts: { verb?: string; preview?: string } = {}): Promise<PreparedCall> {
  const before = await readIfExists(at.abs);
  const { diff, added, removed } = diffOf(at.path, before, after);
  return {
    title: `${opts.verb ?? (before ? 'Edit' : 'Create')} ${at.path}`,
    approval: {
      reason: before ? `Changes ${at.path} in ${ctx.workspace.folder}.` : `Adds a new file to ${ctx.workspace.folder}.`,
      preview: opts.preview ?? diff,
      // Files that run or configure things by themselves are asked about every time.
      ...(at.sensitive || /(^|\/)\.(git|github|vscode|husky)\//i.test(`${at.path}/`)
        ? { key: `edit:${at.abs}:${hash(after)}`, risk: 'high' as const }
        : { key: 'edit', risk: 'low' as const }),
    },
    async run() {
      await ctx.changes.write(at, after, before && hash(before));
      ctx.seen.set(at.abs, hash(after));
      return {
        text: `Saved ${at.path}${diff ? ` (+${added} -${removed} lines)` : ''}.`,
        output: diff || `Saved ${at.path}.`,
        files: ['.docx', '.pdf', '.xlsx', '.pptx', '.png'].includes(extname(at.abs).toLowerCase()) ? [fileRef(at, after.length)] : [],
      };
    },
  };
}

/** Read before edit: the model must have seen the file as it is now. */
async function currentText(ctx: ToolContext, at: Located): Promise<string | undefined> {
  const bytes = await readIfExists(at.abs);
  if (!bytes) return undefined;
  const seen = ctx.seen.get(at.abs);
  if (!seen) throw new ToolError(`Read ${at.path} with fs_read before changing it.`);
  if (seen !== hash(bytes)) throw new ToolError(`${at.path} changed since you read it. Read it again first.`);
  if (!isText(bytes)) throw new ToolError(`${at.path} is not a text file.`);
  return bytes.toString('utf8');
}

export const fsEdit = tool({
  name: 'fs_edit',
  pack: 'core',
  group: 'edit',
  description: 'Replace text in a file you have read. `old` must match exactly and appear once, unless all is true.',
  parameters: Type.Object({
    path: Type.String(),
    old: Type.String({ minLength: 1 }),
    new: Type.String(),
    all: Type.Optional(Type.Boolean()),
  }),
  async prepare({ path, old, new: next, all = false }, ctx) {
    const at = await ctx.workspace.locate(path, 'write');
    const text = await currentText(ctx, at);
    if (text === undefined) throw new ToolError(`There is no file ${at.path}. Use fs_write to create it.`);
    const eol = (s: string) => (text.includes('\r\n') ? s.replace(/\r?\n/g, '\r\n') : s);
    const parts = text.split(eol(old));
    if (parts.length === 1) throw new ToolError(`That text is not in ${at.path}. Copy it exactly as fs_read shows it.`);
    if (parts.length > 2 && !all) throw new ToolError(`That text appears ${parts.length - 1} times in ${at.path}. Include more around it, or set all.`);
    return prepareWrite(ctx, at, Buffer.from(parts.join(eol(next))));
  },
});

export const fsWrite = tool({
  name: 'fs_write',
  pack: 'core',
  group: 'edit',
  description: 'Create a text file, or replace all of one you have read.',
  parameters: Type.Object({ path: Type.String(), content: Type.String() }),
  async prepare({ path, content }, ctx) {
    const at = await ctx.workspace.locate(path, 'write');
    if (isDocument(at.abs)) throw new ToolError('fs_write makes text files only. Load the documents pack for this type.');
    const text = await currentText(ctx, at);
    return prepareWrite(ctx, at, Buffer.from(text?.includes('\r\n') ? content.replace(/\r?\n/g, '\r\n') : content));
  },
});
