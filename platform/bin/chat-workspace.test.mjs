import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = (path) => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function load(path, modules = {}) {
  const exports = {};
  const js = ts.transpileModule(source(path), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function('exports', 'require', js)(exports, (name) => modules[name] ?? {});
  return exports;
}
const statuses = load('module/tasks/chat-status.ts');
const board = load('app/lib/chatBoard.ts', { '@/module/tasks/chat-status': statuses });
const requirementBoard = load('app/lib/requirementBoard.ts', { './chatBoard': board });
const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'fragment' };
const hooks = { useMemo: (fn) => fn(), useRef: (value) => ({ current: value }), useState: (value) => [value, () => {}] };
const antd = Object.fromEntries(['Alert', 'Avatar', 'Button', 'Empty', 'Skeleton', 'Space', 'Tabs', 'Tooltip'].map((name) => [name, name]));
antd.Typography = { Text: 'text', Title: 'title', Paragraph: 'paragraph' };
function CreationModal() {}
const workspace = load('app/components/ChatWorkspace.tsx', {
  react: hooks, 'react/jsx-runtime': jsx, antd,
  '@/module/tasks/chat-status': statuses, '../lib/chatBoard': board,
  '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
  '@/theme/tokens': { getSemantic: () => ({}), radius: {}, space: {}, typography: { fontSize: {} } },
  './BusinessTag': { BusinessTag: 'tag' },
  './CreateChatTaskModal': { CreateChatTaskModal: CreationModal },
  '../lib/useChatBoardDrag': { useChatBoardDrag: () => ({ canDrag: () => false, allowClick: () => true }) },
}).ChatWorkspace;
const task = { task_id: 'task', name: '任务 A', owner_sso_id: 'owner', description: '任务内容' };
const chat = (id, status, extra = {}) => ({ chat_id: id, task_id: 'task', title: id, status,
  chat_kind: 'task-chat', provider: 'codex', created_at: '2026-10-19', running: false, run_state: 'idle', ...extra });
const chats = [chat('running', 'in_progress'), chat('old', null), chat('done', 'done', { running: true, run_state: 'running' })];

function expand(node) {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object') return node;
  if (typeof node.type === 'function') return expand(node.type(node.props));
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } };
}
function all(node, predicate) {
  if (Array.isArray(node)) return node.flatMap((child) => all(child, predicate));
  if (!node || typeof node !== 'object') return [];
  return [...(predicate(node) ? [node] : []), ...all(node.props?.children, predicate)];
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  return node && typeof node === 'object' ? text(node.props?.children) : String(node ?? '');
}

test('requirement and task adapters render the same workspace and retain original selection data', () => {
  const req = load('app/components/RequirementWorkspace.tsx', {
    react: hooks, 'react/jsx-runtime': jsx, antd,
    '../lib/requirementBoard': requirementBoard, './ChatWorkspace': { ChatWorkspace: workspace },
  }).RequirementWorkspace;
  const taskView = load('app/components/TaskWorkspace.tsx', {
    react: hooks, 'react/jsx-runtime': jsx, '../lib/chatBoard': board, './ChatWorkspace': { ChatWorkspace: workspace },
  }).TaskWorkspace;
  const selected = [];
  const props = { loading: false, activeTab: 'work', onTabChange() {}, onRetry() {}, onSelectChat: (id) => selected.push(id) };
  const taskNode = taskView({ ...props, task, chats: [...chats, chat('foreign', 'blocked', { task_id: 'another-task' })] });
  const requirementTask = { ...task, requirement_id: 7, chats };
  const reqNode = req({ ...props, requirement: { id: 7, name: '需求', description: '需求内容' },
    currentUserId: 'owner',
    tasks: [requirementTask, { ...task, requirement_id: 8, chats: [chat('another-requirement', 'todo')] }],
    onSelect: (item) => selected.push(item), activeTab: 'work', onTabChange() {} });
  assert.equal(taskNode.type, workspace);
  assert.equal(reqNode.type, workspace);
  assert.deepEqual(taskNode.props.items.map((item) => item.chat.chat_id), reqNode.props.items.map((item) => item.chat.chat_id));
  assert.equal(taskNode.props.activeTab, 'work');
  taskNode.props.onSelect(taskNode.props.items[0]);
  assert.equal(selected[0], taskNode.props.items[0].chat.chat_id);
  const selectedItem = reqNode.props.items[0];
  reqNode.props.onSelect(selectedItem);
  assert.equal(selected[1], selectedItem);
  assert.equal(selectedItem.task, requirementTask, 'requirement callbacks keep their full API metadata');
});

