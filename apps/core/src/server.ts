import websocket from '@fastify/websocket';
import { ClientMessage, KeyStorage, PROTOCOL_VERSION, Settings, SettingsUpdate, WS_PROTOCOL, WS_TOKEN_PREFIX, type HermioneEvent } from '@hermione/protocol';
import { Value } from '@sinclair/typebox/value';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { ChatEngine } from './chat/engine.ts';
import { chatRoutes } from './chat/routes.ts';
import { ChatStore } from './chat/store.ts';
import type { CoreConfig } from './config.ts';
import type { Db } from './db.ts';
import type { DetectOptions } from './endpoints/detect.ts';
import { endpointRoutes } from './endpoints/routes.ts';
import { EndpointStore } from './endpoints/store.ts';
import { Connectors } from './extend/connectors.ts';
import { Notes } from './extend/notes.ts';
import { extendRoutes } from './extend/routes.ts';
import { Skills } from './extend/skills.ts';
import { EventBus } from './events.ts';
import { Secrets, type Keyring } from './secrets.ts';
import { SettingsStore } from './settings.ts';
import { tokenMatches } from './token.ts';

export const VERSION = '0.1.0';

export interface ServerDeps {
  config: CoreConfig;
  token: string;
  db: Db;
  /** Holds the key that seals the saved API keys. */
  keyring: Keyring;
  events?: EventBus;
  detect?: DetectOptions;
  /** Replaces the network for model calls in tests. */
  modelFetch?: typeof fetch;
  /** Replaces the network for web searches in tests. */
  webFetch?: typeof fetch;
  /** Where other programs keep skills. Tests use their own. */
  skillFolders?: string[];
  logger?: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const PUBLIC_PATHS = new Set(['/health']);

function hostname(hostHeader: string | undefined): string {
  if (!hostHeader) return '';
  if (hostHeader.startsWith('[')) return hostHeader.slice(0, hostHeader.indexOf(']') + 1);
  return hostHeader.split(':')[0] ?? '';
}

/** The token from `Authorization: Bearer …`, or from the WebSocket subprotocol list. */
function presentedToken(req: FastifyRequest): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  const protocols = req.headers['sec-websocket-protocol'];
  if (typeof protocols === 'string') {
    const entry = protocols.split(',').map((p) => p.trim()).find((p) => p.startsWith(WS_TOKEN_PREFIX));
    if (entry) return entry.slice(WS_TOKEN_PREFIX.length);
  }
  return undefined;
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const { config, token, db } = deps;
  const events = deps.events ?? new EventBus();
  const startedAt = Date.now();
  const lan = !LOOPBACK_HOSTS.has(config.host) && config.host !== '::1';

  const app = Fastify({
    logger:
      deps.logger === false
        ? false
        : {
            level: process.env.HERMIONE_LOG_LEVEL ?? 'info',
            redact: ['req.headers.authorization', 'req.headers["sec-websocket-protocol"]', '*.apiKey', 'apiKey'],
          },
    genReqId: () => randomUUID(),
    bodyLimit: 1024 * 1024,
    // Reject unknown fields instead of silently dropping them.
    ajv: { customOptions: { removeAdditional: false } },
  });

  // ---- Guards: host (DNS rebinding), origin (other web pages), token (everyone else) -----
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-trace-id', req.id);
    const deny = (status: number, error: string, message: string) => {
      const body = JSON.stringify({ error, message, traceId: req.id });
      if (req.headers.upgrade) {
        // A refused WebSocket upgrade: answer on the raw socket and close it, or it stays
        // open forever (and blocks shutdown).
        reply.hijack();
        const reason = status === 401 ? 'Unauthorized' : 'Forbidden';
        req.raw.socket.end(
          `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: application/json\r\n` +
            `Content-Length: ${Buffer.byteLength(body)}\r\nx-trace-id: ${req.id}\r\n\r\n${body}`,
        );
        return reply;
      }
      return reply.code(status).type('application/json').send(body);
    };

