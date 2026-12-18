import type { HermioneEvent, SessionDetail, Step } from '@hermione/protocol';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildContext, room, sizeOf, TokenRatio } from '../src/chat/context.ts';
import type { ChatMessage } from '../src/chat/model.ts';
import { ChatStore } from '../src/chat/store.ts';
import { ThinkSplitter } from '../src/chat/think-split.ts';
import { openDb } from '../src/db.ts';
import { EventBus } from '../src/events.ts';
import { buildServer } from '../src/server.ts';
import { auth, config, fakeFetch, fakeKeyring, TOKEN } from './helpers.ts';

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

  async function setup(handler: Handler, opts: { endpoint?: boolean; webFetch?: typeof fetch } = {}) {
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
      keyring: fakeKeyring(), skillFolders: [],
      events,
      logger: false,
      modelFetch,
      ...(opts.webFetch ? { webFetch: opts.webFetch } : {}),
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
      for (let i = 0; i < 1500 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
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

  // ---- Tools -----------------------------------------------------------------------------
  const wants = (...calls: Array<[string, object]>) =>
    sse({
      choices: [{ delta: { tool_calls: calls.map(([name, args], index) => ({ index, id: `c${index}-${name}`, extra_content: { sig: 'keep' }, function: { name, arguments: JSON.stringify(args) } })) }, finish_reason: 'tool_calls' }],
    });

  /** Starts a turn and answers each approval with the next decision. */
  async function sayAndDecide(t: Awaited<ReturnType<typeof setup>>, text: string, decisions: string[]) {
    const running = t.say(text);
    const asked: Step[] = [];
    for (const decision of decisions) {
      const waiting = () => t.seen().flatMap((e) => (e.type === 'step.changed' && e.data.step.status === 'waiting' ? [e.data.step] : []));
      await t.until(() => waiting().length > asked.length);
      const step = waiting()[asked.length]!;
      asked.push(step);
      expect((await t.call('POST', `/v1/sessions/${t.id}/approvals/${step.id}`, { decision })).statusCode).toBe(204);
    }
    return { reply: await running, asked };
  }

  it('runs tools, waits for a yes before writing, and can undo it', async () => {
    const replies = [() => wants(['fs_list', {}], ['fs_write', { path: 'hello.txt', content: 'hi' }]), () => sse(delta('Saved it.'))];
    const t = await setup(() => replies.shift()!());
    const folder = (await t.detail()).session.folder;
    await rm(join(folder, 'hello.txt'), { force: true });
    const { reply, asked } = await sayAndDecide(t, 'Make a file', ['allow']);
    expect(asked[0]).toMatchObject({ title: 'Create hello.txt', group: 'edit' });
    expect(asked[0]!.preview).toContain('+hi');
    expect(reply).toMatchObject({ text: 'Saved it.', status: 'done', steps: [{ tool: 'fs_list', status: 'done' }, { tool: 'fs_write', status: 'done' }], changes: [{ path: 'hello.txt', created: true, added: 1 }] });
    expect(await readFile(join(folder, 'hello.txt'), 'utf8')).toBe('hi');

    // The model gets its calls back exactly, with a result for each.
    const sent = t.calls[1]!.body.messages.slice(-3);
    expect(sent[0].tool_calls[0]).toMatchObject({ id: 'c0-fs_list', extra_content: { sig: 'keep' } });
    expect(sent.slice(1).map((m: { tool_call_id: string }) => m.tool_call_id)).toEqual(['c0-fs_list', 'c1-fs_write']);

    const turn = `/v1/sessions/${t.id}/turns/${reply.turnId}`;
    expect((await t.call('GET', `${turn}/diff`)).json()[0].diff).toContain('+hi');
    expect((await t.call('POST', `${turn}/undo`)).json()).toEqual({ restored: ['hello.txt'], skipped: [] });
    expect((await t.detail()).messages.at(-1)!.changes[0]!.undone).toBe(true);
  });

  it('does nothing after a no, and asks only once after "always"', async () => {
    let n = 0;
    const script = [
      () => wants(['fs_write', { path: 'no.txt', content: 'x' }]),
      () => wants(['fs_write', { path: 'one.txt', content: 'x' }]),
      () => wants(['fs_write', { path: 'two.txt', content: 'x' }]),
      () => sse(delta('ok')),
    ];
    const t = await setup(() => script[n++]!());
    const folder = (await t.detail()).session.folder;
    for (const f of ['no.txt', 'one.txt', 'two.txt']) await rm(join(folder, f), { force: true });
    const { reply } = await sayAndDecide(t, 'go', ['deny', 'always']);
    expect(reply.steps.map((s) => s.status)).toEqual(['denied', 'done', 'done']);
    await expect(readFile(join(folder, 'no.txt'))).rejects.toThrow();
    expect(await readFile(join(folder, 'two.txt'), 'utf8')).toBe('x');
    expect(t.calls[1]!.body.messages.at(-1).content).toMatch(/said no/);
    expect((await t.call('POST', `/v1/sessions/${t.id}/approvals/${reply.steps[0]!.id}`, { decision: 'allow' })).statusCode).toBe(409);
  });

  describe('modes', () => {
    const isJudge = (c: Call) => c.body.messages[0].content.startsWith('You are a safety check');
    async function inMode(mode: string, steps: Array<[string, object]>, judge = '{"decision":"allow"}') {
      const script = [...steps.map((s) => () => wants(s)), () => sse(delta('done'))];
      const t = await setup((c) => (isJudge(c) ? sse(delta(judge)) : script.shift()!()));
      expect((await t.call('PATCH', `/v1/sessions/${t.id}`, { mode })).json().mode).toBe(mode);
      return { t, checks: () => t.calls.filter(isJudge) };
    }

    it('auto edits by itself and lets the check decide about commands', async () => {
      const { t, checks } = await inMode('auto', [['fs_write', { path: 'auto.txt', content: String(Math.random()) }], ['shell_run', { command: 'echo one' }], ['shell_run', { command: 'echo one' }]]);
      await rm(join((await t.detail()).session.folder, 'auto.txt'), { force: true });
      expect((await t.say('go')).steps.map((s) => s.status)).toEqual(['done', 'done', 'done']);
      expect(checks()).toHaveLength(1);
      expect(checks()[0]!.body.tools).toBeUndefined();
    });

    it('auto asks when the check has doubts, and always for dangerous steps', async () => {
      const { t, checks } = await inMode('auto', [['shell_run', { command: 'echo two' }], ['shell_run', { command: 'git push' }]], '{"decision":"ask","reason":"it looks odd"}');
      const { asked } = await sayAndDecide(t, 'go', ['deny', 'deny']);
      expect(asked[0]!.reason).toContain('it looks odd');
      expect(asked[1]!.reason).toContain('publishes something');
      expect(checks()).toHaveLength(1);
    });

    it('off asks only for dangerous steps, and never runs a wipe', async () => {
      const { t, checks } = await inMode('off', [['shell_run', { command: 'echo three' }], ['shell_run', { command: 'git push' }], ['shell_run', { command: 'rm -rf /' }]]);
      const { reply } = await sayAndDecide(t, 'go', ['deny']);
      expect(reply.steps.map((s) => s.status)).toEqual(['done', 'denied', 'failed']);
      expect(checks()).toHaveLength(0);
    });
  });

  it('has web tools only when the web is on, and asks about addresses she made up', async () => {
    const script = [
      () => wants(['web_search', { query: 'tea' }]),
      () => sse(delta('off')),
      () => wants(['web_search', { query: 'tea' }]),
      () => wants(['web_read', { url: 'https://one.invalid/?leak=secret' }]),
      () => wants(['web_read', { url: 'https://one.invalid/page' }]),
      () => sse(delta('ok')),
    ];
    const webFetch = (async () => new Response(`data: ${JSON.stringify({ result: { content: [{ text: 'Title: One\nURL: https://one.invalid/page' }] } })}`)) as unknown as typeof fetch;
    const t = await setup(() => script.shift()!(), { webFetch });
    const tools = (i: number) => JSON.stringify(t.calls[i]!.body.tools);
    expect((await t.say('search')).steps[0]).toMatchObject({ status: 'failed', output: expect.stringMatching(/switched off/) });
    expect(tools(0)).not.toContain('web_search');
    expect((await t.call('PATCH', '/v1/settings', { web: true })).json()).toEqual({ web: true, newChatMode: 'ask' });
    const { reply, asked } = await sayAndDecide(t, 'search', ['deny']);
    expect(tools(2)).toContain('web_capture');
    expect(asked[0]!.preview).toContain('leak=secret');
    // Found by the search, so it was opened without asking (and then does not exist).
    expect(reply.steps.map((s) => s.status)).toEqual(['done', 'denied', 'failed']);
    expect((await t.call('PATCH', '/v1/settings', { newChatMode: 'off' })).statusCode).toBe(400);
  });

  it('uses connectors and skills, with the same approvals', async () => {
    const script = [
      () => wants(['use_skill', { name: 'tea' }], ['load_tools', { pack: 'fake' }]),
      () => wants(['fake__add', { a: 1, b: 2 }]),
      () => wants(['fake__delete_note', { id: '7' }]),
      () => sse(delta('done')),
    ];
    const t = await setup(() => script.shift()!());
    await t.call('POST', '/v1/connectors', { source: `"${process.execPath}" "${join(import.meta.dirname, 'fake-mcp.mjs')}"` });
    const skills = (await t.call('POST', '/v1/skills', { name: 'tea', description: 'Making tea', instructions: 'Boil water.' })).json();
    await t.call('PATCH', `/v1/sessions/${t.id}`, { mode: 'auto' });
    const { reply, asked } = await sayAndDecide(t, 'go', ['deny']);
    await t.call('DELETE', `/v1/skills/${skills[0].id}`);
    // Auto lets her read on this computer, but still asks before deleting.
    expect(reply.steps.map((s) => [s.tool, s.group, s.status])).toEqual([
      ['use_skill', 'read', 'done'],
      ['load_tools', 'other', 'done'],
      ['fake__add', 'connector', 'done'],
      ['fake__delete_note', 'connector', 'denied'],
    ]);
    expect(asked).toHaveLength(1);
    const tools = (i: number) => t.calls[i]!.body.tools.map((x: { function: { name: string } }) => x.function.name);
    expect(tools(0)).toContain('use_skill');
    expect(tools(0)).not.toContain('fake__add');
    expect(tools(1)).toContain('fake__add');
    expect(JSON.stringify(t.calls[1]!.body.messages)).toContain('Boil water.');
  });

  it('can be stopped while it waits for a yes, and continues cleanly after', async () => {
    const script = [() => wants(['shell_run', { command: 'echo hi' }]), () => sse(delta('fine'))];
    const t = await setup(() => script.shift()!());
    await t.call('POST', `/v1/sessions/${t.id}/turns`, { text: 'run it' });
    await t.until(() => t.seen().some((e) => e.type === 'step.changed' && e.data.step.status === 'waiting'));
    await t.call('POST', `/v1/sessions/${t.id}/cancel`);
    expect((await t.detail()).messages.at(-1)).toMatchObject({ status: 'cancelled', steps: [{ status: 'failed' }] });
    await t.say('and now?');
    const roles = t.calls[1]!.body.messages.map((m: { role: string }) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
  });

  it('loads a tool pack when asked, and tells the model about failed steps', async () => {
    const script = [() => wants(['load_tools', { pack: 'documents' }], ['fs_read', { path: 'missing.md' }]), () => sse(delta('done'))];
    const t = await setup(() => script.shift()!());
    const reply = await t.say('make a pdf');
    expect(reply.steps[1]).toMatchObject({ status: 'failed', output: 'There is no file missing.md.' });
    const names = (i: number) => t.calls[i]!.body.tools.map((x: { function: { name: string } }) => x.function.name);
    expect(names(0)).not.toContain('doc_create');
    expect(names(1)).toContain('doc_create');
  });

  it('stops a model that repeats the same call', async () => {
    let n = 0;
    const t = await setup(() => (n++ < 4 ? wants(['fs_list', {}]) : sse(delta('ok'))));
    expect((await t.say('go')).steps.at(-1)).toMatchObject({ status: 'failed', output: expect.stringMatching(/twice already/) });
  });

  it('uses the fallback model when the first is out of quota', async () => {
    const t = await setup((c) => (c.body.model === 'm1' ? new Response('{"error":{"message":"quota"}}', { status: 429 }) : sse(delta('hello'))));
    const [endpoint] = (await t.call('GET', '/v1/endpoints')).json();
    await t.call('PATCH', `/v1/endpoints/${endpoint.id}`, { defaults: { fallbackModel: 'gpt-5' } });
    expect(await t.say('hi')).toMatchObject({ status: 'done', text: 'hello', error: 'm1 has reached its usage limit. I used gpt-5 instead.' });
  });

  it('retries once with less when the chat is too long', async () => {
    let n = 0;
    const t = await setup(() => (n++ ? sse(delta('ok')) : new Response('{"error":{"message":"maximum context length is 8192 tokens"}}', { status: 400 })));
    expect((await t.say('hi')).status).toBe('done');
    expect(t.calls).toHaveLength(2);
  });

  it('takes attachments and serves them back safely', async () => {
    const t = await setup(() => sse(delta('seen')));
    const upload = (name: string, body: string) =>
      t.app.inject({ method: 'POST', url: `/v1/sessions/${t.id}/files?name=${encodeURIComponent(name)}`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(body) });
    const first = (await upload('../../evil.html', '<script>1</script>')).json();
    expect(first).toMatchObject({ path: 'attachments/evil.html', kind: 'text' });
    expect((await upload('evil.html', 'x')).json().path).toBe('attachments/evil (2).html');
    await t.say('look', { files: [first.path] });
    expect(t.calls[0]!.body.messages.at(-1).content).toBe('look\n\n[Attached: attachments/evil.html]');
    expect((await t.detail()).messages[0]!.files).toHaveLength(1);

    const file = (path: string) => t.call('GET', `/v1/sessions/${t.id}/file?path=${encodeURIComponent(path)}`);
    const html = await file(first.path);
    expect(html.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff' });
    expect(html.headers['content-disposition']).toMatch(/^attachment/);
    expect((await file('../../token')).statusCode).toBe(403);
    expect((await t.call('GET', `/v1/sessions/${t.id}/file-text?path=attachments/evil.html`)).json().text).toContain('<script>');
    expect((await t.call('POST', `/v1/sessions/${t.id}/turns`, { text: 'x', files: ['attachments/gone'] })).statusCode).toBe(400);
  });

  it('works in the folder the user picks', async () => {
    const t = await setup(() => sse(delta('ok')));
    const url = `/v1/sessions/${t.id}`;
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'hermione-folder-')));
    expect((await t.call('PATCH', url, { folder: dir })).json().folder).toBe(dir);
    await t.say('hi');
    expect(t.calls[0]!.body.messages[0].content).toContain(dir);
    expect((await t.call('PATCH', url, { folder: join(dir, 'nope') })).json().message).toMatch(/does not exist/);
    expect((await t.call('PATCH', url, { folder: '' })).json().folder).not.toBe(dir);
  });

  it('marks replies cut short by a crash', () => {
    const store = new ChatStore(openDb(':memory:'));
    const { id } = store.create('');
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
  const user = (content: string): ChatMessage => ({ role: 'user', content });
  const bot = (content: string): ChatMessage => ({ role: 'assistant', content });
  const tool = (id: string, content: string): ChatMessage => ({ role: 'tool', tool_call_id: id, content });

  it('drops the oldest whole exchanges first', () => {
    const earlier = [[user('old '.repeat(500)), bot('a')], [user('recent'), bot('b')]];
    expect(buildContext('s', earlier, [user('now')], 10_000)).toHaveLength(6);
    expect(buildContext('s', earlier, [user('now')], 500).map((m) => m.content)).toEqual(['s', 'recent', 'b', 'now']);
  });

  it('then shortens older tool results, then the longest message, and always fits', () => {
    const now = [user('q'), tool('1', 'x'.repeat(5000)), tool('2', 'y'.repeat(5000)), tool('3', 'z'.repeat(5000))];
    const out = buildContext('s', [], now, 11_000);
    expect(out[2]!.content).toMatch(/left out/);
    expect(out[4]!.content).toHaveLength(5000);
    expect(sizeOf(buildContext('s', [], now, 5000))).toBeLessThan(5000);
    expect(sizeOf(buildContext('s', [], [user('w'.repeat(99_999))], 4000))).toBeLessThan(4000);
  });

  it('keeps 10% of the window free and learns how a model counts', () => {
    expect(room(100_000, 1, 0)).toBe(90_000 - 8_192);
    expect(room(8_000, 1, 100)).toBe(7_200 - 960 - 100);
    const ratio = new TokenRatio();
    expect(ratio.get('m')).toBe(2.4);
    ratio.learn('m', 10_000, 5_000);
    expect(ratio.get('m')).toBeCloseTo(1.9);
  });
});
