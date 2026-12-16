import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldSkipFeatureSessionTransferError } from '../module/tasks/feature-chat-initialization-policy.mjs';

test('feature initialization skips only a missing native source session', () => {
  assert.equal(
    shouldSkipFeatureSessionTransferError(new Error('chat-session-transfer: source session not found')),
    true,
  );
  assert.equal(
    shouldSkipFeatureSessionTransferError(new Error('chat-session-transfer: transfer metadata not found')),
    false,
  );
  assert.equal(shouldSkipFeatureSessionTransferError('chat-session-transfer: source session not found'), false);
});
