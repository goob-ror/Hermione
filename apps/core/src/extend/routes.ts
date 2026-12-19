import { Connector, ConnectorAdd, Note, Skill, SkillAdd, Toggle } from '@hermione/protocol';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EventBus } from '../events.ts';
import { ToolError } from '../tools/workspace.ts';
import type { Connectors } from './connectors.ts';
import type { Notes } from './notes.ts';
import type { Skills } from './skills.ts';

const params = Type.Object({ id: Type.String() });
const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;

export async function extendRoutes(app: FastifyInstance, deps: { connectors: Connectors; skills: Skills; notes: Notes; events: EventBus }): Promise<void> {
  const { connectors, skills, notes, events } = deps;

  /** Every change answers with the new list, and tells the other clients. */
  const change = async <T>(req: FastifyRequest, work: Promise<unknown>, list: () => T): Promise<T> => {
    try {
      if ((await work) === false) throw Object.assign(new Error('That is not there any more.'), { statusCode: 404, code: 'not_found' });
      return list();
    } catch (err) {
      // Problems the user can fix are shown to them as they are.
      throw err instanceof ToolError ? Object.assign(new Error(err.message), { statusCode: 400, code: 'bad_request' }) : err;
    } finally {
      events.emit('settings.changed', {}, { traceId: req.id });
    }
  };

  const toConnectors = { response: { 200: Type.Array(Connector) } };
  const connectorList = () => connectors.list();
  app.get('/v1/connectors', { schema: toConnectors }, async () => connectorList());
  app.post('/v1/connectors', { schema: { body: ConnectorAdd, ...toConnectors } }, async (req) => {
    const { source, keys } = req.body as ConnectorAdd;
    return change(req, connectors.add(source, keys), connectorList);
  });
  app.patch('/v1/connectors/:id', { schema: { params, body: Toggle, ...toConnectors } }, async (req) => change(req, connectors.setEnabled(idOf(req), (req.body as Toggle).enabled), connectorList));
  app.post('/v1/connectors/:id/refresh', { schema: { params, ...toConnectors } }, async (req) => change(req, connectors.refresh(idOf(req)), connectorList));
  app.delete('/v1/connectors/:id', { schema: { params, ...toConnectors } }, async (req) => change(req, connectors.delete(idOf(req)), connectorList));

  const toNotes = { response: { 200: Type.Array(Note) } };
  app.get('/v1/notes', { schema: toNotes }, async () => notes.list());
  app.delete('/v1/notes/:id', { schema: { params: Type.Object({ id: Type.Integer() }), ...toNotes } }, async (req) => change(req, Promise.resolve(notes.delete(Number(idOf(req)))), () => notes.list()));

  const toSkills = { response: { 200: Type.Array(Skill) } };
  const skillList = () => skills.list();
  app.get('/v1/skills', { schema: toSkills }, async () => skillList());
  app.post('/v1/skills', { schema: { body: SkillAdd, ...toSkills } }, async (req) => change(req, skills.add(req.body as SkillAdd), skillList));
  app.patch('/v1/skills/:id', { schema: { params, body: Toggle, ...toSkills } }, async (req) => change(req, skills.setEnabled(idOf(req), (req.body as Toggle).enabled), skillList));
  app.delete('/v1/skills/:id', { schema: { params, ...toSkills } }, async (req) => change(req, skills.delete(idOf(req)), skillList));
}
