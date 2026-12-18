import { Type } from '@sinclair/typebox';
import { spawn } from 'node:child_process';
import { screen } from './policy.ts';
import { tool } from './types.ts';

const KEEP = 10_000;
const SECRET = /(^HERMIONE_)|key|token|secret|passw|credential|auth/i;

export interface RunResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

/** The environment without anything that looks like a secret. */
export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET.test(name)));
}

/** Stops a program and everything it started. */
export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => undefined);
    return;
  }
  // As a group if it has its own, else alone.
  for (const id of [-pid, pid]) {
    try {
      process.kill(id, 'SIGKILL');
      return;
    } catch {
      // Not a group, or already gone.
    }
  }
}

/** Starts a program and stops it, with everything it started, on abort or timeout. The Rust
 * supervisor takes this over together with the sandbox (phase 2). */
export function runProcess(file: string, args: string[], opts: { cwd?: string; timeoutMs: number; signal: AbortSignal; keep?: number }): Promise<RunResult> {
  const keep = opts.keep ?? KEEP;
  return new Promise((resolve, reject) => {
    opts.signal.throwIfAborted();
    const child = spawn(file, args, {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      env: cleanEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32', // its own group, so the whole tree can be stopped
    });
    let head = '';
    let tail = '';
    let cut = false;
    const take = (text: string) => {
      const room = keep - head.length;
      if (room > 0) head += text.slice(0, room);
      if (text.length > room) tail += text.slice(Math.max(room, 0));
      if (tail.length > keep) {
        tail = tail.slice(-keep);
        cut = true;
      }
    };
    child.stdout.setEncoding('utf8').on('data', take);
    child.stderr.setEncoding('utf8').on('data', take);

    const kill = () => {
      if (child.pid) killTree(child.pid);
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal.addEventListener('abort', kill, { once: true });
    const done = () => {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', kill);
    };
    child.on('error', (err) => {
      done();
      reject(err);
    });
    child.on('close', (code) => {
      done();
      if (opts.signal.aborted) reject(opts.signal.reason);
      else resolve({ code, output: head + (cut ? '\n[… output cut …]\n' : '') + tail, timedOut });
    });
  });
}

function shellCommand(command: string): [string, string[]] {
  if (process.platform !== 'win32') return ['/bin/sh', ['-c', command]];
  const script = `$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;${command}`;
  return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]];
}

export const shellRun = tool({
  name: 'shell_run',
  pack: 'core',
  group: 'run',
  description: `Run a ${process.platform === 'win32' ? 'PowerShell' : 'shell'} command in the folder. No input is possible. Not for servers: it is stopped at the timeout.`,
  parameters: Type.Object({
    command: Type.String({ minLength: 1 }),
    timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 600, description: 'Seconds, default 120' })),
  }),
  async prepare({ command, timeout = 120 }, ctx) {
    const { risk, why } = screen(command);
    return {
      title: `Run ${command.trim().split('\n')[0]!.slice(0, 80)}`,
      approval: {
        reason: `${why ? `Careful: this ${why}. ` : ''}Runs on your computer with your permissions, starting in ${ctx.workspace.folder}. Commands cannot be undone from here.`,
        preview: command,
        key: `run:${ctx.workspace.folder}:${command}`,
        risk,
      },
      async run() {
        const [file, args] = shellCommand(command);
        const r = await runProcess(file, args, { cwd: ctx.workspace.folder, timeoutMs: timeout * 1000, signal: ctx.signal });
        const status = r.timedOut ? `Stopped after ${timeout} seconds.` : `Exit code ${r.code}.`;
        return { text: `${r.output.trim() || '[No output]'}\n${status}` };
      },
    };
  },
});
