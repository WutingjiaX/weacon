import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as React from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import * as userReferences from '../app/lib/userReferencePrompt.mjs';
import * as claudeProtocol from '../app/lib/claudeProtocolMessage.mjs';
import * as mentions from '../app/lib/chatMentions.mjs';
import * as devboxTarget from '../app/lib/chatDevboxTarget.mjs';

function load(path, modules = {}) {
  const exports = {};
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name];
  });
  return exports;
}
const model = load('../app/lib/chatSearch.ts');
const parser = load('../app/lib/chatSessionPrompt.ts', {
  './userReferencePrompt.mjs': userReferences, './claudeProtocolMessage.mjs': claudeProtocol, './chatDevboxTarget.mjs': devboxTarget,
});
const botPromptContext = load('../module/user-bot-gateway/bot-prompt-context.ts');
const projection = load('../app/lib/chatSearchDocuments.ts', {
  react: React, 'react-markdown': Markdown, 'remark-gfm': remarkGfm,
  './chatSearchProjection': load('../app/lib/chatSearchProjection.ts'),
  './chatSessionPrompt': parser, './userReferencePrompt.mjs': userReferences, './chatMentions.mjs': mentions,
  './observerPrompt': load('../app/lib/observerPrompt.ts'),
  '@/module/user-bot-gateway/bot-prompt-context': botPromptContext,
});
const all = new Set(['user', 'agent', 'tool']);
const prose = new Set(['user', 'agent']);
const doc = (id, text, source = 'agent') => ({ id, rowKey: id, text, source });
const row = (key, kind, text, extra = {}) => ({ key, type: 'message', message: { key, kind, text, ...extra } });
const search = (docs, query, mode = 'fuzzy', scopes = all) => model.searchChatDocuments(docs, query, mode, scopes);

test('indexes the DevBox tag label without prompt scaffolding or target IDs', () => {
  const target = { kind: 'devbox', devboxId: 'box-internal', devboxName: '预发机', taskId: 'task-internal', taskName: '支付重构' };
  const token = mentions.devboxMentionToken(target);
  const { prompt } = devboxTarget.buildDevboxTargetPrompt(token, { ...target, token }, {
    messageId: 'search-fixture', createRequestId: '4e63b34e-2b29-45a4-abbf-4026f10d934e',
  });
  const items = [row('devbox', 'user', prompt)];
  const { documents } = projection.buildChatSearchDocuments(items);
  assert.equal(documents[0].text, '新建 Chat · @预发机 / 支付重构');
  assert.deepEqual(search(documents, '支付重构').map((hit) => hit.id), ['devbox']);
  assert.deepEqual(search(documents, 'box-internal'), []);
});

test('fuzzy matches all space-separated words in one message, in either order', () => {
  const docs = [doc('a', '定位到搜索结果'), doc('b', '只有搜索'), doc('c', '只有定位')];
  assert.deepEqual(search(docs, '搜索 定位').map((hit) => hit.id), ['a']);
  assert.equal(search(docs, '搜索 不存在').length, 0);
  assert.equal(search(docs, '搜索定位').length, 0, 'Chinese words are not silently segmented');
});

test('exact requires a contiguous literal and never interprets regex syntax', () => {
  assert.equal(search([doc('a', '搜索需要定位')], '搜索 定位', 'exact').length, 0);
  assert.equal(search([doc('a', 'const x = a.*[0];')], 'a.*[0]', 'exact').length, 1);
  assert.equal(search([doc('a', 'abcdef')], 'a.*f', 'exact').length, 0);
});

test('case, full-width letters, composed Unicode and whitespace share original-text offsets', () => {
  for (const [text, query, expected] of [
    ['xx ＡＢＣ yy', 'abc', 'ＡＢＣ'], ['xx cafe\u0301 yy', 'CAFÉ', 'cafe\u0301'],
    ['x foo\n  \tbar y', 'FOO bar', 'foo\n  \tbar'], ['x ﬃ y', 'ffi', 'ﬃ'],
    ['x İ y', 'i', 'İ'],
  ]) {
    const [result] = search([doc('a', text)], query, 'exact');
    assert.ok(result, text);
    assert.equal(text.slice(result.ranges[0].start, result.ranges[0].end), expected);
  }
});

