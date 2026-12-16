import { fileURLToPath } from 'node:url';
import { delimiter } from 'node:path';
import { readFileSync } from 'node:fs';

const bin = fileURLToPath(new URL('./bin', import.meta.url));
process.env.PATH = bin + delimiter + process.env.PATH;
process.env.WEACON_SOURCE_AGENT_VERSION = JSON.parse(readFileSync(new URL('../weacon-agent/package.json', import.meta.url), 'utf8')).version;
await import('../weacon-cli/dist/cli.js');
