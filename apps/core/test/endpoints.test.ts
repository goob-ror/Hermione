import { afterEach, describe, expect, it } from 'vitest';
import { guessCapabilities } from '../src/endpoints/capabilities.ts';
import { auth, makeApp, type FakeRoute } from './helpers.ts';

const OLLAMA: Record<string, FakeRoute> = {
  'http://127.0.0.1:11434/api/tags': { body: { models: [{ name: 'qwen3:8b' }, { name: 'llama3.2:3b' }] } },
};

const OPENROUTER_KEY = 'sk-or-secret-123';
const OPENROUTER: Record<string, FakeRoute> = {
  'https://openrouter.example/api/v1/models': {
    check: (h) => h.get('authorization') === `Bearer ${OPENROUTER_KEY}`,
    body: {
      data: [
        { id: 'openai/gpt-5', name: 'GPT-5', context_length: 400000, supported_parameters: ['reasoning', 'tools'], architecture: { input_modalities: ['text', 'image'] } },
        { id: 'mistral/small', name: 'Mistral Small', context_length: 32000, supported_parameters: ['tools'], architecture: { input_modalities: ['text'] } },
      ],
    },
  },
};

describe('endpoints', () => {
  let close: (() => Promise<unknown>) | undefined;
  afterEach(async () => close?.());

  async function setup(routes: Record<string, FakeRoute>) {
    const made = await makeApp(routes);
    close = () => made.app.close();
    const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
      made.app.inject({ method, url, headers: auth, ...(payload ? { payload } : {}) });
    return { ...made, call };
  }

  it('detects an Ollama server automatically and picks a default model', async () => {
    const { call } = await setup(OLLAMA);
    const res = await call('POST', '/v1/endpoints', { name: 'Local Ollama', baseUrl: 'http://127.0.0.1:11434/' });
    expect(res.statusCode).toBe(201);
    const ep = res.json();
    expect(ep).toMatchObject({ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false, isDefault: true });
    expect(ep.models.map((m: { id: string }) => m.id)).toEqual(['llama3.2:3b', 'qwen3:8b']);
    expect(ep.defaults).toEqual({ thinking: 'auto', effort: 'medium', model: 'llama3.2:3b' });
    expect(ep.models.find((m: { id: string }) => m.id === 'qwen3:8b').supportsThinking).toBe(true);
  });

  it('finds the /v1 route, uses server-reported capabilities and never returns the key', async () => {
    const { call } = await setup(OPENROUTER);
    const res = await call('POST', '/v1/endpoints', { name: 'OpenRouter', baseUrl: 'https://openrouter.example/api', kind: 'openai', apiKey: OPENROUTER_KEY });
    const ep = res.json();
    expect(res.body).not.toContain(OPENROUTER_KEY);
    expect(ep).toMatchObject({ kind: 'openai', baseUrl: 'https://openrouter.example/api/v1', hasKey: true });
    expect(ep.detectError).toBeUndefined();
    const gpt5 = ep.models.find((m: { id: string }) => m.id === 'openai/gpt-5');
    expect(gpt5).toMatchObject({ label: 'GPT-5', contextWindow: 400000, supportsThinking: true, supportsEffort: true, supportsVision: true });
    const small = ep.models.find((m: { id: string }) => m.id === 'mistral/small');
    expect(small).toMatchObject({ supportsThinking: false, supportsEffort: false, supportsVision: false });
  });

  it('talks to Anthropic with its own headers', async () => {
    const { call } = await setup({
      'https://api.anthropic.com/v1/models?limit=1000': {
        check: (h) => h.get('x-api-key') === 'ak' && h.get('anthropic-version') === '2023-06-01',
        body: { data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }] },
      },
    });
    const ep = (await call('POST', '/v1/endpoints', { name: 'Anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ak' })).json();
    expect(ep).toMatchObject({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com' });
    expect(ep.models[0]).toMatchObject({ id: 'claude-sonnet-4-5', supportsThinking: true, supportsEffort: true, supportsVision: true });
  });

  it('saves the endpoint with a clear message when the key is refused', async () => {
    const { call } = await setup(OPENROUTER);
    const ep = (await call('POST', '/v1/endpoints', { name: 'OR', baseUrl: 'https://openrouter.example/api/v1', kind: 'openai', apiKey: 'wrong' })).json();
    expect(ep.detectError).toMatch(/refused the key/);
    expect(ep.models).toEqual([]);

    const fixed = (await call('PATCH', `/v1/endpoints/${ep.id}`, { apiKey: OPENROUTER_KEY })).json();
    expect(fixed.detectError).toBeUndefined();
    expect(fixed.models).toHaveLength(2);
  });

  it('asks for a key when none is set', async () => {
    const { call } = await setup(OPENROUTER);
    const ep = (await call('POST', '/v1/endpoints', { name: 'OR', baseUrl: 'https://openrouter.example/api/v1', kind: 'openai' })).json();
    expect(ep.detectError).toBe('This endpoint needs an API key.');
  });

  it('updates defaults, switches the default endpoint and reassigns it on delete', async () => {
    const { call } = await setup({ ...OLLAMA, ...OPENROUTER });
    const a = (await call('POST', '/v1/endpoints', { name: 'A', baseUrl: 'http://127.0.0.1:11434' })).json();
    const b = (await call('POST', '/v1/endpoints', { name: 'B', baseUrl: 'https://openrouter.example/api/v1', apiKey: OPENROUTER_KEY, isDefault: true })).json();
    expect(b.isDefault).toBe(true);
    expect((await call('GET', `/v1/endpoints/${a.id}`)).json().isDefault).toBe(false);

    const patched = (await call('PATCH', `/v1/endpoints/${b.id}`, { defaults: { model: 'openai/gpt-5', thinking: 'on', effort: 'high' } })).json();
    expect(patched.defaults).toEqual({ model: 'openai/gpt-5', thinking: 'on', effort: 'high' });

    expect((await call('DELETE', `/v1/endpoints/${b.id}`)).statusCode).toBe(204);
    expect((await call('GET', `/v1/endpoints/${a.id}`)).json().isDefault).toBe(true);
    expect((await call('GET', `/v1/endpoints/${b.id}`)).statusCode).toBe(404);
  });

  it('keeps model overrides across re-detection', async () => {
    const { call } = await setup(OLLAMA);
    const ep = (await call('POST', '/v1/endpoints', { name: 'O', baseUrl: 'http://127.0.0.1:11434' })).json();
    await call('POST', `/v1/endpoints/${ep.id}/model-overrides`, { modelId: 'llama3.2:3b', supportsThinking: true, contextWindow: 8192 });
    const again = (await call('POST', `/v1/endpoints/${ep.id}/detect`)).json();
    expect(again.models.find((m: { id: string }) => m.id === 'llama3.2:3b')).toMatchObject({ supportsThinking: true, contextWindow: 8192, overridden: true });
  });

  it('rejects bad input', async () => {
    const { call } = await setup({});
    expect((await call('POST', '/v1/endpoints', { name: 'x', baseUrl: 'not a url' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/endpoints', { name: 'x', baseUrl: 'ftp://host' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/endpoints', { name: 'x', baseUrl: 'http://user:pw@host' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/endpoints', { name: 'x', baseUrl: 'http://h', extra: 1 })).statusCode).toBe(400);
    expect((await call('PATCH', '/v1/endpoints/missing', { name: 'y' })).statusCode).toBe(404);
  });

  it('reports an unreachable endpoint without failing the request', async () => {
    const { call } = await setup({});
    const ep = (await call('POST', '/v1/endpoints', { name: 'Gone', baseUrl: 'http://127.0.0.1:9999' })).json();
    expect(ep.detectError).toMatch(/Could not list models/);
  });

  it('emits endpoint.changed events', async () => {
    const { call, events } = await setup(OLLAMA);
    const before = events.latest;
    await call('POST', '/v1/endpoints', { name: 'O', baseUrl: 'http://127.0.0.1:11434' });
    const log = events.since(before);
    expect(Array.isArray(log) && log.map((e) => e.type === 'endpoint.changed' && e.data.change)).toEqual(['created', 'detected']);
  });
});

describe('capability guesses', () => {
  it.each([
    ['openai', 'o3-mini', true, true],
    ['openai', 'gpt-5-codex', true, true],
    ['openai', 'gpt-4o-mini', false, false],
    ['anthropic', 'claude-3-7-sonnet-latest', true, false],
    ['anthropic', 'claude-opus-4-5', true, true],
    ['ollama', 'deepseek-r1:14b', true, false],
    ['ollama', 'llama3.2:3b', false, false],
  ] as const)('%s %s → thinking %s, effort %s', (kind, id, thinking, effort) => {
    expect(guessCapabilities(kind, id)).toMatchObject({ supportsThinking: thinking, supportsEffort: effort });
  });
});
