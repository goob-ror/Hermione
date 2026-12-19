import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.ts';
import { EndpointStore } from '../src/endpoints/store.ts';
import { Secrets, type Keyring } from '../src/secrets.ts';
import { fakeKeyring } from './helpers.ts';

const KEY = 'sk-very-secret-0123456789';
const broken = (why = 'no such service'): Keyring => ({ label: 'the test keyring', get: () => Promise.reject(new Error(why)), set: () => Promise.reject(new Error(why)) });
const folder = () => mkdtempSync(join(tmpdir(), 'hermione-secrets-'));
/** Everything in the data folder as it lies on the disk, unused parts included. */
const onDisk = (dir: string) => readdirSync(dir).map((f) => readFileSync(join(dir, f), 'latin1')).join('');

async function opened(db = openDb(':memory:'), ring: Keyring = fakeKeyring()) {
  const secrets = new Secrets(db, ring, 50);
  await secrets.open();
  return { db, secrets };
}

describe('saved keys', () => {
  it('are sealed on disk and read back after a restart', async () => {
    const dir = folder();
    const ring = fakeKeyring();
    const first = await opened(openDb(dir), ring);
    const long = 'k'.repeat(4000);
    first.secrets.set('endpoint:a', KEY);
    first.secrets.set('endpoint:b', long);
    expect(first.secrets.status()).toEqual({ locked: true, where: 'the test keyring' });
    expect(onDisk(dir)).not.toContain(KEY);
    first.db.close();

    const again = await opened(openDb(dir), ring);
    expect(await again.secrets.get('endpoint:a')).toBe(KEY);
    expect(await again.secrets.get('endpoint:b')).toBe(long);
    expect(ring.entries.size).toBe(1);
    again.db.close();
  });

  it('from before are moved over, with nothing left in plain text', async () => {
    const dir = folder();
    // The database as version 4 left it, with a key that was replaced once.
    const old = openDb(dir);
    old.exec(`DROP TABLE secrets; DROP TABLE connectors; DROP TABLE notes; DROP TABLE summaries; ALTER TABLE endpoints ADD COLUMN api_key TEXT; UPDATE schema_version SET version = 4; PRAGMA secure_delete = OFF`);
    const add = old.prepare(`INSERT INTO endpoints (id, name, kind, base_url, api_key, defaults, created_at) VALUES (?, 'x', 'openai', 'http://x', ?, '{"thinking":"auto","effort":"low"}', '2026')`);
    add.run('a', `${KEY}-old`);
    old.prepare('UPDATE endpoints SET api_key = ?').run(KEY);
    add.run('b', null);
    old.close();
    expect(onDisk(dir)).toContain(KEY);

    const { db, secrets } = await opened(openDb(dir));
    const store = new EndpointStore(db, secrets);
    expect(store.list().map((e) => e.hasKey)).toEqual([true, false]);
    expect(await store.keyFor('a')).toBe(KEY);
    expect(onDisk(dir)).not.toContain('sk-very-secret');
    db.close();
  });

  it('wait in plain text, and say so, where no credential store works; sealed once one does', async () => {
    const db = openDb(':memory:');
    const without = await opened(db, broken());
    expect(without.secrets.status()).toEqual({ locked: false, where: 'the test keyring', problem: 'no such service' });
    without.secrets.set('endpoint:a', KEY);
    expect(await without.secrets.get('endpoint:a')).toBe(KEY);

    const withOne = await opened(db);
    expect(withOne.secrets.status().locked).toBe(true);
    expect(db.prepare('SELECT value, sealed FROM secrets').get()).toMatchObject({ sealed: 1, value: expect.not.stringContaining(KEY) });
    expect(await withOne.secrets.get('endpoint:a')).toBe(KEY);
  });

  it('never fall back to plain text once sealed, and work again when the store is unlocked', async () => {
    const db = openDb(':memory:');
    const good = fakeKeyring();
    (await opened(db, good)).secrets.set('endpoint:a', KEY);
    let locked = true;
    const ring: Keyring = { ...good, get: (id) => (locked ? Promise.reject(new Error('locked')) : good.get(id)) };
    const { secrets } = await opened(db, ring);
    expect(() => secrets.set('endpoint:b', KEY)).toThrow(/was not saved/);
    await expect(secrets.get('endpoint:a')).rejects.toThrow(/Unlock it/);
    locked = false;
    expect(await secrets.get('endpoint:a')).toBe(KEY);
  });

  it('ask to be entered again when the data folder came from another computer', async () => {
    const db = openDb(':memory:');
    (await opened(db)).secrets.set('endpoint:a', KEY);
    const { secrets } = await opened(db, fakeKeyring());
    await expect(secrets.get('endpoint:a')).rejects.toThrow(/Enter it again/);
    secrets.set('endpoint:a', 'new');
    expect(await secrets.get('endpoint:a')).toBe('new');
  });

  it('cannot be swapped between entries', async () => {
    const { db, secrets } = await opened();
    secrets.set('endpoint:a', KEY);
    db.exec("UPDATE secrets SET name = 'endpoint:b'");
    await expect(secrets.get('endpoint:b')).rejects.toThrow(/cannot be read/);
  });

  it('do not seal anything when the store loses the key, and do not wait forever', async () => {
    const forgetful: Keyring = { label: 'x', get: async () => undefined, set: async () => {} };
    expect((await opened(undefined, forgetful)).secrets.status()).toMatchObject({ locked: false, problem: 'it did not keep the key' });
    const silent: Keyring = { label: 'x', get: () => new Promise(() => {}), set: async () => {} };
    expect((await opened(undefined, silent)).secrets.status()).toMatchObject({ locked: false, problem: 'it did not answer in time' });
  });

  it('go away with their endpoint', async () => {
    const { db, secrets } = await opened();
    const store = new EndpointStore(db, secrets);
    const ep = store.create({ name: 'x', kind: 'openai', baseUrl: 'http://x', apiKey: KEY, defaults: { thinking: 'auto', effort: 'low' }, models: [] });
    expect(ep.hasKey).toBe(true);
    expect(store.update(ep.id, { apiKey: null })!.hasKey).toBe(false);
    store.update(ep.id, { apiKey: KEY });
    store.delete(ep.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM secrets').get()).toEqual({ n: 0 });
  });
});
