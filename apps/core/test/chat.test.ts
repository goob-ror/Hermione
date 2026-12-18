import type { HermioneEvent, Message, SessionDetail } from '@hermione/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { buildContext } from '../src/chat/context.ts';
import { ChatStore } from '../src/chat/store.ts';
import { ThinkSplitter } from '../src/chat/think-split.ts';
import { openDb } from '../src/db.ts';
import { EventBus } from '../src/events.ts';
import { buildServer } from '../src/server.ts';
import { auth, config, fakeFetch, TOKEN } from './helpers.ts';

type Call = { url: string; body: any; headers: Headers };
type Handler = (call: Call, signal: AbortSignal) => Response;

const delta = (content: string, extra: object = {}) => ({ model: 'served-model', choices: [{ delta: { content, ...extra } }] });

function sse(...chunks: object[]): Response {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
}

/** Sends one piece, then stays open until the request is aborted. */
function hanging(signal: AbortSignal, first = 'Once upon'): Response {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta(first))}\n\n`));
      signal.addEventListener('abort', () => c.error(signal.reason));
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
}

describe('chat', () => {
  let close: (() => Promise<unknown>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function setup(handler: Handler, opts: { endpoint?: boolean } = {}) {
    const calls: Call[] = [];
    const events = new EventBus();
    const modelFetch = (async (url: string, init: RequestInit) => {
      const call = { url, body: JSON.parse(String(init.body)), headers: new Headers(init.headers) };
      calls.push(call);
      return handler(call, init.signal!);
    }) as unknown as typeof fetch;
    const app = await buildServer({
      config,
      token: TOKEN,
      db: openDb(':memory:'),
      events,
      logger: false,
      modelFetch,
      detect: { fetch: fakeFetch({ 'http://llm.test/v1/models': { body: { data: [{ id: 'm1' }, { id: 'gpt-5' }] } } }) },
    });
    await app.ready();
    close = () => app.close();
    const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
      app.inject({ method, url, headers: auth, ...(payload ? { payload } : {}) });
    if (opts.endpoint !== false) {
      await call('POST', '/v1/endpoints', { name: 'Test', baseUrl: 'http://llm.test/v1', kind: 'openai', apiKey: 'k', defaults: { model: 'm1' } });
    }
    const id: string = (await call('POST', '/v1/sessions')).json().id;
    const detail = async () => (await call('GET', `/v1/sessions/${id}`)).json() as SessionDetail;
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
      expect(check()).toBe(true);
    };
    const seen = () => events.since(0) as HermioneEvent[];
    const say = async (text: string, more: object = {}) => {
      const finished = () => seen().filter((e) => e.type === 'turn.finished').length;
      const before = finished();
      const res = await call('POST', `/v1/sessions/${id}/turns`, { text, ...more });
      expect(res.statusCode).toBe(202);
      await until(() => finished() > before);
      return (await detail()).messages.at(-1)!;
    };
    return { app, calls, call, id, detail, say, seen, until };
  }

  it('streams a reply, saves it and names the session', async () => {
    const { say, calls, detail, seen } = await setup(() => sse(delta('Hel'), delta('lo!'), { choices: [], usage: { completion_tokens: 2 } }));
    const reply = await say('Hi there');
    expect(reply).toMatchObject({ role: 'assistant', text: 'Hello!', status: 'done', model: 'served-model', stats: { outTokens: 2 } });
    expect(seen().flatMap((e) => (e.type === 'token.delta' ? [e.data.delta] : [])).join('')).toBe('Hello!');
    expect((await detail()).session).toMatchObject({ title: 'Hi there', running: false });
    expect(calls[0]!.url).toBe('http://llm.test/v1/chat/completions');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer k');
    expect(calls[0]!.body.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user']);
  });

  it('keeps thinking out of the answer, however it is sent', async () => {
    const { say, calls } = await setup((_, __) =>
      calls.length === 1 ? sse(delta('<thin'), delta('king>hmm</thi'), delta('nking>\n\nYes')) : sse(delta('', { reasoning_content: 'let me see' }), delta('No')),
    );
    expect(await say('one')).toMatchObject({ text: 'Yes', thinking: 'hmm' });
    expect(await say('two')).toMatchObject({ text: 'No', thinking: 'let me see' });
    // The thinking is not sent back to the model.
    expect(JSON.stringify(calls[1]!.body)).not.toContain('hmm');
    expect(calls[1]!.body.messages.slice(1).map((m: { content: string }) => m.content)).toEqual(['one', 'Yes', 'two']);
  });

  it('asks for effort only when thinking is on or the model is known to take it', async () => {
    const { say, calls } = await setup(() => sse(delta('ok')));
    await say('a');
    await say('b', { thinking: 'on', effort: 'high' });
    await say('c', { model: 'gpt-5' });
    await say('d', { model: 'gpt-5', thinking: 'off' });
    expect(calls.map((c) => c.body.reasoning_effort)).toEqual([undefined, 'high', 'medium', undefined]);
  });

  it('retries without optional settings a server does not know', async () => {
    const { say, calls } = await setup((c) => (c.body.stream_options ? new Response('{"error":{"message":"unknown field stream_options"}}', { status: 400 }) : sse(delta('fine'))));
    expect(await say('hi')).toMatchObject({ text: 'fine', status: 'done' });
    expect(calls).toHaveLength(2);
  });

  it('explains provider errors in plain words', async () => {
    const nested = JSON.stringify({ error: { message: `[429]: ${JSON.stringify({ error: { message: 'Free usage limit reached.' } })}` } });
    const replies = [
      () => new Response(nested, { status: 429 }),
      () => new Response('<!DOCTYPE html><html>bad gateway</html>', { status: 502 }),
      () => {
        throw new TypeError('fetch failed');
      },
      () => sse(),
    ];
    const { say } = await setup(() => replies.shift()!());
    expect((await say('a')).error).toBe('m1 has reached its usage limit. It said: Free usage limit reached.');
    expect((await say('b')).error).toBe('The endpoint answered with an error (HTTP 502).');
    expect((await say('c')).error).toMatch(/Could not reach Test/);
    expect((await say('d')).error).toMatch(/empty answer/);
  });

  it('stops on request, keeps what was written, and allows one turn at a time', async () => {
    const { call, id, detail, until, seen } = await setup((_, signal) => hanging(signal));
    await call('POST', `/v1/sessions/${id}/turns`, { text: 'Tell a story' });
    await until(() => seen().some((e) => e.type === 'token.delta'));
    const live = await detail();
    expect(live.session.running).toBe(true);
    expect(live.messages.at(-1)).toMatchObject({ text: 'Once upon', status: 'streaming' });
    expect((await call('POST', `/v1/sessions/${id}/turns`, { text: 'again' })).statusCode).toBe(409);

    expect((await call('POST', `/v1/sessions/${id}/cancel`)).statusCode).toBe(204);
    const stopped = await detail();
    expect(stopped.session.running).toBe(false);
    expect(stopped.messages.at(-1)).toMatchObject({ text: 'Once upon', status: 'cancelled' });
  });

  it('can delete a session while it is answering', async () => {
    const { call, id, until, seen } = await setup((_, signal) => hanging(signal));
    await call('POST', `/v1/sessions/${id}/turns`, { text: 'go' });
    await until(() => seen().some((e) => e.type === 'token.delta'));
    expect((await call('DELETE', `/v1/sessions/${id}`)).statusCode).toBe(204);
    expect((await call('GET', `/v1/sessions/${id}`)).statusCode).toBe(404);
    expect((await call('GET', '/v1/sessions')).json()).toEqual([]);
  });

  it('refuses a message when there is nothing to answer it, or nothing in it', async () => {
    const { call, id } = await setup(() => sse(), { endpoint: false });
    expect((await call('POST', `/v1/sessions/${id}/turns`, { text: '   ' })).statusCode).toBe(400);
    const res = await call('POST', `/v1/sessions/${id}/turns`, { text: 'hi' });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/Add a model endpoint/);
  });

  it('marks replies cut short by a crash', () => {
    const store = new ChatStore(openDb(':memory:'));
    const { id } = store.create();
    store.addMessage(id, 't', 'assistant', 'half', 'streaming');
    store.failInterrupted();
    expect(store.messages(id)[0]).toMatchObject({ text: 'half', status: 'failed' });
  });
});

describe('ThinkSplitter', () => {
  const run = (text: string, size: number) => {
    const s = new ThinkSplitter();
    const out = { text: '', thinking: '' };
    for (let i = 0; i < text.length; i += size) {
      const part = s.push(text.slice(i, i + size));
      out.text += part.text;
      out.thinking += part.thinking;
    }
    const last = s.end();
    return { text: out.text + last.text, thinking: out.thinking + last.thinking };
  };

  it.each([1, 3, 7, 1000])('gives the same result for chunks of %i characters', (size) => {
    expect(run('\n<think>a < b </thin </think>\n\nAnswer <b>x</b>', size)).toEqual({ text: 'Answer <b>x</b>', thinking: 'a < b </thin ' });
    expect(run('Use the <think> tag', size)).toEqual({ text: 'Use the <think> tag', thinking: '' });
    expect(run('<thin', size)).toEqual({ text: '<thin', thinking: '' });
    expect(run('<thinking>never closed', size)).toEqual({ text: '', thinking: 'never closed' });
  });
});

describe('buildContext', () => {
  const msg = (role: Message['role'], text: string) => ({ role, text }) as Message;

  it('drops the oldest messages first and starts with a question', () => {
    const history = [msg('user', 'x'.repeat(20_000)), msg('assistant', 'old answer'), msg('user', 'new question')];
    expect(buildContext(history, 5000).slice(1)).toEqual([{ role: 'user', content: 'new question' }]);
    expect(buildContext(history)).toHaveLength(4);
  });

  it('always keeps the newest question, even when it is too long', () => {
    expect(buildContext([msg('user', 'y'.repeat(99_999))], 2000)).toHaveLength(2);
  });
});
