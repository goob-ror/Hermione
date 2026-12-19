import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { docCreate, docDesign, sheetCreate, slidesCreate } from './documents.ts';
import { fsEdit, fsList, fsRead, fsSearch, fsWrite } from './files.ts';
import { shellRun } from './shell.ts';
import { webCapture, webRead, webSearch } from './web.ts';
import { tool, type Pack, type PreparedCall, type Tool, type ToolContext } from './types.ts';
import { ToolError } from './workspace.ts';

const PACKS: Record<Exclude<Pack, 'core' | 'web' | 'connector'>, string> = {
  documents: 'create Word, PDF, Excel and PowerPoint files, and design pages or posters',
};

const loadTools = tool({
  name: 'load_tools',
  pack: 'core',
  group: 'other',
  description: `Get more tools. Packs: ${Object.entries(PACKS)
    .map(([name, what]) => `${name} (${what})`)
    .join('; ')}.`,
  parameters: Type.Object({ pack: Type.String(), tools: Type.Optional(Type.Array(Type.String(), { description: 'For a connector: just the ones you need, if their names tell you' })) }),
  async prepare({ pack, tools }, ctx) {
    return {
      title: `Get the ${pack} tools`,
      async run() {
        if (pack !== 'documents') {
          if (!ctx.more) throw new ToolError(`There is no pack called ${pack}.`);
          return { text: ctx.more.load(pack, tools) };
        }
        ctx.loadPack(pack);
        return { text: `Loaded: ${TOOLS.filter((t) => t.pack === pack).map((t) => t.name).join(', ')}.` };
      },
    };
  },
});

export const TOOLS: Tool[] = [fsList, fsRead, fsSearch, fsEdit, fsWrite, shellRun, loadTools, docCreate, docDesign, sheetCreate, slidesCreate, webSearch, webRead, webCapture];
const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export interface ToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: object };
}

/** Definitions for a request: the core tools plus the packs this chat has loaded. The web pack
 * is there when the user has switched the web on, and is not something the model can load. */
export function definitions(packs: ReadonlySet<Pack>, more: { connectors?: string[]; tools?: Tool[] } = {}): ToolDefinition[] {
  const describe = (t: Tool) => (t === loadTools && more.connectors?.length ? `${t.description.slice(0, -1)}; ${more.connectors.join('; ')}.` : t.description);
  return [...TOOLS.filter((t) => t.pack === 'core' || packs.has(t.pack)), ...(more.tools ?? [])].map((t) => ({
    type: 'function',
    function: { name: t.name, description: describe(t), parameters: JSON.parse(JSON.stringify(t.parameters)) },
  }));
}

export function findTool(name: string): Tool | undefined {
  return BY_NAME.get(name);
}

/** Checks a call's arguments and gets it ready to run. */
export async function prepareCall(name: string, rawArgs: string, ctx: ToolContext): Promise<PreparedCall> {
  const found = BY_NAME.get(name) ?? ctx.more?.find(name);
  if (!found) throw new ToolError(`There is no tool called ${name}. Available: ${TOOLS.map((t) => t.name).join(', ')}.`);
  let args: unknown;
  try {
    args = JSON.parse(rawArgs || '{}');
  } catch {
    throw new ToolError('The arguments were not valid JSON. They may have been cut off: use a smaller call.');
  }
  if (found.unchecked) {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new ToolError(`The arguments of ${name} must be a JSON object.`);
    return found.prepare(args as never, ctx);
  }
  args = Value.Convert(found.parameters, args);
  if (!Value.Check(found.parameters, args)) {
    const [first] = Value.Errors(found.parameters, args);
    throw new ToolError(`Wrong arguments for ${name}: ${first?.path.slice(1) || 'input'}: ${first?.message}.`);
  }
  return found.prepare(args as never, ctx);
}
