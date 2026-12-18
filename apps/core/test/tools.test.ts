import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { findBrowser, guarded } from '../src/documents/render.ts';
import { readDocument } from '../src/documents/read.ts';
import { makeDocx, makePptx, makeXlsx } from '../src/documents/write.ts';
import { openDb } from '../src/db.ts';
import { Changes } from '../src/tools/changes.ts';
import { page } from '../src/tools/files.ts';
import { definitions, prepareCall } from '../src/tools/registry.ts';
import { cleanEnv } from '../src/tools/shell.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { KnownLinks } from '../src/web/links.ts';
import { checkFolder, defaultFolder, Workspace } from '../src/tools/workspace.ts';

let root: string;
let data: string;
let folder: string;
let ctx: ToolContext;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hermione-test-')));
  data = join(root, 'data');
  folder = join(root, 'project');
  mkdirSync(join(data, 'attachments', 's1'), { recursive: true });
  mkdirSync(join(folder, 'src'), { recursive: true });
  writeFileSync(join(data, 'token'), 'secret-token');
  writeFileSync(join(root, 'outside.txt'), 'outside');
  writeFileSync(join(data, 'attachments', 's1', 'note.txt'), 'attached text');
  writeFileSync(join(folder, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(folder, 'src', 'b.ts'), 'export const two = 2;\r\nexport const three = 3;\r\n');
  ctx = {
    workspace: new Workspace(folder, 's1', data),
    changes: new Changes(openDb(':memory:'), 't1'),
    seen: new Map(),
    signal: new AbortController().signal,
    loadPack: () => undefined,
    canSee: () => true,
    web: { links: new KnownLinks(), pages: new Map(), ownPorts: new Set([7420, 5173]) },
  };
});

const call = async (name: string, args: object) => (await prepareCall(name, JSON.stringify(args), ctx)).run();
const read = (p: string) => readFileSync(join(folder, p), 'utf8');

describe('workspace', () => {
  it('keeps file tools inside the folder', async () => {
    const outside = [join(root, 'outside.txt'), '../outside.txt', 'src/../../outside.txt', join(data, 'token'), 'attachments/../../../token', '../project-other/x'];
    for (const path of outside) await expect(ctx.workspace.locate(path), path).rejects.toThrow(/outside/);
    await expect(ctx.workspace.locate('a.txt')).resolves.toMatchObject({ path: 'a.txt' });
    await expect(ctx.workspace.locate(join(folder, 'new', 'deep.txt'), 'write')).resolves.toMatchObject({ path: 'new/deep.txt' });
  });

  it('does not follow a link out of the folder', async () => {
    // A junction needs no special rights on Windows.
    symlinkSync(data, join(folder, 'link'), 'junction');
    await expect(ctx.workspace.locate('link/token')).rejects.toThrow(/outside/);
    await expect(ctx.workspace.locate('link/new.txt', 'write')).rejects.toThrow(/outside/);
    const found = await call('fs_search', { text: 'secret-token' });
    expect(found.text).toBe('No matches.');
  });

  it("never reaches Hermione's own data, even from a folder around it", async () => {
    const around = new Workspace(root, 's1', data);
    await expect(around.locate('data/token')).rejects.toThrow(/off limits/);
    await expect(checkFolder(data, data)).rejects.toThrow(/own data/);
    await expect(checkFolder(join(data, 'attachments'), data)).rejects.toThrow(/own data/);
    await expect(checkFolder('project', data)).rejects.toThrow(/full path/);
    await expect(checkFolder(join(root, 'nope'), data)).rejects.toThrow(/does not exist/);
    await expect(checkFolder(`"${folder}"`, data)).resolves.toBe(folder);
    const own = defaultFolder(data);
    await expect(new Workspace(own, 's1', data).locate('x.txt')).resolves.toMatchObject({ path: 'x.txt' });
  });

  it('reads attachments but does not change them', async () => {
    expect((await call('fs_read', { path: 'attachments/note.txt' })).text).toContain('attached text');
    await expect(prepareCall('fs_write', '{"path":"attachments/note.txt","content":"x"}', ctx)).rejects.toThrow(/read only/);
  });
});

