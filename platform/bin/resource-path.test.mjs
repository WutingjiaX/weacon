import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { relativeFileLink, resolveRelativeFile } from '../app/lib/relativeFileLink.mjs';

const source = fs.readFileSync(new URL('../module/tasks/resource-path.ts', import.meta.url), 'utf8');
const output = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { resolveChatResourceCwd } = await import(`data:text/javascript;base64,${Buffer.from(output).toString('base64')}`);

test('task creation target paths and persisted chat cwd resolve the reported link without a duplicate repo', () => {
  const link = relativeFileLink('docs/plans/proposal/2026-10-08-chat-direct-steering.md');
  for (const targetPath of ['sample-app', './sample-app', './sample-app/']) {
    for (const cwdPath of ['sample-app/packages/devbox', './sample-app/packages/devbox/', 'packages/devbox']) {
      const cwd = resolveChatResourceCwd([{ name: 'sample-app', targetPath }], { cwdRepo: 'sample-app', cwdPath });
      assert.equal(resolveRelativeFile(cwd, link.path),
        'sample-app/packages/devbox/docs/plans/proposal/2026-10-08-chat-direct-steering.md');
    }
  }
});

test('root, nested target paths, and repo name boundaries retain their semantics', () => {
  const repos = [{ name: 'repo', targetPath: './nested/repo/' }];
  for (const cwdPath of ['.', './nested/repo/', 'nested/repo']) {
    assert.equal(resolveChatResourceCwd(repos, { cwdRepo: 'repo', cwdPath }), 'nested/repo');
  }
  assert.equal(resolveChatResourceCwd(repos, { cwdPath: './nested/repo/src' }), 'nested/repo/src');
  assert.equal(resolveChatResourceCwd(repos, { cwdRepo: 'repo', cwdPath: 'nested/repository' }), 'nested/repo/nested/repository');
  assert.equal(resolveChatResourceCwd([], { cwdPath: './repo/src/' }), 'repo/src');
  assert.equal(resolveChatResourceCwd([{ name: 'repo', targetPath: '.' }], { cwdPath: 'src' }), 'src');
  assert.equal(resolveRelativeFile(resolveChatResourceCwd([], { cwdPath: '../outside' }), 'file.md'), null);
});
