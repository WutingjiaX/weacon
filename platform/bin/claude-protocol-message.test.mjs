import test from 'node:test';
import assert from 'node:assert/strict';
import {
  claudeSkillCommandPrompt,
  claudeSkillMentionForPrompt,
  claudeToolResultText,
  finishRunningSubagents,
  isClaudeAsyncAgentLaunchResult,
  normalizeClaudeMessageContent,
  parseClaudeCommandMessage,
  parseClaudeLocalCommand,
  parseClaudeNamedSkillPrompt,
  parseClaudeTaskNotification,
  selectLatestTurnSubagents,
} from '../app/lib/claudeProtocolMessage.mjs';

test('normalizes string content emitted around Claude compaction boundaries', () => {
  assert.deepEqual(normalizeClaudeMessageContent('Conversation compacted'), [
    { type: 'text', text: 'Conversation compacted' },
  ]);
  const blocks = [{ type: 'text', text: 'already normalized' }];
  assert.equal(normalizeClaudeMessageContent(blocks), blocks);
  assert.deepEqual(normalizeClaudeMessageContent({ text: 'invalid shape' }), []);
});

test('parses Claude slash command envelopes', () => {
  assert.deepEqual(
    parseClaudeCommandMessage('<command-message>xdev-fe:harness-lint</command-message>\n<command-name>/xdev-fe:harness-lint</command-name>'),
    { name: '/xdev-fe:harness-lint', message: 'xdev-fe:harness-lint', args: '' },
  );
  assert.deepEqual(
    parseClaudeCommandMessage('<command-name>/resume</command-name>\n<command-message>resume</command-message>\n<command-args>old-session</command-args>'),
    { name: '/resume', message: 'resume old-session', args: 'old-session' },
  );
  assert.deepEqual(
    parseClaudeCommandMessage('<command-message>xdev-fe:start-work</command-message>\n<command-name>/xdev-fe:start-work</command-name>\n<command-args>完整的用户 prompt\n需要正常换行</command-args>'),
    {
      name: '/xdev-fe:start-work',
      message: 'xdev-fe:start-work 完整的用户 prompt\n需要正常换行',
      args: '完整的用户 prompt\n需要正常换行',
    },
  );
});

test('matches every Skill command with its injected Skill directory', () => {
  const namespaced = parseClaudeCommandMessage(
    '<command-message>xdev-fe:start-work</command-message>\n<command-name>/xdev-fe:start-work</command-name>\n<command-args>完整的用户 prompt\n需要正常换行</command-args>',
  );
  assert.deepEqual(claudeSkillCommandPrompt(namespaced, {
    baseDirectory: '/workspace/.claude/skills/start-work',
  }), {
    name: '/xdev-fe:start-work',
    text: '完整的用户 prompt\n需要正常换行',
  });

  const plain = parseClaudeCommandMessage(
    '<command-message>e2eloop</command-message>\n<command-name>/e2eloop</command-name>\n<command-args>执行完整验收</command-args>',
  );
  assert.deepEqual(claudeSkillCommandPrompt(plain, {
    baseDirectory: '/workspace/.claude/skills/e2eloop',
  }), {
    name: '/e2eloop',
    text: '执行完整验收',
  });
});

test('does not present built-in or unrelated commands as Skill prompts', () => {
  assert.equal(claudeSkillCommandPrompt(
    { name: '/resume', args: 'old-session' },
    { baseDirectory: '/workspace/.claude/skills/e2eloop' },
  ), null);
  assert.equal(claudeSkillCommandPrompt(
    { name: '/xdev-fe:start-work-extra', args: 'prompt' },
    { baseDirectory: '/workspace/.claude/skills/start-work' },
  ), null);
});