describe('file tools', () => {
  it('lists, reads and searches', async () => {
    expect((await call('fs_list', {})).text.split('\n')).toEqual(['a.txt', 'src/']);
    expect((await call('fs_list', { recursive: true })).text).toContain('src/b.ts');
    expect((await call('fs_read', { path: 'a.txt', offset: '2', limit: 1 })).text).toBe('two\n[Lines 2-2 of 4. Continue with offset 3.]');
    expect((await call('fs_search', { text: 'TWO' })).text.split('\n')).toEqual(['a.txt:2: two', 'src/b.ts:1: export const two = 2;']);
    expect((await call('fs_search', { name: '.ts' })).text).toBe('src/b.ts');
  });

  it('asks before reading files that may hold secrets, and leaves them out of searches', async () => {
    writeFileSync(join(folder, '.env'), 'API=two');
    writeFileSync(join(folder, '.env.example'), 'API=');
    expect((await prepareCall('fs_read', '{"path":".env"}', ctx)).approval).toBeDefined();
    expect((await prepareCall('fs_read', '{"path":".env.example"}', ctx)).approval).toBeUndefined();
    expect((await call('fs_search', { text: 'API=two' })).text).toBe('No matches.');
  });

  it('only edits what it has read, as it is now', async () => {
    const edit = { path: 'a.txt', old: 'two', new: '2' };
    await expect(call('fs_edit', edit)).rejects.toThrow(/Read a.txt/);
    await call('fs_read', { path: 'a.txt' });
    writeFileSync(join(folder, 'a.txt'), 'one\ntwo\nfour\n');
    await expect(call('fs_edit', edit)).rejects.toThrow(/changed since/);
    await call('fs_read', { path: 'a.txt' });
    const ready = await prepareCall('fs_edit', JSON.stringify(edit), ctx);
    expect(ready.approval?.preview).toContain('-two\n+2');
    expect(read('a.txt')).toContain('two'); // nothing happens before the yes
    // Changed while waiting for the yes: not overwritten.
    writeFileSync(join(folder, 'a.txt'), 'mine');
    await expect(ready.run()).rejects.toThrow(/in the meantime/);
    expect(read('a.txt')).toBe('mine');
  });

  it('keeps Windows line endings and refuses unclear edits', async () => {
    await call('fs_read', { path: 'src/b.ts' });
    await expect(call('fs_edit', { path: 'src/b.ts', old: 'export', new: 'x' })).rejects.toThrow(/2 times/);
    await expect(call('fs_edit', { path: 'src/b.ts', old: 'nothing like it', new: 'x' })).rejects.toThrow(/not in/);
    await call('fs_edit', { path: 'src/b.ts', old: 'two = 2;\nexport const three', new: 'two = 2;\nexport const drei' });
    expect(read('src/b.ts')).toBe('export const two = 2;\r\nexport const drei = 3;\r\n');
  });

  it('undoes a turn, except files edited since', async () => {
    await call('fs_read', { path: 'a.txt' });
    await call('fs_edit', { path: 'a.txt', old: 'one', new: '1' });
    await call('fs_edit', { path: 'a.txt', old: 'two', new: '2' });
    await call('fs_write', { path: 'new/c.txt', content: 'hi\n' });
    await call('fs_write', { path: 'd.txt', content: 'd' });
    expect(ctx.changes.list()).toMatchObject([
      { path: 'a.txt', created: false, added: 2, removed: 2 },
      { path: 'new/c.txt', created: true, added: 1 },
      { path: 'd.txt', created: true },
    ]);
    writeFileSync(join(folder, 'd.txt'), 'mine now');
    expect(await ctx.changes.undo()).toEqual({ restored: ['a.txt', 'new/c.txt'], skipped: ['d.txt'] });
    expect(read('a.txt')).toBe('one\ntwo\nthree\n');
    expect(() => read('new/c.txt')).toThrow();
    expect(read('d.txt')).toBe('mine now');
  });

  it('explains wrong calls so the model can correct them', async () => {
    await expect(prepareCall('fs_reed', '{}', ctx)).rejects.toThrow(/no tool called/);
    await expect(prepareCall('fs_read', '{"path":', ctx)).rejects.toThrow(/not valid JSON/);
    await expect(prepareCall('fs_read', '{}', ctx)).rejects.toThrow(/path/);
  });

  it('says where a missing file is', async () => {
    await expect(call('fs_read', { path: 'attachments/B.ts' })).rejects.toThrow(/no file attachments\/B.ts. Found instead: src\/b.ts/);
    await expect(call('fs_read', { path: 'note.txt' })).rejects.toThrow(/Found instead: attachments\/note.txt/);
  });

  it('pages long text', () => {
    const text = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n');
    expect(page(text)).toMatch(/Continue with offset 2001/);
    expect(page(text, 9999)).toMatch(/nothing at line/);
    expect(page('x'.repeat(50_000))).toMatch(/line cut/);
  });
});

