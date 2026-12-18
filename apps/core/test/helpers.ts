import type { FastifyInstance } from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { EventBus } from '../src/events.ts';
import type { Keyring } from '../src/secrets.ts';
import { buildServer } from '../src/server.ts';

export const TOKEN = 'test-token-'.padEnd(43, 'x');

export const config: CoreConfig = {
  host: '127.0.0.1',
  port: 7420,
  dataDir: mkdtempSync(join(tmpdir(), 'hermione-core-')),
  webOrigins: ['http://127.0.0.1:5173'],
};

/** A credential store in memory, so tests never touch the real one. */
export function fakeKeyring(entries = new Map<string, string>()): Keyring & { entries: Map<string, string> } {
  return { label: 'the test keyring', entries, get: async (id) => entries.get(id), set: async (id, v) => void entries.set(id, v) };
}

export type FakeRoute = { status?: number; body?: unknown; check?: (headers: Headers) => boolean };

/** A fetch that answers only the URLs it is given; everything else is a 404. A route whose
 * `check` fails answers 401, like a server refusing a key. */
export function fakeFetch(routes: Record<string, FakeRoute>): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const route = routes[url];
    if (!route) return new Response('not found', { status: 404 });
    if (route.check && !route.check(new Headers(init?.headers))) return new Response('{"error":"bad key"}', { status: 401 });
    return new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch & { calls: string[] };
  fn.calls = calls;
  return fn;
}

export async function makeApp(routes: Record<string, FakeRoute> = {}): Promise<{ app: FastifyInstance; events: EventBus; fetch: ReturnType<typeof fakeFetch> }> {
  const events = new EventBus();
  const fetch = fakeFetch(routes);
  const app = await buildServer({ config, token: TOKEN, db: openDb(':memory:'), keyring: fakeKeyring(), skillFolders: [], events, detect: { fetch }, logger: false });
  await app.ready();
  return { app, events, fetch };
}

export const auth = { authorization: `Bearer ${TOKEN}`, host: '127.0.0.1:7420' };
