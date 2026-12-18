import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chrome } from '../documents/render.ts';
import { readDocument } from '../documents/read.ts';
import { isText } from '../tools/changes.ts';
import { ToolError } from '../tools/workspace.ts';
import { download, startProxy, type Guard } from './guard.ts';

export interface WebPage {
  /** Where the page ended up after redirects. */
  url: string;
  text: string;
}

/** Less text than this, on a page with scripts, means the scripts write the page. */
const THIN = 400;

/** One browser at a time: each takes a few hundred MB. */
let queue: Promise<unknown> = Promise.resolve();
function alone<T>(run: () => Promise<T>): Promise<T> {
  const mine = queue.then(run, run);
  queue = mine.catch(() => undefined);
  return mine;
}

/** The text of a page as Markdown, or of a PDF. Downloads it plainly first, which is fast and
 * runs none of its scripts; only a page that is empty without them is opened in a browser. */
export async function readPage(start: URL, guard: Guard, signal: AbortSignal): Promise<WebPage> {
  const got = await download(start, guard, signal);
  const url = got.url.href;
  if (got.type.startsWith('image/')) throw new ToolError('That is a picture, not a page. web_capture can show it.');
  if (got.type === 'application/pdf' || got.bytes.subarray(0, 5).toString('latin1') === '%PDF-') return { url, text: await convert(got.bytes, '.pdf', url, signal) };

  const html = got.type.includes('html') || (!got.type && /<html|<!doctype/i.test(got.bytes.subarray(0, 1000).toString('latin1')));
  if (!html) {
    if (!/^(text\/|application\/([\w.-]+\+)?(json|xml|javascript|yaml|toml))/.test(got.type) || !isText(got.bytes)) throw new ToolError(`That address is a file (${got.type || 'unknown type'}), not a page that can be read.`);
    return { url, text: decode(got.bytes, got.charset) };
  }
  const source = decode(got.bytes, got.charset || /<meta[^>]+charset=["']?([\w-]+)/i.exec(got.bytes.subarray(0, 2048).toString('latin1'))?.[1]);
  const text = await convert(source, '.html', url, signal);
  if (text.length < THIN && /<script/i.test(source)) {
    const drawn = await openInBrowser(got.url, guard, signal, {}).catch((err: unknown) => {
      signal.throwIfAborted();
      if (text.length > 80) return undefined; // the little there was is better than nothing
      throw err;
    });
    if (drawn && drawn.text.length > text.length) return drawn;
  }
  return { url, text };
}

function decode(bytes: Buffer, charset = 'utf-8'): string {
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes); // a name the decoder does not know
  }
}

async function convert(content: Buffer | string, type: '.pdf' | '.html', url: string, signal: AbortSignal): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hermione-page-'));
  try {
    const file = join(dir, `page${type}`);
    await writeFile(file, content);
    return await readDocument(file, signal, url);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Opens a page in a fresh browser without cookies or sign-ins, and returns its text and, when
 * asked, a picture of it. */
export async function openInBrowser(
  url: URL,
  guard: Guard,
  signal: AbortSignal,
  opts: { picture?: { width: number; height: number } },
): Promise<WebPage & { picture?: Uint8Array }> {
  return alone(async () => {
    signal.throwIfAborted();
    const proxy = await startProxy(guard);
    try {
      const r = await chrome(
        (dir) => [
          `--proxy-server=http://127.0.0.1:${proxy.port}`,
          // Without this the browser would skip the proxy for addresses on this computer.
          '--proxy-bypass-list=<-loopback>',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
          '--force-webrtc-ip-handling-policy',
          '--webrtc-ip-handling-policy=disable_non_proxied_udp',
          '--deny-permission-prompts',
          '--mute-audio',
          // Lets scripts and downloads finish, without really waiting for timers.
          '--virtual-time-budget=10000',
          '--timeout=25000',
          '--dump-dom',
          ...(opts.picture ? ['--hide-scrollbars', `--window-size=${opts.picture.width},${opts.picture.height}`, `--screenshot=${join(dir, 'out.png')}`] : []),
          url.href,
        ],
        { out: opts.picture ? 'out.png' : undefined, keep: 4_000_000, signal },
      );
      if (opts.picture && !r.bytes) throw new ToolError(r.timedOut ? 'The page took too long to load.' : 'The browser could not open that page.');
      const start = r.output.search(/<!doctype|<html/i);
      const text = start < 0 ? '' : await convert(r.output.slice(start), '.html', url.href, signal);
      return { url: url.href, text, ...(r.bytes ? { picture: r.bytes } : {}) };
    } finally {
      proxy.close();
    }
  });
}

/** Keeps a picture with the chat's attachments, where it clutters no folder of the user's. */
export async function keepPicture(dir: string, host: string, bytes: Uint8Array): Promise<string> {
  await mkdir(dir, { recursive: true });
  const base = `page-${host.replace(/[^a-z0-9.-]/gi, '_').slice(0, 60)}`;
  for (let n = 1; ; n++) {
    const name = n === 1 ? `${base}.png` : `${base} (${n}).png`;
    try {
      await writeFile(join(dir, name), bytes, { flag: 'wx' });
      return name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}
