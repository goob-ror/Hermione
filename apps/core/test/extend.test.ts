import type { Connector } from '@hermione/protocol';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.ts';
import { approval, Connectors } from '../src/extend/connectors.ts';
import { Skills, skillTool } from '../src/extend/skills.ts';
import { parseSource, shown, slug, words } from '../src/extend/source.ts';
import { Secrets } from '../src/secrets.ts';
import { Changes } from '../src/tools/changes.ts';
import { definitions, prepareCall } from '../src/tools/registry.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { Workspace } from '../src/tools/workspace.ts';
import { KnownLinks } from '../src/web/links.ts';
// @ts-expect-error: plain JavaScript, because it also runs as a program
import { answer } from './fake-mcp.mjs';
import { auth, fakeKeyring, makeApp } from './helpers.ts';

const FAKE = join(import.meta.dirname, 'fake-mcp.mjs');
const COMMAND = `"${process.execPath}" "${FAKE}"`;
const KEY = 'sk-very-secret-0123456789';

describe('what the user pastes', () => {
  const one = (source: string, keys?: string) => parseSource(source, keys)[0]!;

  it('may be a command, an address or JSON', () => {
    expect(one('npx -y @modelcontextprotocol/server-filesystem "C:\\My Files"')).toEqual({
      name: 'filesystem',
      launch: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\My Files'], env: {} },
    });
    expect(one('uvx mcp-server-git@latest').name).toBe('git');
    expect(one('"C:\\Program Files\\Photo\\photo-mcp.exe" --stdio')).toMatchObject({ name: 'photo', launch: { command: 'C:\\Program Files\\Photo\\photo-mcp.exe' } });
    expect(one('https://mcp.notion.com/mcp')).toEqual({ name: 'notion', launch: { url: 'https://mcp.notion.com/mcp', headers: {} } });
    expect(one('http://127.0.0.1:3845/mcp').name).toBe('local-3845');

    const block = { github: { command: 'docker', args: ['run', '-i', 'x/github'], env: { TOKEN: 'a' } }, docs: { type: 'http', url: 'https://d.test/mcp', headers: { 'X-Key': 'b' } } };
    expect(parseSource(JSON.stringify({ mcpServers: block })).map((f) => f.name)).toEqual(['github', 'docs']);
    expect(one(JSON.stringify(block).slice(1, -1) + ',').launch).toMatchObject({ command: 'docker', env: { TOKEN: 'a' } });
    expect(one('{"command":"uvx","args":["mcp-time"]}').name).toBe('time');
  });

  it('is refused with a reason when it makes no sense', () => {
    for (const bad of ['{"mcpServers": {"a": {"comm', '{"a": {"x": 1}}', '{}', 'ftp://x/y', '{"a":{"url":"file:///etc/passwd"}}']) expect(() => parseSource(bad), bad).toThrow();
    expect(() => parseSource('npx x', 'just-a-key')).toThrow(/NAME=value/);
  });

  it('takes keys for both kinds', () => {
    expect(one('https://x.test/mcp', KEY).launch).toMatchObject({ headers: { Authorization: `Bearer ${KEY}` } });
    expect(one('https://x.test/mcp', 'Basic abc').launch).toMatchObject({ headers: { Authorization: 'Basic abc' } });
    expect(one('npx x', `A=1\nexport B="two words"`).launch).toMatchObject({ env: { A: '1', B: 'two words' } });
  });

  it('is shown without its keys', () => {
    const all = [
      shown({ command: 'x', args: ['--api-key', 'hunter2', '--token=hunter2', KEY, 'postgres://me:hunter2@db/x', 'ok'], env: { K: 'hunter2' } }),
      shown({ url: 'https://x.test/mcp/a1b2c3d4e5f6a7b8c9d0e1f2?key=hunter2', headers: { Authorization: 'hunter2' } }),
    ];
    for (const s of all) expect(s).not.toMatch(/hunter2|secret|a1b2c3/);
    expect(all[0]).toMatch(/ok$/);
  });

  it('gets a name that is safe and free', () => {
    expect(slug('My Files!', new Set())).toBe('my-files');
    expect(slug('git', new Set(['git', 'git-2']))).toBe('git-3');
    expect(slug('日本', new Set())).toBe('connector');
    expect(words(`a "b c" d'e f'g`)).toEqual(['a', 'b c', 'de fg']);
  });
});

