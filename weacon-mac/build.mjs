import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
await rm('dist', { recursive: true, force: true });
await mkdir('dist');
await build({
  entryPoints: ['src/app.tsx'],
  outfile: 'dist/app.js',
  bundle: true,
  minify: true,
  target: 'safari16',
  jsx: 'automatic',
  legalComments: 'eof',
});
await cp('src/index.html', 'dist/index.html');
await cp('../platform/public/favicon-512x512.png', 'dist/weacon.png');
await cp('../platform/public/agent-icons', 'dist/agent-icons', { recursive: true });
