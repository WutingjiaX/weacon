import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendBoundedDiagnostic,
  classifyVirtualChatCorrection,
} from '../app/lib/virtualChatDiagnostics.mjs';

test('classifies the direction of an adjustment actually sent to the scroll element', () => {
  assert.deepEqual(classifyVirtualChatCorrection({ inputDirection: 'backward', adjustment: 10 }), {
    correctionDirection: 'forward', reverse: true,
  });
  assert.equal(classifyVirtualChatCorrection({ inputDirection: 'backward', adjustment: -10 }).reverse, false);
  assert.equal(classifyVirtualChatCorrection({ inputDirection: null, adjustment: 10 }).reverse, false);
  assert.equal(classifyVirtualChatCorrection({ inputDirection: 'forward', adjustment: 0 }).correctionDirection, null);
});

test('diagnostic history keeps only the newest bounded reports', () => {
  assert.deepEqual(appendBoundedDiagnostic([1, 2, 3], 4, 3), [2, 3, 4]);
});