test('requirement creation only offers the current user’s ready Tasks and explains disabled creation', () => {
  const RequirementWorkspace = load('app/components/RequirementWorkspace.tsx', {
    react: hooks, 'react/jsx-runtime': jsx, antd,
    '../lib/requirementBoard': requirementBoard, './ChatWorkspace': { ChatWorkspace: workspace },
  }).RequirementWorkspace;
  const linkedTask = { ...task, agent_id: 'own-machine', requirement_id: 7, workspace_kind: 'task', status: 'ready', repos: [], chats };
  const foreignTask = { ...linkedTask, task_id: 'foreign', owner_sso_id: 'other', agent_id: 'foreign-machine',
    chats: [chat('foreign-chat', 'todo', { task_id: 'foreign' })] };
  const props = { requirement: { id: 7, name: '需求', owner_sso_id: 'other' }, currentUserId: 'owner',
    loading: false, activeTab: 'work', onTabChange() {}, onRetry() {}, onSelect() {} };
  const render = (tasks, extra = {}) => RequirementWorkspace({ ...props, tasks, ...extra });
  const node = render([foreignTask, linkedTask, { ...linkedTask, task_id: 'warnings', status: 'ready_with_warnings' },
    { ...linkedTask, task_id: 'pending', status: 'creating' }, { ...linkedTask, task_id: 'feature', workspace_kind: 'feature' },
    { ...linkedTask, task_id: 'unrelated', requirement_id: 8 }]);
  assert.deepEqual(node.props.creationTasks.map((item) => item.taskId), ['task', 'warnings']);
  assert.equal(node.props.creationDisabledReason, undefined);
  assert.ok(node.props.items.some((item) => item.task === foreignTask), 'other members’ conversations remain visible');
  for (const [tasks, extra, reason] of [
    [[foreignTask], {}, /请先在自己的 DevBox 中创建 Task 并关联此需求/],
    [[], {}, /请先在自己的 DevBox/],
    [[linkedTask], { currentUserId: null }, /正在获取当前用户/],
    [[linkedTask], { readOnly: true }, /只读/],
    [[foreignTask, { ...linkedTask, status: 'creating' }], {}, /暂无已就绪的 Task/],
  ]) {
    const result = render(tasks, extra);
    const tree = workspace(result.props);
    const button = all(tree, (item) => item.type === 'Button' && text(item) === '创建任务')[0];
    assert.equal(button.props.disabled, true);
    const tooltip = all(tree, (item) => item.type === 'Tooltip')[0];
    assert.match(tooltip.props.title, reason);
    assert.equal(tooltip.props.children.type, 'span', 'disabled buttons retain a hover target for the tooltip');
    assert.equal(all(tree, (item) => item.type === CreationModal).length, 0);
  }
});

test('the shared work board separates business state from execution state and opens cards', () => {
  const selected = [], tabs = [];
  const items = board.chatBoardItems([{ ...task, chats: [...chats, chat('planned-chat', 'backlog'), chat('todo-chat', 'todo')] }]);
  const tree = expand(workspace({ title: task.name, items, loading: false, activeTab: 'work',
    onRetry() {}, onTabChange: (tab) => tabs.push(tab), onSelect: (item) => selected.push(item) }));
  const columns = all(tree, (node) => node.type === 'section');
  assert.deepEqual(columns.map((node) => node.props['aria-label']), ['进行中', '待审核', '已完成', '已阻塞', '未设置']);
  assert.doesNotMatch(text(tree), /planned-chat|todo-chat/);
  const done = columns.find((node) => node.props['aria-label'] === '已完成');
  assert.match(text(done), /done.*运行中/);
  const button = all(done, (node) => node.type === 'button')[0];
  button.props.onClick();
  assert.equal(selected[0].chat.chat_id, 'done');
  const tab = all(tree, (node) => node.type === 'Tabs')[0];
  tab.props.onChange('overview');
  tab.props.onChange('invalid');
  assert.deepEqual(tabs, ['overview']);
});

test('both scopes share overview, loading, empty and retry states', () => {
  let retries = 0;
  const props = { title: task.name, items: [], loading: false, activeTab: 'overview', emptyDescription: '该任务暂无对话',
    description: task.description, onTabChange() {}, onSelect() {}, onRetry: () => retries++ };
  assert.match(text(expand(workspace(props))), /任务内容/);
  const overview = expand(workspace({ ...props, items: board.chatBoardItems([{ ...task,
    chats: [chat('planned-chat', 'backlog'), chat('todo-chat', 'todo')],
  }]) }));
  assert.match(text(overview), /共 2 个对话.*待规划1.*待办1/);
  assert.equal(all(expand(workspace(props)), (node) => node.type === 'Empty')[0].props.description, '该任务暂无对话');
  assert.equal(all(expand(workspace({ ...props, loading: true })), (node) => node.type === 'Skeleton').length, 1);
  const failure = expand(workspace({ ...props, error: '网络错误' }));
  const alert = all(failure, (node) => node.type === 'Alert')[0];
  assert.equal(alert.props.description, '网络错误');
  alert.props.action.props.onClick();
  assert.equal(retries, 1);
});