describe('shell', () => {
  it('always asks, and shows the exact command', async () => {
    const ready = await prepareCall('shell_run', '{"command":"echo hi"}', ctx);
    expect(ready.approval?.preview).toBe('echo hi');
  });

  it('runs in the folder and reports the exit code', async () => {
    const where = process.platform === 'win32' ? '(Get-Location).Path; Write-Output "é ✓"' : 'pwd; echo "é ✓"';
    const ok = await call('shell_run', { command: where });
    expect(ok.text).toContain(folder);
    expect(ok.text).toContain('é ✓');
    expect(ok.text).toContain('Exit code 0');
    expect((await call('shell_run', { command: 'exit 3' })).text).toContain('Exit code 3');
  });

  it('stops everything it started at the timeout', async () => {
    const began = Date.now();
    const r = await call('shell_run', { command: `node -e "setInterval(() => {}, 1000)"`, timeout: 2 });
    expect(r.text).toContain('Stopped after 2 seconds');
    expect(Date.now() - began).toBeLessThan(25_000); // a busy computer can take long to start and stop programs
  }, 40_000);

  it('does not pass secrets on', () => {
    expect(cleanEnv({ PATH: 'p', OPENAI_API_KEY: 'x', HERMIONE_DATA_DIR: 'd', GH_TOKEN: 't' })).toEqual({ PATH: 'p' });
  });
});

describe('documents', () => {
  const md = `# Quarterly report\n\nSales **rose** by 12% & costs _fell_.\n\n- First\n  - Nested\n- Second\n\n1. One\n2. Two\n\n| Region | Sales |\n| --- | --- |\n| North | 1,200 |\n| São Paulo | 900 |\n\n> Quoted\n\n\`\`\`\ncode here\n\`\`\``;
  const save = (name: string, bytes: Uint8Array) => {
    writeFileSync(join(folder, name), bytes);
    return readDocument(join(folder, name));
  };

  it('writes and reads Word files', async () => {
    const text = await save('r.docx', await makeDocx(md));
    expect(text).toContain('# Quarterly report');
    expect(text).toContain('**rose**');
    expect(text).toContain('costs _fell_');
    expect(text).toMatch(/Region.*Sales.*\n\| --- \| --- \|\n\| North \| 1,200 \|\n\| São Paulo \| 900 \|/);
    expect(text).toMatch(/1\.\s+One/);
  });

  it('writes and reads Excel files, formulas included', async () => {
    const text = await save('r.xlsx', makeXlsx([{ name: 'A/B', rows: [['Item', 'Price'], ['Tea & <milk>', 2.5], ['', null], ['Sum', '=SUM(B2:B3)'], [true, 'a|b']] }, { name: 'A/B', rows: [] }]));
    expect(text).toContain('## Sheet: A B');
    expect(text).toContain('| Tea & <milk> | 2.5 |');
    expect(text).toContain('| TRUE | a\\|b |');
    expect(text).toContain('## Sheet: A B 2\n\n[Empty sheet]');
  });

  it('writes and reads PowerPoint files', async () => {
    const text = await save(
      'r.pptx',
      await makePptx([
        { title: 'Plans', subtitle: 'For 2027' },
        { title: 'Numbers', bullets: ['Up 5%', 'Calm & steady'], table: [['A', 'B'], ['1', '2']], notes: 'Say hello' },
      ]),
    );
    expect(text).toContain('## Slide 1\n\nPlans\n\nFor 2027');
    expect(text).toContain('Calm & steady');
    expect(text).toContain('| A | B |');
    expect(text).toContain('Notes: Say hello');
  });

  it('reports damaged files instead of crashing', async () => {
    await expect(save('bad.docx', Buffer.from('not a zip'))).rejects.toThrow(/could not be read/);
    await expect(save('bad.pdf', Buffer.from('%PDF-1.4 nope'))).rejects.toThrow(/could not be read/);
  });

  it.skipIf(!findBrowser())(
    'makes PDFs and pictures, without web or local resources',
    async () => {
      writeFileSync(join(folder, 'secret.txt'), 'LOCAL-SECRET');
      const url = `file:///${join(folder, 'secret.txt').replace(/\\/g, '/')}`;
      const html = `<meta http-equiv="refresh" content="0;url=${url}"><h1>Poster</h1><iframe src="${url}"></iframe><script>document.body.append('SCRIPT-RAN')</script>`;
      await call('doc_design', { path: 'p.pdf', html });
      const text = await readDocument(join(folder, 'p.pdf'));
      expect(text).toContain('Poster');
      expect(text).not.toMatch(/LOCAL-SECRET|SCRIPT-RAN/);
      await call('doc_create', { path: 'r.pdf', markdown: md });
      expect(await readDocument(join(folder, 'r.pdf'))).toContain('Quarterly report');
      await call('doc_design', { path: 'p.png', html: '<h1>x</h1>', width: 300, height: 200 });
      expect(readFileSync(join(folder, 'p.png')).subarray(1, 4).toString()).toBe('PNG');
    },
    60_000,
  );

  it('lets no other meta tag through', () => {
    expect(guarded('<!doctype html><META http-equiv=refresh>').match(/<meta/gi)).toHaveLength(2);
  });
});

it('keeps the cost of tools low', () => {
  const size = (packs: Array<'documents'>) => JSON.stringify(definitions(new Set(packs))).length;
  expect(size([])).toBeLessThan(3500); // under about 1,000 tokens on every request
  expect(size(['documents'])).toBeLessThan(6500);
});