test('default scopes exclude tools and allow any independent combination', () => {
  const docs = [doc('u', 'needle', 'user'), doc('a', 'needle'), doc('t', 'needle', 'tool')];
  assert.deepEqual(search(docs, 'needle', 'fuzzy', prose).map((hit) => hit.id), ['u', 'a']);
  assert.deepEqual(search(docs, 'needle', 'fuzzy', new Set(['tool'])).map((hit) => hit.id), ['t']);
  assert.equal(search(docs, 'needle', 'fuzzy', new Set()).length, 0);
  assert.equal(search(docs, '  ').length, 0);
});

test('results preserve chronology, merge repeated matches per message and expose aligned excerpts', () => {
  const text = 'prefix '.repeat(50) + 'needle twice needle';
  const results = search([doc('z', text), doc('a', 'needle')], 'needle');
  assert.deepEqual(results.map((result) => result.id), ['z', 'a']);
  assert.equal(results[0].ranges.length, 2);
  assert.ok(results[0].excerpt.startsWith('…'));
  for (const range of results[0].excerptRanges) assert.equal(results[0].excerpt.slice(range.start, range.end), 'needle');
});

test('search indexes messages outside a mounted viewport without truncating the result list', () => {
  const docs = Array.from({ length: 1500 }, (_, i) => doc(String(i), `match ${i}`));
  assert.equal(search(docs, 'match').length, 1500);
  assert.equal(search(docs, 'match 1499')[0].id, '1499');
});

test('Markdown uses rendered link text, preserves code punctuation and joins inline nodes', () => {
  const text = projection.searchableMarkdown('**搜索**定位 [文件](https://hidden.example/secret)\n\n```ts\nconst foo_bar = a * b;\n```');
  assert.ok(text.includes('搜索定位'));
  assert.ok(text.includes('文件'));
  assert.ok(!text.includes('hidden.example'));
  assert.ok(text.includes('foo_bar = a * b;'));
  assert.equal(projection.searchableMarkdown('![图片](secret.png)'), '');
});

test('user prompts retain literal Markdown because the composer renders plain text', () => {
  const { documents } = projection.buildChatSearchDocuments([row('u', 'user', '**原样** foo_bar')]);
  assert.equal(documents[0].text, '**原样** foo_bar');
});

test('known wrappers and observer context do not become searchable user prompts', () => {
  const text = '<weacon-chat-session chat-id="other" title="引用">/secret/session.jsonl</weacon-chat-session>\n<devbox-observer-context>private system data</devbox-observer-context>\n<observer-question>可见问题</observer-question>';
  const { documents } = projection.buildChatSearchDocuments([row('u', 'user', text)]);
  assert.equal(documents[0].text, '可见问题');
  assert.equal(search(documents, 'secret').length, 0);
});

test('Feishu search uses only the current request across topic, observer and quote wrappers', () => {
  const { buildFeishuCurrentRequestPrompt, buildFeishuQuotedMessagePrompt } = botPromptContext;
  const query = [
    '当前问题',
    buildFeishuCurrentRequestPrompt('用户粘贴的示例'),
    '保留字面的 </feishu-current-request> 标签',
  ].join('\n');
  const text = [
    '以下是当前飞书话题中的历史。\n历史仅作为背景。',
    '<feishu-group-history relevance="optional" scope="topic">',
    buildFeishuCurrentRequestPrompt('话题旧问题'),
    '</feishu-group-history>\n',
    '<devbox-observer-context>观察说明</devbox-observer-context>\n',
    '<observer-question>',
    buildFeishuCurrentRequestPrompt(query),
    '</observer-question>\n',
    buildFeishuQuotedMessagePrompt(buildFeishuCurrentRequestPrompt('引用旧问题')),
  ].join('\n');
  const { documents } = projection.buildChatSearchDocuments([row('u', 'user', text)]);
  assert.equal(documents[0].text, query);
  assert.equal(search(documents, '旧问题').length, 0);
  assert.equal(search(documents, '观察说明').length, 0);
  assert.equal(search(documents, '当前问题').length, 1);
});

