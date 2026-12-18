import { Type, type Static } from '@sinclair/typebox';

export * from './chat.ts';
export * from './connector.ts';
export * from './endpoint.ts';
export * from './events.ts';
export * from './settings.ts';

/** Bumped on any breaking change to a schema below. Clients compare it with /health. */
export const PROTOCOL_VERSION = '0.1.0';

/** Name of the WebSocket subprotocol. The token travels as a second subprotocol,
 * `token.<token>`, because browsers cannot set headers on a WebSocket. */
export const WS_PROTOCOL = 'hermione.v1';
export const WS_TOKEN_PREFIX = 'token.';

export const Health = Type.Object(
  {
    ok: Type.Boolean(),
    version: Type.String(),
    protocol: Type.String(),
    uptimeSeconds: Type.Number(),
  },
  { $id: 'Health', additionalProperties: false },
);
export type Health = Static<typeof Health>;

export const ApiError = Type.Object(
  {
    error: Type.String(),
    message: Type.String(),
    traceId: Type.Optional(Type.String()),
  },
  { $id: 'ApiError', additionalProperties: false },
);
export type ApiError = Static<typeof ApiError>;