    if (!lan && !LOOPBACK_HOSTS.has(hostname(req.headers.host))) {
      return deny(403, 'forbidden_host', 'Requests must be addressed to 127.0.0.1 or localhost.');
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !config.webOrigins.includes(origin.replace(/\/+$/, ''))) {
      return deny(403, 'forbidden_origin', 'This origin may not call Hermione.');
    }
    const path = req.url.split('?')[0] ?? '';
    if (PUBLIC_PATHS.has(path)) return;
    if (!tokenMatches(token, presentedToken(req))) {
      return deny(401, 'unauthorized', 'Missing or wrong token.');
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string; validation?: unknown }, req, reply) => {
    const status = err.validation ? 400 : (err.statusCode ?? 500);
    if (status >= 500) req.log.error({ err }, 'request failed');
    reply.code(status).send({
      error: err.validation ? 'invalid_request' : (err.code ?? 'error').toLowerCase(),
      message: status >= 500 ? 'Something went wrong in Hermione. The log has details under this trace id.' : err.message,
      traceId: req.id,
    });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: 'not_found', message: `No route ${req.method} ${req.url.split('?')[0]}`, traceId: req.id });
  });

  // ---- Routes ---------------------------------------------------------------------------
  app.get('/health', async () => ({
    ok: true,
    version: VERSION,
    protocol: PROTOCOL_VERSION,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
  }));

  const secrets = new Secrets(db, deps.keyring);
  await secrets.open();
  const { problem, where } = secrets.status();
  if (problem) app.log.warn({ problem, where }, 'saved keys are not protected by the credential store');
  const endpoints = new EndpointStore(db, secrets);
  const chats = new ChatStore(db);
  chats.failInterrupted();
  const settings = new SettingsStore(db);
  const connectors = new Connectors(db, secrets);
  const skills = new Skills(db, config.dataDir, deps.skillFolders);
  const notes = new Notes(db);
  const engine = new ChatEngine({
    store: chats,
    endpoints,
    events,
    settings,
    connectors,
    skills,
    notes,
    dataDir: config.dataDir,
    ownPorts: new Set([config.port, ...config.webOrigins.map((o) => Number(new URL(o).port))]),
    ...(deps.modelFetch ? { fetch: deps.modelFetch } : {}),
    ...(deps.webFetch ? { webFetch: deps.webFetch } : {}),
  });

  await app.register(async (scoped) => {
    await endpointRoutes(scoped, { store: endpoints, secrets, events, ...(deps.detect ? { detect: deps.detect } : {}) });
    await chatRoutes(scoped, { store: chats, engine, events, settings, dataDir: config.dataDir });
    await extendRoutes(scoped, { connectors, skills, notes, events });
    scoped.get('/v1/key-storage', { schema: { response: { 200: KeyStorage } } }, async () => secrets.status());
    scoped.get('/v1/settings', { schema: { response: { 200: Settings } } }, async () => settings.get());
    scoped.patch('/v1/settings', { schema: { body: SettingsUpdate, response: { 200: Settings } } }, async (req) => {
      settings.update(req.body as SettingsUpdate);
      events.emit('settings.changed', {}, { traceId: req.id });
      return settings.get();
    });
  });
  app.addHook('onClose', async () => {
    await engine.stopAll();
    await connectors.close();
  });

  await app.register(websocket, {
    options: {
      maxPayload: 64 * 1024,
      handleProtocols: (protocols: Set<string>) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
    },
  });

  await app.register(async (scoped) => {
    scoped.get('/v1/events', { websocket: true }, (socket, req) => {
      let unsubscribe: (() => void) | undefined;
      const send = (msg: HermioneEvent | object) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
      };

      socket.on('message', (raw) => {
        let msg: unknown;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          socket.close(1003, 'not JSON');
          return;
        }
        if (!Value.Check(ClientMessage, msg)) {
          socket.close(1003, 'unknown message');
          return;
        }
        if (msg.type === 'ping') {
          send({ type: 'pong' });
          return;
        }
        // subscribe: send the backlog after `after`, then live events. Subscribing again
        // replaces the earlier subscription.
        unsubscribe?.();
        const backlog = events.since(msg.after ?? events.latest);
        if (!Array.isArray(backlog)) {
          send(backlog);
          return;
        }
        for (const e of backlog) send(e);
        unsubscribe = events.subscribe(send);
      });

      socket.on('close', () => unsubscribe?.());
      req.log.debug('event socket opened');
    });
  });

  app.addHook('onReady', async () => {
    events.emit('core.ready', { version: VERSION });
  });

  return app;
}
