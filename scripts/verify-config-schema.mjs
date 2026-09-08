import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { deployConfigSchema } from '../src/shared/config-schema.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkedIn = JSON.parse(await readFile(path.join(root, 'schemas', 'fe-deploy.schema.json'), 'utf8'));
const generated = z.toJSONSchema(deployConfigSchema, { target: 'draft-07' });

// $id/title are documentation metadata owned by the checked-in artifact, not
// part of the Zod shape. Compare every generated validation/default field and
// sort object keys so formatting/order changes do not hide semantic drift.
delete checkedIn.$id;
delete checkedIn.title;
if (JSON.stringify(canonicalize(checkedIn)) !== JSON.stringify(canonicalize(generated))) {
  console.error('schemas/fe-deploy.schema.json is out of sync with deployConfigSchema');
  process.exitCode = 1;
} else {
  console.log('Config JSON Schema parity passed.');
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}
