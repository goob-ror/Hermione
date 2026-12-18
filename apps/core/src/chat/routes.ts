import { Session, SessionDetail, SessionUpdate, TurnAccepted, TurnStart } from '@hermione/protocol';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { EventBus } from '../events.ts';
import type { ChatEngine } from './engine.ts';
import type { ChatStore, StoredSession } from './store.ts';

const IdParams = Type.Object({ id: Type.String() });

export interface ChatRouteDeps {
  store: ChatStore;
  engine: ChatEngine;
  events: EventBus;
}

export async function chatRoutes(app: FastifyInstance, deps: ChatRouteDeps): Promise<void> {
  const { store, engine, events } = deps;
  const view = (s: StoredSession): Session => ({ ...s, running: engine.isRunning(s.id) });
  const find = (params: unknown): StoredSession => {
    const session = store.get((params as { id: string }).id);
    if (!session) throw Object.assign(new Error('No session with that id.'), { statusCode: 404, code: 'not_found' });
    return session;
  };

  app.get('/v1/sessions', { schema: { response: { 200: Type.Array(Session) } } }, async () => store.list().map(view));

  app.post('/v1/sessions', { schema: { response: { 201: Session } } }, async (req, reply) => {
    const session = store.create();
    events.emit('session.changed', { change: 'created' }, { sessionId: session.id, traceId: req.id });
    return reply.code(201).send(view(session));
  });

  app.get('/v1/sessions/:id', { schema: { params: IdParams, response: { 200: SessionDetail } } }, async (req) => {
    const session = find(req.params);
    return { session: view(session), messages: engine.messages(session.id), seq: events.latest };
  });

  app.patch('/v1/sessions/:id', { schema: { params: IdParams, body: SessionUpdate, response: { 200: Session } } }, async (req) => {
    const { id } = find(req.params);
    store.rename(id, (req.body as SessionUpdate).title.trim());
    events.emit('session.changed', { change: 'updated' }, { sessionId: id, traceId: req.id });
    return view(store.get(id)!);
  });

  app.delete('/v1/sessions/:id', { schema: { params: IdParams } }, async (req, reply) => {
    const { id } = find(req.params);
    await engine.cancel(id);
    store.delete(id);
    events.emit('session.changed', { change: 'deleted' }, { sessionId: id, traceId: req.id });
    return reply.code(204).send();
  });

  app.post('/v1/sessions/:id/turns', { schema: { params: IdParams, body: TurnStart, response: { 202: TurnAccepted } } }, async (req, reply) => {
    const { id } = find(req.params);
    return reply.code(202).send({ turnId: engine.start(id, req.body as TurnStart, req.id) });
  });

  app.post('/v1/sessions/:id/cancel', { schema: { params: IdParams } }, async (req, reply) => {
    await engine.cancel(find(req.params).id);
    return reply.code(204).send();
  });
}
