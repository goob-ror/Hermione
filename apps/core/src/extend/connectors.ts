import type { Connector } from '@hermione/protocol';
import type { CallToolResult, Client, Tool as McpTool } from '@modelcontextprotocol/client';
import { Type } from '@sinclair/typebox';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import type { Secrets } from '../secrets.ts';
import type { Approval, Tool, ToolContext, ToolResult } from '../tools/types.ts';
import { fileRef, ToolError } from '../tools/workspace.ts';
import { keepPicture } from '../web/browse.ts';
import { connect, why, type Live } from './connect.ts';
import { parseSource, shown, slug, type Launch } from './source.ts';

const CALL_MS = 300_000;
/** A server nobody used for this long is stopped, to free its memory. */
const IDLE_MS = 30 * 60_000;
/** A connector whose tools are longer than this, in characters, is loaded tool by tool. */
const WHOLE = 16_000;
const MAX_TEXT = 20_000;

type Known = Pick<McpTool, 'name' | 'title' | 'description' | 'inputSchema' | 'annotations'>;

interface Row {
  id: string;
  name: string;
  kind: 'local' | 'remote';
  target: string;
  enabled: number;
  tools: string;
}

/** MCP servers. What each one offers is remembered, so a server only runs while it is used. */
export class Connectors {
  private readonly db: Db;
  private readonly secrets: Secrets;
  private readonly live = new Map<string, Promise<Live>>();
  private readonly errors = new Map<string, string>();
  private readonly idle: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(db: Db, secrets: Secrets) {
    this.db = db;
    this.secrets = secrets;
    this.idle = setInterval(() => void this.stopIdle(), 60_000);
    this.idle.unref();
  }

  list(): Connector[] {
    return this.rows().map((r) => {
      const error = this.errors.get(r.id);
      return {
        id: r.id,
        name: r.name,
        kind: r.kind,
        target: r.target,
        enabled: r.enabled === 1,
        tools: known(r).map((t) => ({ name: t.name, description: t.description ?? '' })),
        ...(error ? { error } : {}),
      };
    });
  }

