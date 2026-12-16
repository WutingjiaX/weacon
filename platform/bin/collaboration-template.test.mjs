import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_OBSERVER_PROMPT_TEMPLATE,
  OBSERVER_PROMPT_VARIABLES,
  renderObserverPromptTemplate,
} from '../module/tasks/collaboration-template.ts';

test('the default observer prompt exposes every configurable section variable', () => {
  for (const variable of Object.values(OBSERVER_PROMPT_VARIABLES)) {
    assert.match(DEFAULT_OBSERVER_PROMPT_TEMPLATE, new RegExp(variable.replace(/[${}]/g, '\\$&')));
  }
});

test('prompts without template variables are used verbatim', () => {
  const rendered = renderObserverPromptTemplate('重点检查测试覆盖率。', {
    guardrails: 'GUARDRAILS',
    taskContext: 'CONTEXT',
    readOnlyWorkflow: 'WORKFLOW',
    teamRequirements: 'TEAM',
  });

  assert.equal(rendered, '重点检查测试覆盖率。');
});

test('an explicitly empty prompt remains empty', () => {
  const rendered = renderObserverPromptTemplate('', {
    guardrails: 'GUARDRAILS',
    taskContext: 'CONTEXT',
    readOnlyWorkflow: 'WORKFLOW',
    teamRequirements: 'TEAM',
  });

  assert.equal(rendered, '');
});

test('rendering replaces variables according to their configured order', () => {
  const rendered = renderObserverPromptTemplate(
    [
      OBSERVER_PROMPT_VARIABLES.taskContext,
      OBSERVER_PROMPT_VARIABLES.guardrails,
      OBSERVER_PROMPT_VARIABLES.teamRequirements,
      OBSERVER_PROMPT_VARIABLES.readOnlyWorkflow,
    ].join('\n'),
    {
      guardrails: 'GUARDRAILS',
      taskContext: 'CONTEXT',
      readOnlyWorkflow: 'WORKFLOW',
      teamRequirements: 'TEAM',
    },
  );

  assert.equal(rendered, 'CONTEXT\nGUARDRAILS\nTEAM\nWORKFLOW');
});
