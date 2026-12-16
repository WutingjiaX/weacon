import assert from 'node:assert/strict';
import test from 'node:test';

import { validateScheduledTaskInput, validateScheduledTaskUpdateInput, validateScheduledTaskTriggerInput } from '../dist/scheduled-tasks.js';

const validInput = {
  requestId: 'f52d2945-dfff-4429-a97c-bcd455773aa2',
  name: 'Staging monitor',
  prompt: 'Run the configured monitor.',
  frequency: 'daily',
  weekday: null,
  timeOfDay: '09:00',
  runOnceAt: null,
};

test('scheduled task input preserves an explicit poll task identity', () => {
  const input = validateScheduledTaskInput({ ...validInput, polltaskId: 'sample-monitor-staging' });
  assert.equal(input.polltaskId, 'sample-monitor-staging');
});

test('ordinary scheduled tasks have no poll task identity', () => {
  const input = validateScheduledTaskInput(validInput);
  assert.equal(input.polltaskId, null);
});

test('scheduled task input bounds the poll task identity', () => {
  assert.throws(
    () => validateScheduledTaskInput({ ...validInput, polltaskId: 'x'.repeat(256) }),
    /polltaskId must contain at most 255 characters/,
  );
});

test('scheduled task updates are partial and validate only supplied fields', () => {
  assert.deepEqual(validateScheduledTaskUpdateInput({ name: 'Renamed' }), { name: 'Renamed' });
  assert.deepEqual(validateScheduledTaskUpdateInput({ frequency: 'weekly', weekday: 5, timeOfDay: '17:30' }), {
    frequency: 'weekly', weekday: 5, timeOfDay: '17:30',
  });
  assert.throws(() => validateScheduledTaskUpdateInput({}), /provide at least one field/);
  assert.throws(() => validateScheduledTaskUpdateInput({ timeOfDay: '25:00' }), /time must use HH:mm/);
  assert.throws(() => validateScheduledTaskUpdateInput({ runOnceAt: '2099-02-31 09:00' }), /once time must use/);
});

test('manual trigger input allows only a valid request identity', () => {
  for (const value of [null, {}, { requestId: '' }, { requestId: 'invalid' }]) {
    assert.throws(() => validateScheduledTaskTriggerInput(value), /UUID/);
  }
  assert.deepEqual(validateScheduledTaskTriggerInput({ requestId: validInput.requestId.toUpperCase(), ownerSsoId: 'forged', prompt: 'forged' }), {
    requestId: validInput.requestId,
  });
});
