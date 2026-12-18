import { WS_PROTOCOL, WS_TOKEN_PREFIX, type HermioneEvent } from '@hermione/protocol';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.ts';
import { EventBus } from '../src/events.ts';
import { buildServer } from '../src/server.ts';
import { config, fakeKeyring, TOKEN } from './helpers.ts';

describe('EventBus', () => {
  it('numbers events and returns those after a seq', () => {
    const bus = new EventBus();
    bus.emit('core.ready', { version: '1' });
    bus.emit('error', { message: 'a' });
    bus.emit('error', { message: 'b' });
    const after1 = bus.since(1);
    expect(Array.isArray(after1) && after1.map((e) => e.seq)).toEqual([2, 3]);
    expect(bus.since(3)).toEqual([]);
  });

  it('asks for a resync when the client missed dropped events or comes from an older run', () => {
    const bus = new EventBus(2);
    for (let i = 0; i < 5; i++) bus.emit('error', { message: String(i) });
    expect(bus.since(1)).toEqual({ type: 'resync', oldest: 4, latest: 5 });
    expect(bus.since(3)).toHaveLength(2);
    expect(bus.since(99)).toEqual({ type: 'resync', oldest: 4, latest: 5 });
  });
});

describe('event socket', () => {
  async function withServer(fn: (url: string, events: EventBus) => Promise<void>) {
    const events = new EventBus();
    const app = await buildServer({ config: { ...config, port: 0 }, token: TOKEN, db: openDb(':memory:'), keyring: fakeKeyring(), skillFolders: [], events, logger: false });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as { port: number };
    try {
      await fn(`ws://127.0.0.1:${port}/v1/events`, events);
    } finally {
      await app.close();
    }
  }

  function collect(ws: WebSocket, count: number): Promise<Array<HermioneEvent | { type: string }>> {
    return new Promise((resolve, reject) => {
      const got: Array<HermioneEvent | { type: string }> = [];
      const timer = setTimeout(() => reject(new Error(`only got ${got.length} of ${count} messages`)), 3000);
      ws.addEventListener('message', (m) => {
        got.push(JSON.parse(String(m.data)));
        if (got.length === count) {
          clearTimeout(timer);
          resolve(got);
        }
      });
    });
  }

  const opened = (ws: WebSocket) =>
    new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('socket failed to open')));
    });

  it('replays the backlog after a seq, then streams live events', async () => {
    await withServer(async (url, events) => {
      events.emit('error', { message: 'one' });
      events.emit('error', { message: 'two' });
      const ws = new WebSocket(url, [WS_PROTOCOL, `${WS_TOKEN_PREFIX}${TOKEN}`]);
      await opened(ws);
      expect(ws.protocol).toBe(WS_PROTOCOL);
      const got = collect(ws, 3);
      // seq 1 is core.ready; ask for everything after it.
      ws.send(JSON.stringify({ type: 'subscribe', after: 1 }));
      await new Promise((r) => setTimeout(r, 50));
      events.emit('error', { message: 'live' });
      const messages = (await got) as HermioneEvent[];
      expect(messages.map((m) => m.type === 'error' && m.data.message)).toEqual(['one', 'two', 'live']);
      ws.close();
    });
  });

  it('answers ping and rejects unknown messages', async () => {
    await withServer(async (url) => {
      const ws = new WebSocket(url, [WS_PROTOCOL, `${WS_TOKEN_PREFIX}${TOKEN}`]);
      await opened(ws);
      const pong = collect(ws, 1);
      ws.send(JSON.stringify({ type: 'ping' }));
      expect(await pong).toEqual([{ type: 'pong' }]);
      const closed = new Promise<number>((r) => ws.addEventListener('close', (e) => r(e.code)));
      ws.send(JSON.stringify({ type: 'nonsense' }));
      expect(await closed).toBe(1003);
    });
  });

  it('refuses a socket without the token', async () => {
    await withServer(async (url) => {
      const ws = new WebSocket(url, [WS_PROTOCOL]);
      await expect(opened(ws)).rejects.toThrow();
    });
  });
});
