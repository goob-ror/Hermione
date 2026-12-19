import type { FileRef, Step } from '@hermione/protocol';
import type { Static, TSchema } from '@sinclair/typebox';
import type { Changes } from './changes.ts';
import type { KnownLinks } from '../web/links.ts';
import type { Workspace } from './workspace.ts';

export type Pack = 'core' | 'documents' | 'web' | 'connector';

/** Tools that depend on what the user set up: connectors and skills. */
export interface MoreTools {
  find: (name: string) => Tool | undefined;
  /** Makes tools of a connector available. Returns what the model is told. */
  load: (pack: string, only?: string[]) => string;
}

export interface ToolContext {
  workspace: Workspace;
  changes: Changes;
  /** Content hash of each file as the model last saw it, by absolute path. */
  seen: Map<string, string>;
  signal: AbortSignal;
  loadPack: (pack: Pack) => void;
  more?: MoreTools;
  /** Whether the model in use can look at pictures. */
  canSee: () => boolean;
  web: WebContext;
}

export interface WebContext {
  links: KnownLinks;
  /** Pages read lately, so their later parts need no second download. */
  pages: Map<string, { url: string; text: string }>;
  /** Ports of Hermione's own service and page. Never opened: they answer without a key. */
  ownPorts: ReadonlySet<number>;
  fetch?: typeof fetch;
}

export interface ToolResult {
  /** What the model reads. */
  text: string;
  /** What the user sees, when it should differ. */
  output?: string;
  files?: FileRef[];
  /** Pictures for the model, as data addresses. Sent while the turn runs, never saved. */
  images?: string[];
}

export interface Approval {
  reason: string;
  preview?: string;
  /** "Always allow" covers later calls with the same key. */
  key: string;
  /** What happens outside Ask mode. `low`: goes ahead, because it can be undone. `check`: Auto
   * asks the judge. `high`: the user is asked in every mode. */
  risk: 'low' | 'check' | 'high';
}

/** A checked call, ready to run. Anything that needs a yes says so here, before it runs. */
export interface PreparedCall {
  title: string;
  approval?: Approval;
  /** Waits for the user's answer, which `run` then gets. Empty when they skip it. */
  question?: NonNullable<Step['question']>;
  run: (answer?: string) => Promise<ToolResult>;
}

export interface Tool<S extends TSchema = TSchema> {
  name: string;
  pack: Pack;
  group: Step['group'];
  /** Short: every word is sent with every request. */
  description: string;
  parameters: S;
  /** The arguments are for somebody else to check. */
  unchecked?: boolean;
  /** Must not change anything: this happens before the user is asked. */
  prepare: (args: Static<S>, ctx: ToolContext) => Promise<PreparedCall>;
}

export function tool<S extends TSchema>(def: Tool<S>): Tool {
  return def as unknown as Tool;
}
