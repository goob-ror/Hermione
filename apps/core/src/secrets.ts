import type { KeyStorage } from '@hermione/protocol';
import { AsyncEntry } from '@napi-rs/keyring';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import type { Db } from './db.ts';

// Secrets stay in the database, sealed with one master key that only the system's credential
// store holds. One entry there is enough for any number of keys of any length (Windows allows
// 2,560 bytes per entry), and a key is saved or removed in the same step as what it belongs to.
// This protects copies of the data folder. It does not stop a program running as the same user.

/** Where the master key is kept. `get` gives undefined if there is none, and throws if the
 * store cannot be used. */
export interface Keyring {
  label: string;
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
}

export function systemKeyring(platform = process.platform): Keyring {
  // On Linux the library would fall back to the kernel's keyring, which a restart empties.
  const entry = (id: string) => new AsyncEntry('Hermione', id, { linux: { store: 'secret-service' } });
  return {
    label: platform === 'win32' ? 'Windows Credential Manager' : "your system's keyring",
    get: async (id) => (await entry(id).getPassword()) ?? undefined,
    set: async (id, value) => entry(id).setPassword(value),
  };
}

/** A key that cannot be read or saved. The message is for the user. */
export class SecretError extends Error {
  readonly statusCode = 409;
  readonly code = 'key_storage';
}

interface Row {
  value: string;
  sealed: number;
}

const WAIT_MS = 15_000;

export class Secrets {
  private readonly db: Db;
  private readonly ring: Keyring;
  private readonly waitMs: number;
  private master: Buffer | undefined;
  private problem: string | undefined;
  private opening: Promise<void> | undefined;

  constructor(db: Db, ring: Keyring, waitMs = WAIT_MS) {
    this.db = db;
    this.ring = ring;
    this.waitMs = waitMs;
  }

  /** Gets the master key, making it on first use, and seals whatever is still in plain text.
   * Never throws: without a credential store Hermione still works, and `status` says so. */
  open(): Promise<void> {
    if (this.master) return Promise.resolve();
    return (this.opening ??= this.tryOpen().finally(() => (this.opening = undefined)));
  }

  status(): KeyStorage {
    return { locked: this.master !== undefined, where: this.ring.label, ...(this.problem ? { problem: this.problem } : {}) };
  }

  /** Call `open` first. Plain text is only used where nothing was ever sealed. */
  set(name: string, value: string): void {
    if (!this.master && this.anySealed()) throw new SecretError(`The key was not saved: ${this.ring.label} cannot be opened. Unlock it and try again.`);
    this.write(name, this.master ? seal(this.master, name, value) : value, this.master ? 1 : 0);
  }

  async get(name: string): Promise<string | undefined> {
    const row = this.db.prepare('SELECT value, sealed FROM secrets WHERE name = ?').get(name) as unknown as Row | undefined;
    if (!row) return undefined;
    if (!row.sealed) return row.value;
    await this.open();
    if (!this.master) throw new SecretError(`The saved key cannot be read: ${this.ring.label} cannot be opened. Unlock it and try again.`);
    try {
      return unseal(this.master, name, row.value);
    } catch {
      throw new SecretError('The saved key cannot be read on this computer. Enter it again in Settings.');
    }
  }

  delete(name: string): void {
    this.db.prepare('DELETE FROM secrets WHERE name = ?').run(name);
  }

  private async tryOpen(): Promise<void> {
    try {
      const id = this.ringId();
      let key = decode(await this.inTime(this.ring.get(id)));
      if (!key) {
        const fresh = randomBytes(32);
        await this.inTime(this.ring.set(id, fresh.toString('base64')));
        // Nothing is sealed with a key that did not arrive.
        key = decode(await this.inTime(this.ring.get(id)));
        if (!key?.equals(fresh)) throw new Error('it did not keep the key');
      }
      this.sealPlain(key);
      this.master = key;
      this.problem = undefined;
      this.scrub();
    } catch (err) {
      this.problem = err instanceof Error ? err.message : String(err);
    }
  }

  /** A locked keyring may wait for the user's password, and some never answer. */
  private inTime<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('it did not answer in time')), this.waitMs);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  /** Each data folder has its own entry, named by an id that moves with the folder. */
  private ringId(): string {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'keyring.id'").get() as { value: string } | undefined;
    if (row) return row.value;
    const id = randomUUID();
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('keyring.id', ?)").run(id);
    return id;
  }

  private sealPlain(key: Buffer): void {
    const rows = this.db.prepare('SELECT name, value FROM secrets WHERE sealed = 0').all() as unknown as Array<{ name: string; value: string }>;
    if (!rows.length) return;
    this.db.exec('BEGIN');
    try {
      for (const { name, value } of rows) {
        const sealed = seal(key, name, value);
        if (unseal(key, name, sealed) !== value) throw new Error('a key could not be sealed');
        this.write(name, sealed, 1);
      }
      this.db.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('keyring.scrub', '1')");
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Rewrites the database files, which still hold the plain text in unused parts. If another
   * program has them open it stays noted, and the next start tries again. */
  private scrub(): void {
    if (!this.db.prepare("SELECT 1 FROM settings WHERE key = 'keyring.scrub'").get()) return;
    try {
      this.db.exec('VACUUM');
      const { busy } = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
      if (!busy) this.db.exec("DELETE FROM settings WHERE key = 'keyring.scrub'");
    } catch {
      // Busy: the note stays.
    }
  }

  private write(name: string, value: string, sealed: 0 | 1): void {
    this.db
      .prepare('INSERT INTO secrets (name, value, sealed) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, sealed = excluded.sealed')
      .run(name, value, sealed);
  }

  private anySealed(): boolean {
    return this.db.prepare('SELECT 1 FROM secrets WHERE sealed = 1 LIMIT 1').get() !== undefined;
  }
}

function decode(text: string | undefined): Buffer | undefined {
  const key = text ? Buffer.from(text, 'base64') : undefined;
  return key?.length === 32 ? key : undefined;
}

/** AES-256-GCM, tied to the name so a sealed value cannot be moved to another entry. */
function seal(key: Buffer, name: string, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

function unseal(key: Buffer, name: string, sealed: string): string {
  const raw = Buffer.from(sealed, 'base64');
  const open = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(name)).setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([open.update(raw.subarray(28)), open.final()]).toString('utf8');
}