describe('asking', () => {
  const ask = (name: string, annotations = {}, kind: 'local' | 'remote' = 'local') => approval({ name: 'x', kind, target: 'https://x.test/mcp' }, { name, annotations }, { a: 1 });

  it('always happens for what may do harm, whatever the mode', () => {
    for (const n of ['delete_repo', 'sendMessage', 'create-and-send', 'merge_pull_request', 'REMOVE_USER', 'order']) expect(ask(n).risk, n).toBe('high');
    for (const n of ['list_senders', 'get_order_status_x', 'create_issue', 'reorder']) expect(ask(n, { readOnlyHint: n !== 'create_issue' && n !== 'reorder' }).risk, n).toBe('check');
    expect(ask('tidy', { destructiveHint: true }).risk).toBe('high');
    // "Always allow" of such a step covers the same thing only.
    expect(ask('delete_repo').key).toContain('"a": 1');
    expect(ask('create_issue').key).not.toContain('"a"');
  });

  it('is skipped in Auto only for reading on this computer', () => {
    expect(ask('read', { readOnlyHint: true, openWorldHint: false }).risk).toBe('low');
    expect(ask('read', { readOnlyHint: true }).risk).toBe('check');
    expect(ask('read', { readOnlyHint: true, openWorldHint: false }, 'remote').risk).toBe('check');
  });
});

