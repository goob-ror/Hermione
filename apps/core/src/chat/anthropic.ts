import type Anthropic from '@anthropic-ai/sdk';
import { httpError, ModelError, type ChatMessage, type ModelChunk, type ModelRequest, type ToolCall } from './model.ts';

type Params = Anthropic.MessageCreateParamsStreaming;

const MAX_OUTPUT = 32_000;
const BUDGET = { low: 2_048, medium: 8_192, high: 16_384 };

/** How to ask for thinking, best way first. The later ones are for models that refuse the first. */
function thinkingOptions(req: ModelRequest): Array<Partial<Params>> {
  const known = req.endpoint.models.find((m) => m.id === req.model);
  if (req.thinking === 'off') {
    // Newer models cannot stop thinking; low effort is the least they do.
    return known?.supportsThinking ? [{ thinking: { type: 'disabled' } }, { output_config: { effort: 'low' } }, {}] : [{}];
  }
  const adaptive: Partial<Params> = { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: req.effort } };
  const budget: Partial<Params> = { thinking: { type: 'enabled', budget_tokens: BUDGET[req.effort] } };
  if (known?.supportsEffort) return [adaptive, budget, {}];
  return req.thinking === 'on' ? [budget, adaptive, {}] : [{}];
}

/** Streams one reply from Anthropic's Messages API. */
export async function* anthropicChunks(req: ModelRequest, signal: AbortSignal, alive: () => void): AsyncGenerator<ModelChunk> {
  // The client looks for other Anthropic sign-ins on this computer when it has no key. Those
  // were not given to Hermione, and the address may be anyone's.
  if (!req.apiKey) throw new ModelError(`${req.endpoint.name} needs an API key. Add one in Settings.`);
  const { default: Client, APIError, APIConnectionError } = await import('@anthropic-ai/sdk');
  const direct = new URL(req.endpoint.baseUrl).hostname.endsWith('anthropic.com');
  const client = new Client({
    apiKey: req.apiKey,
    authToken: null,
    baseURL: req.endpoint.baseUrl,
    // The client sends the key as a bearer token. Compatible servers may still look for this one.
    ...(direct ? {} : { defaultHeaders: { 'x-api-key': req.apiKey } }),
    ...(req.fetch ? { fetch: req.fetch } : {}),
  });
  const options = thinkingOptions(req);
  let keepThinking = true;

  for (;;) {
    try {
      const stream = await client.messages.create(
        {
          model: req.model,
          max_tokens: MAX_OUTPUT,
          stream: true,
          // Reuses the unchanged start of the chat between the steps of a turn.
          cache_control: { type: 'ephemeral' },
          system: req.messages.flatMap((m) => (m.role === 'system' ? [m.content] : [])).join('\n\n'),
          messages: toAnthropic(req.messages, keepThinking),
          ...(req.tools?.length ? { tools: req.tools.map((t) => toTool(t, direct)) } : {}),
          ...options[0],
        },
        { signal },
      );
      yield* read(stream, req.model, alive);
      return;
    } catch (err) {
      if (signal.aborted || !(err instanceof APIError) || err instanceof APIConnectionError) throw err;
      // Both are refused before anything is written, so asking again repeats nothing.
      if (err.status === 400 && keepThinking && /signature/i.test(err.message)) {
        keepThinking = false;
        continue;
      }
      if (err.status === 400 && options.length > 1 && /thinking|effort|output_config/i.test(err.message)) {
        options.shift();
        continue;
      }
      // Errors in the middle of a reply have no status; they are nearly always overload.
      throw httpError(err.status ?? 529, JSON.stringify(err.error ?? err.message), req.model);
    }
  }
}

