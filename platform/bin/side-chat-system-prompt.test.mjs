import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../module/tasks/side-chat-system-prompt.ts', import.meta.url), 'utf8');
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const policy = {};
new Function('exports', 'require', code)(policy, (name) => { assert.equal(name, 'server-only'); return {}; });

test('Platform supplies the complete wording for all record states and all five providers', () => {
  for (const provider of ['claude-code', 'codex', 'traex', 'pi', 'dsh']) {
    const templates = policy.buildSideChatSystemPrompt(provider);
    assert.deepEqual(Object.keys(templates).sort(), ['available', 'noSession', 'notFound', 'unavailable'].sort());
    for (const text of Object.values(templates)) {
      assert.match(text, /^这是主对话旁的一个侧边对话。/);
      assert.doesNotMatch(text, /只读|禁止|不能修改|子代理/);
    }
    assert.match(templates.available, provider === 'dsh' ? /记录目录/ : /记录文件/);
    assert.match(templates.available, /\{\{mainSessionPath\}\}/);
    assert.match(templates.available, /如有必要，可以按需读取/);
    assert.match(templates.noSession, /尚未生成/);
    assert.match(templates.notFound, /未找到/);
    assert.match(templates.unavailable, /平台未提供/);
    for (const state of ['noSession', 'notFound', 'unavailable']) assert.doesNotMatch(templates[state], /\{\{/);
  }
});

test('each dispatch receives a fresh policy snapshot', () => {
  const old = policy.buildSideChatSystemPrompt('codex');
  old.available = 'caller-local mutation';
  assert.notEqual(policy.buildSideChatSystemPrompt('codex').available, old.available);
});