describe('connectors', () => {
  let cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
  });

  async function setup(db: Db = openDb(':memory:'), ring = fakeKeyring()) {
    const secrets = new Secrets(db, ring);
    await secrets.open();
    const connectors = new Connectors(db, secrets);
    cleanup.push(() => connectors.close());
    const data = mkdtempSync(join(tmpdir(), 'hermione-mcp-'));
    const stop = new AbortController();
    const loaded = new Set<string>();
    const ctx: ToolContext = {
      workspace: new Workspace(data, 's1', data),
      changes: new Changes(db, 't1'),
      seen: new Map(),
      signal: stop.signal,
      loadPack: () => undefined,
      canSee: () => true,
      web: { links: new KnownLinks(), pages: new Map(), ownPorts: new Set() },
      more: {
        find: (n) => connectors.find(n),
        load: (pack, only) => {
          const { load, text } = connectors.choose(pack, only);
          for (const n of load) loaded.add(n);
          return text;
        },
      },
    };
    const call = async (name: string, args: object = {}) => (await prepareCall(name, JSON.stringify(args), ctx)).run();
    return { db, ring, connectors, ctx, call, loaded, stop, data };
  }

  it('offer their tools only when asked for', async () => {
    const { connectors, call, loaded } = await setup();
    await connectors.add(COMMAND);
    const defs = () => definitions(new Set(), { connectors: connectors.packs(), tools: [...loaded].flatMap((n) => connectors.find(n) ?? []) });
    const names = () => defs().map((d) => d.function.name);
    expect(names().some((n) => n.startsWith('fake__'))).toBe(false);
    expect(defs().find((d) => d.function.name === 'load_tools')!.function.description).toContain('fake (connector: add, delete_note');
    expect((await call('load_tools', { pack: 'fake' })).text).toContain('fake__add');
    expect(names()).toContain('fake__add');
    expect(defs().find((d) => d.function.name === 'fake__add')!.function.parameters).toEqual({ type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } });
    expect((await call('fake__add', { a: 2, b: 3 })).text).toBe('5');
    await expect(call('load_tools', { pack: 'nope' })).rejects.toThrow(/no pack/);
  });

  it('with many tools list them first', async () => {
    const { connectors, call, loaded } = await setup();
    await connectors.add(COMMAND, 'MANY=1');
    const { text } = await call('load_tools', { pack: 'fake' });
    expect(loaded.size).toBe(0);
    expect(text).toContain('- many_7: Does thing number 7.\n');
    await call('load_tools', { pack: 'fake', tools: ['many_7', 'fake__add'] });
    expect([...loaded].sort()).toEqual(['fake__add', 'fake__many_7']);
  });

  it('get the keys they were given and no others, sealed in the database', async () => {
    process.env.HERMIONE_TEST_SECRET = 'no';
    cleanup.push(() => delete process.env.HERMIONE_TEST_SECRET);
    const { db, connectors, call } = await setup();
    await connectors.add(COMMAND, `MY_KEY=${KEY}`);
    expect(JSON.parse((await call('fake__env')).text)).toMatchObject({ mine: KEY });
    expect((await call('fake__env')).text).not.toContain('leaked');
    expect(JSON.stringify([connectors.list(), db.prepare('SELECT * FROM connectors').all(), db.prepare('SELECT * FROM secrets').all()])).not.toContain(KEY);
  });

  it('start by themselves after a restart, and stop when switched off', async () => {
    const first = await setup();
    const [c] = await first.connectors.add(COMMAND);
    await first.connectors.close();
    const { connectors, call } = await setup(first.db, first.ring);
    const { pid } = JSON.parse((await call('fake__env')).text) as { pid: number };
    expect(() => process.kill(pid, 0)).not.toThrow();
    await connectors.setEnabled(c!.id, false);
    await expect.poll(() => { try { return process.kill(pid, 0); } catch { return false; } }, { timeout: 5000 }).toBe(false);
    expect(connectors.packs()).toEqual([]);
    await expect(call('fake__add', { a: 1, b: 1 })).rejects.toThrow(/no tool called/);
    await connectors.delete(c!.id);
    expect(connectors.list()).toEqual([]);
    expect(first.db.prepare('SELECT COUNT(*) AS n FROM secrets').get()).toEqual({ n: 0 });
  });

  it('come back after they crash', async () => {
    const { connectors, call } = await setup();
    await connectors.add(COMMAND);
    const { pid } = JSON.parse((await call('fake__env')).text) as { pid: number };
    process.kill(pid, 'SIGKILL');
    await expect.poll(() => call('fake__add', { a: 1, b: 1 }).then((r) => r.text, () => ''), { timeout: 5000 }).toBe('2');
  });

  it('pass on pictures and errors, and can be stopped', async () => {
    const { connectors, call, stop, data } = await setup();
    await connectors.add(COMMAND);
    const shot = await call('fake__picture');
    expect(shot.images![0]).toMatch(/^data:image\/png;base64,/);
    expect(existsSync(join(data, 'attachments', 's1', shot.files![0]!.name))).toBe(true);
    await expect(call('fake__fail')).rejects.toThrow('closed on Sundays');
    const waiting = call('fake__wait');
    setTimeout(() => stop.abort(new Error('stopped')), 100);
    await expect(waiting).rejects.toThrow('stopped');
  });

  it('that do not work are not kept, and the reason is told', async () => {
    const { connectors } = await setup();
    await expect(connectors.add(COMMAND, 'BROKEN=1')).rejects.toThrow(/MY_KEY is missing/);
    await expect(connectors.add('no-such-program-here --x')).rejects.toThrow(/was not found/);
    await expect(connectors.add('http://127.0.0.1:9/mcp')).rejects.toThrow(/Nothing usable answered/);
    expect(connectors.list()).toEqual([]);
  });

  it('on the web work with a key', async () => {
    const server: Server = createServer(async (req: IncomingMessage, res) => {
      if (req.headers.authorization !== `Bearer ${KEY}`) return void res.writeHead(401).end();
      if (req.method !== 'POST') return void res.writeHead(405).end();
      let body = '';
      for await (const d of req) body += d;
      const a = answer(JSON.parse(body));
      if (!a) return void res.writeHead(202).end();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(a));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => server.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const { connectors, call } = await setup();
    await expect(connectors.add(url)).rejects.toThrow(/sign in/);
    await expect(connectors.add(url, 'wrong')).rejects.toThrow(/refused the key/);
    const [c] = await connectors.add(url, KEY);
    expect(c).toMatchObject({ kind: 'remote', target: url });
    expect((await call(`${c!.name}__add`, { a: 4, b: 5 })).text).toBe('9');
  });

  it('can be managed through the API', async () => {
    const { app } = await makeApp();
    cleanup.push(() => app.close());
    const send = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, headers: auth, ...(payload ? { payload } : {}) });
    const [c] = (await send('POST', '/v1/connectors', { source: COMMAND })).json<Connector[]>();
    expect(c!.tools[0]).toEqual({ name: 'add', description: 'Adds two numbers.' });
    expect((await send('PATCH', `/v1/connectors/${c!.id}`, { enabled: false })).json()[0].enabled).toBe(false);
    expect((await send('POST', `/v1/connectors/${c!.id}/refresh`)).json()[0].error).toBeUndefined();
    expect((await send('DELETE', `/v1/connectors/${c!.id}`)).json()).toEqual([]);
    expect((await send('DELETE', `/v1/connectors/${c!.id}`)).statusCode).toBe(404);
    const bad = await send('POST', '/v1/connectors', { source: 'no-such-program-here' });
    expect([bad.statusCode, bad.json().message]).toEqual([400, expect.stringContaining('was not found')]);
  });
});

