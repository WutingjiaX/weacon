import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const providers = ['claude-code', 'codex', 'traex'];
const item = (provider, status) => ({ provider, status, providerHome: `/home/user/${provider}` });
const snapshot = (operation, results = providers.map(provider => item(provider, 'not-installed'))) => ({
  results, operation, checkedAt: '2026-11-16T00:00:00Z',
});

function fixture() {
  const slots = [], effects = [], requests = [], timers = new Map();
  let cursor = 0, dirty = false, result;
  let args = ['device', true, true, true, providers.map(provider => ({ provider, available: true }))];
  const same = (a, b) => a?.length === b.length && b.every((value, i) => Object.is(value, a[i]));
  const react = {
    useState(initial) {
      const i = cursor++;
      slots[i] ??= { value: initial };
      return [slots[i].value, (next) => {
        const value = typeof next === 'function' ? next(slots[i].value) : next;
        if (!Object.is(value, slots[i].value)) { slots[i].value = value; dirty = true; }
      }];
    },
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useCallback(fn, deps) {
      const i = cursor++;
      if (!same(slots[i]?.deps, deps)) slots[i] = { deps, fn };
      return slots[i].fn;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!same(slots[i]?.deps, deps)) effects.push(() => {
        slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() };
      });
    },
  };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx },
    antd: { Button: 'button', Popconfirm: 'popconfirm', Tag: 'tag', Tooltip: 'tooltip', Typography: { Text: 'text' } },
    '@ant-design/icons': { DownloadOutlined: 'download' },
    '../lib/basePath': { withBase: path => `/weacon${path}` },
  };
  const source = readFileSync(new URL('../app/components/useDevboxPlugin.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', 'window', 'fetch', code)(exports, name => {
    assert.ok(Object.hasOwn(modules, name), name); return modules[name];
  }, {
    setTimeout(fn, ms) { const id = {}; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  }, (url, options) => new Promise((resolve, reject) => requests.push({
    url, signal: options.signal, ...JSON.parse(options.body), reject,
    resolve(value, ok = true) { resolve({ ok, json: async () => ({ body: ok ? { ok, result: value } : { ok, error: value } }) }); },
  })));
  function render(next = args) {
    args = next;
    for (let i = 0; i < 20; i++) {
      cursor = 0; dirty = false; effects.length = 0;
      result = exports.useDevboxPlugin(...args);
      effects.forEach(fn => fn());
      if (!dirty) return result;
    }
    throw new Error('render loop');
  }
  const flush = async () => { await new Promise(resolve => setImmediate(resolve)); return render(); };
  return {
    render, flush, requests, timers,
    button: () => render().controls?.props.children,
    click: () => render().controls?.props.children.props.onClick(),
    status: provider => render().renderStatus(provider),
    async respond(value, ok = true, index = requests.length - 1) { requests[index].resolve(value, ok); return flush(); },
    async tick() {
      for (const [id, timer] of [...timers]) if (timer.ms === 3_000) { timers.delete(id); timer.fn(); }
      return flush();
    },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
}
function label(node) {
  if (node == null) return '';
  if (Array.isArray(node)) return node.map(label).join('');
  if (typeof node !== 'object') return String(node);
  return label(node.props.children);
}
const running = { actionId: 'install-one', status: 'running', providers };

test('uninstall is a low-priority confirmed action and reports pending cleanup', async () => {
  const f = fixture();
  const availability = providers.map(provider => ({ provider, available: false }));
  f.render(['device', true, true, true, availability, false]);
  assert.equal(f.render().uninstallControl.props.children.props.disabled, true);
  f.render(['device', true, true, true, availability, true]);
  await f.respond(snapshot());
  const confirm = f.render().uninstallControl;
  assert.equal(confirm.type, 'popconfirm');
  assert.equal(confirm.props.children.props.type, 'text');
  assert.equal(label(confirm), 'Uninstall plugin');
  assert.equal(f.requests.length, 1, 'no mutation until confirmation');
  confirm.props.onConfirm(); confirm.props.onConfirm();
  assert.deepEqual(f.requests.map(request => request.type), ['plugin-status', 'plugin-uninstall']);
  assert.equal(f.requests[1].payload, undefined);
  assert.equal(label(f.status('codex')), '卸载中');
  assert.equal(f.button().props.disabled, true);
  const operation = { actionId: 'remove-one', actionType: 'plugin-uninstall', providers, status: 'running' };
  await f.respond(operation);
  await f.respond(snapshot(operation, []));
  await f.tick();
  const remaining = { ...item('codex', 'uninstalled'), cleanupPending: true };
  await f.respond(snapshot({ ...operation, status: 'failed', results: [remaining] }, [remaining, item('traex', 'not-installed')]));
  assert.equal(label(f.status('codex')), '清理待完成');
  assert.equal(label(f.status('traex')), '未安装');
  assert.equal(f.render().uninstallControl.props.children.props.disabled, false);
  assert.equal(f.timers.size, 0);
  f.unmount();
});

test('one click directly installs every available supported provider, including TraeX', async () => {
  const f = fixture();
  f.render(['device', true, true, true, [
    ...providers.map(provider => ({ provider, available: provider !== 'codex' })),
    { provider: 'pi', available: true }, { provider: 'dsh', available: true },
  ]]);
  await f.respond(snapshot(undefined, [...providers.map(provider => item(provider, 'not-installed')), item('pi', 'not-installed')]));
  f.click(); f.click();
  assert.deepEqual(f.requests.map(request => request.type), ['plugin-status', 'plugin-install']);
  assert.deepEqual(f.requests[1].payload, { providers: ['claude-code', 'traex', 'pi'] });
  assert.equal(f.button().props.loading, true);
  assert.equal(label(f.status('traex')), '安装中');
  assert.equal(label(f.status('codex')), '未安装');
  assert.equal(label(f.status('pi')), '安装中');
  assert.equal(f.render().controls.type, 'tooltip', 'only the inline button is rendered');
  f.unmount();
});

test('the existing table follows running and terminal results and stops polling', async () => {
  const f = fixture();
  f.render(); await f.respond(snapshot());
  f.click(); await f.respond(running);
  assert.equal(f.requests.at(-1).type, 'plugin-status');
  await f.respond(snapshot(running, []));
  assert.equal(label(f.status('codex')), '安装中');
  assert.equal([...f.timers.values()].filter(timer => timer.ms === 3_000).length, 1);
  await f.tick();
  await f.respond(snapshot({ ...running, status: 'done' }, [
    item('claude-code', 'ready'), item('codex', 'needs-trust'), item('traex', 'ready'),
  ]));
  assert.equal(label(f.status('claude-code')), '已生效');
  assert.equal(label(f.status('codex')), '待信任');
  assert.match(f.status('codex').props.title, /\/hooks/);
  assert.equal(f.button().props.loading, false);
  assert.equal(f.timers.size, 0);
  f.unmount();
});

test('re-entering a device resumes an existing install without submitting another', async () => {
  const f = fixture();
  f.render(); await f.respond(snapshot(running, []));
  f.click();
  assert.equal(f.requests.length, 1);
  assert.equal(f.button().props.disabled, true);
  assert.equal(label(f.status('traex')), '安装中');
  await f.tick();
  assert.equal(f.requests.length, 2);
  f.unmount();
});

test('dispatch errors supplement the latest status and allow retry', async () => {
  const f = fixture();
  f.render(); await f.respond(snapshot());
  f.click(); await f.respond('安装请求被拒绝', false);
  await f.respond(snapshot());
  assert.equal(label(f.status('codex')), '未安装');
  assert.match(f.status('codex').props.title, /安装请求被拒绝/);
  assert.equal(f.button().props.loading, false);
  f.click();
  assert.equal(f.requests.at(-1).type, 'plugin-install');
  f.unmount();
});

test('operation-level failure, interruption and partial provider failure are visible without a modal', async () => {
  for (const status of ['failed', 'unknown']) {
    const f = fixture();
    f.render(); await f.respond(snapshot({ ...running, status, error: 'worker stopped' }, []));
    assert.equal(label(f.status('codex')), status === 'failed' ? '安装失败' : '安装结果未知');
    assert.match(f.status('codex').props.title, /worker stopped/);
    f.unmount();
  }
  const f = fixture();
  f.render(); await f.respond(snapshot({ ...running, status: 'failed', results: [item('codex', 'failed')] }));
  assert.equal(label(f.status('codex')), '未安装');
  assert.match(f.status('codex').props.title, /最近一次安装失败/);
  assert.equal(label(f.status('traex')), '未安装');
  f.unmount();
});

test('a lost install response recovers directly to terminal live results and clears stale request errors', async () => {
  const f = fixture();
  f.render(); await f.respond(snapshot());
  f.click();
  f.requests.at(-1).reject(new Error('response lost'));
  await f.flush();
  const completed = snapshot({ ...running, status: 'done' }, [
    item('claude-code', 'ready'), item('codex', 'needs-trust'), item('traex', 'ready'),
  ]);
  await f.respond(completed);
  assert.equal(label(f.status('claude-code')), '已生效');
  assert.equal(label(f.status('codex')), '待信任');
  assert.doesNotMatch(f.status('codex').props.title, /response lost/);
  assert.equal(f.button().props.loading, false);
  assert.equal(f.timers.size, 0);
  void f.render().refresh(); await f.respond(completed);
  assert.equal(label(f.status('traex')), '已生效');
  f.unmount();
});

test('live checks take precedence over failed or interrupted receipts after external repair and reload', async () => {
  for (const operation of [
    { ...running, status: 'failed', error: 'worker stopped' },
    { ...running, status: 'unknown', error: 'Agent restarted' },
    { ...running, status: 'failed', results: [{ ...item('codex', 'failed'), message: 'old failure' }] },
  ]) {
    const f = fixture();
    f.render(); await f.respond(snapshot(operation));
    void f.render().refresh();
    const repaired = snapshot(operation, [
      item('claude-code', 'ready'), item('codex', 'needs-trust'), item('traex', 'not-installed'),
    ]);
    await f.respond(repaired);
    assert.equal(label(f.status('claude-code')), '已生效');
    assert.equal(label(f.status('codex')), '待信任');
    assert.equal(label(f.status('traex')), '未安装');
    assert.match(f.status('codex').props.title, /最近一次安装/);
    assert.match(f.status('codex').props.title, /\/hooks/);
    f.unmount();
    const reopened = fixture();
    reopened.render(); await reopened.respond(repaired);
    assert.equal(label(reopened.status('codex')), '待信任');
    reopened.unmount();
  }
});

test('partial recovery clears request errors only for providers confirmed ready or awaiting trust', async () => {
  const f = fixture();
  f.render(); await f.respond(snapshot());
  f.click(); f.requests.at(-1).reject(new Error('response lost')); await f.flush();
  await f.respond(snapshot({ ...running, status: 'failed', error: 'partial installation' }, [
    item('claude-code', 'ready'), item('codex', 'failed'), item('traex', 'needs-trust'),
  ]));
  assert.equal(label(f.status('claude-code')), '已生效');
  assert.equal(label(f.status('codex')), '失败');
  assert.equal(label(f.status('traex')), '待信任');
  assert.doesNotMatch(f.status('claude-code').props.title, /response lost/);
  assert.doesNotMatch(f.status('traex').props.title, /response lost/);
  assert.match(f.status('codex').props.title, /response lost/);
  assert.match(f.status('claude-code').props.title, /partial installation/);
  assert.equal(f.timers.size, 0);
  f.unmount();
});

test('late reads and install responses cannot overwrite a new machine or clear its busy state', async () => {
  const f = fixture();
  f.render();
  f.click();
  assert.equal(f.requests[0].signal.aborted, true);
  await f.respond(snapshot(), true, 0);
  assert.equal(label(f.status('codex')), '安装中');
  f.render(['other-device', true, true, true, providers.map(provider => ({ provider, available: true }))]);
  await f.respond(snapshot());
  f.click();
  await f.respond(running, true, 1);
  assert.equal(label(f.status('traex')), '安装中');
  assert.equal(f.button().props.loading, true);
  assert.equal(f.requests.length, 4);
  assert.match(f.requests[3].url, /\/weacon\/api\/agents\/other-device\/action$/);
  f.unmount();
});

test('offline, unmanageable, unsupported or empty provider sets never submit installation', async () => {
  for (const args of [
    ['device', false, true, true, []], ['device', true, false, true, []],
    ['device', true, true, false, []], ['device', true, true, null, []],
    ['device', true, true, true, [{ provider: 'dsh', available: true }]],
  ]) {
    const f = fixture(); f.render(args); f.click();
    assert.equal(f.requests.some(request => request.type === 'plugin-install'), false);
    f.unmount();
  }
});


test('old Agent provider checks exclude Pi without blocking existing installations', async () => {
  const f = fixture();
  const available = [...providers.map(provider => ({ provider, available: true })), { provider: 'pi', available: true }];
  f.render(['old-device', true, true, true, available]);
  await f.respond(snapshot());
  assert.equal(label(f.status('pi')), '需升级 Agent');
  f.click();
  assert.deepEqual(f.requests.at(-1).payload, { providers });
  assert.ok(f.requests.at(-1).payload.providers.every(provider => providers.includes(provider)), 'old Agent must accept the entire provider set');
  f.unmount();
});

test('Pi is not sent before a live check, or inferred from a historical install receipt', async () => {
  const f = fixture();
  const available = [...providers.map(provider => ({ provider, available: true })), { provider: 'pi', available: true }];
  f.render(['device', true, true, true, available]);
  f.click();
  assert.deepEqual(f.requests.at(-1).payload, { providers });
  f.unmount();
  const g = fixture(); g.render(['device', true, true, true, available]);
  await g.respond(snapshot({ actionId: 'newer-agent-install', providers: ['pi'], status: 'done', results: [item('pi', 'ready')] }));
  g.click(); assert.deepEqual(g.requests.at(-1).payload, { providers });
  g.unmount();
});

test('Pi support from another device does not authorize installation on a newly selected Agent', async () => {
  const f = fixture();
  const available = [{ provider: 'pi', available: true }];
  f.render(['new-device', true, true, true, available]);
  await f.respond(snapshot(undefined, [item('pi', 'not-installed')]));
  assert.equal(f.button().props.disabled, false);
  f.render(['old-device', true, true, true, available]);
  f.click(); assert.equal(f.requests.some(request => request.type === 'plugin-install'), false);
  await f.respond(snapshot());
  f.click(); assert.equal(f.requests.some(request => request.type === 'plugin-install'), false);
  assert.equal(label(f.status('pi')), '需升级 Agent');
  f.unmount();
});


test('a pending or failed live recheck cannot reuse cached Pi support after reconnect', async () => {
  const f = fixture(); const available = [{ provider: 'pi', available: true }];
  f.render(['device', true, true, true, available]);
  await f.respond(snapshot(undefined, [item('pi', 'ready')]));
  assert.equal(f.button().props.disabled, false);
  f.render(['device', false, true, true, available]);
  f.render(['device', true, true, true, available]);
  assert.equal(f.button().props.disabled, true);
  f.click(); assert.equal(f.requests.some(request => request.type === 'plugin-install'), false);
  await f.respond('temporary probe failure', false);
  assert.equal(f.button().props.disabled, true);
  f.click(); assert.equal(f.requests.some(request => request.type === 'plugin-install'), false);
  f.unmount();
});
