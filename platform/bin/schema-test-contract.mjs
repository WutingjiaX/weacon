import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const directory = new URL('../module/rds/migrations/', import.meta.url);
const latest = readdirSync(directory).filter(name => /^\d+_.*\.sql$/.test(name))
  .sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0])).at(-1);
export const currentSchema = {
  version: latest.split('_')[0],
  checksum: createHash('sha256').update(readFileSync(new URL(latest, directory))).digest('hex'),
};
