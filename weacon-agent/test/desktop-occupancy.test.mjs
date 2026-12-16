import assert from 'node:assert/strict';
import test from 'node:test';
import { couldOwnDesktopSession } from '../dist/desktop/occupancy.js';

const locator = { sessionId: 'b62fcafc-5fc0-4019-aaca-b286c59e7bc3', realHome: '/home/user/.codex', realCwd: '/home/user/task' };
const same = { home: locator.realHome, cwd: locator.realCwd };

test('desktop resume fences exact native ownership without blocking unrelated processes', () => {
  assert.equal(couldOwnDesktopSession('codex resume --no-daemon ' + locator.sessionId, locator, same), true);
  assert.equal(couldOwnDesktopSession('codex resume --no-daemon ' + locator.sessionId, locator, { ...same, cwd: '/elsewhere' }), true);
  assert.equal(couldOwnDesktopSession('codex resume --no-daemon ' + locator.sessionId, locator, { ...same, home: '/other/home' }), false);
  assert.equal(couldOwnDesktopSession('codex resume 786ee647-b771-4f07-8bbd-553c612d891f', locator, same), false);
  assert.equal(couldOwnDesktopSession('codex app-server --stdio', locator, { ...same, cwd: '/other/task' }), false);
  assert.equal(couldOwnDesktopSession('codex app-server --stdio', locator, { ...same, daemon: true }), false);
  assert.equal(couldOwnDesktopSession('codex app-server --stdio', locator, { ...same, cwd: '/other/task', transcriptOpen: true }), true);
  assert.equal(couldOwnDesktopSession('codex', locator, same), true);
  assert.equal(couldOwnDesktopSession('codex --help', locator, same), false);
});
