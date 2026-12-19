import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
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

/** How long a project's own check may take, in seconds. */
export const CHECK_SECONDS = 240;

/** The project's own checks, as commands for its folder. None when no code changed or there is no
 * known way. The type check comes first: it is quick, and explains most failing tests. */
export async function projectChecks(folder: string, files: Changed[]): Promise<string[]> {
  const code = files.filter((f) => CODE.test(f.path));
  if (!code.length) return [];
  const here = await checksIn(folder);
  if (here.length) return here;
  // The folder may hold several projects: then the nearest one above each file.
  const found = new Set<string>();
  for (const f of code) {
    for (let dir = dirname(f.path); dir !== '.' && !dir.startsWith('..') && !isAbsolute(dir); dir = dirname(dir)) {
      const checks = await checksIn(join(folder, dir));
      // Anything a shell could read as more than a name is left alone.
      if (checks.length && /^[\p{L}\p{N} ._/\\-]+$/u.test(dir)) for (const c of checks) found.add(`cd "${dir}"; ${c}`);
      if (checks.length) break;
    }
  }
  return [...found].slice(0, 4);
}

async function checksIn(folder: string): Promise<string[]> {
  const names = await readdir(folder).catch((): string[] => []);
  if (names.includes('package.json')) {
    const scripts = await npmScripts(join(folder, 'package.json'));
    const types = ['typecheck', 'type-check', 'check-types'].find((n) => scripts[n]);
    const tests = scripts.test && !String(scripts.test).includes('no test specified') ? 'test' : undefined;
    const run = [types, tests].filter((n) => n !== undefined).map((n) => `npm run ${n}`);
    if (run.length) return run;
  }
  if (names.includes('Cargo.toml')) return ['cargo test'];
  if (names.includes('go.mod')) return ['go test ./...'];
  if (names.some((n) => /^(?:pytest\.ini|test_.*\.py|.*_test\.py)$/.test(n))) return ['python -m pytest'];
  if (names.some((n) => /\.(?:test|spec)\.[mc]?js$/.test(n))) return ['node --test'];
  return [];
}

async function npmScripts(file: string): Promise<Record<string, string>> {
  try {
    return (JSON.parse(await readFile(file, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    return {};
  }
}

/** The same check, however it was typed. A command that does more than that does not count: after
 * `npm test | head` the exit code is not that of the tests. */
export function sameCheck(command: string, check: string): boolean {
  const plain = (c: string) => c.trim().replace(/^npm (?:run )?(?=test$)/, 'npm run ').replace(/\s+/g, ' ');
  return plain(command) === plain(check);
}

/** What a finished command says about itself in its last line. */
export function outcome(text: string): 'passed' | 'failed' | 'unknown' {
  const code = /(?:^|\n)Exit code (\d+)\.$/.exec(text.trimEnd())?.[1];
  return code === undefined ? 'unknown' : code === '0' ? 'passed' : 'failed';
}

/** Some models write a tool call into their answer when they cannot or forget to make it. It looks
 * as if she went on working, and nothing happens. */
export function writtenCall(text: string): boolean {
  return /\[Tool call: \w+\([\s\S]*\)\]$|<\/(?:tool_call|function_calls|invoke)>$/.test(text.trimEnd());
}