test('create sits to the right of refresh and completion only refreshes the shared board', () => {
  let creating = false, refreshed = 0, navigated = 0;
  const useState = hooks.useState;
  hooks.useState = () => [creating, (value) => { creating = value; }];
  try {
    const props = { title: '任务', items: [], loading: false, activeTab: 'work', onTabChange() {},
      onRetry: () => refreshed++, onSelect: () => navigated++, creationTasks: [{ taskId: 'task', agentId: 'agent', name: '任务', cwdPath: '.' }] };
    const buttons = all(workspace(props), (node) => node.type === 'Button');
    assert.deepEqual(buttons.map(text), ['刷新', '创建任务']);
    buttons[1].props.onClick();
    const modal = all(workspace(props), (node) => node.type === CreationModal)[0];
    assert.deepEqual(modal.props.tasks, props.creationTasks);
    modal.props.onCreated();
    assert.equal(creating, false); assert.equal(refreshed, 1); assert.equal(navigated, 0);
    buttons[1].props.onClick();
    all(workspace(props), (node) => node.type === CreationModal)[0].props.onCancel();
    assert.equal(refreshed, 1, 'cancel does not create or refresh a Chat');
    const readOnly = all(workspace({ ...props, creationDisabledReason: '只读' }), (node) => node.type === 'Button')[1];
    assert.equal(readOnly.props.disabled, true);
  } finally { hooks.useState = useState; }
});

test('Task-level selection renders its board on mobile and preserves original chat routing', () => {
  const file = ts.createSourceFile('view.tsx', source('app/tasks-view.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const printer = ts.createPrinter();
  const declarations = new Map(); let boardNode;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) declarations.set(node.name.text, node.initializer);
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(file) === 'TaskWorkspace') boardNode = node;
    ts.forEachChild(node, visit);
  }
  visit(file);
  function evaluate(node, values) {
    const js = ts.transpileModule('const result = ' + printer.printNode(ts.EmitHint.Unspecified, node, file), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
    }).outputText;
    return new Function('exports', 'require', ...Object.keys(values), js + '\nreturn result;')({}, () => jsx, ...Object.values(values));
  }
  const routes = [], expansions = [], picker = [];
  const selectTask = declarations.get('openTaskWorkspace').arguments[0];
  const expansion = load('app/tasks-expansion-state.ts', { react: { useSyncExternalStore: (_subscribe, snapshot) => snapshot() } });
  const openTask = evaluate(selectTask, { selectTaskRoute: (id) => routes.push(id), setTaskExpanded: (id, value) => {
    expansions.push([id, value]); expansion.setTaskExpanded(id, value);
  }, setTaskPickerOpen: (value) => picker.push(value) });
  expansion.setTaskExpanded('task', false);
  openTask('task');
  assert.equal(expansion.useTaskExpansionState().task, true);
  openTask('task');
  assert.equal(expansion.useTaskExpansionState().task, true, 'clicking an expanded Task keeps its chats expanded');
  assert.deepEqual(routes, ['task', 'task']); assert.deepEqual(expansions, [['task', true], ['task', true]]); assert.deepEqual(picker, [false, false]);
  const TreeExpandButton = load('app/components/TreeExpandButton.tsx', {
    'react/jsx-runtime': jsx, '@ant-design/icons': { CaretUpOutlined: 'caret' },
    '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
    '@/theme/tokens': { getSemantic: () => ({ textPrimary: 'black', bgHover: 'hover-gray', bgActive: 'pressed-gray' }), radius: { sm: 6 } },
    './TreeExpandButton.module.css': { default: { button: 'tree-toggle' } },
  }).TreeExpandButton;
  let triangle;
  function findTriangle(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(file) === 'TreeExpandButton') triangle = node;
    ts.forEachChild(node, findTriangle);
  }
  findTriangle(file);
  const stoppedPolling = [];
  const toggleNode = evaluate(triangle, { TreeExpandButton, expanded: true, task, stopSidebarTaskBranches: (id) => stoppedPolling.push(id),
    toggleTaskExpanded: expansion.toggleTaskExpanded });
  const button = toggleNode.type(toggleNode.props);
  let stopped = 0;
  button.props.onClick({ stopPropagation() { stopped++; } });
  assert.equal(expansion.useTaskExpansionState().task, false);
  assert.deepEqual(stoppedPolling, ['task']);
  button.props.onClick({ stopPropagation() { stopped++; } });
  assert.equal(expansion.useTaskExpansionState().task, true);
  assert.equal(stopped, 2);
  assert.equal(routes.length, 2, 'the triangle changes expansion without navigating away from the active Chat');
  assert.equal(button.props['aria-expanded'], true);
  assert.equal(button.props.style.borderRadius, 6);
  assert.equal(button.props.style.color, 'black');
  const icon = button.props.children.type(button.props.children.props);
  assert.equal(icon.type, 'caret');
  assert.equal(icon.props.style.transform, 'rotate(180deg)');
  assert.equal(button.props.style['--tree-toggle-hover'], 'hover-gray');
  assert.equal(button.props.style['--tree-toggle-active'], 'pressed-gray');
  assert.equal(evaluate(declarations.get('showTaskWorkspace'), { localRightPanelTask: task, selection: { chatId: null } }), true);
  assert.equal(evaluate(declarations.get('showTaskWorkspace'), { localRightPanelTask: task, selection: { chatId: 'chat' } }), false);
  assert.equal(evaluate(declarations.get('mobileTaskPickerFullScreen'), { isMobile: true, activeChat: null, lineageTask: null, showTaskWorkspace: true }), false);
  const opened = [], retried = [];
  const element = evaluate(boardNode, { TaskWorkspace: workspace, localRightPanelTask: task, chatsByTask: { task: chats },
    chatLoadErrorsByTask: {}, taskPickerAction: 'picker', mobileRightPanelAction: 'details',
    updateChatBusinessStatus() {}, canStartDesktop: () => false,
    boardTab: 'overview', selectBoardTab() {},
    openChat: (...args) => opened.push(args), loadChats: (id) => retried.push(id) });
  element.props.onSelectChat('done'); element.props.onRetry();
  assert.deepEqual(opened, [[chats[2], task]]); assert.deepEqual(retried, ['task']);
  assert.equal(element.props.loading, false);
  assert.equal(element.props.activeTab, 'overview');
  assert.equal(element.props.leadingAction, 'picker');
});

