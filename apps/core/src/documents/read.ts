import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ToolError } from '../tools/workspace.ts';

const TYPES = new Set(['.docx', '.pdf', '.xlsx', '.pptx']);
const TIMEOUT_MS = 60_000;

export function isDocument(path: string): boolean {
  return TYPES.has(extname(path).toLowerCase());
}

/** The text of a document as Markdown, or of a saved web page when given its address. Parsing runs in a worker with limits, so a broken or
 * hostile file can neither freeze the core nor use up its memory. */
export function readDocument(path: string, signal?: AbortSignal, base?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./read-worker.ts', import.meta.url), {
      workerData: { path, base, type: extname(path).toLowerCase() },
      resourceLimits: { maxOldGenerationSizeMb: 768 },
    });
    const finish = (act: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      void worker.terminate();
      act();
    };
    const stop = () => finish(() => reject(signal!.reason));
    const timer = setTimeout(() => finish(() => reject(new ToolError('This document took too long to read.'))), TIMEOUT_MS);
    signal?.addEventListener('abort', stop, { once: true });
    worker.once('message', (m: { text?: string; error?: string }) =>
      finish(() => (m.text === undefined ? reject(new ToolError(`This document could not be read: ${m.error}`)) : resolve(m.text))),
    );
    worker.once('error', () => finish(() => reject(new ToolError('This document could not be read. It may be damaged or too large.'))));
  });
}
