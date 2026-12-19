import { Type, type Static } from '@sinclair/typebox';

/** An MCP server the user connected: a program on this computer, or a service on the web. */
export const Connector = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    kind: Type.Union([Type.Literal('local'), Type.Literal('remote')]),
    /** The command or address, with anything that looks like a key hidden. */
    target: Type.String(),
    enabled: Type.Boolean(),
    tools: Type.Array(Type.Object({ name: Type.String(), description: Type.String() })),
    /** Why it did not work the last time it was needed. */
    error: Type.Optional(Type.String()),
  },
  { $id: 'Connector', additionalProperties: false },
);
export type Connector = Static<typeof Connector>;

export const ConnectorAdd = Type.Object(
  {
    /** A command, a web address, or the JSON block from a server's instructions. */
    source: Type.String({ minLength: 1, maxLength: 20_000 }),
    /** For an address: the key. For a command: NAME=value, one per line. */
    keys: Type.Optional(Type.String({ maxLength: 20_000 })),
  },
  { $id: 'ConnectorAdd', additionalProperties: false },
);
export type ConnectorAdd = Static<typeof ConnectorAdd>;

export const Toggle = Type.Object({ enabled: Type.Boolean() }, { $id: 'Toggle', additionalProperties: false });
export type Toggle = Static<typeof Toggle>;

/** Written instructions for one kind of task: a folder with a SKILL.md. */
export const Skill = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    description: Type.String(),
    /** `own`: kept by Hermione, and can be removed here. `found`: belongs to another program. */
    from: Type.Union([Type.Literal('own'), Type.Literal('found')]),
    folder: Type.String(),
    enabled: Type.Boolean(),
  },
  { $id: 'Skill', additionalProperties: false },
);
export type Skill = Static<typeof Skill>;

export const SkillAdd = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 64 }),
    /** When to use it. She sees this in every chat. */
    description: Type.String({ minLength: 1, maxLength: 500 }),
    instructions: Type.String({ minLength: 1, maxLength: 100_000 }),
  },
  { $id: 'SkillAdd', additionalProperties: false },
);
export type SkillAdd = Static<typeof SkillAdd>;

/** A short fact about the user that Hermione knows in every chat. */
export const Note = Type.Object({ id: Type.Integer(), text: Type.String(), createdAt: Type.String() }, { $id: 'Note', additionalProperties: false });
export type Note = Static<typeof Note>;