describe('skills', () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'hermione-skills-'));
    const other = join(root, 'other');
    const put = (name: string, text: string) => {
      mkdirSync(join(other, name), { recursive: true });
      writeFileSync(join(other, name, 'SKILL.md'), text);
    };
    writeFileSync(join(root, 'private.txt'), 'private');
    return { root, other, put, skills: new Skills(openDb(':memory:'), join(root, 'data'), [other, join(root, 'missing')]) };
  }

  it('of her own are on, those of other programs are off until chosen', async () => {
    const { put, skills } = setup();
    put('tea', '---\r\nname: tea\r\ndescription: Make tea: green, black.\r\n---\r\nBoil water.');
    put('broken', 'no header');
    await skills.add({ name: 'Weekly Report!', description: 'Use for "weekly": reports', instructions: 'Keep it short.' });
    const list = await skills.list();
    expect(list.map((s) => [s.name, s.description, s.from, s.enabled])).toEqual([
      ['weekly-report', 'Use for "weekly": reports', 'own', true],
      ['tea', 'Make tea: green, black.', 'found', false],
    ]);
    await skills.setEnabled(list[1]!.id, true);
    expect((await skills.enabled()).map((s) => s.name)).toEqual(['weekly-report', 'tea']);
    await expect(skills.add({ name: 'weekly report', description: 'x', instructions: 'x' })).rejects.toThrow(/already/);
    await expect(skills.add({ name: '../..', description: 'x', instructions: 'x' })).rejects.toThrow(/another name/);
    expect(await skills.delete(list[1]!.id)).toBe(false);
    expect(await skills.delete(list[0]!.id)).toBe(true);
    expect(existsSync(list[0]!.folder)).toBe(false);
  });

  it('are read when needed, and nothing outside their folder', async () => {
    const { other, put, skills } = setup();
    put('tea', '---\nname: tea\ndescription: Make tea.\n---\nBoil water. See times.md.');
    writeFileSync(join(other, 'tea', 'times.md'), 'Green: 2 minutes.');
    await skills.setEnabled((await skills.list())[0]!.id, true);
    const t = skillTool(await skills.enabled());
    expect(t.description).toContain('- tea: Make tea.');
    const use = async (args: object) => (await t.prepare(args, {} as ToolContext)).run();
    expect((await use({ name: '/tea' })).text).toMatch(/^Boil water[\s\S]*times\.md\]$/);
    expect((await use({ name: 'tea', file: 'times.md' })).text).toBe('Green: 2 minutes.');
    await expect(use({ name: 'tea', file: '../../private.txt' })).rejects.toThrow(/no file/);
    await expect(use({ name: 'coffee' })).rejects.toThrow(/There are: tea/);
  });

  it('keep the request small, however many there are', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: `${i}`, name: `s${i}`, description: 'x'.repeat(900), from: 'own' as const, folder: '/', enabled: true }));
    expect(skillTool(many).description.length).toBeLessThan(7000);
  });
});
