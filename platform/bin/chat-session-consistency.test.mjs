import assert from 'node:assert/strict';
import test from 'node:test';
import {
  shouldRollbackReservedSession,
  terminalNativeSessionMutation,
} from '../module/tasks/session-consistency.mjs';
import { createSessionStateStore } from '../module/tasks/session-state-store.mjs';

test('only an explicit dispatch rejection rolls back a reserved session', () => {
  assert.equal(shouldRollbackReservedSession({ ok: true, status: 202 }), false);
  assert.equal(shouldRollbackReservedSession({ ok: false, status: 400 }), true);
  assert.equal(shouldRollbackReservedSession({ ok: false, status: 503 }), true);
  assert.equal(shouldRollbackReservedSession({ ok: false, status: 504 }), false);
});

test('every Claude terminal stage reconciles the native filesystem fact', () => {
  assert.equal(terminalNativeSessionMutation('chat-done', false), 'clear');
  assert.equal(terminalNativeSessionMutation('chat-failed', false), 'clear');
  assert.equal(terminalNativeSessionMutation('chat-done', true), 'confirm');
  assert.equal(terminalNativeSessionMutation('chat-failed', true), 'confirm');
  assert.equal(terminalNativeSessionMutation('progress', false), 'none');
  assert.equal(terminalNativeSessionMutation('chat-failed', undefined), 'none');
});

test('session store atomically reserves once and ignores stale terminal callbacks', async () => {
  let current = null;
  const execute = async (sql, params) => {
    if (sql.endsWith('session_id IS NULL')) {
      if (current !== null) return { affectedRows: 0 };
      current = params[0];
      return { affectedRows: 1 };
    }
    if (sql.includes('SET session_id = NULL')) {
      if (current !== params[1]) return { affectedRows: 0 };
      current = null;
      return { affectedRows: 1 };
    }
    if (sql.includes('(session_id IS NULL OR session_id = ?)')) {
      if (current !== null && current !== params[2]) return { affectedRows: 0 };
      current = params[0];
      return { affectedRows: 1 };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  };
  const store = createSessionStateStore(execute);
  const reservations = await Promise.all([
    store.reserve('chat-1', 'session-a'),
    store.reserve('chat-1', 'session-b'),
  ]);
  assert.deepEqual(reservations, [true, false]);
  assert.equal(current, 'session-a');
  assert.equal(await store.clearMissing('chat-1', 'session-old'), false);
  assert.equal(await store.confirm('chat-1', 'session-old'), false);
  assert.equal(current, 'session-a');
  assert.equal(await store.clearMissing('chat-1', 'session-a'), true);
  assert.equal(current, null);
});
