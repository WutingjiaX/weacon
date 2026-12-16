import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as mentions from '../app/lib/chatMentions.mjs';
import * as devboxTarget from '../app/lib/chatDevboxTarget.mjs';

function load(path, modules = {}) {
  const exports = {};
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(name in modules, `unexpected dependency ${name}`);
    return modules[name];
  });
  return exports;
}

const { groupChatOperations: group } = load('../app/lib/chatOperationGroups.ts');
const { buildChatHistoryEntries: history } = load('../app/lib/chatHistoryEntries.ts', {
  '../../module/user-bot-gateway/bot-prompt-context': load('../module/user-bot-gateway/bot-prompt-context.ts'),
  './chatMentions.mjs': mentions, './chatDevboxTarget.mjs': devboxTarget,
});
const row = (key, kind, extra = {}) => ({ key, type: 'message', message: { key, kind, ...extra } });
const running = { key: 'status:running', type: 'running' };

test('older consecutive operations form one group with the latest operation visible below', () => {
  const before = row('a1', 'assistant', { text: '继续检查' });
  const after = row('a2', 'assistant', { text: '已完成' });
  const operations = [row('exec1', 'activity'), row('subagent', 'subagent'), row('exec2', 'activity')];
  const grouped = group([before, ...operations, after]);
  assert.equal(grouped.length, 4);
  assert.equal(grouped[0], before);
  assert.equal(grouped[3], after);
  assert.deepEqual(grouped[1].items, operations.slice(0, -1));
  assert.equal(grouped[2], operations.at(-1));
  assert.equal(grouped[1].key, 'operations:exec1');
});

test('a single operation stays visible without an empty disclosure or source mutations', () => {
  for (const kind of ['activity', 'subagent', 'skill']) {
    const input = Object.freeze([Object.freeze(row('one', kind))]);
    const grouped = group(input);
    assert.equal(grouped.length, 1);
    assert.equal(grouped[0], input[0]);
    assert.equal(input[0].type, 'message');
  }
  assert.deepEqual(group([]), []);
});

test('questions, errors, user messages, images, commands and compaction remain visible boundaries', () => {
  for (const kind of ['ask-user', 'error', 'user', 'image', 'command', 'compaction']) {
    const boundary = row('boundary', kind);
    const grouped = group([row('one', 'activity'), boundary, row('two', 'activity')]);
    assert.equal(grouped.length, 3, kind);
    assert.equal(grouped[1], boundary, kind);
    assert.equal(grouped[0].items.length, 1, kind);
    assert.equal(grouped[2].key, 'two', kind);
    assert.equal(grouped[2].type, 'message', kind);
  }
});

test('a new operation moves the previous one into the group, retaining updates and loading', () => {
  const first = row('exec', 'activity', { status: 'running' });
  const initial = group([first, running]);
  const updated = group([
    row('exec', 'activity', { status: 'success', detail: 'exit code 0' }),
    row('wait', 'activity', { category: 'subagent', status: 'running' }), running,
  ]);
  assert.equal(initial[0], first);
  assert.equal(updated[0].key, 'operations:exec');
  assert.equal(updated[0].items.length, 1);
  assert.equal(updated[0].items[0].message.detail, 'exit code 0');
  assert.equal(updated.at(-1), running);
  assert.equal(updated[1].key, 'wait');
  const next = group([
    ...updated[0].items, updated[1], row('third', 'activity'), running,
  ]);
  assert.equal(next[0].key, updated[0].key);
  assert.equal(next[0].items.length, 2);
  assert.equal(next[1].key, 'third');
  assert.equal(next.at(-1), running);
});

test('updates to the same operation do not archive it or reveal an older operation', () => {
  for (const status of ['running', 'success', 'error']) {
    const latest = row('exec', 'activity', { status, detail: 'updated output' });
    const grouped = group([latest, running]);
    assert.equal(grouped[0], latest);
    assert.equal(grouped[0].message.detail, 'updated output');
    assert.equal(grouped[1], running);
  }
});

test('only the newest operation in the whole conversation stays visible across prose boundaries', () => {
  const first = row('first', 'activity'), second = row('second', 'subagent');
  const prose = row('prose', 'assistant', { text: '继续下一项' });
  const before = group([first, prose]);
  assert.equal(before[0], first, 'prose alone does not archive the latest operation');
  const after = group([first, prose, second]);
  assert.deepEqual(after[0].items, [first]);
  assert.equal(after[1], prose);
  assert.equal(after[2], second);
});

test('grouping and exposing the latest operation retain every item exactly once and in order', () => {
  const input = [row('u', 'user'), row('a', 'assistant'), row('t1', 'activity'),
    row('t2', 'subagent'), row('a2', 'assistant'), row('s', 'skill'), row('t3', 'activity'), running];
  const output = group(input).flatMap((item) => item.type === 'operations' ? item.items : [item]);
  assert.deepEqual(output, input);
  assert.ok(output.every((item, index) => item === input[index]));
});

