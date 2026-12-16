import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(platformRoot, 'module/devbox/keys.ts'), 'utf8');

test('DevBox key expiry is generated and compared by the same database clock', () => {
  assert.match(
    source,
    /VALUES \(\?, \?, \?, DATE_ADD\(CURRENT_TIMESTAMP, INTERVAL \$\{DEVBOX_KEY_TTL_SECONDS\} SECOND\)\)/,
  );
  assert.match(source, /expires_at > CURRENT_TIMESTAMP/);
  assert.doesNotMatch(source, /\[key, ownerSsoId, expiresAt\]/);
});