test('identifies live Skill prompts from composer metadata', () => {
  const commands = [
    { name: 'e2eloop', source: 'skill' },
    { name: 'xdev-fe:start-work', source: 'plugin' },
    { name: 'resume', source: 'runtime' },
  ];
  assert.deepEqual(claudeSkillMentionForPrompt('/e2eloop 完整 prompt', commands), {
    kind: 'skill', name: 'e2eloop', token: '/e2eloop',
  });
  assert.deepEqual(claudeSkillMentionForPrompt('/xdev-fe:start-work 多行\nprompt', commands), {
    kind: 'skill', name: 'xdev-fe:start-work', token: '/xdev-fe:start-work',
  });
  assert.equal(claudeSkillMentionForPrompt('/resume old-session', commands), null);
  assert.equal(claudeSkillMentionForPrompt('请执行 /e2eloop', commands), null);
});

test('removes only the explicitly identified Skill prefix', () => {
  assert.deepEqual(parseClaudeNamedSkillPrompt('/e2eloop 完整 prompt\n第二行', 'e2eloop'), {
    name: '/e2eloop', text: '完整 prompt\n第二行',
  });
  assert.deepEqual(parseClaudeNamedSkillPrompt('/xdev-fe:start-work prompt', '/xdev-fe:start-work'), {
    name: '/xdev-fe:start-work', text: 'prompt',
  });
  assert.equal(parseClaudeNamedSkillPrompt('/resume old-session', '/e2eloop'), null);
});

test('parses Claude local-only commands and command output', () => {
  assert.deepEqual(parseClaudeLocalCommand('/start-work 这个 skill 在哪里'), {
    kind: 'command', name: '/start-work', message: '这个 skill 在哪里',
  });
  assert.deepEqual(parseClaudeLocalCommand('<local-command-stdout>Unknown &amp; unavailable</local-command-stdout>'), {
    kind: 'output', text: 'Unknown & unavailable',
  });
  assert.deepEqual(parseClaudeLocalCommand('plain local result'), {
    kind: 'output', text: 'plain local result',
  });
});

test('extracts the agent-owned result from task notifications', () => {
  assert.deepEqual(
    parseClaudeTaskNotification('<task-notification><tool-use-id>toolu-123</tool-use-id><status>completed</status><summary>Agent &quot;Explore&quot; finished</summary><result># Done\\nUseful result</result></task-notification>'),
    { toolUseId: 'toolu-123', status: 'completed', summary: 'Agent "Explore" finished', result: '# Done\\nUseful result' },
  );
});

test('recognizes async launch metadata without exposing its internal identifiers', () => {
  const content = [{
    type: 'text',
    text: 'Async agent launched successfully.\\nagentId: secret-agent\\noutput_file: /tmp/private.output',
  }];
  assert.equal(isClaudeAsyncAgentLaunchResult(content), true);
  assert.match(claudeToolResultText(content), /secret-agent/);
});

test('ignores ordinary Claude text', () => {
  assert.equal(parseClaudeCommandMessage('hello'), null);
  assert.equal(parseClaudeTaskNotification('hello'), null);
});

test('does not consume ordinary messages that quote Claude protocol XML', () => {
  assert.equal(
    parseClaudeCommandMessage('请支持这个格式：<command-message>lint</command-message><command-name>/lint</command-name>'),
    null,
  );
  assert.equal(
    parseClaudeTaskNotification('示例：<task-notification><status>completed</status></task-notification>'),
    null,
  );
});

test('selects only subagents dispatched by the latest native user turn', () => {
  const first = { kind: 'subagent', turnKey: 'turn-1', name: 'first' };
  const second = { kind: 'subagent', turnKey: 'turn-2', name: 'second' };
  assert.deepEqual(selectLatestTurnSubagents([
    { kind: 'user', turnKey: 'turn-1' },
    first,
    { kind: 'user', turnKey: 'turn-2' },
    second,
  ]), [second]);
  assert.deepEqual(selectLatestTurnSubagents([
    { kind: 'user', turnKey: 'turn-1' },
    first,
    { kind: 'user', turnKey: 'turn-2' },
  ]), []);
});

test('finishes only subagents that are still running when their parent turn ends', () => {
  const running = { status: 'running' };
  const failed = { status: 'failed' };
  finishRunningSubagents([running, failed], 'completed');
  assert.equal(running.status, 'completed');
  assert.equal(failed.status, 'failed');
});
