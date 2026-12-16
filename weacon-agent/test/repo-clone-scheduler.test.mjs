import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acquireRepoCloneSlot,
  repoCloneCommand,
  repoCloneQueueSnapshot,
  shutdownRepoCloneScheduler,
} from '../dist/actions/repo-clone-scheduler.js';

test('repo clone scheduler runs at most three clones concurrently', async () => {
  const first = await acquireRepoCloneSlot();
  const second = await acquireRepoCloneSlot();
  const third = await acquireRepoCloneSlot();
  assert.equal(typeof first, 'function');
  assert.equal(typeof second, 'function');
  assert.equal(typeof third, 'function');

  let fourthStarted = false;
  const fourthPromise = acquireRepoCloneSlot().then((release) => {
    fourthStarted = true;
    return release;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fourthStarted, false);
  assert.deepEqual(repoCloneQueueSnapshot(), { active: 3, queued: 1, concurrency: 3 });

  first();
  const fourth = await fourthPromise;
  assert.equal(typeof fourth, 'function');
  assert.deepEqual(repoCloneQueueSnapshot(), { active: 3, queued: 0, concurrency: 3 });

  second();
  third();
  fourth();
  assert.deepEqual(repoCloneQueueSnapshot(), { active: 0, queued: 0, concurrency: 3 });
});

test('repo clone command degrades when optional Linux schedulers are unavailable', () => {
  const gitArgs = ['clone', '--progress', '--', 'source', 'dest'];
  assert.deepEqual(repoCloneCommand(gitArgs, 'darwin', ''), {
    command: 'git',
    args: gitArgs,
    resourceControl: 'none',
  });
  assert.deepEqual(repoCloneCommand(gitArgs, 'linux', ''), {
    command: 'git',
    args: gitArgs,
    resourceControl: 'none',
  });
});

test('shutdown cancels queued clones instead of starting them', async () => {
  const slots = await Promise.all([
    acquireRepoCloneSlot(),
    acquireRepoCloneSlot(),
    acquireRepoCloneSlot(),
  ]);
  const queued = acquireRepoCloneSlot();
  assert.deepEqual(repoCloneQueueSnapshot(), { active: 3, queued: 1, concurrency: 3 });

  shutdownRepoCloneScheduler();
  assert.equal(await queued, undefined);
  for (const release of slots) release?.();
  assert.deepEqual(repoCloneQueueSnapshot(), { active: 0, queued: 0, concurrency: 3 });
  assert.equal(await acquireRepoCloneSlot(), undefined);
});
