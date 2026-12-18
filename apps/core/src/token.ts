import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const TOKEN_FILE = 'token';

/** Reads the per-install token, creating it on first run. Only the owner can read the file
 * (on Windows the data folder's own permissions apply). */
export function loadOrCreateToken(dataDir: string): { token: string; path: string } {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, TOKEN_FILE);
  if (existsSync(path)) {
    const token = readFileSync(path, 'utf8').trim();
    if (token.length >= 32) return { token, path };
  }
  const token = randomBytes(32).toString('base64url');
  writeFileSync(path, token + '\n', { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Not supported on every file system; the folder permissions still apply.
  }
  return { token, path };
}

export function tokenMatches(expected: string, given: string | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
