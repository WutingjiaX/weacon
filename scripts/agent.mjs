import { fileURLToPath } from 'node:url';
import { delimiter } from 'node:path';

process.env.PATH = fileURLToPath(new URL('./bin', import.meta.url)) + delimiter + process.env.PATH;
await import('../weacon-agent/dist/cli.js');
