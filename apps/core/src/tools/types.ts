import type { FileRef, Step } from '@hermione/protocol';
import type { Static, TSchema } from '@sinclair/typebox';
import type { Changes } from './changes.ts';
import type { Workspace } from './workspace.ts';

export type Pack = 'core' | 'documents';

export interface ToolContext {
  workspace: Workspace;
  changes: Changes;
  /** Content hash of each file as the model last saw it, by absolute path. */
  seen: Map<string, string>;
  signal: AbortSignal;
  loadPack: (pack: Pack) => void;
}

export interface ToolResult {
  /** What the model reads. */
  text: string;
  /** What the user sees, when it should differ. */
  output?: string;
  files?: FileRef[];
}

/** A checked call, ready to run. Anything that needs a yes says so here, before it runs. */
export interface PreparedCall {
  title: string;
  approval?: {
    reason: string;
    preview?: string;
    /** "Always allow" covers later calls with the same key. */
    key: string;
  };
  run: () => Promise<ToolResult>;
}

export interface Tool<S extends TSchema = TSchema> {
  name: string;
  pack: Pack;
  group: Step['group'];
  /** Short: every word is sent with every request. */
  description: string;
  parameters: S;
  /** Must not change anything: this happens before the user is asked. */
  prepare: (args: Static<S>, ctx: ToolContext) => Promise<PreparedCall>;
}

export function tool<S extends TSchema>(def: Tool<S>): Tool {
  return def as unknown as Tool;
}
