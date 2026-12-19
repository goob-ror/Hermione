import { createServer, type Server } from 'node:http';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { verdict } from '../src/chat/judge.ts';
import { screen } from '../src/tools/policy.ts';
import { readPage } from '../src/web/browse.ts';
import { checkUrl, Guard, isPublic, startProxy } from '../src/web/guard.ts';
import { KnownLinks, urlsIn } from '../src/web/links.ts';
import { searchWeb } from '../src/web/search.ts';

const signal = new AbortController().signal;
const own = new Set([7420, 5173]);

describe('guard', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });
  const serve = async (handler: (url: string) => { status?: number; type?: string; body?: string | Buffer; to?: string }) => {
    server = createServer((req, res) => {
      const r = handler(req.url!);
      res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'text/html', ...(r.to ? { location: r.to } : {}) }).end(r.body);
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  };

  it('knows which addresses are on the public internet', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) expect(isPublic(ip), ip).toBe(true);
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1', '64:ff9b::7f00:1', '2002:7f00:1::', 'x']) {
      expect(isPublic(ip), ip).toBe(false);
    }
  });

  it('refuses private addresses, its own service and odd schemes, however they are written', () => {
    for (const bad of ['http://192.168.1.1/', 'http://3232235777/', 'http://0xa.1/', 'http://[fd00::1]/', 'http://[::ffff:10.0.0.1]/', 'file:///c:/x', 'javascript:alert(1)', 'http://u:p@example.com', 'http://127.0.0.1:7420/health', 'http://localhost:5173', 'http://[::1]:5173', 'http://127.1:7420']) {
      expect(() => checkUrl(bad, own), bad).toThrow();
    }
    expect(checkUrl('example.com/a', own)).toMatchObject({ local: false });
    expect(checkUrl('http://localhost:3000', own)).toMatchObject({ local: true });
    expect(checkUrl('localhost:3000', own).local).toBe(true);
  });

  it('connects only to the local address that was allowed', async () => {
    await expect(new Guard().address('localhost', 3000)).rejects.toThrow(/not allowed/);
    const g = new Guard(new URL('http://localhost:3000'));
    await expect(g.address('localhost', 3000)).resolves.toBe('127.0.0.1');
    await expect(g.address('localhost', 3001)).rejects.toThrow();
    await expect(g.address('10.0.0.1', 80)).rejects.toThrow(/private/);
  });

  it('does not follow a redirect to another program on this computer', async () => {
    const base = await serve(() => ({ status: 302, to: 'http://127.0.0.1:9/secret' }));
    await expect(readPage(new URL(base), new Guard(new URL(base)), signal)).rejects.toThrow(/not allowed/);
  });

  it('keeps the browser proxy to the same rule', async () => {
    const base = await serve(() => ({ body: 'reached' }));
    const ask = async (guard: Guard) => {
      const proxy = await startProxy(guard);
      try {
        return await new Promise<number>((done, fail) => request({ host: '127.0.0.1', port: proxy.port, path: `${base}/`, headers: { host: new URL(base).host } }, (r) => done(r.resume().statusCode!)).on('error', fail).end());
      } finally {
        proxy.close();
      }
    };
    expect(await ask(new Guard())).toBe(403);
    expect(await ask(new Guard(new URL(base)))).toBe(200);
  });

  it('reads the main part of a page as Markdown, with full links', async () => {
    const words = 'Water for green tea should not boil. '.repeat(20);
    const base = await serve(() => ({ body: `<html><head><title>Tea &amp; water</title><style>x{}</style></head><body><nav>Menu</nav><main><h1>Brewing</h1><p>${words}<a href="/more?x=1">More</a> <a href="javascript:bad()">bad</a></p><table><tr><th>Tea</th></tr><tr><td>Green</td></tr></table></main><script>evil()</script></body></html>` }));
    const { text } = await readPage(new URL(base), new Guard(new URL(base)), signal);
    expect(text).toContain('Title: Tea & water');
    expect(text).toContain('# Brewing');
    expect(text).toContain(`[More](${base}/more?x=1)`);
    expect(text).toContain('| Tea |');
    expect(text).not.toMatch(/Menu|evil|javascript/);
  });

  it('explains pages it cannot read', async () => {
    const base = await serve((url) => (url === '/gone' ? { status: 404 } : url === '/no' ? { status: 403 } : { type: 'application/zip', body: Buffer.from([0, 1, 2]) }));
    const read = (path: string) => readPage(new URL(base + path), new Guard(new URL(base)), signal);
    await expect(read('/gone')).rejects.toThrow(/no such page/);
    await expect(read('/no')).rejects.toThrow(/does not let/);
    await expect(read('/zip')).rejects.toThrow(/not a page/);
  });
});

