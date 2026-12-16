import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function fixture({ blocked = false, prefix = '/weacon' } = {}) {
  const requests = [], tabs = [], errors = [], assigned = [], slots = [];
  let cursor = 0;
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) slots[index] = initial;
        return [slots[index], (value) => { slots[index] = value; }];
      },
      useRef(initial) {
        const index = cursor++;
        return slots[index] ??= { current: initial };
      },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '@ant-design/icons': { ExportOutlined: 'export-icon', LoadingOutlined: 'loading-icon' },
    antd: { App: { useApp: () => ({ message: { error: (value) => errors.push(value) } }) }, Tooltip: 'tooltip' },
    '../lib/basePath': { withBase: (path) => `${prefix}${path}` },
    './ChatSessionPrompt.module.css': { jumpButton: 'jumpButton' },
  };
  const source = readFileSync(new URL('../app/components/ChatSessionJumpButton.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', 'window', 'fetch', code)(exports, (name) => modules[name], {
    open(url, target) {
      assert.equal(url, 'about:blank');
      assert.equal(target, '_blank');
      if (blocked) return null;
      const tab = { opener: {}, closed: false, location: { replace: (href) => { tab.href = href; } }, close: () => { tab.closed = true; } };
      tabs.push(tab);
      return tab;
    },
    location: { assign: (href) => assigned.push(href) },
  }, (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })));
  const render = (chatId = 'target-chat') => {
    cursor = 0;
    return exports.ChatSessionJumpButton({ chatId, title: '目标会话' }).props.children;
  };
  const click = () => {
    let stopped = false;
    render().props.onClick({ stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
  };
  const settle = async (index, { status = 200, body = { ok: true, chat: { task_id: 'target-task' } } } = {}) => {
    requests[index].resolve({ ok: status < 400, status, json: async () => body });
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { requests, tabs, errors, assigned, render, click, settle };
}

test('only fetches on click, reserves the tab synchronously, and never caches the resolved task', async () => {
  const f = fixture();
  f.render(); f.render();
  assert.equal(f.requests.length, 0);
  f.click();
  assert.equal(f.tabs.length, 1);
  assert.equal(f.tabs[0].opener, null);
  assert.equal(f.tabs[0].href, undefined);
  assert.equal(f.requests[0].url, '/weacon/api/tasks/chat/target-chat');
  assert.equal(f.requests[0].options.cache, 'no-store');
  assert.equal(f.render().props.disabled, true);
  f.click();
  assert.equal(f.requests.length, 1, 'an in-flight click must not open duplicate tabs');
  await f.settle(0);
  assert.equal(f.tabs[0].href, '/weacon/tasks?task=target-task&chat=target-chat');
  assert.equal(f.render().props.disabled, false);
  f.click();
  await f.settle(1, { body: { ok: true, chat: { task_id: 'updated-task' } } });
  assert.equal(f.tabs[1].href, '/weacon/tasks?task=updated-task&chat=target-chat');
});

for (const [status, error] of [[404, '目标对话不存在或已删除'], [401, '请先登录后再打开对话'], [500, '无法打开目标对话，请稍后重试']]) {
  test(`HTTP ${status} closes the empty tab, reports the failure, and allows retry`, async () => {
    const f = fixture();
    f.click();
    await f.settle(0, { status });
    assert.equal(f.tabs[0].closed, true);
    assert.equal(f.tabs[0].href, undefined);
    assert.deepEqual(f.errors, [error]);
    assert.equal(f.render().props.disabled, false);
    f.click();
    await f.settle(1);
    assert.ok(f.tabs[1].href);
  });
}

test('network and malformed responses leave no empty tab or stuck loading state', async () => {
  for (const networkFailure of [true, false]) {
    const f = fixture();
    f.click();
    if (networkFailure) {
      f.requests[0].reject(new Error('网络不可用'));
      await new Promise((resolve) => setImmediate(resolve));
    } else {
      await f.settle(0, { body: { ok: true } });
    }
    assert.equal(f.tabs[0].closed, true);
    assert.equal(f.errors.length, 1);
    assert.equal(f.render().props['aria-busy'], false);
  }
});

test('blocked popups fall back to the current tab and support a root-mounted platform', async () => {
  const f = fixture({ blocked: true, prefix: '' });
  f.click();
  await f.settle(0);
  assert.deepEqual(f.assigned, ['/tasks?task=target-task&chat=target-chat']);
  assert.deepEqual(f.errors, []);
});

test('closing the pending tab does not navigate the current conversation', async () => {
  const f = fixture();
  f.click();
  f.tabs[0].close();
  await f.settle(0);
  assert.equal(f.tabs[0].href, undefined);
  assert.deepEqual(f.assigned, []);
  assert.deepEqual(f.errors, []);
});
