import type { Effort, Endpoint, Thinking } from '@hermione/protocol';
import { anthropicChunks } from './anthropic.ts';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** `native` is the reply exactly as Anthropic sent it. Its signed thinking has to go back
 * unchanged while a turn is running; it is not saved. `images` are data addresses of pictures a tool made. Like `native`, they last for the turn. */
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[]; native?: object[] }
  | { role: 'tool'; tool_call_id: string; content: string; images?: string[] };

export interface ModelRequest {
  endpoint: Endpoint;
  apiKey: string | undefined;
  model: string;
  thinking: Thinking;
  effort: Effort;
  messages: ChatMessage[];
  tools?: object[];
  signal: AbortSignal;
  fetch?: typeof fetch;
  /** Give up when the server sends nothing for this long. */
  idleMs?: number;
}

export type ModelChunk =
  | { type: 'text' | 'thinking'; delta: string }
  | { type: 'model'; model: string }
  | { type: 'usage'; outTokens: number; inTokens: number }
  /** Sent once, at the end, when the model wants tools. */
  | { type: 'calls'; calls: ToolCall[] }
  /** Sent just before `calls`, by servers whose replies must be returned as they were. */
  | { type: 'native'; native: object[] }
  | { type: 'finish'; reason: string };

/** An error whose message is written for the person chatting. */
export class ModelError extends Error {
  /** `unavailable`: another model might work. `too_long`: a shorter request might. */
  readonly kind: 'unavailable' | 'too_long' | 'other';

  constructor(message: string, kind: ModelError['kind'] = 'other') {
    super(message);
    this.kind = kind;
  }
}

function detailOf(body: string): string {
  let text = body;
  // Routers nest the real message as JSON inside JSON, after a "[429]: " prefix.
  for (let i = 0; i < 4; i++) {
    const start = text.indexOf('{');
    if (start < 0) break;
    try {
      const json = JSON.parse(text.slice(start)) as { error?: { message?: unknown } | string; message?: unknown };
      const inner = typeof json.error === 'string' ? json.error : (json.error?.message ?? json.message);
      if (typeof inner !== 'string') break;
      text = inner;
    } catch {
      break;
    }
  }
  if (/<(!doctype|html)/i.test(text)) return '';
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

export function httpError(status: number, body: string, model: string): ModelError {
  const detail = detailOf(body);
  const said = detail ? ` It said: ${detail}` : '';
  if (/context.{0,12}(length|window|size)|(prompt|input|request).{0,12}too (long|large)|exceeds?.{0,40}(tokens|context)/i.test(detail)) {
    return new ModelError(`This chat is too long for ${model}.${said}`, 'too_long');
  }
  if (status === 401 || status === 403) return new ModelError(`The endpoint refused the key.${said}`);
  if (status === 429 || /quota|rate.?limit|usage limit/i.test(detail)) return new ModelError(`${model} has reached its usage limit.${said}`, 'unavailable');
  if (status === 404 || /invalid model|model.*not found/i.test(detail)) return new ModelError(`The endpoint does not offer ${model}.${said}`, 'unavailable');
  return new ModelError(`The endpoint answered with an error (HTTP ${status}).${said}`, status >= 500 ? 'unavailable' : 'other');
}

/** Streams one reply. Anthropic has its own API; everything else speaks OpenAI's. */
export async function* streamModel(req: ModelRequest): AsyncGenerator<ModelChunk> {
  const { endpoint, model } = req;
  const idle = new AbortController();
  const idleMs = req.idleMs ?? 120_000;
  let timer = setTimeout(() => idle.abort(), idleMs);
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), idleMs);
  };
  const signal = AbortSignal.any([req.signal, idle.signal]);
  try {
    yield* (endpoint.kind === 'anthropic' ? anthropicChunks : openAiChunks)(req, signal, alive);
  } catch (err) {
    if (req.signal.aborted || err instanceof ModelError) throw err;
    if (idle.signal.aborted) throw new ModelError(`${model} sent nothing for ${Math.round(idleMs / 1000)} seconds, so I stopped waiting.`, 'unavailable');
    if (err instanceof SyntaxError) throw new ModelError('The endpoint sent a reply Hermione could not read.');
    throw new ModelError(`Could not reach ${endpoint.name}. Check that it is running and that the address is right.`, 'unavailable');
  } finally {
    clearTimeout(timer);
  }
}

