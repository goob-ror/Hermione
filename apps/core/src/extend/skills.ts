import type { Skill, SkillAdd } from '@hermione/protocol';
import { Type } from '@sinclair/typebox';
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { parse, stringify } from 'yaml';
import type { Db } from '../db.ts';
import { page } from '../tools/files.ts';
import { tool, type Tool } from '../tools/types.ts';
import { isInside, ToolError } from '../tools/workspace.ts';

const FILE = 'SKILL.md';
const MAX_BYTES = 1024 * 1024;
/** What the descriptions of all skills may take, in characters. They are sent with every request. */
const ROOM = 6000;
const PART = 30_000;

/** Skills in the usual format: a folder with a SKILL.md that says when to use it. Hermione's own
 * are on unless switched off; those of other programs on this computer are the other way round. */
export class Skills {
  private readonly db: Db;
  private readonly own: string;
  private readonly others: string[];

  constructor(db: Db, dataDir: string, others = [join(homedir(), '.claude', 'skills'), join(homedir(), '.agents', 'skills')]) {
    this.db = db;
    this.own = join(dataDir, 'skills');
    this.others = others;
  }

  async list(): Promise<Skill[]> {
    const choices = this.choices();
    const found = (await Promise.all(this.others.map(folders))).flat();
    const all = await Promise.all([...(await folders(this.own)).map((f) => read(f, 'own')), ...found.map((f) => read(f, 'found'))]);
    return all.flatMap((s) => (s ? [{ ...s, enabled: choices[s.id] ?? s.from === 'own' }] : []));
  }

  /** Those that are on, one per name: Hermione's own win. */
  async enabled(): Promise<Skill[]> {
    const on = (await this.list()).filter((s) => s.enabled);
    return on.filter((s, i) => on.findIndex((o) => o.name === s.name) === i);
  }

  async add(input: SkillAdd): Promise<void> {
    const name = input.name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
    if (!name || /^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(name)) throw new ToolError('Pick another name, with letters or numbers.');
    const folder = join(this.own, name);
    await mkdir(this.own, { recursive: true });
    try {
      await mkdir(folder);
    } catch {
      throw new ToolError(`There is already a skill called ${name}.`);
    }
    await writeFile(join(folder, FILE), `---\n${stringify({ name, description: input.description.trim() })}---\n\n${input.instructions.trim()}\n`);
  }

  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    if (!(await this.list()).some((s) => s.id === id)) return false;
    this.save({ ...this.choices(), [id]: enabled });
    return true;
  }

  /** Only Hermione's own can be removed. */
  async delete(id: string): Promise<boolean> {
    const found = (await this.list()).find((s) => s.id === id && s.from === 'own');
    if (!found) return false;
    await rm(found.folder, { recursive: true });
    const { [id]: _, ...rest } = this.choices();
    this.save(rest);
    return true;
  }

  private choices(): Record<string, boolean> {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'skills'").get() as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as Record<string, boolean>) : {};
  }

  private save(choices: Record<string, boolean>): void {
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('skills', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(choices));
  }
}

async function folders(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() || e.isSymbolicLink())
    .map((e) => join(root, e.name))
    .sort();
}

async function load(folder: string): Promise<{ head: Record<string, unknown>; body: string } | undefined> {
  const path = join(folder, FILE);
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_BYTES) return undefined;
  const text = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---[^\S\n]*(?:\n|$)([\s\S]*)$/.exec(text);
  if (!m) return undefined;
  let head: unknown;
  try {
    head = parse(m[1]!);
  } catch {
    // Descriptions with a colon in them are common and not valid YAML. Take the lines as they are.
    head = Object.fromEntries([...m[1]!.matchAll(/^([\w-]+):[^\S\n]*(.+)$/gm)].map(([, k, v]) => [k, v]));
  }
  return { head: typeof head === 'object' && head !== null ? (head as Record<string, unknown>) : {}, body: m[2]!.trim() };
}

async function read(folder: string, from: Skill['from']): Promise<Omit<Skill, 'enabled'> | undefined> {
  const found = await load(folder).catch(() => undefined);
  if (!found || typeof found.head.description !== 'string') return undefined;
  const name = String(found.head.name ?? basename(folder)).trim();
  return { id: Buffer.from(folder).toString('base64url'), name, description: found.head.description.replace(/\s+/g, ' ').trim(), from, folder };
}

/** The tool through which the model gets a skill. Its description lists the skills that are on. */
export function skillTool(skills: Skill[]): Tool {
  const each = Math.max(60, Math.min(300, Math.floor(ROOM / skills.length)));
  const lines = skills.map((s) => `- ${s.name}: ${s.description.length > each ? `${s.description.slice(0, each - 1)}…` : s.description}`);
  return tool({
    name: 'use_skill',
    pack: 'core',
    group: 'read',
    description: `Read the user's instructions for a kind of task, before you start on one that fits, or when the user writes /name. Skills:\n${lines.join('\n')}`,
    parameters: Type.Object({
      name: Type.String(),
      file: Type.Optional(Type.String({ description: 'Another file of the skill, if its instructions mention one' })),
      offset: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    async prepare({ name, file, offset }) {
      const skill = skills.find((s) => s.name === name.replace(/^\//, ''));
      if (!skill) throw new ToolError(`There is no skill called ${name}. There are: ${skills.map((s) => s.name).join(', ')}.`);
      return {
        title: file ? `Read ${file} of the skill ${skill.name}` : `Use the skill ${skill.name}`,
        async run() {
          if (file) return { text: page(await readInside(skill.folder, file), offset, 5000, PART) };
          const found = await load(skill.folder);
          if (!found) throw new ToolError('This skill cannot be read any more.');
          const files = await otherFiles(skill.folder);
          return { text: `${page(found.body || '[Empty]', offset, 5000, PART)}${files.length ? `\n\n[Files of this skill, in ${skill.folder}: ${files.join(', ')}]` : ''}` };
        },
      };
    },
  });
}

async function readInside(folder: string, file: string): Promise<string> {
  const root = await realpath(folder);
  const path = await realpath(resolve(root, file)).catch(() => undefined);
  if (!path || !isInside(root, path)) throw new ToolError(`The skill has no file ${file}.`);
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_BYTES) throw new ToolError('That cannot be read as text.');
  const text = await readFile(path, 'utf8');
  if (text.includes('\0')) throw new ToolError('That is not a text file.');
  return text.replace(/\r\n/g, '\n');
}

async function otherFiles(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => relative(folder, join(e.parentPath, e.name)).split(sep).join('/'));
  const some = files.filter((f) => f !== FILE && !/(?:^|\/)(?:node_modules|\.git)\//.test(f)).sort();
  return some.length > 50 ? [...some.slice(0, 50), `and ${some.length - 50} more`] : some;
}
