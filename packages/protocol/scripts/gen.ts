// Writes every protocol schema into one JSON Schema file, the form Rust (typify) and
// Python (datamodel-code-generator) read. CI regenerates it and fails if it changed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as protocol from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'schema', 'hermione.schema.json');

const defs: Record<string, unknown> = {};
for (const [name, value] of Object.entries(protocol)) {
  if (value && typeof value === 'object' && '$id' in value) {
    // JSON.stringify drops TypeBox's symbol keys, leaving plain JSON Schema.
    defs[name] = JSON.parse(JSON.stringify(value));
  }
}

const doc = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://hermione.local/protocol/' + protocol.PROTOCOL_VERSION,
  title: 'Hermione protocol',
  $defs: Object.fromEntries(Object.entries(defs).sort(([a], [b]) => a.localeCompare(b))),
};

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
console.log(`wrote ${Object.keys(defs).length} schemas to ${out}`);
