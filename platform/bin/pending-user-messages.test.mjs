import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  acknowledgePendingUser,
  canonicalUserEventCount,
  canonicalUserCount,
  confirmedPendingUser,
  compareChatEvents,
  failPendingUser,
  isConfirmedLocalSubmission,
  reconcilePendingUsers,
  removePendingUser,
  startedEventIdentity,
  steeredUserEvent,
} from '../app/lib/pendingUserMessages.mjs';

const pending = (requestId, baselineUserCount = 1) => ({
  requestId,
  baselineUserCount,
  text: 'new prompt',
  status: 'sending',
});

const platformRoot = path.resolve(import.meta.dirname, '..');

test('live started acknowledges only its matching optimistic user message', () => {
  const current = [pending('turn-1'), pending('turn-2')];
  assert.deepEqual(
    acknowledgePendingUser(current, 'turn-1', { text: 'new prompt' }),
    [current[1]],
  );
  assert.deepEqual(acknowledgePendingUser(current, 'other-turn', { text: 'new prompt' }), current);
  assert.deepEqual(acknowledgePendingUser(current, 'turn-1', {}), current);
});

test('optimistic and live started events deduplicate without collapsing native turns', () => {
  const optimistic = { stage: 'started', actionId: 'turn-1', payload: { seq: 0, localSubmission: true } };
  const live = { stage: 'started', actionId: 'turn-1', callbackId: 123, payload: { seq: 0 } };
  assert.equal(startedEventIdentity(optimistic), startedEventIdentity(live));
  assert.notEqual(
    startedEventIdentity({ stage: 'started', actionId: 'native-session', payload: { seq: 0 } }),
    startedEventIdentity({ stage: 'started', actionId: 'native-session', payload: { seq: 2 } }),
  );
});

test('same-turn provider sequence beats browser and DevBox clock skew', () => {
  const optimistic = {
    actionId: 'turn-1',
    createdAt: '2026-08-04T10:05:00.000Z',
    receivedOrder: 1,
    payload: { seq: 0 },
  };
  const progress = {
    actionId: 'turn-1',
    callbackId: 42,
    createdAt: '2026-08-04T10:00:01.000Z',
    receivedOrder: 2,
    payload: { seq: 1 },
  };
  assert.ok(compareChatEvents(optimistic, progress) < 0);
});

test('a local submission without a server timestamp stays after existing history', () => {
  const history = {
    actionId: 'old-turn',
    callbackId: 41,
    createdAt: '2026-08-04T10:00:00.000Z',
    receivedOrder: 1,
    payload: { seq: 4 },
  };
  const optimistic = {
    actionId: 'new-turn',
    receivedOrder: 2,
    payload: { seq: 0, localSubmission: true },
  };
  assert.ok(compareChatEvents(history, optimistic) < 0);
});

test('stale non-empty history does not remove a newly submitted turn', () => {
  const current = [pending('turn-1')];
  const staleHistory = [{
    kind: 'user',
    text: 'the previous prompt can be identical',
  }];
  assert.deepEqual(reconcilePendingUsers(current, staleHistory), current);
});

test('native history confirms the next user turn independent of text transformations', () => {
  const current = [pending('turn-1')];
  const history = [
    { kind: 'user', text: 'the previous prompt can be identical' },
    { kind: 'user', text: '<weacon-chat-session>请用 $review 检查代码</weacon-chat-session>' },
  ];
  assert.deepEqual(reconcilePendingUsers(current, history), []);
  assert.equal(canonicalUserCount(history), 2);
});

test('native history advancement hides only the confirmed optimistic user turn', () => {
	const optimistic = {
		stage: 'started', actionId: 'turn-2',
		payload: { text: 'repeatable prompt', localSubmission: true, baselineUserCount: 1 },
	};
	const previousNative = { stage: 'started', actionId: 'native', payload: { seq: 1, text: 'repeatable prompt' } };
	assert.equal(isConfirmedLocalSubmission(optimistic, [previousNative, optimistic]), false);
	const currentNative = { stage: 'started', actionId: 'native', payload: { seq: 2, text: 'transformed prompt' } };
	assert.equal(isConfirmedLocalSubmission(optimistic, [previousNative, optimistic, currentNative]), true);
	assert.equal(isConfirmedLocalSubmission(currentNative, [previousNative, optimistic, currentNative]), false);
});

