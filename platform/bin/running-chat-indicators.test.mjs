import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { load, read } from './polling-fixture.mjs';

test('running chat locations are owner scoped and exclude stale agent reports', () => {
  const registry = read('module/tasks/registry.ts');
  const route = read('app/api/tasks/running-chats/route.ts');

  assert.match(route, /parseSession\(token\)/);
  assert.match(route, /listRunningSidebarChats\(identity\.ssoId\)/);
  assert.match(registry, /WHERE agent\.owner_sso_id = \?/);
  assert.match(registry, /agent\.runtime_report_at >= CURRENT_TIMESTAMP - INTERVAL 30 SECOND/);
  assert.match(registry, /JSON_CONTAINS[\s\S]*JSON_QUOTE\(chat\.chat_id\)/);
});

test('collapsed task hierarchy polls and marks both running tasks and DevBoxes', () => {
  const view = read('app/tasks-view.tsx');

  assert.match(view, /fetch\(withBase\('\/api\/tasks\/running-chats'\)/);
  assert.match(view, /useKeyedPollingRefresh\(\['tasks'\]/);
  assert.match(view, /runningByAgent\.get\(agent\.agent_id\)/);
  assert.match(view, /<DevboxChatIndicators\s+running=\{runningTasks\}/);
  assert.match(view, /runningTasks\?\.has\(task\.task_id\) \? \(\s*<LoadingOutlined spin/);
});

test('the same three chats count as two running tasks but three unread chats', () => {
  const require = createRequire(import.meta.url);
  const code = ts.transpileModule(read('app/components/DevboxChatIndicators.tsx'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  // Render the actual trigger and panel together without a browser portal.
  const passthrough = ({ children }) => children;
  const modules = {
    antd: { Button: props => createElement('button', { 'aria-label': props['aria-label'] }, props.children),
      Flex: passthrough, Typography: { Text: passthrough },
      Popover: ({ children, content }) => [children, content] },
    '@ant-design/icons': { LoadingOutlined: () => 'spinner', CloudOutlined: () => null,
      MessageOutlined: () => null, VerticalAlignMiddleOutlined: () => null },
    '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
    '@/theme/tokens': { getSemantic: () => ({}), space: { 1: 4 }, typography: { fontSize: {} } },
    '@/module/tasks/providers': { isChatProvider: () => false },
    './TreeExpandButton': { TreeExpandIcon: () => null }, './TaskTreeRow.module.css': { default: {} },
    './ChatRunStateIndicator': { ChatRunStateIndicator: () => null },
    './CompletionIndicator': { CompletionIndicator: passthrough },
    './AgentChatIcon': {}, './AgentProviderIcon': {},
  };
  const exports = {};
  new Function('exports', 'require', code)(exports, name => modules[name] ?? require(name));
  const groups = new Map([['first', [{ chatId: 'a' }, { chatId: 'b' }]], ['second', [{ chatId: 'c' }]]]);
  const render = props => renderToStaticMarkup(createElement(exports.DevboxChatIndicators, {
    agentName: 'Box', taskCount: 30, ...props,
  }));
  const html = render({ running: groups, unread: groups });
  assert.match(html, /查看Box 的 2 个运行中的任务">.*spinner/);
  assert.match(html, /运行中的任务2/);
  assert.match(html, /查看Box 的 3 个未读对话">.*>3<\/span>/);
  assert.match(html, /未读对话3/);
  assert.doesNotMatch(html, /30/);
  assert.equal(render({}), '30');
});

test('running task groups are scoped to each DevBox and preserve task and chat identities across polls', () => {
  const { groupRunningChats } = load('app/lib/devboxChatGroups.ts');
  const rows = [
    { agent_id: 'a', task_id: 'first', task_name: '同名', task_pinned: 1, chat_id: 'one', chat_title: '主对话' },
    { agent_id: 'a', task_id: 'first', task_name: '同名', task_pinned: 1, chat_id: 'two', chat_title: '子对话' },
    { agent_id: 'a', task_id: 'second', task_name: '同名', chat_id: 'three' },
    { agent_id: 'b', task_id: 'other', chat_id: 'four' },
  ];
  const groups = groupRunningChats(rows);
  assert.deepEqual([...groups.get('a').keys()], ['first', 'second']);
  assert.deepEqual(groups.get('a').get('first').map(chat => chat.chatTitle), ['主对话', '子对话']);
  assert.equal(groups.get('a').get('first')[0].taskPinned, true);
  assert.equal(groups.get('b').get('other')[0].chatId, 'four', 'an older API can still identify the running chat');
  assert.equal(groupRunningChats(rows.slice(1)).get('a').size, 2);
  assert.equal(groupRunningChats(rows.slice(2)).get('a').size, 1);
  assert.equal(groupRunningChats(rows.slice(3)).has('a'), false);
});
