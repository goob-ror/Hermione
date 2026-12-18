import type { FileRef } from '@hermione/protocol';
import { mkdirSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** A problem the model can act on. The message goes back to it as the tool's result. */
export class ToolError extends Error {}

export interface Located {
  abs: string;
  /** How tools and clients name it. */
  path: string;
  /** Likely to hold secrets: reading it needs a yes. */
  sensitive: boolean;
}

const ATTACHMENTS = 'attachments';
const SENSITIVE = [/^\.env(\.(?!example$|sample$|template$).+)?$/i, /^id_(rsa|dsa|ecdsa|ed25519)$/i, /\.(pem|key|pfx|p12|kdbx|keystore|jks)$/i, /^\.(npmrc|pypirc|netrc|git-credentials)$/i, /^credentials(\.json)?$/i, /secrets?\.(json|ya?ml|toml)$/i, /(recovery|backup)[-_ ]codes/i];

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/** The real location of a path that may not exist yet: links in the part that does exist are
 * followed, so a link cannot lead out of the folder. */
async function realLocation(path: string): Promise<string> {
  const missing: string[] = [];
  let at = path;
  for (;;) {
    try {
      return join(await realpath(at), ...missing);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new ToolError(`Cannot open ${basename(path)}.`);
      const parent = dirname(at);
      if (parent === at) return path;
      missing.unshift(basename(at));
      at = parent;
    }
  }
}

/** The files one chat may touch: its folder, plus what the user attached (read only). Hermione's
 * own data, which holds the token and the API keys, is never reachable. */
export class Workspace {
  readonly folder: string;
  readonly attachments: string;
  private readonly dataDir: string;

  constructor(folder: string, sessionId: string, dataDir: string) {
    this.folder = folder;
    this.dataDir = dataDir;
    this.attachments = join(dataDir, ATTACHMENTS, sessionId);
  }

  async locate(input: string, use: 'read' | 'write' = 'read'): Promise<Located> {
    const raw = input.trim() || '.';
    if (raw.includes('\0')) throw new ToolError('That is not a valid path.');
    const slashed = raw.replace(/\\/g, '/');
    const attached = slashed === ATTACHMENTS || slashed.startsWith(`${ATTACHMENTS}/`);
    if (attached && use === 'write') throw new ToolError('Attachments are read only. Save to another path.');

    const base = attached ? this.attachments : this.folder;
    const wanted = attached ? resolve(base, slashed.slice(ATTACHMENTS.length + 1)) : resolve(base, raw);
    if (process.platform === 'win32' && /[:*?"<>|]/.test(relative(base, wanted).replace(/^[a-z]:/i, ''))) {
      throw new ToolError('That path has characters Windows does not allow.');
    }
    const root = await realLocation(base);
    const abs = await realLocation(wanted);
    if (!isInside(root, abs)) {
      throw new ToolError(`${input} is outside this chat's folder (${this.folder}). Only the user can change the folder.`);
    }
    const data = await realLocation(this.dataDir);
    if (isInside(data, abs) && !isInside(data, root)) throw new ToolError("Hermione's own data folder is off limits.");

    const rel = relative(root, abs).split(sep).join('/');
    return {
      abs,
      path: attached ? (rel ? `${ATTACHMENTS}/${rel}` : ATTACHMENTS) : rel || '.',
      sensitive: !attached && SENSITIVE.some((re) => re.test(basename(abs))),
    };
  }
}

/** Where chats work until the user picks a folder. */
export function defaultFolder(dataDir: string): string {
  const folder = join(dataDir, 'workspace');
  mkdirSync(folder, { recursive: true });
  return folder;
}

/** Checks a folder the user typed. Returns its real path. */
export async function checkFolder(input: string, dataDir: string): Promise<string> {
  const path = input.trim().replace(/^"(.*)"$/, '$1');
  if (!isAbsolute(path)) throw new Error('Give the full path of the folder.');
  const real = await realpath(path).catch(() => undefined);
  if (!real || !(await stat(real)).isDirectory()) throw new Error('That folder does not exist.');
  if (dirname(real) === real) throw new Error('Pick a folder, not a whole drive.');
  const data = await realpath(dataDir).catch(() => dataDir);
  if (isInside(data, real) && !isInside(join(data, 'workspace'), real)) throw new Error("That is Hermione's own data folder. Pick another one.");
  return real;
}

const KINDS: Record<string, FileRef['kind']> = {
  '.pdf': 'pdf',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.docx': 'document',
  '.xlsx': 'document',
  '.pptx': 'document',
  '.md': 'document',
  '.txt': 'text',
  '.csv': 'text',
  '.json': 'text',
  '.html': 'text',
};

export function fileRef(at: Pick<Located, 'path'>, size: number): FileRef {
  return { path: at.path, name: basename(at.path), kind: KINDS[extname(at.path).toLowerCase()] ?? 'other', size };
}
