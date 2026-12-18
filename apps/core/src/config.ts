import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface CoreConfig {
  host: string;
  port: number;
  dataDir: string;
  /** Browser origins allowed to call the core, besides requests with no Origin at all. */
  webOrigins: string[];
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Hermione');
  }
  return join(env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'hermione');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CoreConfig {
  const host = env.HERMIONE_HOST?.trim() || '127.0.0.1';
  if (!LOOPBACK.has(host) && env.HERMIONE_ALLOW_LAN !== '1') {
    throw new Error(
      `Refusing to listen on ${host}: Hermione binds to 127.0.0.1 only. ` +
        'Set HERMIONE_ALLOW_LAN=1 if you really want it reachable from your network.',
    );
  }

  const port = Number(env.HERMIONE_PORT ?? 7420);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`HERMIONE_PORT must be a port number, got "${env.HERMIONE_PORT}".`);
  }

  const extra = (env.HERMIONE_WEB_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  return {
    host,
    port,
    dataDir: resolve(env.HERMIONE_DATA_DIR?.trim() || defaultDataDir(env)),
    webOrigins: [
      'http://127.0.0.1:5173',
      'http://localhost:5173',
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      ...extra,
    ],
  };
}
