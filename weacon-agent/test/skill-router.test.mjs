import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { routerContent } from '../scripts/sync-skill-router.mjs';

const root = new URL('../managed-skills/weacon-cli/', import.meta.url);
const metadata = content => parse(content.match(/^---\n([\s\S]*?)\n---/)[1]);

test('discoverable description includes every capability description verbatim and every route resolves', () => {
  const entry = fs.readFileSync(new URL('SKILL.md', root), 'utf8');
  const router = metadata(entry);
  assert.equal(router.name, 'weacon-cli');
  assert.ok(router.description.length <= 1024);
  for (const file of fs.readdirSync(new URL('references/', root))) {
    const source = fs.readFileSync(new URL(`references/${file}`, root), 'utf8');
    const capability = metadata(source);
    assert.ok(router.description.includes(capability.description), `Missing capability description: ${capability.name}`);
    assert.ok(entry.includes(`](references/${file})`), `Unroutable capability: ${file}`);
    // Cross-capability links must remain within the installed bundle.
    for (const [, reference] of source.matchAll(/\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g)) {
      assert.ok(fs.existsSync(new URL(`references/${reference}`, root)), `Broken reference: ${reference}`);
    }
  }
  assert.equal(routerContent(), entry, 'build must reject stale generated descriptions and routing');
});

test('adding and removing a capability updates both discovery and routing without hand-edited summaries', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-router-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.copyFileSync(new URL('SKILL.md', root), path.join(directory, 'SKILL.md'));
  fs.mkdirSync(path.join(directory, 'references'));
  fs.writeFileSync(path.join(directory, 'references', 'existing-capability.md'), '---\nname: existing-capability\ndescription: 查询既有能力。\n---\n');
  const file = path.join(directory, 'references', 'example-capability.md');
  const description = '查询示例能力的执行结果并取消仍未执行的请求。';
  fs.writeFileSync(file, `---\nname: example-capability\ndescription: ${description}\n---\n# Example\n`);
  const updated = routerContent(directory);
  assert.ok(metadata(updated).description.includes(description));
  assert.ok(updated.includes('](references/example-capability.md)'));
  fs.writeFileSync(path.join(directory, 'SKILL.md'), updated);
  assert.equal(routerContent(directory), updated);
  fs.unlinkSync(file);
  const removed = routerContent(directory);
  assert.equal(metadata(removed).description.includes(description), false);
  assert.equal(removed.includes('](references/example-capability.md)'), false);
});
