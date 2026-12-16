import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { nativeFirstQuery } from '../dist/local-chats/locator.js';
import { readNativeSessionHistory } from '../dist/actions/session-history-reader.js';

const canonical = (id, content, type = 'UserMessage') => ({
  type: 'event_msg', payload: { type: 'item_completed', turn_id: 'first-turn', item: { id, type, content } },
});

async function firstQuery(t, rows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-first-query-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = randomUUID();
  const file = path.join(home, 'sessions', `rollout-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [{ type: 'session_meta', payload: { id, cwd: home, source: 'cli' } }, ...rows]
    .map((row) => JSON.stringify(row)).join('\n') + '\n');
  const stat = fs.statSync(file);
  const query = nativeFirstQuery({ provider: 'codex', sessionId: id, nativeFile: file, nativeDevice: stat.dev, nativeInode: stat.ino });
  const history = await readNativeSessionHistory({ provider: 'codex', sessionId: id, home, chatId: 'chat_review' });
  return { query, renderedQuery: history.events.find((event) => event.type === 'started')?.payload.text };
}

test('canonical-only Codex UserMessage supplies the same first query as native history', async (t) => {
  const result = await firstQuery(t, [
    canonical('user-first', [{ type: 'text', text: '修复退款异常' }]),
    canonical('user-second', [{ type: 'text', text: '这是后续提问' }]),
  ]);
  assert.equal(result.query, '修复退款异常');
  assert.equal(result.query, result.renderedQuery);
});

test('canonical user type variants and mixed content reuse native text decoding', async (t) => {
  for (const type of ['UserMessage', 'userMessage', 'user_message']) {
    const result = await firstQuery(t, [canonical('user-first', [
      { type: 'text', text: '检查接口' },
      { type: 'image', url: 'not-user-text', text: '忽略图片字段' },
      { type: 'input_text', text: '补充回归测试' },
    ], type)]);
    assert.equal(result.query, '检查接口\n补充回归测试', type);
    assert.equal(result.query, result.renderedQuery, type);
  }
});

test('assistant/tool records, bootstrap context and empty canonical content are not the first query', async (t) => {
  const result = await firstQuery(t, [
    canonical('assistant-first', [{ type: 'text', text: '助手正文' }], 'AgentMessage'),
    { type: 'response_item', payload: { type: 'function_call_output', output: '工具输出' } },
    canonical('bootstrap', [{ type: 'text', text: '# AGENTS.md instructions for /repo\n<INSTRUCTIONS>context</INSTRUCTIONS>' }]),
    canonical('empty', [{ type: 'text', text: '  ' }]),
    canonical('user-first', [{ type: 'text', text: '用户首问' }]),
  ]);
  assert.equal(result.query, '用户首问');
});

test('legacy and mixed-format Codex history still keep the original first query', async (t) => {
  const legacy = { type: 'event_msg', payload: { type: 'user_message', message: '原始首问' } };
  for (const rows of [[legacy], [legacy, canonical('user-first', [{ type: 'text', text: '原始首问' }]),
    canonical('user-next', [{ type: 'text', text: '后续提问' }])]]) {
    assert.equal((await firstQuery(t, rows)).query, '原始首问');
  }
});

test('canonical first-query extraction retains the existing input bound', async (t) => {
  assert.equal((await firstQuery(t, [canonical('user-first', [{ type: 'text', text: '字'.repeat(5000) }])])).query, '字'.repeat(4000));
});
