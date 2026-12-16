import assert from 'node:assert/strict';
import test from 'node:test';
import dagre from '@dagrejs/dagre';
import ts from 'typescript';
import { flush, gate, hookFixture, read } from './polling-fixture.mjs';

const { outputText } = ts.transpileModule(read('app/components/ChatLineagePanel.tsx'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});

function fixture() {
  const hooks = hookFixture();
  const requests = [];
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const jsx = (type, props, key) => ({ type, props, key });
  const modules = {
    react: { ...hooks.react, useLayoutEffect: hooks.react.useEffect },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '../lib/useKeyedPollingRefresh': hooks.polling,
    '../lib/basePath': { withBase: path => '/weacon' + path },
    '@dagrejs/dagre': { default: dagre },
    '@xyflow/react': { MarkerType: { ArrowClosed: 'closed' } },
    antd: { Flex: 'flex', Spin: 'spin', Alert: 'alert' },
    '@/theme/tokens': { space: { 7: 32, 10: 64, 5: 20, 1: 4 }, typography: { fontSize: { xs: 11 } } },
    './ChatLineagePanel.module.css': { default: {} },
  };
  const api = {};
  const fetch = (url, { signal }) => {
    const pending = gate();
    requests.push({ url, signal, answer: (body) => pending.resolve(Response.json(body)) });
    return pending.promise;
  };
  new Function('exports', 'require', 'document', 'fetch', outputText + '\nexports.prepare = prepareLineage;')(
    api, name => modules[name] ?? {}, document, fetch,
  );
  let visible;
  const onNodesChange = (nodes) => { visible = nodes; };
  const render = (chatId) => hooks.render(() => api.ChatLineagePanel({ chatId, onNodesChange, onOpenChat() {} }));
  return { ...hooks, requests, render, prepare: api.prepare, document, visible: () => visible };
}

const node = (chatId, taskId) => ({ chatId, taskId, title: chatId, taskName: taskId, provider: 'codex' });
const graph = {
  ok: true, currentChatId: 'entry', rootChatId: 'entry', truncated: false,
  nodes: [node('entry', 'one'), node('same', 'one'), node('other', 'two'), { chatId: 'restricted:3', restricted: true }],
  edges: ['same', 'other', 'restricted:3'].map(targetChatId => ({ sourceChatId: 'entry', targetChatId, kind: 'cli_create' })),
};

test('same- and cross-Task clicks retain layout, polling and the authorized entry, including during a refresh', async () => {
  const f = fixture();
  f.render('entry');
  await flush();
  f.requests[0].answer(graph);
  await flush();
  const initial = f.render('entry').props;
  assert.deepEqual(f.visible().map(node => node.chatId), ['entry', 'same', 'other']);
  const [timer] = f.timers.keys();
  for (const id of ['same', 'other', 'entry']) {
    const current = f.render(id).props;
    assert.equal(current.currentChatId, id);
    assert.equal(current.layout, initial.layout);
    assert.equal(current.lineage, initial.lineage);
  }
  await flush();
  assert.equal(f.requests.length, 1);
  assert.deepEqual([...f.timers.keys()], [timer]);
  await f.tick();
  f.render('other');
  await flush();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].signal.aborted, false);
  assert.equal(f.requests[1].url, '/weacon/api/tasks/chat/entry/lineage?v=3');
  f.requests[1].answer(graph);
  await flush();
  assert.equal(f.render('other').props.lineage, initial.lineage);
  f.document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  assert.equal(f.requests[2].url, f.requests[0].url);
  f.requests[2].answer({ ...graph, nodes: graph.nodes.map(n => n.chatId === 'other' ? { ...n, runState: 'running' } : n) });
  await flush();
  const updated = f.render('other').props;
  assert.equal(updated.layout, initial.layout);
  assert.equal(updated.lineage.nodes[2].runState, 'running');
  const select = f.prepare(updated.lineage, updated.layout, () => {});
  const first = select('entry');
  const next = select('same', 'stale');
  assert.equal(next.nodes[2], first.nodes[2], 'unaffected node keeps reference');
  assert.equal(next.edges[1], first.edges[1], 'unaffected edge keeps reference');
  assert.notEqual(next.edges[0], first.edges[0]);
  assert.equal(next.nodes[0].data.current, false);
  assert.equal(next.nodes[1].data.current, true);
  assert.equal(next.nodes[1].data.chat.runState, 'stale');
  f.unmount();
  assert.equal(f.visible(), null);
  assert.equal(f.timers.size, 0);
});

