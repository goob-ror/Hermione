import type { Effort, Endpoint, Thinking } from '@hermione/protocol';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelRequest {
  endpoint: Endpoint;
  apiKey: string | undefined;
  model: string;
  thinking: Thinking;
  effort: Effort;
  messages: ChatMessage[];
  signal: AbortSignal;
  fetch?: typeof fetch;
  /** Give up when the server sends nothing for this long. */
  idleMs?: number;
}

export type ModelChunk =
  | { type: 'text' | 'thinking'; delta: string }
  | { type: 'model'; model: string }
  | { type: 'usage'; outTokens: number }
  | { type: 'finish'; reason: string };

/** An error whose message is written for the person chatting. */
export class ModelError extends Error {}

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

function httpError(status: number, body: string, model: string): ModelError {
  const detail = detailOf(body);
  const said = detail ? ` It said: ${detail}` : '';
  if (status === 401 || status === 403) return new ModelError(`The endpoint refused the key.${said}`);
  if (status === 429 || /quota|rate.?limit|usage limit/i.test(detail)) return new ModelError(`${model} has reached its usage limit.${said}`);
  if (status === 404 || /invalid model|model.*not found/i.test(detail)) return new ModelError(`The endpoint does not offer ${model}.${said}`);
  return new ModelError(`The endpoint answered with an error (HTTP ${status}).${said}`);
}

/** Streams one reply from an OpenAI-compatible chat API. Ollama serves the same API under /v1. */
export async function* streamModel(req: ModelRequest): AsyncGenerator<ModelChunk> {
  const { endpoint, model } = req;
  if (endpoint.kind === 'anthropic') {
    throw new ModelError('Chat with Anthropic endpoints is not built yet. Use an OpenAI-compatible or Ollama endpoint.');
  }
  const base = endpoint.kind === 'ollama' ? `${endpoint.baseUrl}/v1` : endpoint.baseUrl;
  const known = endpoint.models.find((m) => m.id === model);
  const reason = req.thinking === 'on' || (req.thinking === 'auto' && known?.supportsEffort);
  const body = { model, messages: req.messages, stream: true };
  const optional = { stream_options: { include_usage: true }, ...(reason ? { reasoning_effort: req.effort } : {}) };

  const idle = new AbortController();
  const idleMs = req.idleMs ?? 120_000;
  let timer = setTimeout(() => idle.abort(), idleMs);
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), idleMs);
  };
  const send = (payload: object) =>
    (req.fetch ?? fetch)(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(req.apiKey ? { authorization: `Bearer ${req.apiKey}` } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([req.signal, idle.signal]),
    });

  try {
    let res = await send({ ...body, ...optional });
    if (!res.ok) {
      let text = await res.text();
      if ((res.status === 400 || res.status === 422) && /stream_options|reasoning/i.test(text)) {
        // Some servers reject settings they do not know. The reply matters more.
        res = await send(body);
        text = res.ok ? '' : await res.text();
      }
      if (!res.ok) throw httpError(res.status, text, model);
    }
    alive();

    if (!res.headers.get('content-type')?.includes('event-stream')) {
      yield* chunksOf(JSON.parse(await res.text()), model);
      return;
    }
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const bytes of res.body!) {
      alive();
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) yield* parseLine(line, model);
    }
    yield* parseLine(buffer + decoder.decode(), model);
  } catch (err) {
    if (req.signal.aborted || err instanceof ModelError) throw err;
    if (idle.signal.aborted) throw new ModelError(`${model} sent nothing for ${Math.round(idleMs / 1000)} seconds, so I stopped waiting.`);
    if (err instanceof SyntaxError) throw new ModelError('The endpoint sent a reply Hermione could not read.');
    throw new ModelError(`Could not reach ${endpoint.name}. Check that it is running and that the address is right.`);
  } finally {
    clearTimeout(timer);
  }
}

function* parseLine(line: string, model: string): Generator<ModelChunk> {
  const data = line.startsWith('data:') ? line.slice(5).trim() : '';
  if (data && data !== '[DONE]') yield* chunksOf(JSON.parse(data), model);
}

function* chunksOf(json: any, model: string): Generator<ModelChunk> {
  if (json.error) throw httpError(Number(json.error.code) || 502, JSON.stringify(json), model);
  if (typeof json.model === 'string' && json.model) yield { type: 'model', model: json.model };
  const choice = json.choices?.[0];
  const msg = choice?.delta ?? choice?.message;
  const thinking = msg?.reasoning_content ?? msg?.reasoning;
  if (typeof thinking === 'string' && thinking) yield { type: 'thinking', delta: thinking };
  if (typeof msg?.content === 'string' && msg.content) yield { type: 'text', delta: msg.content };
  if (typeof choice?.finish_reason === 'string') yield { type: 'finish', reason: choice.finish_reason };
  if (json.usage?.completion_tokens) yield { type: 'usage', outTokens: json.usage.completion_tokens };
}
