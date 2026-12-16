// Generate the globals needed by isolated component fixtures from the exact
// React build used by the platform. Keep a single instance for hooks.
import { buildSync } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'weacon-react-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
export const reactBrowser = join(dir, 'react.js');
buildSync({
  stdin: {
    contents: "window.React = require('react'); window.ReactDOM = { ...require('react-dom'), ...require('react-dom/client') };",
    resolveDir: fileURLToPath(new URL('../platform/', import.meta.url)),
  },
  bundle: true,
  minify: true,
  outfile: reactBrowser,
});