test('Feishu request extraction leaves literal tags and incomplete observer examples as plain text', () => {
  const { buildFeishuCurrentRequestPrompt } = botPromptContext;
  for (const text of [
    '<feishu-current-request>用户写下的标签示例</feishu-current-request>',
    `提示词示例\n<observer-question>\n${buildFeishuCurrentRequestPrompt('示例问题')}`,
  ]) {
    assert.equal(projection.searchableUserText({ kind: 'user', text }), text);
  }
});

test('user mentions use the same visible names as the message bubble', () => {
  const { documents } = projection.buildChatSearchDocuments([row('u', 'user', '请 @user:alice 看一下', {
    mentions: [{ kind: 'user', userId: 'alice', label: '小明' }],
  })]);
  assert.equal(documents[0].text, '请 @小明 看一下');
});

test('tools include input/output while reasoning, skills, subthreads and local submissions are excluded', () => {
  const items = [
    row('u', 'user', '提问'), row('a', 'assistant', '回答'),
    row('t', 'activity', undefined, { category: 'tool', title: 'Read', detail: '/repo/input', result: 'tool output' }),
    ...['reasoning', 'subagent', 'skill'].map((category) => row(category, 'activity', undefined, { category, detail: 'hidden' })),
    row('sub', 'subagent', 'hidden'), row('state', 'compaction', 'hidden'),
    { ...row('pending', 'user', 'pending'), pending: true },
    row('local', 'user', 'local', { localSubmission: true }),
    row('injected', 'user', '<weacon-subagent-result label="s">hidden</weacon-subagent-result>'),
  ];
  const { documents } = projection.buildChatSearchDocuments(items);
  assert.deepEqual(documents.map((d) => d.id), ['u', 'a', 't']);
  assert.equal(search(documents, '/repo/input')[0].source, 'tool');
  assert.equal(search(documents, 'tool output')[0].source, 'tool');
});

test('folded tool targets resolve their current parent after a new operation appears', () => {
  const tool = row('t', 'activity', undefined, { category: 'mcp', title: 'exec', detail: 'needle' });
  const initial = projection.buildChatSearchDocuments([tool]);
  const grouped = projection.buildChatSearchDocuments([{ key: 'operations:t', type: 'operations', items: [tool] }], initial.cache);
  assert.equal(initial.documents[0].rowKey, 't');
  assert.equal(grouped.documents[0].rowKey, 'operations:t');
  assert.equal(grouped.documents[0].id, initial.documents[0].id);
  assert.equal(search(grouped.documents, 'needle')[0].rowKey, 'operations:t');
});

test('projection reuses unchanged documents and updates streamed text without retaining removed messages', () => {
  const first = projection.buildChatSearchDocuments([row('a', 'assistant', 'start'), row('old', 'user', 'old')]);
  const same = projection.buildChatSearchDocuments([row('a', 'assistant', 'start')], first.cache);
  assert.equal(first.documents[0], same.documents[0]);
  assert.equal(same.cache.size, 1);
  const next = projection.buildChatSearchDocuments([row('a', 'assistant', 'start completed')], same.cache);
  assert.equal(search(next.documents, 'completed').length, 1);
  assert.notEqual(same.documents[0], next.documents[0]);
});


test('explicit user commands include both their visible name and description', () => {
  const { documents } = projection.buildChatSearchDocuments([row('cmd', 'command', undefined, {
    role: 'user', name: '/compact', message: '压缩上下文',
  })]);
  assert.equal(search(documents, '/compact')[0].source, 'user');
  assert.equal(search(documents, '压缩上下文')[0].source, 'user');
});
