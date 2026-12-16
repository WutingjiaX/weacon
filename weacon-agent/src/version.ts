import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Read the installed weacon-agent version from its own package.json. */
export function getVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // dist/version.js → ../package.json
    const pkgPath = path.resolve(here, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}
