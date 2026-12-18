import { Type, type Static, type TSchema } from '@sinclair/typebox';

/** Every event the core emits. `seq` increases by one per event, across all sessions, so a
 * client that reconnects can ask for everything after the last `seq` it saw. */
function event<T extends string, D extends TSchema>(type: T, data: D) {
  return Type.Object(
    {
      seq: Type.Integer({ minimum: 1 }),
      at: Type.String({ description: 'ISO time' }),
      traceId: Type.Optional(Type.String()),
      sessionId: Type.Optional(Type.String()),
      type: Type.Literal(type),
      data,
    },
    { additionalProperties: false },
  );
}

export const CoreReady = event('core.ready', Type.Object({ version: Type.String() }));
export const EndpointChanged = event(
  'endpoint.changed',
  Type.Object({ id: Type.String(), change: Type.Union([Type.Literal('created'), Type.Literal('updated'), Type.Literal('deleted'), Type.Literal('detected')]) }),
);
export const SessionChanged = event(
  'session.changed',
  Type.Object({ change: Type.Union([Type.Literal('created'), Type.Literal('updated'), Type.Literal('deleted')]) }),
);
export const TurnStarted = event('turn.started', Type.Object({ turnId: Type.String() }));
export const TokenDelta = event('token.delta', Type.Object({ turnId: Type.String(), delta: Type.String() }));
export const ThinkingDelta = event('thinking.delta', Type.Object({ turnId: Type.String(), delta: Type.String() }));
export const ToolStarted = event(
  'tool.started',
  Type.Object({ turnId: Type.String(), callId: Type.String(), tool: Type.String(), input: Type.Unknown() }),
);
export const ToolFinished = event(
  'tool.finished',
  Type.Object({ turnId: Type.String(), callId: Type.String(), ok: Type.Boolean(), summary: Type.String() }),
);
export const TurnFinished = event(
  'turn.finished',
  Type.Object({
    turnId: Type.String(),
    outcome: Type.Union([Type.Literal('verified'), Type.Literal('not_verified'), Type.Literal('plain'), Type.Literal('cancelled'), Type.Literal('failed')]),
  }),
);
export const ErrorEvent = event('error', Type.Object({ message: Type.String(), code: Type.Optional(Type.String()) }));

export const HermioneEvent = Type.Union(
  [CoreReady, EndpointChanged, SessionChanged, TurnStarted, TokenDelta, ThinkingDelta, ToolStarted, ToolFinished, TurnFinished, ErrorEvent],
  { $id: 'HermioneEvent' },
);
export type HermioneEvent = Static<typeof HermioneEvent>;
export type EventType = HermioneEvent['type'];
export type EventData<T extends EventType> = Extract<HermioneEvent, { type: T }>['data'];

/** Messages a client sends on the event socket. */
export const ClientMessage = Type.Union(
  [
    Type.Object({ type: Type.Literal('subscribe'), after: Type.Optional(Type.Integer({ minimum: 0 })) }, { additionalProperties: false }),
    Type.Object({ type: Type.Literal('ping') }, { additionalProperties: false }),
  ],
  { $id: 'ClientMessage' },
);
export type ClientMessage = Static<typeof ClientMessage>;

/** Replies the core sends on the socket that are not log events. */
export const Pong = Type.Object({ type: Type.Literal('pong') }, { $id: 'Pong', additionalProperties: false });
export type Pong = Static<typeof Pong>;

/** Sent instead of events when the client asked for a `seq` the core no longer holds. */
export const ResyncNeeded = Type.Object(
  { type: Type.Literal('resync'), oldest: Type.Integer({ minimum: 0 }), latest: Type.Integer({ minimum: 0 }) },
  { $id: 'ResyncNeeded', additionalProperties: false },
);
export type ResyncNeeded = Static<typeof ResyncNeeded>;
