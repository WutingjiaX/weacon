import assert from 'node:assert/strict';
import test from 'node:test';
import { hookFixture, load } from './polling-fixture.mjs';

const { newestFirst } = load('app/lib/taskTreeOrder.ts');
const { taskListWindow } = load('app/tasks-list.ts', { react: {} });
const tasks = Array.from({ length: 14 }, (_, index) => ({
  task_id: String(index), created_at: String(index).padStart(2, '0'),
  pinned_at: index < 2 ? String(index) : null,
}));

test('the first ten include pins in existing order and the toggle shows the full count', () => {
  const ordered = newestFirst(tasks);
  const window = taskListWindow(ordered, false, false);
  assert.deepEqual(window.rows.map((task) => task.task_id), ['1', '0', '13', '12', '11', '10', '9', '8', '7', '6']);
  assert.equal(window.toggleLabel, '展示全部 14 个任务');
  assert.deepEqual(taskListWindow(ordered, true, false), { rows: ordered, toggleLabel: '只看前 10 个' });
  assert.deepEqual(taskListWindow(ordered, false, true), { rows: ordered, toggleLabel: null });
  const pins = newestFirst(tasks.map((task) => ({ ...task, pinned_at: task.created_at })));
  assert.deepEqual(taskListWindow(pins, false, false).rows, pins.slice(0, 10));
  for (const size of [0, 1, 10]) {
    const rows = ordered.slice(0, size);
    for (const expanded of [true, false]) {
      assert.deepEqual(taskListWindow(rows, expanded, false), { rows, toggleLabel: null });
    }
  }
  assert.equal(taskListWindow(ordered.slice(0, 11), false, false).toggleLabel, '展示全部 11 个任务');
});

function fixture() {
  const hooks = hookFixture();
  const effect = hooks.react.useEffect;
  hooks.react.useEffect = (fn, deps = [{}]) => effect(fn, deps);
  hooks.react.useLayoutEffect = effect;
  const { useDevboxTaskLists } = hooks.load('app/tasks-list.ts');
  const collapsed = { other: true, box: true };
  const props = {
    tasksByAgent: {}, selection: { taskId: '10', chatId: null }, taskReveal: null,
    setCollapsedAgents: (update) => Object.assign(collapsed, update(collapsed)),
  };
  const render = () => hooks.render(() => useDevboxTaskLists(props));
  const focus = [];
  const button = {
    parentElement: { querySelector: () => ({ focus: () => focus.push('first extra'), scrollIntoView() {} }) },
    focus: () => focus.push('toggle'), scrollIntoView() {},
  };
  const toggle = (agent) => { render().toggle(agent, button); return render(); };
  return { props, render, collapsed, toggle, focus };
}

test('reveal waits for the target, preserves other DevBoxes and respects manual collapse until a new navigation', () => {
  const f = fixture();
  assert.deepEqual(f.toggle('other').expanded, { other: true });
  f.props.selectedAgentId = 'box';
  f.render();
  assert.equal(f.collapsed.box, true);
  f.props.tasksByAgent = { box: tasks };
  f.render();
  assert.deepEqual(f.render().expanded, { other: true, box: true });
  assert.deepEqual(f.collapsed, { other: true, box: false });
  const scrolls = [];
  const mobile = f.render();
  mobile.selectedRow.current = { getClientRects: () => [{}], scrollIntoView: opts => scrolls.push(opts) };
  mobile.scrollToPendingTask();
  f.render();
  assert.equal(scrolls.length, 1, 'the late-mounted picker scrolls once');
  assert.deepEqual(f.toggle('box').expanded, { other: true, box: false });
  assert.deepEqual(f.focus, ['first extra', 'toggle']);
  f.props.tasksByAgent = { box: tasks.map((row) => ({ ...row })) };
  f.props.selection = { ...f.props.selection };
  f.render();
  assert.equal(f.render().expanded.box, false, 'new metadata is not navigation');
  f.props.selection = { taskId: '10', chatId: 'other-chat' };
  f.render();
  assert.equal(f.render().expanded.box, false, 'switching chats respects a manually closed list');
  for (const chatId of [null, 'chat', 'chat']) {
    f.props.selection = { taskId: '10', chatId };
    f.props.taskReveal = { ...f.props.selection };
    f.render();
    assert.equal(f.render().expanded.box, true);
    f.toggle('box');
  }
});

test('a centered Chat jump expands a hidden Task without first scrolling its header', () => {
  const f = fixture();
  f.props.selectedAgentId = 'box';
  f.props.tasksByAgent = { box: tasks };
  f.props.selection = { taskId: '12', chatId: 'deep' };
  f.props.taskReveal = { ...f.props.selection, center: true };
  const list = f.render();
  list.selectedRow.current = {
    getClientRects: () => [{}],
    scrollIntoView: () => assert.fail('the Chat row owns this scroll'),
  };
  assert.equal(f.render().expanded.box, true);
  list.scrollToPendingTask();
});

test('selecting a visible row, an archive or a temporary batch row does not expand the ordinary list', () => {
  const f = fixture();
  f.props.selectedAgentId = 'box';
  f.props.tasksByAgent = { box: tasks };
  for (const taskId of ['9', 'archived', '12']) {
    f.props.selection = { taskId, chatId: null };
    f.props.batchAgentId = taskId === '12' ? 'box' : undefined;
    f.render();
  }
  f.props.batchAgentId = undefined;
  f.render();
  assert.deepEqual(f.render().expanded, {});
});
