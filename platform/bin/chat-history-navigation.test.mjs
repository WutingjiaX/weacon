import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as mentions from '../app/lib/chatMentions.mjs';
import * as devboxTarget from '../app/lib/chatDevboxTarget.mjs';

function load(path, modules = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const exports = {};
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(name in modules, `unexpected dependency ${name}`);
    return modules[name];
  });
  return exports;
}

const botPromptContext = load('../module/user-bot-gateway/bot-prompt-context.ts');
const { buildChatHistoryEntries: build, historyEntryAtIndex: anchor, historyPlainText: plain,
  historyPromptIndexMap: promptMap, visibleHistoryEntryIds: visible } = load('../app/lib/chatHistoryEntries.ts', {
  '../../module/user-bot-gateway/bot-prompt-context': botPromptContext,
  './chatMentions.mjs': mentions, './chatDevboxTarget.mjs': devboxTarget,
});

const row = (key, kind, text, extra = {}) => ({ key, type: 'message', message: { key, kind, text, ...extra } });

test('DevBox query navigation titles use the user-visible tag', () => {
  const target = { kind: 'devbox', devboxId: 'box-internal', devboxName: '预发机', taskId: 'task-internal', taskName: '支付重构' };
  const token = mentions.devboxMentionToken(target);
  const { prompt } = devboxTarget.buildDevboxTargetPrompt(`列出 ${token} 的 Chat`, { ...target, token }, {
    messageId: 'history-fixture', createRequestId: '4e63b34e-2b29-45a4-abbf-4026f10d934e',
  });
  const entries = build([row('user', 'user', prompt)]);
  assert.equal(entries[0].title, '列出 @预发机 / 支付重构 的 Chat');
});

test('indexes visible user queries and commands, with tools inside their parent range', () => {
  const entries = build([
    row('system', 'compaction'),
    row('u1', 'user', '第一问'), row('tool', 'activity', 'Read'),
    row('a1', 'assistant', '执行中'), row('a2', 'assistant', '**最终答案** [文件](./file.ts)'),
    row('u2', 'command', undefined, { role: 'user', name: '/compact', message: '压缩上下文' }),
    row('status', 'compaction'), { key: 'running', type: 'running' },
  ], true);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].targetKey, 'u1');
  assert.equal(entries[0].index, 1);
  assert.equal(entries[0].endIndex, 4);
  assert.equal(entries[0].preview, '最终答案 文件');
  assert.equal(entries[1].title, '压缩上下文');
  assert.equal(entries[1].preview, '正在处理…');
});

test('consecutive questions and repeated text remain independent destinations', () => {
  const entries = build([row('u1', 'user', '继续'), row('u2', 'user', '继续'), row('a', 'assistant', '结果')]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].preview, '暂无文字回复');
  assert.equal(entries[1].preview, '结果');
  assert.notEqual(entries[0].targetKey, entries[1].targetKey);
});

test('attachments and image-only questions have readable titles', () => {
  const entries = build([
    row('file', 'user', '', { resources: [{ resourceId: 'r1', fileName: '设计稿.png' }] }),
    row('image', 'image', undefined, { role: 'user', images: [{}] }),
    row('agent-image', 'image', undefined, { role: 'assistant', images: [{}] }),
  ]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].title, '设计稿.png');
  assert.equal(entries[1].title, '图片提问');
});

