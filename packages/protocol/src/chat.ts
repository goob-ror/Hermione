import { Type, type Static } from '@sinclair/typebox';
import { Effort, Thinking } from './endpoint.ts';

export const Session = Type.Object(
  {
    id: Type.String(),
    title: Type.String(),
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

export const Message = Type.Object(
  {
    id: Type.String(),
    turnId: Type.String(),
    role: Type.Union([Type.Literal('user'), Type.Literal('assistant')]),
    text: Type.String(),
    /** What the model thought before answering, when it shared it. */
    thinking: Type.String(),
    status: Type.Union([Type.Literal('streaming'), Type.Literal('done'), Type.Literal('cancelled'), Type.Literal('failed')]),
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
  { title: Type.String({ minLength: 1, maxLength: 120 }) },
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
  },
  { $id: 'TurnStart', additionalProperties: false },
);
export type TurnStart = Static<typeof TurnStart>;

export const TurnAccepted = Type.Object({ turnId: Type.String() }, { $id: 'TurnAccepted', additionalProperties: false });
export type TurnAccepted = Static<typeof TurnAccepted>;