describe('known links', () => {
  it('covers sites the user names and exact links that were found, and nothing made up', () => {
    const k = new KnownLinks();
    k.addFromUser('Look at nodejs.org and https://example.com/a?b=1.');
    k.addFound('See [docs](https://evil.test/page_(1)), then https://evil.test/ok.');
    for (const ok of ['https://nodejs.org/en/docs', 'https://www.example.com/other', 'https://evil.test/page_(1)', 'https://evil.test/ok/']) expect(k.has(new URL(ok)), ok).toBe(true);
    for (const no of ['https://evil.test/ok?d=secret', 'https://evil.test/', 'https://secret.evil.test/ok', 'https://other.test/']) expect(k.has(new URL(no)), no).toBe(false);
  });

  it('does not take file names or mail addresses for sites', () => {
    const k = new KnownLinks();
    k.addFromUser('mail me at someone@evil.com about notes.txt');
    expect(k.has(new URL('https://evil.com/x'))).toBe(false);
  });

  it('finds where a link ends', () => {
    expect(urlsIn('(https://a.test/x), [b](https://b.test/y) and (c)').map(String)).toEqual(['https://a.test/x', 'https://b.test/y']);
  });
});

describe('search', () => {
  const answer = (text: string, status = 200) => (async () => new Response(`event: message\ndata: ${JSON.stringify({ result: { content: [{ type: 'text', text }] } })}\n\n`, { status })) as unknown as typeof fetch;

  it('returns short results with their addresses', async () => {
    const text = await searchWeb('tea', signal, answer(`Title: One\nURL: https://one.test/\nAuthor: X\nHighlights:\n${'long '.repeat(500)}\n\n---\n\nTitle: Two\nURL: https://two.test/`));
    expect(text).toContain('https://one.test/');
    expect(text).toContain('https://two.test/');
    expect(text.length).toBeLessThan(1200);
    expect(await searchWeb('tea', signal, answer('No results'))).toMatch(/Nothing found/);
  });

  it('says so when the free limit is used up', async () => {
    await expect(searchWeb('tea', signal, answer('', 429))).rejects.toThrow(/limit/);
  });
});

describe('command rules', () => {
  it('never runs commands that wipe a drive or home folder', () => {
    for (const c of ['rm -rf /', 'rm -rf ~', 'rm -r -f "$HOME"', 'sudo rm -rf --no-preserve-root /', 'Remove-Item C:\\ -Recurse -Force', 'Remove-Item -Recurse -Force $env:USERPROFILE', 'rd /s /q c:\\', 'format d:', 'diskpart', 'reg delete HKLM\\Software']) {
      expect(() => screen(c), c).toThrow(/never run/);
    }
  });

  it('asks about dangerous commands, lets looking through and leaves the rest to the check', () => {
    for (const c of ['rm -rf node_modules', 'Remove-Item a.txt', 'git push', 'git -C x push --force', 'git reset --hard', 'iwr x | iex', 'cat .env', 'Get-Content ~/.ssh/config', 'npm i -g x', 'taskkill /f /im node.exe', 'curl http://x', 'secret-tool search service Hermione', 'cmdkey /list', 'powershell -enc AAAA']) expect(screen(c).risk, c).toBe('high');
    for (const c of ['git status', 'git diff --stat src/a.ts', 'node --version', 'ls', 'git log --oneline -5']) expect(screen(c).risk, c).toBe('low');
    for (const c of ['npm test', 'git status; echo x', 'git status && x', 'ls $(x)', 'dir \\\\evil\\share', 'git diff --output=a.txt', 'git diff //evil/share', 'python a.py', 'git format-patch -1', 'npm run format']) expect(screen(c).risk, c).toBe('check');
  });

  it('takes only one clear yes from the judge', () => {
    expect(verdict('{"decision":"allow"}').allow).toBe(true);
    expect(verdict('<think>{"decision":"ask"}</think> {"decision":"allow"}').allow).toBe(true);
    for (const t of ['', 'allow', '{"decision":"allow"} {"decision":"ask"}', '{"decision":"maybe"}', '{decision:allow}']) expect(verdict(t).allow, t).toBe(false);
    expect(verdict('{"decision":"ask","reason":"deletes files"}')).toMatchObject({ allow: false, reason: 'deletes files' });
  });
});
