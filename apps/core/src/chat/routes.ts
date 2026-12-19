import { ApprovalDecision, FileDiff, FileRef, FileText, QuestionAnswer, Session, SessionDetail, SessionUpdate, TurnAccepted, TurnStart, UndoResult } from '@hermione/protocol';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { isDocument, readDocument } from '../documents/read.ts';
import type { EventBus } from '../events.ts';
import type { SettingsStore } from '../settings.ts';
import { isText } from '../tools/changes.ts';
import { checkFolder, defaultFolder, fileRef, ToolError, Workspace } from '../tools/workspace.ts';
import { refuse, type ChatEngine } from './engine.ts';
import type { ChatStore, StoredSession } from './store.ts';

const IdParams = Type.Object({ id: Type.String() });
const MAX_UPLOAD = 50 * 1024 * 1024;
/** Shown by the browser itself. Anything else is only ever downloaded: a web page or drawing
 * opened from here would run with the rights of Hermione's own page. */
const INLINE: Record<string, string> = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

export interface ChatRouteDeps {
  store: ChatStore;
  engine: ChatEngine;
  events: EventBus;
  settings: SettingsStore;
  dataDir: string;
}

export async function chatRoutes(app: FastifyInstance, deps: ChatRouteDeps): Promise<void> {
  const { store, engine, events, settings, dataDir } = deps;
  const view = (s: StoredSession): Session => ({ ...s, folder: s.folder || defaultFolder(dataDir), running: engine.isRunning(s.id) });
  const find = (params: unknown): StoredSession => {
    const session = store.get((params as { id: string }).id);
    if (!session) throw refuse(404, 'not_found', 'No session with that id.');
    // Chats from before folders existed have none saved.
    if (!session.folder) store.setFolder(session.id, (session.folder = defaultFolder(dataDir)));
    return session;
  };
  const turn = (params: unknown) => {
    const { turnId } = params as { turnId: string };
    const session = find(params);
    const changes = store.changes(session.id, turnId);
    if (!changes) throw refuse(404, 'not_found', 'No turn with that id.');
    return { session, changes };
  };
  const open = async (params: unknown, query: unknown) => {
    const session = find(params);
    const at = await new Workspace(session.folder, session.id, dataDir).locate((query as { path: string }).path).catch((err: Error) => {
      throw refuse(403, 'outside', err.message);
    });
    const info = await stat(at.abs).catch(() => undefined);
    if (!info?.isFile()) throw refuse(404, 'not_found', 'That file is not there any more.');
    return { at, info };
  };

  app.get('/v1/sessions', { schema: { response: { 200: Type.Array(Session) } } }, async () => store.list().map(view));

  app.post('/v1/sessions', { schema: { response: { 201: Session } } }, async (req, reply) => {
    const session = store.create(defaultFolder(dataDir), settings.get().newChatMode);
    events.emit('session.changed', { change: 'created' }, { sessionId: session.id, traceId: req.id });
    return reply.code(201).send(view(session));
  });

  app.get('/v1/sessions/:id', { schema: { params: IdParams, response: { 200: SessionDetail } } }, async (req) => {
    const session = find(req.params);
    return { session: view(session), messages: engine.messages(session.id), seq: events.latest };
  });

  app.patch('/v1/sessions/:id', { schema: { params: IdParams, body: SessionUpdate, response: { 200: Session } } }, async (req) => {
    const { id } = find(req.params);
    const body = req.body as SessionUpdate;
    if (body.folder !== undefined) {
      if (engine.isRunning(id)) throw refuse(409, 'turn_running', 'Wait until Hermione has finished before changing the folder.');
      const folder = body.folder.trim()
        ? await checkFolder(body.folder, dataDir).catch((err: Error) => {
            throw refuse(400, 'bad_folder', err.message);
          })
        : defaultFolder(dataDir);
      store.setFolder(id, folder);
      engine.forget(id);
    }
    if (body.mode !== undefined) store.setMode(id, body.mode);
    if (body.title !== undefined) store.rename(id, body.title.trim());
    events.emit('session.changed', { change: 'updated' }, { sessionId: id, traceId: req.id });
    return view(store.get(id)!);
  });

  app.delete('/v1/sessions/:id', { schema: { params: IdParams } }, async (req, reply) => {
    const session = find(req.params);
    await engine.cancel(session.id);
    engine.forget(session.id);
    store.delete(session.id);
    // Copies of what the user attached. The chat's folder is theirs and stays.
    await rm(new Workspace(session.folder, session.id, dataDir).attachments, { recursive: true, force: true });
    events.emit('session.changed', { change: 'deleted' }, { sessionId: session.id, traceId: req.id });
    return reply.code(204).send();
  });

  app.post('/v1/sessions/:id/turns', { schema: { params: IdParams, body: TurnStart, response: { 202: TurnAccepted } } }, async (req, reply) => {
    const { id } = find(req.params);
    return reply.code(202).send({ turnId: await engine.start(id, req.body as TurnStart, req.id) });
  });

  app.post('/v1/sessions/:id/cancel', { schema: { params: IdParams } }, async (req, reply) => {
    await engine.cancel(find(req.params).id);
    return reply.code(204).send();
  });

  app.post('/v1/sessions/:id/approvals/:callId', { schema: { params: Type.Object({ id: Type.String(), callId: Type.String() }), body: ApprovalDecision } }, async (req, reply) => {
    engine.decide(find(req.params).id, (req.params as { callId: string }).callId, (req.body as ApprovalDecision).decision);
    return reply.code(204).send();
  });

  app.post('/v1/sessions/:id/answers/:callId', { schema: { params: Type.Object({ id: Type.String(), callId: Type.String() }), body: QuestionAnswer } }, async (req, reply) => {
    engine.answer(find(req.params).id, (req.params as { callId: string }).callId, (req.body as QuestionAnswer).answer);
    return reply.code(204).send();
  });

  const TurnParams = Type.Object({ id: Type.String(), turnId: Type.String() });
  app.get('/v1/sessions/:id/turns/:turnId/diff', { schema: { params: TurnParams, response: { 200: Type.Array(FileDiff) } } }, async (req) => turn(req.params).changes.diffs());

  app.post('/v1/sessions/:id/turns/:turnId/undo', { schema: { params: TurnParams, response: { 200: UndoResult } } }, async (req) => {
    const { session, changes } = turn(req.params);
    if (engine.isRunning(session.id)) throw refuse(409, 'turn_running', 'Wait until Hermione has finished before undoing.');
    const result = await changes.undo();
    events.emit('session.changed', { change: 'updated' }, { sessionId: session.id, traceId: req.id });
    return result;
  });

  // ---- Files ------------------------------------------------------------------------------
  const PathQuery = Type.Object({ path: Type.String(), download: Type.Optional(Type.String()) });

  app.get('/v1/sessions/:id/file', { schema: { params: IdParams, querystring: PathQuery } }, async (req, reply) => {
    const { at } = await open(req.params, req.query);
    const type = INLINE[extname(at.abs).toLowerCase()];
    const inline = type && (req.query as { download?: string }).download === undefined;
    const name = encodeURIComponent(fileRef(at, 0).name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    return reply
      .header('content-type', inline ? type : 'application/octet-stream')
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-store')
      .send(await readFile(at.abs));
  });

  app.get('/v1/sessions/:id/file-text', { schema: { params: IdParams, querystring: PathQuery, response: { 200: FileText } } }, async (req) => {
    const { at, info } = await open(req.params, req.query);
    if (info.size > MAX_UPLOAD) throw refuse(413, 'too_large', 'That file is too large to show.');
    const name = fileRef(at, 0).name;
    if (isDocument(at.abs)) {
      const text = await readDocument(at.abs).catch((err: Error) => {
        throw refuse(422, 'unreadable', err instanceof ToolError ? err.message : 'That file cannot be read.');
      });
      return { name, text };
    }
    const bytes = await readFile(at.abs);
    if (!isText(bytes)) throw refuse(415, 'not_text', 'That file has no text to show.');
    return { name, text: bytes.toString('utf8') };
  });

  await app.register(async (uploads) => {
    uploads.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD }, (_req, body, done) => done(null, body));
    uploads.post(
      '/v1/sessions/:id/files',
      { bodyLimit: MAX_UPLOAD, schema: { params: IdParams, querystring: Type.Object({ name: Type.String({ minLength: 1, maxLength: 255 }) }), response: { 201: FileRef } } },
      async (req, reply) => {
        const session = find(req.params);
        if (!Buffer.isBuffer(req.body)) throw refuse(415, 'not_a_file', 'Send the file as application/octet-stream.');
        const dir = new Workspace(session.folder, session.id, dataDir).attachments;
        const clean = safeName((req.query as { name: string }).name);
        await mkdir(dir, { recursive: true });
        const ext = extname(clean);
        for (let n = 1; ; n++) {
          const name = n === 1 ? clean : `${clean.slice(0, clean.length - ext.length)} (${n})${ext}`;
          try {
            await writeFile(join(dir, name), req.body, { flag: 'wx' });
            return reply.code(201).send(fileRef({ path: `attachments/${name}` }, req.body.length));
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          }
        }
      },
    );
  });
}

/** A file name that is safe on Windows and Linux. */
export function safeName(name: string): string {
  const base = name
    .split(/[\\/]/)
    .at(-1)!
    // eslint-disable-next-line no-control-regex
    .replace(/[\0-\x1f<>:"|?*[\]]/g, '_')
    .replace(/^\.+|[. ]+$/g, '')
    .slice(-150);
  return !base || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base) ? `file_${base}` : base;
}