/** OpenAI-compatible chat API. Ollama serves the same API under /v1. */
async function* openAiChunks(req: ModelRequest, signal: AbortSignal, alive: () => void): AsyncGenerator<ModelChunk> {
  const { endpoint, model } = req;
  const base = endpoint.kind === 'ollama' ? `${endpoint.baseUrl}/v1` : endpoint.baseUrl;
  const known = endpoint.models.find((m) => m.id === model);
  const reason = req.thinking === 'on' || (req.thinking === 'auto' && known?.supportsEffort);
  const body = { model, messages: toOpenAi(req.messages), stream: true, ...(req.tools?.length ? { tools: req.tools } : {}) };
  const optional = { stream_options: { include_usage: true }, ...(reason ? { reasoning_effort: req.effort } : {}) };
  const send = (payload: object) =>
    (req.fetch ?? fetch)(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(req.apiKey ? { authorization: `Bearer ${req.apiKey}` } : {}) },
      body: JSON.stringify(payload),
      signal,
    });

  const calls = new CallCollector();
  let res = await send({ ...body, ...optional });
  if (!res.ok) {
    let text = await res.text();
    if ((res.status === 400 || res.status === 422) && /stream_options|reasoning/i.test(text)) {
      // Some servers reject settings they do not know. The reply matters more.
      res = await send(body);
      text = res.ok ? '' : await res.text();
    }
    if ((res.status === 400 || res.status === 422 || res.status === 404) && /image|vision|multimodal/i.test(text) && req.messages.some((m) => 'images' in m)) {
      // The model cannot look at pictures after all.
      res = await send({ ...body, messages: req.messages.map(plain) });
      text = res.ok ? '' : await res.text();
    }
    if (!res.ok) throw httpError(res.status, text, model);
  }
  alive();

  if (!res.headers.get('content-type')?.includes('event-stream')) {
    yield* chunksOf(JSON.parse(await res.text()), model, calls);
  } else {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const bytes of res.body!) {
      alive();
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) yield* parseLine(line, model, calls);
    }
    yield* parseLine(buffer + decoder.decode(), model, calls);
  }
  if (calls.list.length) yield { type: 'calls', calls: calls.list };
}

/** A message without what only lasts for a turn: this is what is saved. */
export function plain(m: ChatMessage): ChatMessage {
  if (!('native' in m) && !('images' in m)) return m;
  const { native: _n, images: _i, ...rest } = m as ChatMessage & { native?: unknown; images?: unknown };
  return rest;
}

/** Here only user messages can hold pictures, so those of a round follow its results. */
function toOpenAi(messages: ChatMessage[]): object[] {
  const out: object[] = [];
  let images: string[] = [];
  const flush = () => {
    if (images.length) out.push({ role: 'user', content: [{ type: 'text', text: '[The pictures from the steps above]' }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))] });
    images = [];
  };
  for (const m of messages) {
    if (m.role !== 'tool') flush();
    out.push(plain(m));
    if (m.role === 'tool' && m.images) images.push(...m.images);
  }
  flush();
  return out;
}

/** Puts tool calls back together from the pieces they are streamed in. */
class CallCollector {
  readonly list: ToolCall[] = [];
  private readonly slots = new Map<string, ToolCall>();

  add(deltas: any[]): void {
    for (const d of deltas) {
      // Servers mark the pieces of one call with the same index; some send only an id, once.
      const known = d.index !== undefined ? this.slots.get(`#${d.index}`) : d.id ? this.slots.get(d.id) : this.list.at(-1);
      if (known && (!d.id || d.id === known.id)) {
        known.function.name ||= d.function?.name ?? '';
        known.function.arguments += text(d.function?.arguments);
        continue;
      }
      // Unknown fields are kept: Gemini refuses the next request without its `extra_content`.
      const { index, ...rest } = d;
      const call: ToolCall = {
        ...rest,
        id: d.id || `call_${this.list.length + 1}_${Math.random().toString(36).slice(2, 10)}`,
        type: 'function',
        function: { name: d.function?.name ?? '', arguments: text(d.function?.arguments) },
      };
      this.list.push(call);
      this.slots.set(call.id, call);
      if (index !== undefined) this.slots.set(`#${index}`, call);
    }
  }
}

/** Arguments should be a JSON string, but some servers send the object itself. */
function text(args: unknown): string {
  return typeof args === 'string' ? args : args === undefined || args === null ? '' : JSON.stringify(args);
}

function* parseLine(line: string, model: string, calls: CallCollector): Generator<ModelChunk> {
  const data = line.startsWith('data:') ? line.slice(5).trim() : '';
  if (data && data !== '[DONE]') yield* chunksOf(JSON.parse(data), model, calls);
}

function* chunksOf(json: any, model: string, calls: CallCollector): Generator<ModelChunk> {
  if (json.error) throw httpError(Number(json.error.code) || 502, JSON.stringify(json), model);
  if (typeof json.model === 'string' && json.model) yield { type: 'model', model: json.model };
  const choice = json.choices?.[0];
  const msg = choice?.delta ?? choice?.message;
  const thinking = msg?.reasoning_content ?? msg?.reasoning;
  if (typeof thinking === 'string' && thinking) yield { type: 'thinking', delta: thinking };
  if (typeof msg?.content === 'string' && msg.content) yield { type: 'text', delta: msg.content };
  if (Array.isArray(msg?.tool_calls)) calls.add(msg.tool_calls);
  if (typeof choice?.finish_reason === 'string') yield { type: 'finish', reason: choice.finish_reason };
  if (json.usage) yield { type: 'usage', outTokens: json.usage.completion_tokens ?? 0, inTokens: json.usage.prompt_tokens ?? 0 };
}
