import type { EndpointKind, EndpointKindInput, ModelInfo } from '@hermione/protocol';
import { guessCapabilities } from './capabilities.ts';

export interface DetectResult {
  kind: EndpointKind;
  /** The base URL to store: may gain or lose `/v1` depending on what answered. */
  baseUrl: string;
  models: ModelInfo[];
}

export class DetectError extends Error {
  readonly attempts: string[];
  constructor(message: string, attempts: string[]) {
    super(message);
    this.attempts = attempts;
  }
}

export interface DetectOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  const url = new URL(trimmed); // throws on garbage
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The endpoint URL must start with http:// or https://');
  }
  if (url.username || url.password) {
    throw new Error('Put the key in the key field, not in the URL.');
  }
  return trimmed;
}

const stripV1 = (base: string) => base.replace(/\/v1$/, '');
const withV1 = (base: string) => (base.endsWith('/v1') ? base : `${base}/v1`);

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, url: string) {
    super(`HTTP ${status} from ${url}`);
    this.status = status;
  }
}

async function getJson(url: string, headers: Record<string, string>, opts: DetectOptions): Promise<unknown> {
  const doFetch = opts.fetch ?? fetch;
  const res = await doFetch(url, {
    headers: { accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
    redirect: 'follow',
  });
  if (!res.ok) throw new HttpError(res.status, url);
  return res.json();
}

function describe(err: unknown): string {
  if (err instanceof HttpError) {
    if (err.status === 401 || err.status === 403) return `${err.message}: the endpoint refused the key`;
    return err.message;
  }
  if (err instanceof Error && err.name === 'TimeoutError') return 'no answer within the time limit';
  if (err instanceof Error) return err.cause instanceof Error ? `${err.message} (${err.cause.message})` : err.message;
  return String(err);
}

function finish(kind: EndpointKind, list: Array<Partial<ModelInfo> & { id: string }>): ModelInfo[] {
  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  for (const m of list) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    const guess = guessCapabilities(kind, m.id);
    models.push({
      id: m.id,
      ...(m.label && m.label !== m.id ? { label: m.label } : {}),
      ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      supportsThinking: m.supportsThinking ?? guess.supportsThinking,
      supportsEffort: m.supportsEffort ?? guess.supportsEffort,
      ...((m.supportsVision ?? guess.supportsVision) !== undefined ? { supportsVision: m.supportsVision ?? guess.supportsVision } : {}),
    });
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

// ---- One probe per API family ------------------------------------------------------------

type RawModel = Partial<ModelInfo> & { id: string };

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** OpenAI-compatible `GET /models`. Understands OpenRouter's and llama.cpp's extra fields. */
function parseOpenAi(body: unknown): RawModel[] | null {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return null;
  return data.flatMap((raw): RawModel[] => {
    const m = raw as Record<string, unknown>;
    if (typeof m.id !== 'string') return [];
    const params = asArray(m.supported_parameters).filter((p): p is string => typeof p === 'string');
    const arch = m.architecture as { input_modalities?: unknown } | undefined;
    const inputs = asArray(arch?.input_modalities);
    const meta = m.meta as { n_ctx_train?: unknown } | undefined;
    const ctx = [m.context_length, m.context_window, meta?.n_ctx_train].find((v) => typeof v === 'number' && v > 0) as number | undefined;
    return [
      {
        id: m.id,
        ...(typeof m.name === 'string' ? { label: m.name } : {}),
        ...(ctx ? { contextWindow: Math.floor(ctx) } : {}),
        ...(params.length
          ? { supportsThinking: params.includes('reasoning') || params.includes('include_reasoning'), supportsEffort: params.includes('reasoning') || params.includes('reasoning_effort') }
          : {}),
        ...(inputs.length ? { supportsVision: inputs.includes('image') } : {}),
      },
    ];
  });
}

type Supported = { supported?: boolean };

function parseAnthropic(body: unknown): RawModel[] | null {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return null;
  return data.flatMap((raw): RawModel[] => {
    const m = raw as Record<string, unknown>;
    if (typeof m.id !== 'string') return [];
    const caps = m.capabilities as { thinking?: Supported & { types?: { adaptive?: Supported } }; effort?: Supported; image_input?: Supported } | undefined;
    return [
      {
        id: m.id,
        ...(typeof m.display_name === 'string' ? { label: m.display_name } : {}),
        ...(typeof m.max_input_tokens === 'number' && m.max_input_tokens > 0 ? { contextWindow: m.max_input_tokens } : {}),
        ...(caps?.thinking ? { supportsThinking: Boolean(caps.thinking.supported), supportsEffort: Boolean(caps.effort?.supported && caps.thinking.types?.adaptive?.supported) } : {}),
        ...(caps?.image_input ? { supportsVision: Boolean(caps.image_input.supported) } : {}),
      },
    ];
  });
}

function parseOllama(body: unknown): RawModel[] | null {
  const list = (body as { models?: unknown })?.models;
  if (!Array.isArray(list)) return null;
  return list.flatMap((raw): RawModel[] => {
    const m = raw as Record<string, unknown>;
    const id = typeof m.name === 'string' ? m.name : typeof m.model === 'string' ? m.model : null;
    return id ? [{ id }] : [];
  });
}

interface Probe {
  kind: EndpointKind;
  url: string;
  base: string;
  headers: Record<string, string>;
  parse: (body: unknown) => RawModel[] | null;
}

function probesFor(kind: EndpointKindInput, base: string, apiKey: string | undefined): Probe[] {
  const bearer: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const anthropicHeaders: Record<string, string> = {
    'anthropic-version': '2023-06-01',
    ...(apiKey ? { 'x-api-key': apiKey } : {}),
  };
  const root = stripV1(base);

  const openai: Probe[] = [
    { kind: 'openai', url: `${base}/models`, base, headers: bearer, parse: parseOpenAi },
  ];
  if (!base.endsWith('/v1')) {
    openai.push({ kind: 'openai', url: `${withV1(base)}/models`, base: withV1(base), headers: bearer, parse: parseOpenAi });
  }
  const anthropic: Probe[] = [
    { kind: 'anthropic', url: `${root}/v1/models?limit=1000`, base: root, headers: anthropicHeaders, parse: parseAnthropic },
  ];
  const ollama: Probe[] = [
    { kind: 'ollama', url: `${root}/api/tags`, base: root, headers: bearer, parse: parseOllama },
  ];

  switch (kind) {
    case 'openai':
      return openai;
    case 'anthropic':
      return anthropic;
    case 'ollama':
      return ollama;
    case 'auto': {
      const host = new URL(base).hostname;
      if (host.endsWith('anthropic.com')) return anthropic;
      // Ollama first: it also answers the OpenAI route, but its own route says more.
      return [...ollama, ...openai, ...anthropic];
    }
  }
}

/** Finds out what an endpoint is and which models it serves. Tries each matching API family
 * in turn and keeps the first answer that parses. */
export async function detectEndpoint(
  kind: EndpointKindInput,
  rawBaseUrl: string,
  apiKey: string | undefined,
  opts: DetectOptions = {},
): Promise<DetectResult> {
  const base = normalizeBaseUrl(rawBaseUrl);
  const attempts: string[] = [];
  for (const probe of probesFor(kind, base, apiKey)) {
    try {
      const body = await getJson(probe.url, probe.headers, opts);
      const raw = probe.parse(body);
      if (!raw) {
        attempts.push(`${probe.url}: not a ${probe.kind} model list`);
        continue;
      }
      return { kind: probe.kind, baseUrl: probe.base, models: finish(probe.kind, raw) };
    } catch (err) {
      attempts.push(`${probe.url}: ${describe(err)}`);
      // A refused key will not get better on the next route of the same family.
      if (err instanceof HttpError && (err.status === 401 || err.status === 403) && kind !== 'auto') break;
    }
  }
  const refused = attempts.some((a) => a.includes('refused the key'));
  throw new DetectError(
    refused
      ? apiKey
        ? 'The endpoint refused the key. Check the key and try again.'
        : 'This endpoint needs an API key.'
      : `Could not list models at ${base}. Check the URL and that the server is running.`,
    attempts,
  );
}
