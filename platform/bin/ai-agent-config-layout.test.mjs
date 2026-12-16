import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../module/agents/ai-agent-config.ts'),
  'utf8',
);

test('Pi extension layout is isolated from existing provider marketplace layouts', () => {
  assert.match(source, /'claude-code':[\s\S]*?pluginLayout: 'marketplaces'/);
  assert.match(source, /codex:[\s\S]*?pluginLayout: 'marketplaces'/);
  assert.match(source, /traex:[\s\S]*?pluginLayout: 'marketplaces'/);
  assert.match(source, /pi:[\s\S]*?pluginLayout: 'direct'/);
  assert.match(source, /if \(layout === 'direct'\)/);
});

test('TraeX exposes its CLI TOML config in the configuration drawer', () => {
  assert.match(source, /traex:[\s\S]*?key: 'config', label: '~\/\.trae\/traecli\.toml', path: '~\/\.trae\/traecli\.toml', format: 'toml'/);
});
