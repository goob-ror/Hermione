import { Type, type Static } from '@sinclair/typebox';

/** API families Hermione can talk to. Most servers (OpenAI, OpenRouter, llama.cpp, vLLM,
 * LM Studio, gateways used by Codex or OpenCode) speak the `openai` family. */
export const EndpointKind = Type.Union(
  [Type.Literal('openai'), Type.Literal('anthropic'), Type.Literal('ollama')],
  { $id: 'EndpointKind' },
);
export type EndpointKind = Static<typeof EndpointKind>;

/** What the user may pick when adding an endpoint: a family, or `auto` to probe for one. */
export const EndpointKindInput = Type.Union([EndpointKind, Type.Literal('auto')], {
  $id: 'EndpointKindInput',
});
export type EndpointKindInput = Static<typeof EndpointKindInput>;

export const Thinking = Type.Union(
  [Type.Literal('off'), Type.Literal('on'), Type.Literal('auto')],
  { $id: 'Thinking', description: 'Whether the model should reason before answering.' },
);
export type Thinking = Static<typeof Thinking>;

export const Effort = Type.Union(
  [Type.Literal('low'), Type.Literal('medium'), Type.Literal('high')],
  { $id: 'Effort', description: 'How much reasoning effort to ask for, where the model supports it.' },
);
export type Effort = Static<typeof Effort>;

export const EndpointDefaults = Type.Object(
  {
    model: Type.Optional(Type.String({ minLength: 1 })),
    thinking: Thinking,
    effort: Effort,
    /** Used when `model` is out of quota or unavailable. Empty means none. */
    fallbackModel: Type.Optional(Type.String()),
    /** A small, fast model for the safety check in Auto mode. Empty means `model` itself. */
    checkModel: Type.Optional(Type.String()),
  },
  { $id: 'EndpointDefaults', additionalProperties: false },
);
export type EndpointDefaults = Static<typeof EndpointDefaults>;

export const ModelInfo = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    label: Type.Optional(Type.String()),
    contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
    supportsThinking: Type.Boolean(),
    supportsEffort: Type.Boolean(),
    supportsVision: Type.Optional(Type.Boolean()),
    /** True when the user set the capabilities by hand instead of the guess. */
    overridden: Type.Optional(Type.Boolean()),
  },
  { $id: 'ModelInfo', additionalProperties: false },
);
export type ModelInfo = Static<typeof ModelInfo>;

/** An endpoint as the API returns it. The key is never returned, only whether one is set. */
export const Endpoint = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    kind: EndpointKind,
    baseUrl: Type.String(),
    hasKey: Type.Boolean(),
    isDefault: Type.Boolean(),
    defaults: EndpointDefaults,
    models: Type.Array(ModelInfo),
    detectedAt: Type.Optional(Type.String({ description: 'ISO time of the last successful detection.' })),
    detectError: Type.Optional(Type.String()),
  },
  { $id: 'Endpoint', additionalProperties: false },
);
export type Endpoint = Static<typeof Endpoint>;

export const EndpointCreate = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 80 }),
    baseUrl: Type.String({ minLength: 1, maxLength: 500 }),
    kind: Type.Optional(EndpointKindInput),
    apiKey: Type.Optional(Type.String({ maxLength: 4000 })),
    defaults: Type.Optional(Type.Partial(EndpointDefaults)),
    isDefault: Type.Optional(Type.Boolean()),
  },
  { $id: 'EndpointCreate', additionalProperties: false },
);
export type EndpointCreate = Static<typeof EndpointCreate>;

export const EndpointUpdate = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
    baseUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    /** A string sets the key, null removes it, absent leaves it. */
    apiKey: Type.Optional(Type.Union([Type.String({ maxLength: 4000 }), Type.Null()])),
    defaults: Type.Optional(Type.Partial(EndpointDefaults)),
    isDefault: Type.Optional(Type.Boolean()),
  },
  { $id: 'EndpointUpdate', additionalProperties: false },
);
export type EndpointUpdate = Static<typeof EndpointUpdate>;

export const ModelOverride = Type.Object(
  {
    modelId: Type.String({ minLength: 1 }),
    supportsThinking: Type.Optional(Type.Boolean()),
    supportsEffort: Type.Optional(Type.Boolean()),
    supportsVision: Type.Optional(Type.Boolean()),
    contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { $id: 'ModelOverride', additionalProperties: false },
);
export type ModelOverride = Static<typeof ModelOverride>;
