import type { Endpoint, EndpointDefaults, EndpointKind, ModelInfo, ModelOverride } from '@hermione/protocol';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import type { Secrets } from '../secrets.ts';

type Overrides = Record<string, Omit<ModelOverride, 'modelId'>>;

interface Row {
  id: string;
  name: string;
  kind: string;
  base_url: string;
  has_key: number;
  is_default: number;
  defaults: string;
  models: string;
  overrides: string;
  detected_at: string | null;
  detect_error: string | null;
}

export const DEFAULT_DEFAULTS: EndpointDefaults = { thinking: 'auto', effort: 'medium' };

export interface NewEndpoint {
  name: string;
  kind: EndpointKind;
  baseUrl: string;
  apiKey?: string | undefined;
  defaults: EndpointDefaults;
  models: ModelInfo[];
  detectedAt?: string | undefined;
  detectError?: string | undefined;
  isDefault?: boolean | undefined;
}

export interface EndpointPatch {
  name?: string;
  kind?: EndpointKind;
  baseUrl?: string;
  apiKey?: string | null;
  defaults?: EndpointDefaults;
  models?: ModelInfo[];
  detectedAt?: string | null;
  detectError?: string | null;
  isDefault?: boolean;
}

function applyOverrides(models: ModelInfo[], overrides: Overrides): ModelInfo[] {
  return models.map((m) => {
    const o = overrides[m.id];
    return o ? { ...m, ...o, overridden: true } : m;
  });
}

function toEndpoint(row: Row): Endpoint {
  const overrides = JSON.parse(row.overrides) as Overrides;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as EndpointKind,
    baseUrl: row.base_url,
    hasKey: row.has_key === 1,
    isDefault: row.is_default === 1,
    defaults: JSON.parse(row.defaults) as EndpointDefaults,
    models: applyOverrides(JSON.parse(row.models) as ModelInfo[], overrides),
    ...(row.detected_at ? { detectedAt: row.detected_at } : {}),
    ...(row.detect_error ? { detectError: row.detect_error } : {}),
  };
}

const SELECT = "SELECT e.*, EXISTS (SELECT 1 FROM secrets WHERE name = 'endpoint:' || e.id) AS has_key FROM endpoints e";
const secretName = (id: string) => `endpoint:${id}`;

/** Endpoint records. The API key is kept in `Secrets` and never leaves through `Endpoint`;
 * only `keyFor` returns it, for the core's own outgoing requests. */
export class EndpointStore {
  private readonly db: Db;
  private readonly secrets: Secrets;

  constructor(db: Db, secrets: Secrets) {
    this.db = db;
    this.secrets = secrets;
  }

  list(): Endpoint[] {
    const rows = this.db.prepare(`${SELECT} ORDER BY e.created_at, e.rowid`).all() as unknown as Row[];
    return rows.map(toEndpoint);
  }

  get(id: string): Endpoint | undefined {
    const row = this.db.prepare(`${SELECT} WHERE e.id = ?`).get(id) as unknown as Row | undefined;
    return row ? toEndpoint(row) : undefined;
  }

  keyFor(id: string): Promise<string | undefined> {
    return this.secrets.get(secretName(id));
  }

  getDefault(): Endpoint | undefined {
    const row = this.db.prepare(`${SELECT} WHERE e.is_default = 1`).get() as unknown as Row | undefined;
    return row ? toEndpoint(row) : undefined;
  }

  create(input: NewEndpoint): Endpoint {
    const id = randomUUID();
    const first = (this.db.prepare('SELECT COUNT(*) AS n FROM endpoints').get() as { n: number }).n === 0;
    this.transaction(() => {
      if (input.isDefault) this.db.prepare('UPDATE endpoints SET is_default = 0').run();
      this.db
        .prepare(
          `INSERT INTO endpoints (id, name, kind, base_url, is_default, defaults, models, detected_at, detect_error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.kind,
          input.baseUrl,
          input.isDefault || first ? 1 : 0,
          JSON.stringify(input.defaults),
          JSON.stringify(input.models),
          input.detectedAt ?? null,
          input.detectError ?? null,
          new Date().toISOString(),
        );
      if (input.apiKey) this.secrets.set(secretName(id), input.apiKey);
    });
    return this.get(id)!;
  }

  update(id: string, patch: EndpointPatch): Endpoint | undefined {
    if (!this.get(id)) return undefined;
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    const set = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.name !== undefined) set('name', patch.name);
    if (patch.kind !== undefined) set('kind', patch.kind);
    if (patch.baseUrl !== undefined) set('base_url', patch.baseUrl);
    if (patch.defaults !== undefined) set('defaults', JSON.stringify(patch.defaults));
    if (patch.models !== undefined) set('models', JSON.stringify(patch.models));
    if (patch.detectedAt !== undefined) set('detected_at', patch.detectedAt);
    if (patch.detectError !== undefined) set('detect_error', patch.detectError);

    this.transaction(() => {
      if (patch.apiKey) this.secrets.set(secretName(id), patch.apiKey);
      else if (patch.apiKey !== undefined) this.secrets.delete(secretName(id));
      if (patch.isDefault === true) {
        this.db.prepare('UPDATE endpoints SET is_default = 0').run();
        set('is_default', 1);
      } else if (patch.isDefault === false) {
        set('is_default', 0);
      }
      if (sets.length) this.db.prepare(`UPDATE endpoints SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
      this.ensureDefault();
    });
    return this.get(id);
  }

  setOverride(id: string, override: ModelOverride): Endpoint | undefined {
    const row = this.db.prepare('SELECT overrides FROM endpoints WHERE id = ?').get(id) as { overrides: string } | undefined;
    if (!row) return undefined;
    const overrides = JSON.parse(row.overrides) as Overrides;
    const { modelId, ...caps } = override;
    if (Object.keys(caps).length === 0) delete overrides[modelId];
    else overrides[modelId] = { ...overrides[modelId], ...caps };
    this.db.prepare('UPDATE endpoints SET overrides = ? WHERE id = ?').run(JSON.stringify(overrides), id);
    return this.get(id);
  }

  delete(id: string): boolean {
    let removed = false;
    this.transaction(() => {
      removed = Number(this.db.prepare('DELETE FROM endpoints WHERE id = ?').run(id).changes) > 0;
      this.secrets.delete(secretName(id));
      this.ensureDefault();
    });
    return removed;
  }

  /** Exactly one endpoint is the default whenever any exist. */
  private ensureDefault(): void {
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM endpoints WHERE is_default = 1').get() as { n: number }).n;
    if (n === 0) {
      this.db.prepare('UPDATE endpoints SET is_default = 1 WHERE rowid = (SELECT rowid FROM endpoints ORDER BY created_at, rowid LIMIT 1)').run();
    }
  }

  private transaction(fn: () => void): void {
    this.db.exec('BEGIN');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
