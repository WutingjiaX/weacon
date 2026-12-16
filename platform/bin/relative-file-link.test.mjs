import assert from 'node:assert/strict';
import test from 'node:test';
import { relativeFileLink, resolveRelativeFile } from '../app/lib/relativeFileLink.mjs';

test('relative file links resolve from the chat cwd, including parent paths and line numbers', () => {
  for (const [href, expected] of [
    ['flux/xdev-fullstack.yaml', 'repo/packages/app/flux/xdev-fullstack.yaml'],
    ['./src/main.ts:12:4', 'repo/packages/app/src/main.ts'],
    ['../README.md#L9', 'repo/packages/README.md'],
    ['docs/a%20b.md', 'repo/packages/app/docs/a b.md'],
    ['Dockerfile', 'repo/packages/app/Dockerfile'],
  ]) {
    const file = relativeFileLink(href);
    assert.ok(file);
    assert.equal(resolveRelativeFile('repo/packages/app', file.path), expected);
  }
  assert.equal(relativeFileLink('./src/main.ts:12:4').line, 12);
  assert.equal(relativeFileLink('../README.md#L9').line, 9);
});

test('web URLs, anchors and malformed links retain their original handling', () => {
  for (const href of ['https://example.com/a.md', '//example.com/a.md', '/tasks', '#section', '?tab=files', 'mailto:a@b.com', 'tasks?chat=x', 'javascript:foo', '%2Fetc/passwd', '%ZZ', 'x%00.md', 'a\\b.md']) {
    assert.equal(relativeFileLink(href), null, href);
  }
});

test('normalization never escapes the task worktree', () => {
  assert.equal(resolveRelativeFile('repo', '../../secret.md'), null);
  assert.equal(resolveRelativeFile('.', '../secret.md'), null);
  assert.equal(resolveRelativeFile('repo/a', '../b.md'), 'repo/b.md');
});