test('Claude fragments sharing one native UUID form one node, retaining original top anchor', () => {
  const identity = { nativeMessageIds: ['uuid-1'], occurredAt: '2026-10-19T01:00:00Z' };
  const entries = build([
    row('resources', 'user', '', { ...identity, resources: [{ resourceId: 'file', fileName: '原稿.pdf' }] }),
    row('image', 'image', undefined, { ...identity, role: 'user', images: [{}] }),
    row('text', 'user', '分析这个文件', identity), row('assistant', 'assistant', '结论'),
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, '分析这个文件');
  assert.equal(entries[0].targetKey, 'resources');
  assert.deepEqual(entries[0].promptIndexes, [0, 1, 2]);
  const canonical = build([row('canonical', 'user', '分析这个文件', {
    ...identity, resources: [{ resourceId: 'file', fileName: '原稿.pdf' }],
  })]);
  assert.equal(entries[0].title, canonical[0].title);
});

test('machine context is excluded from previews while visible collaboration labels remain', () => {
  assert.equal(plain('<weacon-chat-session chat-id="id">/private/session.jsonl</weacon-chat-session>\n帮我分析'), '帮我分析');
  assert.equal(plain('<devbox-observer-context>private context</devbox-observer-context><observer-question>问题</observer-question>'), '问题');
  assert.equal(plain('<weacon-subagent-result subagent-chat-id="child" label="检查测试">internal answer</weacon-subagent-result>'), 'Subagent 结论：检查测试');
});

test('Feishu request projection applies only to user prompt titles', () => {
  const request = botPromptContext.buildFeishuCurrentRequestPrompt('先检查环境\n再整理问题');
  const [question, command] = build([
    row('u', 'user', request),
    row('a', 'assistant', request),
    row('command', 'command', request, { role: 'user' }),
  ]);
  assert.equal(question.title, '先检查环境 再整理问题');
  assert.equal(question.preview, plain(request).slice(0, 360));
  assert.equal(command.title, plain(request).slice(0, 120));
});

test('failure, empty history and preview truncation have predictable fallbacks', () => {
  assert.deepEqual(build([]), []);
  assert.equal(build([row('u', 'user', '问'), row('e', 'error', '连接中断')])[0].preview, '执行失败：连接中断');
  const [entry] = build([row('u', 'user', '问'.repeat(1000)), row('a', 'assistant', '答'.repeat(1000))]);
  assert.equal(entry.title.length, 120);
  assert.equal(entry.preview.length, 360);
});

test('interruption has a neutral preview and diagnostics and warnings do not preview as replies', () => {
  const entries = build([
    row('u1', 'user', '第一轮'), row('d1', 'diagnostic', 'stderr 详情'), row('i', 'interrupted', '本轮已停止'),
    row('u2', 'user', '第二轮'), row('w', 'warning', '配置提示'), row('d2', 'diagnostic', 'stderr 详情'),
  ]);
  assert.deepEqual(entries.map(({ preview }) => preview), ['本轮已停止', '暂无文字回复']);
});

test('rail scroll anchor follows the reading position independently of prompt visibility', () => {
  const entries = build([row('u1', 'user', '一'), row('tool', 'activity'), row('u2', 'user', '二'), row('a', 'assistant', '答')]);
  assert.equal(anchor(entries, 0)?.id, 'u1');
  assert.equal(anchor(entries, 1)?.id, 'u1');
  assert.equal(anchor(entries, 2)?.id, 'u2');
  assert.equal(anchor(entries, 3)?.id, 'u2');
  assert.equal(anchor([], 0), undefined);
});

test('visibility can include multiple prompts while ignoring virtualizer overscan', () => {
  const entries = build([row('u1', 'user', '一'), row('a1', 'assistant', '答'), row('u2', 'user', '二'), row('a2', 'assistant', '答'), row('u3', 'user', '三')]);
  const rows = Array.from({ length: 5 }, (_, index) => ({ index, start: index * 100, end: index * 100 + 80 }));
  assert.deepEqual([...visible(promptMap(entries), rows, 10, 250)], ['u1', 'u2']);
  assert.deepEqual([...visible(promptMap(entries), rows, 100, 100)], []);
  assert.deepEqual([...visible(promptMap(entries), rows, 200, 280)], ['u2', 'u3']);
});

test('prompt visibility requires a positive viewport intersection, not just an adjacent row', () => {
  const entries = build([row('u', 'user', '问')]);
  const rows = [{ index: 0, start: 100, end: 180 }];
  const map = promptMap(entries);
  assert.deepEqual([...visible(map, rows, 0, 100)], []);
  assert.deepEqual([...visible(map, rows, 180, 100)], []);
  assert.deepEqual([...visible(map, rows, 120, 0)], []);
  assert.deepEqual([...visible(map, rows, 0, 101)], ['u']);
  assert.deepEqual([...visible(map, rows, 179, 100)], ['u']);
});

test('a visible user fragment colors its entry even when the first fragment is offscreen', () => {
  const common = { nativeMessageIds: ['uuid'] };
  const entries = build([row('attachment', 'user', '', { ...common, resources: [{ resourceId: 'r', fileName: '图.png' }] }), row('text', 'user', '看这张图', common), row('a', 'assistant', '答案')]);
  const map = promptMap(entries);
  assert.deepEqual([...map], [[0, 'attachment'], [1, 'attachment']]);
  assert.deepEqual([...visible(map, [{ index: 0, start: 0, end: 80 }, { index: 1, start: 100, end: 180 }, { index: 2, start: 200, end: 900 }], 120, 600)], ['attachment']);
  assert.deepEqual([...visible(map, [{ index: 2, start: 200, end: 900 }], 300, 100)], []);
});