test('removed, restricted or unrelated Chats cannot reuse the old graph, and late responses are ignored', async () => {
  const f = fixture();
  f.render('entry');
  await flush();
  f.requests[0].answer(graph);
  await flush();
  f.render('other');
  await f.tick();
  f.requests[1].answer({ ...graph, nodes: graph.nodes.slice(0, 2), edges: graph.edges.slice(0, 1) });
  await flush();
  assert.equal(f.render('other').type, 'flex');
  assert.equal(f.visible(), null);
  await flush();
  assert.match(f.requests[2].url, /other\/lineage/);
  f.render('outside');
  await flush();
  assert.equal(f.requests[2].signal.aborted, true);
  assert.match(f.requests[3].url, /outside\/lineage/);
  f.requests[3].answer({ ...graph, currentChatId: 'outside', rootChatId: 'outside', nodes: [node('outside', 'three')], edges: [] });
  f.requests[2].answer({ ...graph, currentChatId: 'other' });
  await flush();
  assert.equal(f.render('outside').props.lineage.currentChatId, 'outside');
  f.unmount();
});

test('message routes and highlights survive multiple parents, parallel links, cycles and count refreshes', async () => {
  const f = fixture();
  const mixed = {
    ...graph,
    edges: [
      graph.edges[0],
      { sourceChatId: 'entry', targetChatId: 'same', kind: 'message', messageCount: 3 },
      { sourceChatId: 'same', targetChatId: 'entry', kind: 'message', messageCount: 1 },
      { sourceChatId: 'other', targetChatId: 'same', kind: 'message', messageCount: 1 },
      { sourceChatId: 'restricted:3', targetChatId: 'same', kind: 'message' },
    ],
  };
  f.render('entry');
  await flush();
  f.requests[0].answer(mixed);
  await flush();
  const { layout, lineage } = f.render('same').props;
  const select = f.prepare(lineage, layout, () => {});
  const { nodes, edges } = select('same');
  assert.equal(nodes.length, 4);
  assert.equal(nodes.some(n => n.data.root), false);
  assert.equal(nodes[1].data.current, true);
  assert.equal(nodes[1].data.showTaskName, true);
  assert.equal(new Set(edges.map(edge => edge.id)).size, 5);
  assert.equal(new Set(edges.map(edge => edge.data.path)).size, 5);
  assert.equal(new Set(edges.map(edge => [edge.data.labelX, edge.data.labelY].join(','))).size, 5);
  assert.ok(edges.every(edge => edge.data.path.startsWith('M') && !/NaN|undefined/.test(edge.data.path)));
  assert.deepEqual(edges.map(edge => edge.label), ['CLI 创建', '发送消息 × 3', '发送消息', '发送消息', '发送消息']);
  assert.ok(!edges[0].style.strokeDasharray && edges[1].style.strokeDasharray);
  assert.ok(edges.every(edge => edge.style.stroke === 'var(--bx-color-accent)'));
  assert.ok(select('other').edges.every(edge => edge.style.stroke === 'var(--bx-text-tertiary)'));
  await f.tick();
  f.requests[1].answer({ ...mixed, edges: mixed.edges.map((e, i) => i === 1 ? { ...e, messageCount: 4 } : e) });
  await flush();
  const update = f.render('same').props;
  assert.equal(update.layout, layout);
  assert.equal(f.prepare(update.lineage, layout, () => {})('same').edges[1].label, '发送消息 × 4');
  f.unmount();
});