  /** Connects first, and keeps only what worked. */
  async add(source: string, keys?: string): Promise<Connector[]> {
    const added: string[] = [];
    for (const { name, launch } of parseSource(source, keys)) {
      let live: Live;
      try {
        live = await connect(launch);
      } catch (err) {
        throw new ToolError(`${name}: ${why(err, launch)}${added.length ? ` (Added before it: ${added.join(', ')}.)` : ''}`);
      }
      try {
        const tools = await offered(live.client);
        await this.secrets.open();
        const id = randomUUID();
        const unique = slug(name, new Set(this.rows().map((r) => r.name)));
        this.db.exec('BEGIN');
        try {
          this.db
            .prepare('INSERT INTO connectors (id, name, kind, target, enabled, tools, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
            .run(id, unique, 'url' in launch ? 'remote' : 'local', shown(launch), JSON.stringify(tools), new Date().toISOString());
          this.secrets.set(`connector:${id}`, JSON.stringify(launch));
          this.db.exec('COMMIT');
        } catch (err) {
          this.db.exec('ROLLBACK');
          throw err;
        }
        added.push(unique);
        this.track(id, Promise.resolve(live));
      } catch (err) {
        await live.stop();
        throw err;
      }
    }
    return this.list();
  }

  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    const changed = Number(this.db.prepare('UPDATE connectors SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id).changes) > 0;
    if (!enabled) await this.stop(id);
    return changed;
  }

  /** Starts it again and asks what it offers now. A failure is noted on the connector. */
  async refresh(id: string): Promise<boolean> {
    if (!this.rows().some((r) => r.id === id)) return false;
    await this.stop(id);
    await this.connection(id).catch(() => undefined);
    return true;
  }

  async delete(id: string): Promise<boolean> {
    await this.stop(id);
    this.secrets.delete(`connector:${id}`);
    this.errors.delete(id);
    return Number(this.db.prepare('DELETE FROM connectors WHERE id = ?').run(id).changes) > 0;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.idle);
    await Promise.all([...this.live.keys()].map((id) => this.stop(id)));
  }

  /** One line per connector that is on, for the description of `load_tools`. */
  packs(): string[] {
    return this.enabled().map((r) => {
      const names = known(r).map((t) => t.name);
      const some: string[] = [];
      for (const n of names) if (some.join(', ').length + n.length < 160) some.push(n);
      return `${r.name} (connector: ${some.join(', ')}${some.length < names.length ? ` and ${names.length - some.length} more` : ''})`;
    });
  }

  /** Picks tools of a connector. A big one only gives a list, until the model names what it wants. */
  choose(pack: string, only?: string[]): { load: string[]; text: string } {
    const row = this.enabled().find((r) => r.name === pack);
    if (!row) throw new ToolError(`There is no pack called ${pack}.`);
    const all = toolNames(row).map((name, i) => ({ name, short: name.slice(row.name.length + 2), tool: known(row)[i]! }));
    const picked = only?.length ? all.filter((t) => only.some((o) => [t.name, t.short, t.tool.name].includes(o))) : all;
    if (!picked.length) throw new ToolError(`${pack} has none of those tools. It has: ${all.map((t) => t.short).join(', ') || 'nothing'}.`);
    if (!only?.length && row.tools.length > WHOLE) {
      const list = all.map((t) => `- ${t.short}: ${firstLine(t.tool.description ?? '')}`).join('\n');
      return { load: [], text: `${pack} has many tools. Call load_tools again with "tools" set to the few you need:\n${list}` };
    }
    return { load: picked.map((t) => t.name), text: `Loaded: ${picked.map((t) => t.name).join(', ')}.` };
  }

  find(name: string): Tool | undefined {
    const row = this.enabled().find((r) => name.startsWith(`${r.name}__`));
    const at = row ? toolNames(row).indexOf(name) : -1;
    return row && at >= 0 ? this.tool(row, known(row)[at]!, name) : undefined;
  }

  private tool(row: Row, t: Known, name: string): Tool {
    const { $schema: _, ...schema } = t.inputSchema as Record<string, unknown>;
    return {
      name,
      pack: 'connector',
      group: 'connector',
      description: (t.description ?? t.title ?? t.name).slice(0, 1000),
      // Checked by the server itself, which knows its own rules best.
      unchecked: true,
      parameters: Type.Unsafe<Record<string, unknown>>({ properties: {}, ...schema, type: 'object' }),
      prepare: async (args, ctx) => ({
        title: `${row.name}: ${t.title ?? t.annotations?.title ?? t.name.replace(/[_-]+/g, ' ')}`.slice(0, 100),
        approval: approval(row, t, args as Record<string, unknown>),
        run: () => this.call(row, t.name, args as Record<string, unknown>, ctx),
      }),
    };
  }

  private async call(row: Row, tool: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const live = await orStop(this.connection(row.id), ctx.signal);
    live.busy++;
    let result: CallToolResult;
    try {
      result = await live.client.callTool({ name: tool, arguments: args }, { signal: ctx.signal, timeout: CALL_MS, onprogress: () => undefined, resetTimeoutOnProgress: true });
    } catch (err) {
      ctx.signal.throwIfAborted();
      throw new ToolError(`${row.name} did not do this: ${err instanceof Error ? err.message.slice(0, 1000) : 'unknown error'}`);
    } finally {
      live.busy--;
      live.used = Date.now();
    }
    return readable(result, row.name, ctx);
  }

  /** The running server, started if need be. */
  private connection(id: string): Promise<Live> {
    return this.live.get(id) ?? this.track(id, this.launch(id));
  }

  private async launch(id: string): Promise<Live> {
    const saved = await this.secrets.get(`connector:${id}`);
    if (!saved || this.closed) throw new ToolError('This connector is gone.');
    const launch = JSON.parse(saved) as Launch;
    const live = await connect(launch).catch((err) => Promise.reject(new ToolError(why(err, launch))));
    try {
      this.db.prepare('UPDATE connectors SET tools = ? WHERE id = ?').run(JSON.stringify(await offered(live.client)), id);
    } catch (err) {
      await live.stop();
      throw err;
    }
    return live;
  }

  /** Remembers a server for as long as it runs. */
  private track(id: string, starting: Promise<Live>): Promise<Live> {
    this.live.set(id, starting);
    const forget = () => void (this.live.get(id) === starting && this.live.delete(id));
    starting.then(
      (live) => {
        this.errors.delete(id);
        live.client.onclose = forget;
      },
      (err) => {
        this.errors.set(id, err instanceof Error ? err.message : 'It did not start.');
        forget();
      },
    );
    return starting;
  }

  private async stop(id: string): Promise<void> {
    const running = this.live.get(id);
    this.live.delete(id);
    await (await running?.catch(() => undefined))?.stop();
  }

  private async stopIdle(): Promise<void> {
    for (const [id, running] of this.live) {
      const live = await running.catch(() => undefined);
      if (live && !live.busy && Date.now() - live.used > IDLE_MS) await this.stop(id);
    }
  }

  private rows(): Row[] {
    return this.db.prepare('SELECT * FROM connectors ORDER BY created_at, rowid').all() as unknown as Row[];
  }

  private enabled(): Row[] {
    return this.rows().filter((r) => r.enabled === 1);
  }
}

const known = (row: Row) => JSON.parse(row.tools) as Known[];

/** The names the model uses, in the order of the tools. */
function toolNames(row: Row): string[] {
  const used = new Set<string>();
  return known(row).map((t) => {
    const full = `${row.name}__${t.name.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 64);
    let name = full;
    for (let n = 2; used.has(name); n++) name = `${full.slice(0, 61)}_${n}`;
    used.add(name);
    return name;
  });
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0]!.replace(/(?<=\w[.!?])\s.*$/, '');
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

async function offered(client: Client): Promise<Known[]> {
  if (!client.getServerCapabilities()?.tools) return [];
  const { tools } = await client.listTools(undefined, { timeout: 60_000 });
  return tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, inputSchema, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(annotations ? { annotations } : {}) }));
}

async function readable(result: CallToolResult, name: string, ctx: ToolContext): Promise<ToolResult> {
  const text: string[] = [];
  const images: string[] = [];
  const files: NonNullable<ToolResult['files']> = [];
  for (const c of result.content ?? []) {
    if (c.type === 'text') text.push(c.text);
    else if (c.type === 'resource_link') text.push(`${c.name}: ${c.uri}`);
    else if (c.type === 'resource') text.push('text' in c.resource ? c.resource.text : `[A file that cannot be shown as text: ${c.resource.uri}]`);
    else if (c.type === 'image' && /^image\/(?:png|jpeg|gif|webp)$/.test(c.mimeType) && images.length < 4) {
      images.push(`data:${c.mimeType};base64,${c.data}`);
      if (c.mimeType !== 'image/png') continue;
      const bytes = Buffer.from(c.data, 'base64');
      files.push(fileRef({ path: `attachments/${await keepPicture(ctx.workspace.attachments, name, bytes)}` }, bytes.length));
    } else text.push(`[Something that cannot be shown here: ${c.type}]`);
  }
  if (!text.length && result.structuredContent) text.push(JSON.stringify(result.structuredContent, null, 1));
  if (images.length) text.push(ctx.canSee() ? '[The picture follows.]' : '[There is a picture, but you cannot see pictures with this model.]');
  let said = text.join('\n') || '[No output]';
  if (said.length > MAX_TEXT) said = `${said.slice(0, MAX_TEXT)}\n[… ${said.length - MAX_TEXT} more characters left out. Ask for less at a time.]`;
  if (result.isError) throw new ToolError(said);
  ctx.web.links.addFound(said);
  return { text: said, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
}

/** Names are written like delete_repo or sendMessage. */
const GRAVE = /(?:^|[_\W])(?:delete|remove|drop|destroy|purge|wipe|erase|send|publish|post|deploy|merge|push|pay|buy|purchase|transfer|order|refund|invite|share)(?![a-z])/i;

/** Ask mode asks about every call. What a server says about its tools is only a hint: it makes
 * Hermione more careful, or lets Auto skip the check for reading things on this computer. */
export function approval(row: Pick<Row, 'name' | 'kind' | 'target'>, t: Pick<Known, 'name' | 'annotations'>, args: Record<string, unknown>): Approval {
  const a = t.annotations ?? {};
  const grave = a.readOnlyHint !== true && (a.destructiveHint === true || GRAVE.test(t.name.replace(/([a-z])([A-Z])/g, '$1_$2')));
  const preview = Object.keys(args).length ? JSON.stringify(args, null, 2) : undefined;
  return {
    reason: `${grave ? 'Careful: this may delete, change or send something. ' : ''}${row.kind === 'remote' ? `What is below goes to ${new URL(row.target).host}, a connector you added.` : 'This uses a connector you added. It runs with your permissions.'}`,
    ...(preview ? { preview } : {}),
    key: `connector:${row.name}:${t.name}${grave ? `:${preview ?? ''}` : ''}`,
    risk: grave ? 'high' : a.readOnlyHint === true && a.openWorldHint === false && row.kind === 'local' ? 'low' : 'check',
  };
}

function orStop<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
