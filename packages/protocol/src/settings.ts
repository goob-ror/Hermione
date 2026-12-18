import { Type, type Static } from '@sinclair/typebox';

/** When Hermione asks before she acts.
 * `ask`: before every change and command. `auto`: undoable and harmless steps go ahead, the rest
 * is checked first. `off`: only before steps that are dangerous. */
export const PermissionMode = Type.Union([Type.Literal('ask'), Type.Literal('auto'), Type.Literal('off')], { $id: 'PermissionMode' });
export type PermissionMode = Static<typeof PermissionMode>;

/** How saved API keys are kept. `locked`: sealed with a key that only the system's credential
 * store holds. Otherwise that store cannot be used (`problem` says why): keys sealed earlier cannot
 * be read, and on a computer where it never worked they are plain text in the data folder. */
export const KeyStorage = Type.Object(
  { locked: Type.Boolean(), where: Type.String(), problem: Type.Optional(Type.String()) },
  { $id: 'KeyStorage', additionalProperties: false },
);
export type KeyStorage = Static<typeof KeyStorage>;

/** Choices that hold for all chats. */
export const Settings = Type.Object(
  {
    /** Whether she may search and open the web. */
    web: Type.Boolean(),
    /** What new chats start with. Never `off`: that is a choice for one chat. */
    newChatMode: Type.Union([Type.Literal('ask'), Type.Literal('auto')]),
  },
  { $id: 'Settings', additionalProperties: false },
);
export type Settings = Static<typeof Settings>;

export const SettingsUpdate = Type.Partial(Settings, { $id: 'SettingsUpdate', additionalProperties: false });
export type SettingsUpdate = Static<typeof SettingsUpdate>;