async function* read(stream: AsyncIterable<Anthropic.RawMessageStreamEvent>, model: string, alive: () => void): AsyncGenerator<ModelChunk> {
  const blocks: Anthropic.ContentBlockParam[] = [];
  const calls: ToolCall[] = [];
  let inTokens = 0;
  let outTokens = 0;
  let stop: string | null = null;
  let json = '';
  for await (const e of stream) {
    alive();
    if (e.type === 'message_start') {
      const u = e.message.usage;
      inTokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      yield { type: 'model', model: e.message.model };
    } else if (e.type === 'content_block_start') {
      blocks.push({ ...e.content_block } as Anthropic.ContentBlockParam);
      json = '';
    } else if (e.type === 'content_block_delta') {
      const block = blocks.at(-1)!;
      const d = e.delta;
      if (d.type === 'text_delta' && block.type === 'text') {
        block.text += d.text;
        yield { type: 'text', delta: d.text };
      } else if (d.type === 'thinking_delta' && block.type === 'thinking') {
        block.thinking += d.thinking;
        yield { type: 'thinking', delta: d.thinking };
      } else if (d.type === 'signature_delta' && block.type === 'thinking') {
        block.signature = d.signature;
      } else if (d.type === 'input_json_delta') {
        json += d.partial_json;
      }
    } else if (e.type === 'content_block_stop') {
      const block = blocks.at(-1)!;
      if (block.type === 'tool_use') {
        // Kept as text: the tool checks it, and tells the model when it is cut off or broken.
        calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: json || '{}' } });
        block.input = parseInput(json || '{}');
      }
    } else if (e.type === 'message_delta') {
      outTokens = e.usage.output_tokens;
      stop = e.delta.stop_reason;
    }
  }
  yield { type: 'usage', inTokens, outTokens };
  if (stop === 'refusal') throw new ModelError(`${model} declined to answer this. Try other words or another model.`);
  yield { type: 'finish', reason: stop === 'max_tokens' || stop === 'model_context_window_exceeded' ? 'length' : (stop ?? 'stop') };
  if (calls.length) {
    yield { type: 'native', native: blocks.filter((b) => b.type !== 'text' || b.text.trim()) };
    yield { type: 'calls', calls };
  }
}

function withImages(text: string, images: string[] = []): string | Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam> {
  if (!images.length) return text;
  return [{ type: 'text', text }, ...images.map((url) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: url.slice(url.indexOf(',') + 1) } }))];
}

function parseInput(json: string): object {
  try {
    const value: unknown = JSON.parse(json);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Falls through: the API wants an object, whatever the model wrote.
  }
  return { INVALID_JSON: json };
}

function toTool(raw: object, direct: boolean): Anthropic.Tool {
  const { name, description, parameters } = (raw as { function: { name: string; description: string; parameters: object } }).function;
  // Sends long arguments as they are written. Other servers may not know the field.
  return { name, description, input_schema: parameters as Anthropic.Tool.InputSchema, ...(direct ? { eager_input_streaming: true } : {}) };
}

/** Turns the chat into Anthropic's shape: tool results are user messages, all of a round in one. */
export function toAnthropic(messages: ChatMessage[], keepThinking = true): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  let results: Anthropic.ToolResultBlockParam[] | undefined;
  for (const m of messages) {
    if (m.role === 'tool') {
      if (!results) out.push({ role: 'user', content: (results = []) });
      results.push({ type: 'tool_result', tool_use_id: m.tool_call_id, content: withImages(m.content, m.images), ...(m.content.startsWith('Error:') ? { is_error: true } : {}) });
      continue;
    }
    results = undefined;
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const native = m.native as Anthropic.ContentBlockParam[] | undefined;
      const content: Anthropic.ContentBlockParam[] = native
        ? native.filter((b) => keepThinking || (b.type !== 'thinking' && b.type !== 'redacted_thinking'))
        : [
            ...(m.content.trim() ? [{ type: 'text' as const, text: m.content }] : []),
            ...(m.tool_calls ?? []).map((c) => ({ type: 'tool_use' as const, id: c.id, name: c.function.name, input: parseInput(c.function.arguments || '{}') })),
          ];
      if (content.length) out.push({ role: 'assistant', content });
    }
  }
  return out;
}