test('mixed modern/legacy history retains count compatibility only for new inputs without client aliases', () => {
	const before = { stage: 'started', actionId: 'old', createdAt: '2026-10-30T00:00:00Z',
		payload: { sessionId: 'thread', messageId: 'alice', text: 'A' } };
	const local = { stage: 'started', actionId: 'bob', createdAt: '2026-10-30T00:00:01Z',
		payload: { messageId: 'bob', localSubmission: true, baselineUserCount: 1, text: 'B' } };
	const native = { stage: 'progress', actionId: 'native-session', createdAt: '2026-10-30T00:00:02Z', payload: {
		event: { method: 'item/completed', params: { threadId: 'thread', item: {
			id: 'provider-generated-id', type: 'userMessage', text: 'transformed B',
		} } },
	} };
	assert.equal(isConfirmedLocalSubmission(local, [before, local]), false);
	assert.equal(isConfirmedLocalSubmission(local, [before, local, native]), true,
		'old native item IDs are not client IDs; the existing fallback still applies');
	const waiting = { requestId: 'bob', baselineUserCount: 1 };
	const modern = { kind: 'user', text: 'A', clientMessageIds: ['alice'] };
	const legacy = { kind: 'user', text: 'transformed B', nativeMessageIds: ['provider-generated-id'] };
	assert.equal(confirmedPendingUser(waiting, [modern, legacy]), true);
	assert.deepEqual(reconcilePendingUsers([waiting], [modern, legacy]), []);
	assert.equal(confirmedPendingUser(waiting, [modern, { ...legacy, clientMessageIds: ['carol'] }]), false);
});

test('own request/native aliases or live action acknowledge B while accepted C cannot acknowledge it', () => {
	const waiting = { requestId: 'bob', baselineUserCount: 1 };
	const before = { kind: 'user', clientMessageIds: ['alice'] };
	assert.equal(confirmedPendingUser(waiting, [before, { kind: 'user', clientMessageIds: ['carol'] }]), false);
	assert.equal(confirmedPendingUser(waiting, [before, { kind: 'user', actionId: 'bob' }]), true);
	assert.equal(confirmedPendingUser(waiting, [before, { kind: 'user', nativeMessageIds: ['native-b', 'bob'] }]), true);
	assert.equal(confirmedPendingUser(waiting, [before, { kind: 'user', clientMessageIds: ['bob'] }]), true);
	assert.equal(confirmedPendingUser(waiting, [before, { kind: 'user', actionId: 'bob', localSubmission: true }]), false);
});

test('response-only legacy history participates in optimistic baseline reconciliation', () => {
	const legacyFallback = (seq) => ({
		stage: 'progress', actionId: 'native-session', createdAt: `2026-09-01T01:00:0${seq}.000Z`,
		payload: { event: { method: 'item/completed', params: { item: { type: 'userMessage', text: `legacy-${seq}` } } } },
	});
	const events = [legacyFallback(1), legacyFallback(2)];
	assert.equal(canonicalUserEventCount(events), 2);
	const optimistic = {
		stage: 'started', actionId: 'turn-new', payload: { text: 'new', localSubmission: true, baselineUserCount: 2 },
	};
	assert.equal(isConfirmedLocalSubmission(optimistic, [...events, optimistic]), false);
	const currentNative = { stage: 'started', actionId: 'native-session', payload: { seq: 3, text: 'new' } };
	assert.equal(isConfirmedLocalSubmission(optimistic, [...events, optimistic, currentNative]), true);
});

