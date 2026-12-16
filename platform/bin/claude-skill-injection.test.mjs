import assert from 'node:assert/strict';
import test from 'node:test';

import { parseClaudeSkillInjection } from '../app/lib/claudeSkillInjection.mjs';

test('recognizes Claude Code skill content persisted as a user message', () => {
  assert.deepEqual(
    parseClaudeSkillInjection(
      'Base directory for this skill: /home/user/.claude/plugins/example/skills/start-work\n\n# start-work\n\nSkill body.',
    ),
    {
      name: 'start-work',
      baseDirectory: '/home/user/.claude/plugins/example/skills/start-work',
      content: '# start-work\n\nSkill body.',
    },
  );
});

test('does not reclassify an ordinary user message', () => {
  assert.equal(parseClaudeSkillInjection('Please open the start-work skill.'), null);
});

test('falls back to the skill directory name when content has no heading', () => {
  assert.equal(
    parseClaudeSkillInjection('Base directory for this skill: /tmp/skills/review\n\nReview the changes.')?.name,
    'review',
  );
});
