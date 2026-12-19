import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { isDocument, readDocument } from '../documents/read.ts';
import type { Changed } from '../tools/changes.ts';
import { runProcess } from '../tools/shell.ts';

/** Starts every message the engine itself puts to the model. Not the user's words. */
export const CHECK = '[Automatic check, not written by the user]';

const CODE = /\.(?:[mc]?[jt]sx?|py|rs|go|java|kt|cs|c|cc|cpp|h|hpp|rb|php|vue|svelte)$/i;
const MAX_TEXT = 1_000_000;

interface Finding {
  problem?: string;
}

const broken = (err: unknown): Finding => ({ problem: (err instanceof Error ? err.message : String(err)).trim().slice(0, 600) });

/** Opens one file again and says what is wrong with it. `undefined`: nothing here can tell. */
async function checkFile(abs: string, signal: AbortSignal): Promise<Finding | undefined> {
  const ext = extname(abs).toLowerCase();
  if (isDocument(abs)) {
    try {
      await readDocument(abs, signal);
      return {};
    } catch (err) {
      signal.throwIfAborted();
      return broken(err);
    }
  }
  if (!['.json', '.yaml', '.yml', '.js', '.mjs', '.cjs'].includes(ext)) return undefined;
  const text = (await readFile(abs, 'utf8')).replace(/^\uFEFF/, '');
  if (text.length > MAX_TEXT) return undefined;
  if (ext === '.json') {
    // These are read by programs that allow comments.
    if (/^(?:ts|js)config/i.test(basename(abs)) || /^\s*(?:\/\/|\/\*)/m.test(text)) return undefined;
    try {
      JSON.parse(text);
      return {};
    } catch (err) {
      return broken(err);
    }
  }
  if (ext === '.yaml' || ext === '.yml') {
    const [first] = parseAllDocuments(text).flatMap((d) => d.errors);
    return first ? broken(first) : {};
  }
  // React code in plain .js files is fine, but not to Node.
  if (ext === '.js' && /\breact\b/i.test(text)) return undefined;
  // Only reads the code; nothing in it runs.
  const r = await runProcess(process.execPath, ['--check', abs], { timeoutMs: 10_000, signal });
  if (r.timedOut) return undefined;
  return r.code === 0 ? {} : { problem: r.output.trim().slice(0, 600) };
}

/** Looks at changed files without asking the model. Only says what it could really check. */
export async function checkFiles(files: Changed[], signal: AbortSignal): Promise<{ checked: string[]; problems: Array<{ path: string; text: string }> }> {
  const checked: string[] = [];
  const problems: Array<{ path: string; text: string }> = [];
  for (const f of files.slice(0, 20)) {
    let found: Finding | undefined;
    try {
      found = await checkFile(f.abs, signal);
    } catch {
      signal.throwIfAborted(); // otherwise the file is gone, or this check cannot run here
    }
    if (!found) continue;
    checked.push(f.path);
    if (found.problem) problems.push({ path: f.path, text: `${f.path}: ${found.problem}` });
  }
  return { checked, problems };
}

/** How the project in a folder can be tested, if code changed and there is a way. */
export async function testHint(folder: string, files: Changed[]): Promise<string | undefined> {
  if (!files.some((f) => CODE.test(f.path))) return undefined;
  const names = await readdir(folder).catch((): string[] => []);
  if (names.includes('package.json')) {
    const scripts = await npmScripts(join(folder, 'package.json'));
    const useful = Object.entries(scripts).filter(([name, what]) => /^(?:test|typecheck|check|lint)$/.test(name) && !String(what).includes('no test specified'));
    if (useful.length) return useful.map(([name]) => `npm run ${name}`).join(', ');
  }
  if (names.includes('Cargo.toml')) return 'cargo test';
  if (names.includes('go.mod')) return 'go test ./...';
  if (names.some((n) => /^(?:pytest\.ini|test_.*\.py|.*_test\.py)$/.test(n))) return 'python -m pytest';
  if (names.some((n) => /\.(?:test|spec)\.[mc]?[jt]s$/.test(n))) return 'node --test';
  return undefined;
}

async function npmScripts(file: string): Promise<Record<string, string>> {
  try {
    return (JSON.parse(await readFile(file, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    return {};
  }
}