test('history navigation uses grouped row indexes and retains prose previews', () => {
  const grouped = group([
    row('u1', 'user', { text: '第一问' }), row('t1', 'activity'), row('t2', 'activity'),
    row('a1', 'assistant', { text: '第一答' }), row('u2', 'user', { text: '第二问' }),
    row('t3', 'subagent'), running,
  ]);
  const entries = history(grouped, true);
  assert.equal(entries[0].targetKey, 'u1');
  assert.equal(entries[0].endIndex, 2);
  assert.equal(entries[0].preview, '第一答');
  assert.equal(entries[1].index, 3);
  assert.equal(entries[1].preview, '正在处理…');
});

function disclosureFixture() {
  const slots = [];
  let navigation = null;
  const groupContext = { suppressedGroups: new Set(), suppressGroup(key) { groupContext.suppressedGroups.add(key); } };
  let cursor = 0;
  let tree, selectedChat = 'chat-a', count = 2, expansion;
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      useId: () => 'operation-content', useCallback: (fn) => fn, useContext: (context) => context === 'groups' ? groupContext : navigation,
      useState(initial) {
        const index = cursor++;
        slots[index] ??= { value: initial };
        return [slots[index].value, (next) => { slots[index].value = typeof next === 'function' ? next(slots[index].value) : next; }];
      },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    './ChatSearchContext': { ChatSearchContext: {}, ChatSearchExpansionContext: 'groups' },
    '@ant-design/icons': { RightOutlined: 'chevron' },
    '@/theme/tokens': { space: { 1: 4, 2: 8, 4: 16 }, typography: { fontSize: { xs: 11 } } },
  };
  const { ChatOperationGroup, useChatOperationExpansion, chatOperationItemGap } = load('../app/components/ChatOperationGroup.tsx', modules);
  return {
    chatOperationItemGap,
    search(requestId) { navigation = { requestId, rowKey: 'operations:exec', id: 'exec' }; groupContext.suppressedGroups.clear(); },
    render(chatId = selectedChat, nextCount = count) {
      cursor = 0;
      selectedChat = chatId;
      count = nextCount;
      expansion = useChatOperationExpansion(chatId);
      tree = ChatOperationGroup({
        groupKey: 'operations:exec', count, expanded: expansion.expandedOperationKeys.has('operations:exec'),
        onToggle: () => expansion.toggleOperationGroup('operations:exec'),
        s: { textTertiary: 'grey' }, children: 'original input and output',
      });
      return tree;
    },
    button: () => tree.props.children[0].props,
    content: () => tree.props.children[1],
  };
}

test('disclosure starts closed and supports expand/collapse with accessible state', () => {
  const f = disclosureFixture();
  f.render();
  assert.equal(f.button()['aria-expanded'], false);
  assert.equal(f.content(), false, 'hidden details are not mounted');
  f.button().onClick();
  f.render();
  assert.equal(f.button()['aria-expanded'], true);
  assert.equal(f.button()['aria-controls'], f.content().props.id);
  assert.equal(f.content().props.children, 'original input and output');
  f.button().onClick();
  f.render();
  assert.equal(f.content(), false);
});

test('expanded groups survive streaming and virtual row remounts, with no state leaking to another chat', () => {
  const f = disclosureFixture();
  f.render();
  f.button().onClick();
  f.render('chat-a', 3);
  assert.equal(f.button()['aria-expanded'], true);
  assert.match(f.button()['aria-label'], /^3 项操作/);
  f.render('chat-a', 4); // A fresh disclosure row reads the state stored above virtualization.
  assert.equal(f.button()['aria-expanded'], true);
  f.render('chat-b');
  assert.equal(f.button()['aria-expanded'], false);
});

test('tight spacing applies only around operation groups', () => {
  const { chatOperationItemGap: gap } = disclosureFixture();
  const message = { type: 'message' }, operations = { type: 'operations' };
  assert.equal(gap(message, message), 16);
  assert.equal(gap(message, operations), 4);
  assert.equal(gap(operations, message), 4);
  assert.equal(gap(operations, running), 4);
  assert.equal(gap(message), 0);
});


test('manual search-group collapse survives row recreation and resets only for a new selection', () => {
  const f = disclosureFixture();
  f.search(1); f.render();
  assert.equal(f.button()['aria-expanded'], true);
  f.button().onClick(); f.render();
  assert.equal(f.button()['aria-expanded'], false);
  f.render('chat-a', 3);
  assert.equal(f.button()['aria-expanded'], false, 'a new virtual row reads the suppression above it');
  f.search(2); f.render();
  assert.equal(f.button()['aria-expanded'], true, 'explicit selection can expand it again');
});
