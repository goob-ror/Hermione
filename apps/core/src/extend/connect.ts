import { Client, SSEClientTransport, StreamableHTTPClientTransport, type Transport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { killTree } from '../tools/shell.ts';
import type { Launch } from './source.ts';

/** The first start may have to download the server. */
const CONNECT_MS = 120_000;
const QUIET = { debug() {}, info() {}, warn() {}, error() {}, log() {} };

export interface Live {
  client: Client;
  stop: () => Promise<void>;
  busy: number;
  used: number;
}

/** Starts or reaches a server. */
export async function connect(launch: Launch): Promise<Live> {
  if ('url' in launch) {
    const url = new URL(launch.url);
    const requestInit = { headers: launch.headers };
    try {
      return await open(new StreamableHTTPClientTransport(url, { requestInit }), true);
    } catch (err) {
      // Older servers only speak the older way.
      if (![400, 404, 405].includes(statusOf(err) ?? 0)) throw err;
      return open(new SSEClientTransport(url, { requestInit }), false).catch(() => Promise.reject(err));
    }
  }
  // Only the basic variables, such as PATH, are passed on besides the ones the user gave.
  const transport = new StdioClientTransport({ command: launch.command, args: launch.args, env: launch.env, stderr: 'pipe', ...(launch.cwd ? { cwd: launch.cwd } : {}) });
  let said = '';
  transport.stderr?.on('data', (d: Buffer) => (said = (said + d.toString('utf8')).slice(-2000)));
  try {
    // npx and the like start the real server as a child of their own.
    return await open(transport, false, () => void (transport.pid && killTree(transport.pid)));
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { said });
  }
}

async function open(transport: Transport, negotiate: boolean, kill?: () => void): Promise<Live> {
  const client = new Client({ name: 'hermione', version: '0.1.0' }, { logger: QUIET, ...(negotiate ? { versionNegotiation: { mode: 'auto' } } : {}) });
  const stop = async () => {
    kill?.();
    await client.close().catch(() => undefined);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('It did not answer in two minutes.')), CONNECT_MS);
  });
  try {
    await Promise.race([client.connect(transport, { timeout: CONNECT_MS }), late]);
  } catch (err) {
    await stop();
    throw err;
  } finally {
    clearTimeout(timer);
  }
  return { client, stop, busy: 0, used: Date.now() };
}

function statusOf(err: unknown): number | undefined {
  const e = err as { status?: unknown; code?: unknown; data?: { status?: unknown } } | undefined;
  return [e?.status, e?.data?.status, e?.code].find((v): v is number => typeof v === 'number' && v >= 100 && v < 600);
}

/** Whether a command exists. On Windows the shell says so only in the user's language. */
function installed(command: string): boolean {
  const ends = process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')] : [''];
  const folders = /[\\/]/.test(command) ? [''] : (process.env.PATH ?? '').split(delimiter);
  return folders.some((f) => ends.some((end) => existsSync(join(f, command + end))));
}

/** Why a server could not be reached, for the user. */
export function why(err: unknown, launch: Launch): string {
  const e = err as (Error & { code?: unknown; said?: string }) | undefined;
  const message = String(e?.message ?? '');
  if ('url' in launch) {
    const status = statusOf(err);
    if (e?.name === 'UnauthorizedError' || status === 401 || status === 403 || /unauthorized/i.test(message)) {
      return launch.headers.Authorization
        ? 'The service refused the key.'
        : 'The service wants you to sign in, and Hermione cannot do that for connectors yet. If it gives out keys, enter one.';
    }
    return `Nothing usable answered at that address${status ? ` (HTTP ${status})` : ''}. Check it, and that the server is running.`;
  }
  if (e?.code === 'ENOENT' || !installed(launch.command)) return `“${launch.command}” was not found. Install it first, or check the spelling.`;
  const said = e?.said?.trim().split('\n').slice(-4).join('\n').slice(-500);
  return `It did not start properly. ${said ? `It said: ${said}` : message}`.trim();
}