test('agent-injected Skill context is not a canonical user turn', () => {
	const skillContext = {
		stage: 'progress',
		actionId: 'native-session',
		payload: {
			event: {
				method: 'item/completed',
				params: { item: { type: 'userMessage', text: '<skill>\n<name>deploy</name>\ninstructions\n</skill>' } },
			},
		},
	};
	const optimistic = {
		stage: 'started',
		actionId: 'turn-new',
		payload: { text: 'new prompt', localSubmission: true, baselineUserCount: 0 },
	};
	assert.equal(canonicalUserEventCount([skillContext]), 0);
	assert.equal(isConfirmedLocalSubmission(optimistic, [skillContext, optimistic]), false);
});

test('bootstrap context cannot acknowledge an optimistic submission through either history shape', () => {
	const text = '<environment_context><cwd>/workspace</cwd></environment_context>';
	const contexts = [
		{ stage: 'started', actionId: 'native', payload: { text } },
		{ stage: 'progress', actionId: 'native', payload: { event: {
			method: 'item/completed', params: { item: { type: 'userMessage', text } },
		} } },
	];
	const optimistic = {
		stage: 'started', actionId: 'new',
		payload: { text: '你好', localSubmission: true, baselineUserCount: 0 },
	};
	assert.equal(canonicalUserEventCount(contexts), 0);
	assert.equal(isConfirmedLocalSubmission(optimistic, [...contexts, optimistic]), false);
	const native = { stage: 'started', actionId: 'native', payload: { text: '你好' } };
	assert.equal(isConfirmedLocalSubmission(optimistic, [...contexts, optimistic, native]), true);
});

test('an accepted steer becomes an optimistic user turn until native history confirms it', () => {
  const event = steeredUserEvent({
    requestId: 'queue-1',
    text: '补充要求',
    resources: [{ resourceId: 'image-1', kind: 'image' }],
    baselineUserCount: 2,
    receivedOrder: 9,
    createdAt: '2026-08-11T10:00:00.000Z',
  });
  assert.deepEqual(event, {
    actionId: 'queue-1',
    createdAt: '2026-08-11T10:00:00.000Z',
    receivedOrder: 9,
    stage: 'started',
    payload: {
      seq: 0,
      text: '补充要求',
      resources: [{ resourceId: 'image-1', kind: 'image' }],
      localSubmission: true,
      steered: true,
      baselineUserCount: 2,
    },
  });
  assert.equal(startedEventIdentity(event), 'turn-start:queue-1:0');
});

test('a dispatch failure removes only the failed request', () => {
  const current = [pending('turn-1'), pending('turn-2')];
  assert.deepEqual(removePendingUser(current, 'turn-1'), [current[1]]);
});

test('an asynchronous turn failure keeps the prompt visible but stops its sending state', () => {
  const current = [pending('turn-1'), pending('turn-2')];
  assert.deepEqual(failPendingUser(current, 'turn-1'), [
    { ...current[0], status: 'failed' },
    current[1],
  ]);
});

test('Claude, Codex, and TraeX panels all use scoped pending reconciliation', () => {
  for (const file of ['tasks-claude-chat-panel.tsx', 'tasks-app-server-chat-panel.tsx']) {
    const source = fs.readFileSync(path.join(platformRoot, 'app', file), 'utf8');
    assert.match(source, /acknowledgePendingUser\(current, .*\.actionId, .*\.payload\)/);
    assert.match(source, /reconcilePendingUsers\(current, historyMessages\)/);
    if (file === 'tasks-app-server-chat-panel.tsx') {
      assert.match(source, /isConfirmedLocalSubmission\(row, events\)/);
    }
    assert.match(source, /failPendingUser\(current, .*\.actionId\)/);
    assert.match(source, /localSubmission: true/);
    assert.match(source, /baselineUserCount/);
    assert.match(source, /startedEventIdentity\(event\)/);
    assert.doesNotMatch(source, /\.\.\.pendingUser\.map/);
    assert.doesNotMatch(source, /!initialLoad && history\.length > 0\) setPendingUser\(\[\]\)/);
  }
});
