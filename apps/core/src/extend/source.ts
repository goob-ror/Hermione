import { ToolError } from '../tools/workspace.ts';

/** How to reach one MCP server. Holds keys: only ever stored sealed. */
export type Launch = { command: string; args: string[]; env: Record<string, string>; cwd?: string } | { url: string; headers: Record<string, string> };

export interface Found {
  name: string;
  launch: Launch;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const texts = (v: unknown): Record<string, string> =>
  isObject(v) ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (['string', 'number', 'boolean'].includes(typeof x) ? [[k, String(x)]] : []))) : {};

/** Understands what people have at hand: a web address, a command, or the JSON block that
 * servers print in their instructions. */
export function parseSource(source: string, keys = ''): Found[] {
  const text = source.trim();
  // A quoted program path also starts with a quote, but has no braces.
  if (/^[{"]/.test(text) && text.includes('{')) return fromJson(text, keys);
  if (/^https?:\/\//i.test(text)) return [{ name: nameOfUrl(address(text)), launch: withKeys({ url: address(text).href, headers: {} }, keys) }];
  if (/^\w+:\/\//.test(text)) throw new ToolError('Only http and https addresses work.');
  const [command, ...args] = words(text);
  if (!command) throw new ToolError('Enter an address or a command.');
  return [{ name: nameOfCommand(command, args), launch: withKeys({ command, args, env: {} }, keys) }];
}

function fromJson(text: string, keys: string): Found[] {
  let data: unknown;
  // Instructions often show only the inner part, without the outer braces.
  for (const attempt of [text, `{${text.replace(/,\s*$/, '')}}`]) {
    try {
      data = JSON.parse(attempt);
      break;
    } catch {
      // Try the next one.
    }
  }
  if (!isObject(data)) throw new ToolError('That JSON is not complete. Copy the whole block.');
  const inner = data.mcpServers ?? data.servers ?? (isObject(data.mcp) ? data.mcp.servers : undefined) ?? data;
  const entries: Array<[string, unknown]> = isObject(inner) && (isText(inner.command) || isText(inner.url)) ? [['', inner]] : Object.entries(isObject(inner) ? inner : {});
  const found = entries.map(([name, v]): Found => {
    const url = isObject(v) ? (v.url ?? v.serverUrl ?? v.httpUrl) : undefined;
    if (isObject(v) && isText(url)) return { name: name || nameOfUrl(address(url)), launch: withKeys({ url: address(url).href, headers: texts(v.headers) }, keys) };
    if (isObject(v) && isText(v.command)) {
      const args = Array.isArray(v.args) ? v.args.map(String) : [];
      return { name: name || nameOfCommand(v.command, args), launch: withKeys({ command: v.command, args, env: texts(v.env), ...(isText(v.cwd) ? { cwd: v.cwd } : {}) }, keys) };
    }
    throw new ToolError(`“${name || 'That JSON'}” has no command and no address.`);
  });
  if (!found.length) throw new ToolError('There is no server in that JSON.');
  return found;
}

function address(text: string): URL {
  const url = URL.canParse(text.trim()) ? new URL(text.trim()) : undefined;
  if (!url || !/^https?:$/.test(url.protocol)) throw new ToolError('That is not a valid web address.');
  return url;
}

function withKeys(launch: Launch, keys: string): Launch {
  const text = keys.trim();
  if (!text) return launch;
  if ('url' in launch) return { ...launch, headers: { ...launch.headers, Authorization: /^\w+ \S/.test(text) ? text : `Bearer ${text}` } };
  const env = { ...launch.env };
  for (const line of text.split(/\r?\n/).filter((l) => l.trim())) {
    const m = /^\s*(?:export\s+|set\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) throw new ToolError('Write each key as NAME=value, one per line. The server’s instructions say which name it wants.');
    env[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, '$2');
  }
  return { ...launch, env };
}

/** Splits a command at spaces. Backslashes stay, because Windows paths are full of them. */
export function words(text: string): string[] {
  return [...text.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)].map(([w]) => w.replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b));
}

function nameOfUrl(url: URL): string {
  if (/^(localhost|[\d.]+|\[.*\])$/.test(url.hostname)) return `local-${url.port || '80'}`;
  const parts = url.hostname.split('.').filter((p) => !['mcp', 'www', 'api'].includes(p));
  return parts.at(-2) ?? parts[0] ?? url.hostname;
}

const RUNNER = /^(?:npx|bunx|uvx|uv|pnpm|yarn|npm|node|bun|deno|python3?|py|docker|cmd|powershell|pwsh)(?:\.exe|\.cmd)?$/i;

function nameOfCommand(command: string, args: string[]): string {
  const base = (s: string) => s.split(/[\\/]/).at(-1)!;
  const what = [command, ...args].find((w) => !RUNNER.test(base(w)) && !/^[-/]\w*$|^--/.test(w) && !['run', 'exec', 'dlx', 'x', 'tool'].includes(w)) ?? command;
  const file = base(what.replace(/(.)@[^/@]*$/, '$1')).replace(/\.(?:exe|cmd|bat|ps1|[cm]?[jt]s|py)$/i, '');
  return file.replace(/^(?:mcp-server|server|mcp)[-_]|[-_](?:mcp-server|mcp|server)$/gi, '') || file;
}

/** A name that works in a tool's name and is not taken yet. */
export function slug(name: string, taken: ReadonlySet<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'connector';
  for (let n = 1; ; n++) {
    const s = n === 1 ? base : `${base}-${n}`;
    if (!taken.has(s)) return s;
  }
}

const SECRET_NAME = /key|token|secret|passw|credential|auth/i;
const looksSecret = (s: string) => /^(?:sk|pk|ghp|gho|github_pat|xox\w|glpat|AIza)[-_A-Za-z0-9]{8,}/.test(s) || (s.length >= 24 && /^[\w+=~-]+$/.test(s) && /\d/.test(s) && /[a-z]/i.test(s));

/** The command or address as it may be shown. */
export function shown(launch: Launch): string {
  if ('url' in launch) {
    const url = new URL(launch.url);
    const path = url.pathname.split('/').map((p) => (looksSecret(p) ? '•••' : p)).join('/');
    return url.origin + (path === '/' ? '' : path) + (url.search ? '?•••' : '');
  }
  const args = launch.args.map((a, i) => {
    const pair = /^(--?[\w-]+=|[A-Za-z_]\w*=)(.*)$/.exec(a);
    if (pair && (SECRET_NAME.test(pair[1]!) || looksSecret(pair[2]!))) return `${pair[1]}•••`;
    const before = launch.args[i - 1] ?? '';
    if (/^--?/.test(before) && !before.includes('=') && SECRET_NAME.test(before)) return '•••';
    return looksSecret(a) ? '•••' : a.replace(/(\w+:\/\/[^:/@\s]*:)[^@\s]+@/, '$1•••@');
  });
  return [launch.command, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
}
