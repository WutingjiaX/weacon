import { fileURLToPath } from 'node:url';
process.env.NODE_ENV = 'production';
process.env.NEXT_TELEMETRY_DISABLED = '1';
process.chdir(fileURLToPath(new URL('../platform/', import.meta.url)));
await import('../platform/bin/server.mjs');
