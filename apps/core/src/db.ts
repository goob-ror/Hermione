import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

/** Each entry runs once, in order, inside a transaction. Never edit a shipped entry: add one. */
const MIGRATIONS: string[] = [
  `CREATE TABLE endpoints (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     kind TEXT NOT NULL,
     base_url TEXT NOT NULL,
     api_key TEXT,
     is_default INTEGER NOT NULL DEFAULT 0,
     defaults TEXT NOT NULL,
     models TEXT NOT NULL DEFAULT '[]',
     overrides TEXT NOT NULL DEFAULT '{}',
     detected_at TEXT,
     detect_error TEXT,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE sessions (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE messages (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     turn_id TEXT NOT NULL,
     role TEXT NOT NULL,
     text TEXT NOT NULL,
     thinking TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL,
     error TEXT,
     model TEXT,
     stats TEXT,
     created_at TEXT NOT NULL
   );
   CREATE INDEX messages_by_session ON messages(session_id)`,
  `ALTER TABLE sessions ADD COLUMN folder TEXT NOT NULL DEFAULT '';
   ALTER TABLE messages ADD COLUMN steps TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE messages ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE messages ADD COLUMN transcript TEXT;
   CREATE INDEX messages_by_turn ON messages(turn_id);
   CREATE TABLE changes (
     turn_id TEXT NOT NULL,
     path TEXT NOT NULL,
     abs TEXT NOT NULL,
     before BLOB,
     after_hash TEXT NOT NULL,
     diff TEXT NOT NULL,
     added INTEGER NOT NULL,
     removed INTEGER NOT NULL,
     undone INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (turn_id, abs)
   );
   CREATE TABLE audit (
     id INTEGER PRIMARY KEY,
     at TEXT NOT NULL,
     session_id TEXT NOT NULL,
     turn_id TEXT NOT NULL,
     tool TEXT NOT NULL,
     title TEXT NOT NULL,
     preview TEXT,
     decision TEXT NOT NULL
   )`,
  `ALTER TABLE sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'ask';
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL, sealed INTEGER NOT NULL DEFAULT 0);
   INSERT INTO secrets (name, value) SELECT 'endpoint:' || id, api_key FROM endpoints WHERE api_key <> '';
   ALTER TABLE endpoints DROP COLUMN api_key`,
  `CREATE TABLE connectors (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     kind TEXT NOT NULL,
     target TEXT NOT NULL,
     enabled INTEGER NOT NULL,
     tools TEXT NOT NULL,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at TEXT NOT NULL);
   CREATE TABLE summaries (
     session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
     upto INTEGER NOT NULL,
     text TEXT NOT NULL
   )`,
];

/** Opens the database in `dataDir`, or an in-memory one when `dataDir` is ':memory:'. */
export function openDb(dataDir: string): Db {
  let file = ':memory:';
  if (dataDir !== ':memory:') {
    mkdirSync(dataDir, { recursive: true });
    // Chats and settings are nobody else's business. Windows uses the folder's own permissions.
    if (process.platform !== 'win32') chmodSync(dataDir, 0o700);
    file = join(dataDir, 'hermione.db');
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();

  for (; version < MIGRATIONS.length; version++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]!);
      db.prepare('UPDATE schema_version SET version = ?').run(version + 1);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