test('the DevBox collapse-all button collapses active and archived tasks once without changing other DevBoxes', () => {
  let emissions = 0;
  let snapshot;
  const expansion = load('app/tasks-expansion-state.ts', { react: { useSyncExternalStore(subscribe, snapshot) {
    subscribe(() => emissions++); return snapshot();
  } } });
  expansion.useTaskExpansionState();
  expansion.setTaskExpanded('active', true);
  expansion.setTaskExpanded('archived', true);
  expansion.setTaskExpanded('other-devbox', true);
  emissions = 0;
  const file = ts.createSourceFile('view.tsx', source('app/tasks-view.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let collapse;
  function visit(node) {
    if (ts.isJsxSelfClosingElement(node) && node.attributes.properties.some((prop) => ts.isJsxAttribute(prop)
      && prop.name.getText(file) === 'aria-label' && prop.initializer?.getText(file) === '"全部收起任务"')) collapse = node;
    ts.forEachChild(node, visit);
  }
  visit(file);
  const js = ts.transpileModule('const button = ' + ts.createPrinter().printNode(ts.EmitHint.Unspecified, collapse, file), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const stoppedPolling = [];
  const button = new Function('exports', 'require', 'Button', 'VerticalAlignMiddleOutlined', 'radius', 'tasks', 'archivedTasks', 'collapseTasks', 'stopSidebarTaskBranches', js + '\nreturn button;')(
    {}, () => jsx, 'Button', 'collapse', { sm: 6 }, [{ task_id: 'active' }, { task_id: 'not-yet-expanded' }], [{ task_id: 'archived' }], expansion.collapseTasks, (id) => stoppedPolling.push(id),
  );
  let stopped = 0;
  button.props.onClick({ stopPropagation() { stopped++; } });
  assert.equal(stopped, 1);
  assert.deepEqual(stoppedPolling, ['active', 'not-yet-expanded', 'archived']);
  assert.equal(emissions, 1, 'all tasks collapse in one store update');
  snapshot = expansion.useTaskExpansionState();
  assert.deepEqual(snapshot, { active: false, archived: false, 'other-devbox': true, 'not-yet-expanded': false });
  expansion.revealUnseenTask('not-yet-expanded');
  assert.equal(emissions, 1, 'collapsed choices stay explicit during route restoration');
  expansion.collapseTasks(['active', 'archived', 'not-yet-expanded']);
  assert.equal(emissions, 1, 'repeating collapse is idempotent');
  expansion.setTaskExpanded('other-devbox', true);
  assert.equal(emissions, 1, 'the other DevBox remains expanded');
});
