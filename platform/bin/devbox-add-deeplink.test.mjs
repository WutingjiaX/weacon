import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the DevBox add deep link opens the same modal as the add button only once', () => {
  const home = fs.readFileSync(path.join(platformRoot, 'app/home-view.tsx'), 'utf8');

  assert.match(home, /searchParams\.get\('add'\) !== '1'/);
  assert.match(home, /if \(autoAddHandledRef\.current\) return;/);
  assert.match(home, /autoAddHandledRef\.current = true;\s+void addDevbox\(\);/);
});
