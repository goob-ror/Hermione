import type { Settings, SettingsUpdate } from '@hermione/protocol';
import type { Db } from './db.ts';

/** Network tools are off until the user switches them on. */
const DEFAULTS: Settings = { web: false, newChatMode: 'ask' };

export class SettingsStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  get(): Settings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as unknown as Array<{ key: string; value: string }>;
    return { ...DEFAULTS, ...Object.fromEntries(rows.filter((r) => r.key in DEFAULTS).map((r) => [r.key, JSON.parse(r.value)])) };
  }

  update(patch: SettingsUpdate): void {
    const save = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [key, value] of Object.entries(patch)) save.run(key, JSON.stringify(value));
  }
}
