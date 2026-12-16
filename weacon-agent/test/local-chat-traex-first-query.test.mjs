import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { nativeFirstQuery } from '../dist/local-chats/locator.js';

const message = (text, role = 'user') => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
const mutation = (items, metadata) => ({ type: 'history_mutation', payload: { operation: 'append', items,
  ...(metadata === undefined ? {} : { item_metadata: metadata }) } });
const systemReminder = '<system-reminder>\nAs you answer the user\'s questions, you can use the following context:\n# gitStatus\nCurrent branch: main\n# currentDate\nToday is 2026-11-14.\n</system-reminder>';
const environment = '<environment_context>\n<filesystem><workspace_roots><root>/repo</root></workspace_roots></filesystem>\n</environment_context>';

function firstQuery(t, rows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-traex-query-regression-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const file = path.join(home, 'rollout.jsonl');
  fs.writeFileSync(file, [{ type: 'session_meta', payload: { id: sessionId, cwd: home, source: 'cli' } }, ...rows]
    .map(row => JSON.stringify(row)).join('\n') + '\n');
  const stat = fs.statSync(file);
  return nativeFirstQuery({ provider: 'traex', sessionId, nativeFile: file, nativeDevice: stat.dev, nativeInode: stat.ino });
}

test('real TraeX bootstrap mutations cannot replace the explicitly identified first user input', t => {
  assert.equal(firstQuery(t, [
    mutation([message(systemReminder), message(environment)]),
    { type: 'history_mutation', payload: { version: 1, operation: 'append',
      display_completions: [], items: [message('修复支付异常')], item_metadata: [{ item_index: 0, user_input_order: 0 }] } },
    mutation([message('后续问题')], [{ item_index: 0, user_input_order: 1 }]),
  ]), '修复支付异常');
});

test('native item indices and input order take precedence over unmarked or earlier fallback text', t => {
  assert.equal(firstQuery(t, [
    mutation([message('没有原生输入身份的上下文')]),
    mutation([message('后续输入'), message('忽略的 user 上下文'), message('真正首问')], [
      { item_index: 0, user_input_order: 2 }, { item_index: 2, user_input_order: 0 },
    ]),
    mutation([message('迟到的后续问题')], [{ item_index: 0, user_input_order: 1 }]),
  ]), '真正首问');
});

test('explicit user identity preserves literal text resembling bootstrap instructions', t => {
  for (const text of [systemReminder, environment, '# AGENTS.md instructions for /repo\n<INSTRUCTIONS>用户粘贴内容</INSTRUCTIONS>']) {
    assert.equal(firstQuery(t, [mutation([message(text)], [{ item_index: 0, user_input_order: 0 }])]), text);
  }
});

test('a later turn resetting its input order cannot replace the first proven user query', t => {
  assert.equal(firstQuery(t, [
    mutation([message('最早的真实用户输入')], [{ item_index: 0, user_input_order: 2 }]),
    mutation([message('后续轮次的输入')], [{ item_index: 0, user_input_order: 0 }]),
  ]), '最早的真实用户输入');
});

test('malformed or absent input identities in a metadata-bearing mutation cannot invent a query', t => {
  for (const metadata of [[], [{ item_index: -1, user_input_order: 0 }], [{ item_index: 0.5, user_input_order: 0 }],
    [{ item_index: 0, user_input_order: -1 }], [{ item_index: 0, user_input_order: '0' }],
    [{ item_index: 0, user_input_order: Infinity }], [{ item_index: 8, user_input_order: 0 }]]) {
    assert.equal(firstQuery(t, [mutation([message('不能作为真实输入')], metadata)]), undefined);
  }
  assert.equal(firstQuery(t, [mutation([message('assistant', 'assistant')], [{ item_index: 0, user_input_order: 0 }])]), undefined);
});

test('legacy TraeX formats skip full bootstrap blocks and keep their first real query', t => {
  for (const user of [
    mutation([message('旧版首问')]),
    { type: 'response_item', payload: message('旧版首问') },
    { type: 'event_msg', payload: { type: 'user_message', message: '旧版首问' } },
  ]) {
    assert.equal(firstQuery(t, [mutation([message(systemReminder), message(environment)]), user]), '旧版首问');
  }
  assert.equal(firstQuery(t, [mutation([message(systemReminder), message(environment)])]), undefined);
  const text = `${environment}\n请解释这个配置`;
  assert.equal(firstQuery(t, [mutation([message(text)])]), text);
});

test('empty or image-only native input does not become a title and the existing bound remains', t => {
  assert.equal(firstQuery(t, [mutation([message('未标记的上下文不能给纯图片输入命名')]),
    mutation([{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'ignored' }] }],
    [{ item_index: 0, user_input_order: 0 }])]), undefined);
  assert.equal(firstQuery(t, [mutation([message('字'.repeat(5000))], [{ item_index: 0, user_input_order: 0 }])]), '字'.repeat(4000));
});
