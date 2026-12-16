import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as agentAssets from '../app/lib/agentAssets.ts';
import * as providers from '../module/tasks/providers.ts';

const source = readFileSync(new URL('../module/user-bot-gateway/bot-agent-compatibility.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const exports = {};
const modules = { '../../app/lib/agentAssets': agentAssets, '../tasks/providers': providers };
new Function('exports', 'require', outputText)(exports, (name) => modules[name]);
const { BotAgentCapabilityError, classifyBotAgentCapabilities, legacyBotAgentSkills } = exports;

const agent = { scope: 'personal', skills: [{ path: 'review/SKILL.md', content: 'Review the work.' }] };
const fullSupport = { agentChat: 1, agentAssets: 1, agentChatPreservesTaskOverlay: 1 };

function probe(flags, available = true) {
  return { ok: true, body: { ok: true, result: { ...flags, providers: { codex: { available }, pi: { available: true } } } } };
}

test('Bot Agent compatibility opts into native Chat only with the full capability set', () => {
  assert.equal(classifyBotAgentCapabilities(probe(fullSupport), 'codex', agent), 'native');
  assert.equal(classifyBotAgentCapabilities(probe({ agentAssets: 1 }), 'codex', agent), 'legacy-files');
  assert.equal(classifyBotAgentCapabilities(probe({ agentAssets: 1, agentChat: 1 }), 'codex', agent), 'legacy-files');
  assert.equal(classifyBotAgentCapabilities(probe({}), 'codex', agent), 'legacy-skills');
  const teamAgent = { ...agent, scope: 'team' };
  assert.equal(classifyBotAgentCapabilities(probe(fullSupport), 'codex', teamAgent), 'native');
  assert.throws(() => classifyBotAgentCapabilities(probe({ agentAssets: 1, agentChat: 1 }), 'codex', teamAgent),
    { message: /团队 Agent 群聊需要支持会话资产隔离/ });
});

test('Bot Agent compatibility distinguishes a transient probe failure from unavailable Provider', () => {
  for (const reply of [{ ok: false, body: { error: 'timeout' } }, { ok: true, body: null },
    { ok: true, body: { ok: false } }, { ok: true, body: { result: { providers: { codex: { available: 'yes' } } } } }]) {
    assert.throws(() => classifyBotAgentCapabilities(reply, 'codex', agent), (error) => {
      assert.ok(error instanceof BotAgentCapabilityError);
      assert.equal(error.retryable, true);
      return true;
    });
  }
  assert.throws(() => classifyBotAgentCapabilities(probe(fullSupport, false), 'codex', agent), (error) => {
    assert.ok(error instanceof BotAgentCapabilityError);
    assert.equal(error.retryable, false);
    assert.match(error.message, /当前 DevBox 无法使用 Codex/);
    return true;
  });
  assert.throws(() => classifyBotAgentCapabilities(probe(fullSupport), 'antigravity', agent),
    { message: /当前 DevBox 无法使用 Antigravity/ });
});

test('legacy Skills fallback projects all text Skills and rejects any loss of files or paths', () => {
  assert.deepEqual(legacyBotAgentSkills(agent), agent.skills);
  const fromFiles = { ...agent, skills: [], files: [{ path: 'skills/review/SKILL.md', content: 'Review the work.' }] };
  assert.deepEqual(legacyBotAgentSkills(fromFiles), agent.skills);
  for (const file of [
    { path: 'wiki/context.md', content: 'private context' },
    { path: 'skills/review/context.bin', content: 'AAE=', encoding: 'base64' },
    { path: 'skills/ review/SKILL.md', content: 'not a stable legacy path' },
    { path: `skills/${'a'.repeat(513)}`, content: 'too long for old Agent' },
  ]) {
    const config = { ...fromFiles, files: [file] };
    assert.equal(classifyBotAgentCapabilities(probe({ agentAssets: 1 }), 'codex', config), 'legacy-files');
    assert.throws(() => classifyBotAgentCapabilities(probe({}), 'codex', config), { message: /无法完整加载/ });
  }
});
