import type { Endpoint } from '@hermione/protocol';
import { describe, expect, it } from 'vitest';
import { toAnthropic } from '../src/chat/anthropic.ts';
import { streamModel, type ChatMessage, type ModelChunk, type ModelRequest } from '../src/chat/model.ts';

const endpoint = {
  id: 'e',
  name: 'Anthropic',
  kind: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  models: [{ id: 'claude-opus-5-5', supportsThinking: true, supportsEffort: true }],
} as unknown as Endpoint;
const tools = [{ type: 'function', function: { name: 'fs_read', description: 'Read', parameters: { type: 'object', properties: {} } } }];

const events = (...list: object[]) =>
  new Response(list.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const start = { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 1 } } };
const block = (index: number, content_block: object, ...deltas: object[]) => [
  { type: 'content_block_start', index, content_block },
  ...deltas.map((delta) => ({ type: 'content_block_delta', index, delta })),
  { type: 'content_block_stop', index },
];
const end = (stop_reason: string) => [{ type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 42 } }, { type: 'message_stop' }];
const refuse = (message: string) => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }), { status: 400, headers: { 'content-type': 'application/json' } });

async function run(replies: Array<() => Response>, more: Partial<ModelRequest> = {}) {
  const sent: Array<{ url: string; body: any; headers: Headers }> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
    return replies.shift()!();
  }) as unknown as typeof globalThis.fetch;
  const chunks: ModelChunk[] = [];
  const messages: ChatMessage[] = [{ role: 'system', content: 'Be kind.' }, { role: 'user', content: 'hi' }];
  const request: ModelRequest = { endpoint, apiKey: 'ak', model: 'claude-opus-5-5', thinking: 'auto', effort: 'medium', messages, tools, signal: new AbortController().signal, fetch, ...more };
  for await (const c of streamModel(request)) chunks.push(c);
  return { sent, chunks };
}

describe('Anthropic', () => {
  it('streams text, thinking and tool calls', async () => {
    const { sent, chunks } = await run([
      () =>
        events(
          start,
          ...block(0, { type: 'thinking', thinking: '', signature: '' }, { type: 'thinking_delta', thinking: 'Hmm' }, { type: 'signature_delta', signature: 'sig' }),
          ...block(1, { type: 'text', text: '' }, { type: 'text_delta', text: 'Let me ' }, { type: 'text_delta', text: 'look.' }),
          ...block(2, { type: 'tool_use', id: 't1', name: 'fs_read', input: {} }, { type: 'input_json_delta', partial_json: '{"path":' }, { type: 'input_json_delta', partial_json: '"a"}' }),
          ...end('tool_use'),
        ),
    ]);
    expect(sent[0]!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(sent[0]!.headers.get('authorization')).toBe('Bearer ak');
    expect(sent[0]!.body).toMatchObject({
      system: 'Be kind.',
      messages: [{ role: 'user', content: 'hi' }],
      cache_control: { type: 'ephemeral' },
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'medium' },
      tools: [{ name: 'fs_read', input_schema: { type: 'object' } }],
    });
    expect(chunks.flatMap((c) => (c.type === 'text' ? [c.delta] : []))).toEqual(['Let me ', 'look.']);
    expect(chunks).toContainEqual({ type: 'usage', inTokens: 105, outTokens: 42 });
    expect(chunks.at(-1)).toEqual({ type: 'calls', calls: [{ id: 't1', type: 'function', function: { name: 'fs_read', arguments: '{"path":"a"}' } }] });
    // The whole reply goes back as it came, signature included.
    expect(chunks.at(-2)).toEqual({
      type: 'native',
      native: [
        { type: 'thinking', thinking: 'Hmm', signature: 'sig' },
        { type: 'text', text: 'Let me look.' },
        { type: 'tool_use', id: 't1', name: 'fs_read', input: { path: 'a' } },
      ],
    });
  });

  it('falls back to what the model accepts', async () => {
    const ok = () => events(start, ...block(0, { type: 'text', text: '' }, { type: 'text_delta', text: 'ok' }), ...end('end_turn'));
    const off = await run([() => refuse('thinking: disabled is not supported for this model'), ok], { thinking: 'off' });
    expect(off.sent[0]!.body.thinking).toEqual({ type: 'disabled' });
    expect(off.sent[1]!.body.thinking).toBeUndefined();
    expect(off.sent[1]!.body).toMatchObject({ output_config: { effort: 'low' } });

    const native = [{ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'tool_use', id: 't1', name: 'fs_read', input: {} }];
    const history: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '', native, tool_calls: [{ id: 't1', type: 'function', function: { name: 'fs_read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'Error: no' },
    ];
    const signed = await run([() => refuse('messages.1.content.0: Invalid `signature` in `thinking` block.'), ok], { messages: history });
    expect(signed.sent[0]!.body.messages[1].content).toHaveLength(2);
    expect(signed.sent[1]!.body.messages[1].content).toMatchObject([{ type: 'tool_use' }]);
    expect(signed.sent[1]!.body.messages[2].content[0]).toMatchObject({ tool_use_id: 't1', is_error: true });
  });

  it('explains refusals, errors and a missing key', async () => {
    await expect(run([() => events(start, ...end('refusal'))])).rejects.toThrow(/declined/);
    await expect(run([() => new Response('{"type":"error","error":{"message":"invalid x-api-key"}}', { status: 401 })])).rejects.toThrow(/refused the key/);
    const other = await run([() => events(start, ...end('end_turn'))], { endpoint: { ...endpoint, baseUrl: 'http://other.test' } });
    expect(other.sent[0]!.headers.get('x-api-key')).toBe('ak');
    expect(other.sent[0]!.body.tools[0].eager_input_streaming).toBeUndefined();
    await expect(run([], { apiKey: undefined })).rejects.toThrow(/needs an API key/);
  });

  it('puts all results of a round in one message', () => {
    const call = (id: string) => ({ id, type: 'function' as const, function: { name: 'fs_list', arguments: '{bad' } });
    const out = toAnthropic([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', tool_calls: [call('a'), call('b')] },
      { role: 'tool', tool_call_id: 'a', content: '1' },
      { role: 'tool', tool_call_id: 'b', content: '2' },
      { role: 'user', content: 'next' },
    ]);
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user']);
    expect(out[1]!.content).toMatchObject([{ input: { INVALID_JSON: '{bad' } }, { id: 'b' }]);
    expect(out[2]!.content).toHaveLength(2);
  });
});
