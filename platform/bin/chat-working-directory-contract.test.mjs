import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directoriesRoute = fs.readFileSync(
  path.join(platformRoot, 'app/api/tasks/chat/[chatId]/directories/route.ts'),
  'utf8',
);

test('chat cwd defaults to the sole worktree top-level repo directory', () => {
  assert.match(directoriesRoute, /new Set\(directories\.map/);
  assert.match(directoriesRoute, /\.split\('\/'\)\[0\]/);
  assert.match(directoriesRoute, /topLevelRepoPaths\.size === 1/);
  assert.doesNotMatch(directoriesRoute, /task\.repos\.length === 1/);
});

test('chat cwd lists each repository with an independent shallow directory budget', () => {
  assert.match(directoriesRoute, /DIRECTORY_LIMIT_PER_REPO = 200/);
  assert.match(directoriesRoute, /DIRECTORY_DEPTH_PER_REPO = 4/);
  assert.match(directoriesRoute, /Promise\.all\(task\.repos\.map/);
  assert.match(directoriesRoute, /const nestedLimit = DIRECTORY_LIMIT_PER_REPO - baseDirectories\.length/);
  assert.match(directoriesRoute, /limit: Math\.max\(1, nestedLimit\)/);
  assert.match(directoriesRoute, /maxDepth: DIRECTORY_DEPTH_PER_REPO - 1/);
  assert.doesNotMatch(directoriesRoute, /limit: 500/);
  assert.doesNotMatch(directoriesRoute, /maxDepth: 20/);
});

test('nested repository targets keep selectable ancestors inside the same repo budget', () => {
  assert.match(directoriesRoute, /function repoBaseDirectories/);
  assert.match(directoriesRoute, /parts\.slice\(0, index \+ 1\)\.join\('\/'\)/);
  assert.match(directoriesRoute, /pathPrefixes\.slice\(0, DIRECTORY_LIMIT_PER_REPO\)/);
  assert.match(directoriesRoute, /directories: \[\.\.\.baseDirectories, \.\.\.nestedDirectories\]/);
});

test('repository directory queries fail closed on paths outside the task worktree', () => {
  assert.match(directoriesRoute, /normalized\.startsWith\('\/'\)/);
  assert.match(directoriesRoute, /normalized\.includes\('\\0'\)/);
  assert.match(directoriesRoute, /part === '\.' \|\| part === '\.\.'/);
  assert.match(directoriesRoute, /throw new Error\('任务仓库工作目录无效'\)/);
});
