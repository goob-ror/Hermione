// Turns HTML into a PDF or a picture with the Chrome or Edge that is already installed.
import { marked } from 'marked';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runProcess } from '../tools/shell.ts';
import { ToolError } from '../tools/workspace.ts';

export function findBrowser(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter((r): r is string => Boolean(r));
  const places =
    process.platform === 'win32'
      ? roots.flatMap((r) => [join(r, 'Google/Chrome/Application/chrome.exe'), join(r, 'Microsoft/Edge/Application/msedge.exe')])
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'].flatMap((n) => [`/usr/bin/${n}`, `/snap/bin/${n}`]);
  return [env.HERMIONE_CHROME, ...places].find((p) => p && existsSync(p));
}

/** The page may use its own styles and embedded pictures, and nothing else: no scripts, no
 * network, no other files. The model writes this HTML, and it may have copied parts of it from
 * a document or a web page. */
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

export function guarded(html: string): string {
  const meta = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}">`;
  // The policy cannot stop a <meta refresh> from opening another page, so no other meta tag works.
  return `<!doctype html>${meta}\n${html.replace(/^\s*<!doctype[^>]*>/i, '').replace(/<meta/gi, '<x-meta')}`;
}

export interface RenderOptions {
  to: 'pdf' | 'png';
  /** Size of a picture in pixels. PDFs take their size from CSS `@page`. */
  width?: number;
  height?: number;
  signal: AbortSignal;
}

/** Runs the browser once, with its own empty profile, and returns the file it made. */
export async function chrome(
  args: (dir: string) => string[],
  opts: { out?: string | undefined; keep?: number; signal: AbortSignal; before?: (dir: string) => Promise<unknown> },
): Promise<{ output: string; bytes?: Uint8Array; timedOut: boolean }> {
  const browser = findBrowser();
  if (!browser) throw new ToolError('This needs Chrome or Edge, and neither was found.');
  const dir = await mkdtemp(join(tmpdir(), 'hermione-render-'));
  try {
    await opts.before?.(dir);
    const r = await runProcess(
      browser,
      ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--disable-background-networking', `--user-data-dir=${join(dir, 'profile')}`, ...args(dir)],
      { cwd: dir, timeoutMs: 60_000, signal: opts.signal, ...(opts.keep ? { keep: opts.keep } : {}) },
    );
    const bytes = opts.out ? await readFile(join(dir, opts.out)).catch(() => undefined) : undefined;
    return { output: r.output, timedOut: r.timedOut, ...(bytes?.length ? { bytes: new Uint8Array(bytes) } : {}) };
  } finally {
    // Chrome can hold its profile open for a moment after it exits.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  }
}

export async function render(html: string, opts: RenderOptions): Promise<Uint8Array> {
  const r = await chrome(
    (dir) => [
      '--host-resolver-rules=MAP * ~NOTFOUND',
      ...(opts.to === 'pdf'
        ? ['--no-pdf-header-footer', `--print-to-pdf=${join(dir, 'out.pdf')}`]
        : ['--hide-scrollbars', '--force-device-scale-factor=2', `--window-size=${opts.width ?? 1200},${opts.height ?? 1600}`, `--screenshot=${join(dir, 'out.png')}`]),
      pathToFileURL(join(dir, 'page.html')).href,
    ],
    { out: `out.${opts.to}`, signal: opts.signal, before: (dir) => writeFile(join(dir, 'page.html'), guarded(html)) },
  );
  if (!r.bytes) throw new ToolError(r.timedOut ? 'The page took too long to draw.' : 'The browser could not draw the page.');
  return r.bytes;
}

/** Markdown as a clean A4 report. */
export function reportHtml(markdown: string): string {
  return `<style>
@page { size: A4; margin: 22mm 20mm; }
body { font: 11pt/1.6 Calibri, 'Segoe UI', 'Noto Sans', sans-serif; color: #2b2823; margin: 0; }
h1, h2, h3, h4 { font-family: Georgia, 'Noto Serif', serif; font-weight: 500; line-height: 1.25; break-after: avoid; }
h1 { font-size: 25pt; margin: 0 0 14pt; padding-bottom: 9pt; border-bottom: 1.5pt solid #b99a62; }
h2 { font-size: 16pt; margin: 22pt 0 7pt; } h3 { font-size: 13pt; margin: 16pt 0 5pt; }
p, li { orphans: 3; widows: 3; } li { margin: 2pt 0; }
table { border-collapse: collapse; width: 100%; margin: 10pt 0; font-size: 10pt; } tr { break-inside: avoid; }
th, td { border-bottom: .75pt solid #d8d3c7; padding: 5pt 7pt; text-align: left; vertical-align: top; } th { border-bottom: 1.25pt solid #b99a62; }
pre { background: #f5f2ec; padding: 9pt 11pt; white-space: pre-wrap; font-size: 9pt; break-inside: avoid; } code { font-family: Consolas, monospace; font-size: .92em; }
blockquote { margin: 10pt 0; padding: 2pt 14pt; border-left: 2.5pt solid #b99a62; color: #5f5b53; }
a { color: #7d5c2e; } hr { border: 0; border-top: .75pt solid #d8d3c7; margin: 16pt 0; }
</style>${marked.parse(markdown, { async: false })}`;
}
