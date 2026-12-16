import assert from 'node:assert/strict';
import test from 'node:test';
import { codexTurnPreferences } from '../dist/actions/tasks.js';

test('Codex changing model never inherits the previous model effort', () => {
  const thread = { model: 'old', reasoningEffort: 'xhigh' };
  for (const settings of [{ model: 'new' }, { model: 'new', effort: '' }]) {
    const next = codexTurnPreferences('default', settings, thread);
    assert.equal(next.model, 'new');
    assert.equal(next.effort, null);
    assert.equal(next.collaborationMode.settings.reasoning_effort, null);
  }
});

test('Codex an explicit empty effort clears an inherited thread effort', () => {
  const next = codexTurnPreferences('plan', { effort: '' }, { model: 'same', reasoningEffort: 'high' });
  assert.equal(next.model, 'same');
  assert.equal(next.effort, null);
  assert.equal(next.collaborationMode.settings.reasoning_effort, null);
});

test('Codex turn preferences explicitly replace plan with the current platform mode', () => {
  const resumedThread = { model: 'thread-model', reasoningEffort: 'medium' };
  assert.deepEqual(codexTurnPreferences('plan', {}, resumedThread), {
    model: 'thread-model',
    effort: 'medium',
    collaborationMode: {
      mode: 'plan',
      settings: {
        model: 'thread-model',
        reasoning_effort: 'medium',
        developer_instructions: null,
      },
    },
  });
  assert.deepEqual(codexTurnPreferences('default', {}, resumedThread), {
    model: 'thread-model',
    effort: 'medium',
    collaborationMode: {
      mode: 'default',
      settings: {
        model: 'thread-model',
        reasoning_effort: 'medium',
        developer_instructions: null,
      },
    },
  });
});

test('Codex turn preferences preserve an explicit platform model selection', () => {
  assert.deepEqual(
    codexTurnPreferences('default', { model: 'selected-model', effort: 'high' }, { model: 'thread-model', reasoningEffort: 'low' }),
    {
      model: 'selected-model',
      effort: 'high',
      collaborationMode: {
        mode: 'default',
        settings: {
          model: 'selected-model',
          reasoning_effort: 'high',
          developer_instructions: null,
        },
      },
    },
  );
});
