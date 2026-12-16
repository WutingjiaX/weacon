import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../app/lib/feishuChatLink.ts', import.meta.url), 'utf8');
const exports = {};
new Function('exports', ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(exports);
const { feishuChatUrl, extractFeishuChatIds } = exports;
const id = 'oc_0123456789abcdef0123456789abcdef';

test('group links use the fixed Feishu origin and reject invalid or oversized IDs', () => {
  assert.equal(feishuChatUrl(` ${id}\n`), `https://applink.feishu.cn/client/chat/open?openChatId=${id}`);
  assert.ok(feishuChatUrl(`oc_${'a'.repeat(125)}`));
  for (const invalid of [null, undefined, 1, {}, '', 'oc_', 'chat-uuid', `oc_${'a'.repeat(126)}`,
    'https://evil.example', 'javascript:alert(1)', 'oc_x&openChatId=other', 'oc_x/y', 'oc_a b']) {
    assert.equal(feishuChatUrl(invalid), null);
  }
});

test('log group links recognize query, nested request and response fields and deduplicate', () => {
  const other = 'oc_other-group';
  assert.deepEqual(extractFeishuChatIds(
    JSON.stringify({ groupid: [` ${id} `, id] }),
    JSON.stringify({ data: [{ feishu_chat_id: id }, { openChatId: other }, { chat_id: 'weacon-chat-uuid' }] }),
    JSON.stringify({ ok: true, groupId: id, nested: { group_ids: [other, 123, null, 'oc_invalid&x=y'] } }),
  ), [id, other]);
});

test('plain message content, malformed and missing log fields do not produce group links', () => {
  assert.deepEqual(extractFeishuChatIds(null, undefined, '', '{truncated', JSON.stringify({
    title: id, message: `groupid=${id}`, token: id, groupId: { unexpected: id },
    chat_id: 'weacon-chat-uuid', nested: [id],
  })), []);
});

test('deeply nested log data does not overflow recursive traversal', () => {
  const nested = '{"value":'.repeat(5000) + JSON.stringify({ chat_id: id }) + '}'.repeat(5000);
  assert.deepEqual(extractFeishuChatIds(nested), [id]);
});
