import { Endpoint, EndpointCreate, EndpointUpdate, ModelOverride, type EndpointDefaults } from '@hermione/protocol';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { EventBus } from '../events.ts';
import { DetectError, detectEndpoint, normalizeBaseUrl, type DetectOptions } from './detect.ts';
import { SecretError, type Secrets } from '../secrets.ts';
import { DEFAULT_DEFAULTS, EndpointStore } from './store.ts';

const IdParams = Type.Object({ id: Type.String() });

export interface EndpointRouteDeps {
  store: EndpointStore;
  secrets: Secrets;
  events: EventBus;
  detect?: DetectOptions;
}

function badRequest(message: string) {
  return Object.assign(new Error(message), { statusCode: 400, code: 'bad_request' });
}

function notFound() {
  return Object.assign(new Error('No endpoint with that id.'), { statusCode: 404, code: 'not_found' });
}

function cleanUrl(raw: string): string {
  try {
    return normalizeBaseUrl(raw);
  } catch (err) {
    throw badRequest(err instanceof Error && err.message !== 'Invalid URL' ? err.message : 'That is not a valid URL.');
  }
}

/** Keeps the default model only if the endpoint still lists it (or lists nothing, e.g. offline). */
function pickDefaults(current: EndpointDefaults, models: { id: string }[]): EndpointDefaults {
  if (current.model && models.length && !models.some((m) => m.id === current.model)) {
    const { model: _dropped, ...rest } = current;
    return { ...rest, ...(models[0] ? { model: models[0].id } : {}) };
  }
  if (!current.model && models[0]) return { ...current, model: models[0].id };
  return current;
}

export async function endpointRoutes(app: FastifyInstance, deps: EndpointRouteDeps): Promise<void> {
  const { store, secrets, events } = deps;

  async function detectInto(id: string, kind: Parameters<typeof detectEndpoint>[0], traceId: string) {
    const ep = store.get(id)!;
    try {
      const found = await detectEndpoint(kind, ep.baseUrl, await store.keyFor(id), deps.detect);
      store.update(id, {
        kind: found.kind,
        baseUrl: found.baseUrl,
        models: found.models,
        defaults: pickDefaults(ep.defaults, found.models),
        detectedAt: new Date().toISOString(),
        detectError: null,
      });
    } catch (err) {
      const message = err instanceof DetectError || err instanceof SecretError ? err.message : 'Detection failed.';
      if (err instanceof DetectError) app.log.warn({ traceId, attempts: err.attempts }, 'endpoint detection failed');
      store.update(id, { detectError: message });
    }
    events.emit('endpoint.changed', { id, change: 'detected' }, { traceId });
    return store.get(id)!;
  }

  app.get('/v1/endpoints', { schema: { response: { 200: Type.Array(Endpoint) } } }, async () => store.list());

  app.get('/v1/endpoints/:id', { schema: { params: IdParams, response: { 200: Endpoint } } }, async (req) => {
    const { id } = req.params as { id: string };
    return store.get(id) ?? Promise.reject(notFound());
  });

  app.post('/v1/endpoints', { schema: { body: EndpointCreate, response: { 201: Endpoint } } }, async (req, reply) => {
    const body = req.body as EndpointCreate;
    if (body.apiKey) await secrets.open();
    const created = store.create({
      name: body.name.trim(),
      kind: body.kind && body.kind !== 'auto' ? body.kind : 'openai',
      baseUrl: cleanUrl(body.baseUrl),
      apiKey: body.apiKey?.trim() || undefined,
      defaults: { ...DEFAULT_DEFAULTS, ...body.defaults },
      models: [],
      isDefault: body.isDefault,
    });
    events.emit('endpoint.changed', { id: created.id, change: 'created' }, { traceId: req.id });
    const detected = await detectInto(created.id, body.kind ?? 'auto', req.id);
    return reply.code(201).send(detected);
  });

  app.patch('/v1/endpoints/:id', { schema: { params: IdParams, body: EndpointUpdate, response: { 200: Endpoint } } }, async (req) => {
    const { id } = req.params as { id: string };
    const body = req.body as EndpointUpdate;
    const current = store.get(id);
    if (!current) throw notFound();

    const baseUrl = body.baseUrl !== undefined ? cleanUrl(body.baseUrl) : undefined;
    if (body.apiKey) await secrets.open();
    store.update(id, {
      ...(body.name !== undefined ? { name: body.name.trim() } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(body.apiKey !== undefined ? { apiKey: body.apiKey === null ? null : body.apiKey.trim() } : {}),
      ...(body.defaults ? { defaults: { ...current.defaults, ...body.defaults } } : {}),
      ...(body.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
    });
    events.emit('endpoint.changed', { id, change: 'updated' }, { traceId: req.id });

    const connectionChanged = (baseUrl !== undefined && baseUrl !== current.baseUrl) || body.apiKey !== undefined;
    return connectionChanged ? detectInto(id, 'auto', req.id) : store.get(id)!;
  });

  app.delete('/v1/endpoints/:id', { schema: { params: IdParams } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.delete(id)) throw notFound();
    events.emit('endpoint.changed', { id, change: 'deleted' }, { traceId: req.id });
    return reply.code(204).send();
  });

  app.post('/v1/endpoints/:id/detect', { schema: { params: IdParams, response: { 200: Endpoint } } }, async (req) => {
    const { id } = req.params as { id: string };
    const ep = store.get(id);
    if (!ep) throw notFound();
    // Re-detect within the known family first; fall back to probing everything.
    const again = await detectInto(id, ep.kind, req.id);
    return again.detectError ? detectInto(id, 'auto', req.id) : again;
  });

  app.post(
    '/v1/endpoints/:id/model-overrides',
    { schema: { params: IdParams, body: ModelOverride, response: { 200: Endpoint } } },
    async (req) => {
      const { id } = req.params as { id: string };
      const updated = store.setOverride(id, req.body as ModelOverride);
      if (!updated) throw notFound();
      events.emit('endpoint.changed', { id, change: 'updated' }, { traceId: req.id });
      return updated;
    },
  );
}
