import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Effort, Thinking } from './endpoint.ts';
import { PermissionMode } from './settings.ts';

/** A schema without its name, for use in more than one place of the same schema: a name may
 * appear only once there. */
function inline<T extends TSchema>(schema: T): T {
  const { $id, ...rest } = schema;
  return rest as unknown as T;
}

export const Session = Type.Object(
  {
    id: Type.String(),
    title: Type.String(),
    /** The folder Hermione works in for this chat. File tools cannot leave it. */
    folder: Type.String(),
    mode: PermissionMode,
    createdAt: Type.String(),
    updatedAt: Type.String(),
    /** True while a reply is being written. */
    running: Type.Boolean(),
  },
  { $id: 'Session', additionalProperties: false },
);
export type Session = Static<typeof Session>;

export const MessageStats = Type.Object(
  {
    /** ms until the first word of the answer. */
    answerMs: Type.Optional(Type.Integer()),
    totalMs: Type.Integer(),
    outTokens: Type.Optional(Type.Integer()),
  },
  { $id: 'MessageStats', additionalProperties: false },
);
export type MessageStats = Static<typeof MessageStats>;

export const FileRef = Type.Object(
  {
    /** As the tools see it: relative to the chat's folder, or `attachments/<name>`. */
    path: Type.String(),
    name: Type.String(),
    /** How a client can show it: in a viewer, as a picture, as extracted text, or not at all. */
    kind: Type.Union([Type.Literal('pdf'), Type.Literal('image'), Type.Literal('document'), Type.Literal('text'), Type.Literal('other')]),
    size: Type.Integer(),
  },
  { $id: 'FileRef', additionalProperties: false },
);
export type FileRef = Static<typeof FileRef>;

/** One tool call, as shown to the user. */
export const Step = Type.Object(
  {
    id: Type.String(),
    tool: Type.String(),
    group: Type.Union([Type.Literal('read'), Type.Literal('edit'), Type.Literal('run'), Type.Literal('web'), Type.Literal('connector'), Type.Literal('other')]),
    /** In plain words, e.g. "Edit README.md". */
    title: Type.String(),
    status: Type.Union([Type.Literal('waiting'), Type.Literal('running'), Type.Literal('done'), Type.Literal('failed'), Type.Literal('denied')]),
    /** Why it needs a yes, when it does. */
    reason: Type.Optional(Type.String()),
    /** The exact command, or the change as a diff. */
    preview: Type.Optional(Type.String()),
    /** Set when she asks the user to choose. While the step waits, it wants an answer, not a yes. */
    question: Type.Optional(Type.Object({ text: Type.String(), options: Type.Array(Type.String()), several: Type.Boolean() }, { additionalProperties: false })),
    output: Type.Optional(Type.String()),
    ms: Type.Optional(Type.Integer()),
    files: Type.Optional(Type.Array(inline(FileRef))),
  },
  { $id: 'Step', additionalProperties: false },
);
export type Step = Static<typeof Step>;

/** What a turn did to one file. */
export const FileChange = Type.Object(
  { path: Type.String(), created: Type.Boolean(), added: Type.Integer(), removed: Type.Integer(), undone: Type.Boolean() },
  { $id: 'FileChange', additionalProperties: false },
);
export type FileChange = Static<typeof FileChange>;

export const FileDiff = Type.Object({ path: Type.String(), diff: Type.String() }, { $id: 'FileDiff', additionalProperties: false });
export type FileDiff = Static<typeof FileDiff>;

export const UndoResult = Type.Object(
  {
    restored: Type.Array(Type.String()),
    /** Left alone because they were edited after this turn. */
    skipped: Type.Array(Type.String()),
  },
  { $id: 'UndoResult', additionalProperties: false },
);
export type UndoResult = Static<typeof UndoResult>;

export const Message = Type.Object(
  {
    id: Type.String(),
    turnId: Type.String(),
    role: Type.Union([Type.Literal('user'), Type.Literal('assistant')]),
    text: Type.String(),
    /** What the model thought before answering, when it shared it. */
    thinking: Type.String(),
    steps: Type.Array(Step),
    changes: Type.Array(FileChange),
    /** Files the user attached. */
    files: Type.Array(inline(FileRef)),
    status: Type.Union([Type.Literal('streaming'), Type.Literal('done'), Type.Literal('cancelled'), Type.Literal('failed')]),
    /** Why it failed or, on a finished reply, something worth knowing about it. */
    error: Type.Optional(Type.String()),
    /** The model the server says it used, which can differ from the one asked for. */
    model: Type.Optional(Type.String()),
    stats: Type.Optional(MessageStats),
    createdAt: Type.String(),
  },
  { $id: 'Message', additionalProperties: false },
);
export type Message = Static<typeof Message>;

/** A session and its messages as of event `seq`: apply only events with a higher seq. */
export const SessionDetail = Type.Object(
  { session: Session, messages: Type.Array(Message), seq: Type.Integer({ minimum: 0 }) },
  { $id: 'SessionDetail', additionalProperties: false },
);
export type SessionDetail = Static<typeof SessionDetail>;

export const SessionUpdate = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    /** A full path to an existing folder. Empty goes back to Hermione's own folder. */
    folder: Type.Optional(Type.String({ maxLength: 1000 })),
    mode: Type.Optional(PermissionMode),
  },
  { $id: 'SessionUpdate', additionalProperties: false },
);
export type SessionUpdate = Static<typeof SessionUpdate>;

/** Starts a turn. Anything left out comes from the default endpoint's defaults. */
export const TurnStart = Type.Object(
  {
    text: Type.String({ minLength: 1, maxLength: 200_000 }),
    model: Type.Optional(Type.String({ minLength: 1 })),
    thinking: Type.Optional(Thinking),
    effort: Type.Optional(Effort),
    /** Paths returned by the upload route. */
    files: Type.Optional(Type.Array(Type.String({ maxLength: 300 }), { maxItems: 20 })),
  },
  { $id: 'TurnStart', additionalProperties: false },
);
export type TurnStart = Static<typeof TurnStart>;

export const TurnAccepted = Type.Object({ turnId: Type.String() }, { $id: 'TurnAccepted', additionalProperties: false });
export type TurnAccepted = Static<typeof TurnAccepted>;

/** `always` covers the same kind of step for the rest of this chat, until the core restarts. */
export const ApprovalDecision = Type.Object(
  { decision: Type.Union([Type.Literal('allow'), Type.Literal('always'), Type.Literal('deny')]) },
  { $id: 'ApprovalDecision', additionalProperties: false },
);
export type ApprovalDecision = Static<typeof ApprovalDecision>;

/** The answer to a question. Empty means skipped. */
export const QuestionAnswer = Type.Object({ answer: Type.String({ maxLength: 4000 }) }, { $id: 'QuestionAnswer', additionalProperties: false });
export type QuestionAnswer = Static<typeof QuestionAnswer>;

/** The text of a document, for showing it without its own viewer. */
export const FileText = Type.Object({ name: Type.String(), text: Type.String() }, { $id: 'FileText', additionalProperties: false });
export type FileText = Static<typeof FileText>;
