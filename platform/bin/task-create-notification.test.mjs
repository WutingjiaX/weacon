import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldCreateCallbackNotification } from '../module/agents/notification-policy.mjs';

test('task creation success is quiet while actionable outcomes still notify', () => {
	assert.equal(shouldCreateCallbackNotification({ actionType: 'task-create', type: 'done', notify: false }), false);
	assert.equal(shouldCreateCallbackNotification({ actionType: 'task-create', type: 'failed', notify: false }), true);
	assert.equal(shouldCreateCallbackNotification({ actionType: 'task-create', type: 'cancelled', notify: false }), true);
});

test('task creation suppression does not change the generic callback policy', () => {
	assert.equal(shouldCreateCallbackNotification({ actionType: 'repo-clone', type: 'done', notify: false }), true);
	assert.equal(shouldCreateCallbackNotification({ actionType: 'repo-clone', type: 'progress', notify: false }), false);
	assert.equal(shouldCreateCallbackNotification({ actionType: 'repo-clone', type: 'progress', notify: true }), true);
	assert.equal(shouldCreateCallbackNotification({ actionType: 'file-search', type: 'failed', notify: true }), false);
});
