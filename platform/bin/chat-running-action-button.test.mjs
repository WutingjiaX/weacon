import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Exercise the component's real handlers and modifier lifecycle without a backend.
function fixture(overrides = {}) {
  let held = false, mounted = false, cleanup;
  const listeners = new Map();
  const calls = [];
  const browser = {
    addEventListener(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
    },
    removeEventListener: (name, listener) => listeners.get(name)?.delete(listener),
    hidden: false,
  };
  const props = {
    hasContent: false, queueDisabled: false, steerDisabled: false, steering: false, stopping: false,
    onQueue: () => calls.push('queue'), onSteer: () => calls.push('steer'), onStop: () => calls.push('stop'),
    ...overrides,
  };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      useState: () => [held, (value) => { held = value; }],
      useEffect: (fn) => { if (!mounted) { mounted = true; cleanup = fn(); } },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '@ant-design/icons': { ArrowUpOutlined: 'up', BorderOutlined: 'square', EnterOutlined: 'guide' },
    antd: { Button: 'button', Tooltip: 'tooltip' },
  };
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL('../app/components/ChatRunningActionButton.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('exports', 'require', 'window', 'document', code)(exports, (name) => {
    assert.ok(modules[name], name);
    return modules[name];
  }, browser, browser);
  const render = () => {
    const node = exports.ChatRunningActionButton(props);
    return (typeof node.type === 'function' ? node.type(node.props) : node).props.children.props;
  };
  render();
  return {
    props, calls, render, browser,
    sendButton: (input) => exports.ChatSendButton({ disabled: false, expanded: false, onSend: () => calls.push('send'), ...input }),
    emit: (name, event = {}) => { for (const listener of listeners.get(name) ?? []) listener(event); },
    click: (event = {}) => render().onClick(event),
    unmount: () => cleanup(),
    listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

test('empty draft stops; typing or adding attachments switches to the themed primary queue action', () => {
  const f = fixture();
  assert.equal(f.render()['aria-label'], '终止当前对话');
  assert.equal(f.render().danger, true);
  assert.equal(f.render().icon.type, 'square');
  f.click({ metaKey: true });
  assert.deepEqual(f.calls, ['stop']);
  f.props.hasContent = true;
  assert.equal(f.render()['aria-label'], '加入队列');
  assert.equal(f.render().danger, false);
  assert.equal(f.render().type, 'primary');
  assert.equal(f.render().style.background, undefined);
  assert.equal(f.render().icon.type, 'up');
  f.click();
  assert.deepEqual(f.calls, ['stop', 'queue']);
  f.props.hasContent = false;
  assert.equal(f.render()['aria-label'], '终止当前对话');
});

test('local chats reuse running actions while never exposing terminal stop', () => {
  const f = fixture({ allowStop: false });
  assert.equal(f.render()['aria-label'], '发送');
  assert.equal(f.render().disabled, true);
  f.props.hasContent = true;
  assert.equal(f.render()['aria-label'], '加入队列');
  f.click();
  f.click({ metaKey: true });
  assert.deepEqual(f.calls, ['queue', 'steer']);
  f.props.hasContent = false;
  assert.equal(f.render()['aria-label'], '发送');
});

for (const modifier of ['metaKey', 'shiftKey']) {
  test(`${modifier} changes queue into guide and releasing it restores queue`, () => {
    const f = fixture({ hasContent: true });
    f.emit('keydown', { [modifier]: true });
    assert.equal(f.render()['aria-label'], '引导');
    assert.equal(f.render().icon.type, 'guide');
    assert.equal(f.render().icon.props.style.transform, 'scaleX(-1)');
    assert.equal(f.render().type, 'primary');
    assert.equal(f.render().style.background, undefined);
    f.click({ [modifier]: true });
    assert.deepEqual(f.calls, ['steer']);
    f.emit('keyup', {});
    assert.equal(f.render()['aria-label'], '加入队列');
    f.click();
    assert.deepEqual(f.calls, ['steer', 'queue']);
  });
}

test('click modifiers determine the action even before the keyboard state renders', () => {
  const f = fixture({ hasContent: true });
  f.click({ shiftKey: true });
  f.emit('keydown', { metaKey: true });
  f.click();
  assert.deepEqual(f.calls, ['steer', 'queue']);
});

test('unavailable guide never falls through to queue or stop; queue remains available', () => {
  const f = fixture({ hasContent: true, steerDisabled: true });
  f.emit('keydown', { shiftKey: true });
  assert.equal(f.render().disabled, true);
  f.click({ shiftKey: true });
  assert.deepEqual(f.calls, []);
  f.emit('keyup', {});
  assert.equal(f.render().disabled, false);
  f.click();
  assert.deepEqual(f.calls, ['queue']);
});

test('blocked uploads and pending operations cannot dispatch actions', () => {
  const f = fixture({ hasContent: true, queueDisabled: true, steerDisabled: true });
  assert.equal(f.render().disabled, true);
  f.click();
  f.click({ metaKey: true });
  assert.deepEqual(f.calls, []);
  // An empty draft can still stop while uploads or directory loading block sending.
  f.props.hasContent = false;
  assert.equal(f.render().disabled, false);
  f.click();
  assert.deepEqual(f.calls, ['stop']);
  for (const flag of ['stopping', 'steering']) {
    f.props.hasContent = true;
    f.props[flag] = true;
    assert.equal(f.render().disabled, true);
    assert.equal(f.render().loading, true);
    f.click();
    f.props.hasContent = true;
    f.click({ shiftKey: true });
    f.props[flag] = false;
  }
  assert.deepEqual(f.calls, ['stop']);
});

test('an in-flight guide does not prevent stopping when the draft is empty', () => {
  const f = fixture({ steering: true });
  assert.equal(f.render().disabled, false);
  assert.equal(f.render().loading, false);
  f.click();
  assert.deepEqual(f.calls, ['stop']);
});

test('window blur, backgrounding, pointer modifiers and unmount keep key state fresh', () => {
  const f = fixture({ hasContent: true });
  f.emit('keydown', { metaKey: true, shiftKey: true });
  f.emit('keyup', { shiftKey: true });
  assert.equal(f.render()['aria-label'], '引导');
  f.emit('blur');
  assert.equal(f.render()['aria-label'], '加入队列');
  f.render().onPointerMove({ metaKey: true });
  assert.equal(f.render()['aria-label'], '引导');
  f.browser.hidden = true;
  f.emit('visibilitychange');
  assert.equal(f.render()['aria-label'], '加入队列');
  f.unmount();
  assert.equal(f.listenerCount(), 0);
});

test('both panels wire the unified action to existing queue, steering and stop paths', () => {
  for (const provider of ['claude', 'app-server']) {
    const source = readFileSync(new URL(`../app/tasks-${provider}-chat-panel.tsx`, import.meta.url), 'utf8');
    const button = source.match(/<ChatRunningActionButton[\s\S]*?\n\s*\/>/)?.[0];
    assert.ok(button);
    assert.match(button, /Boolean\(input\.trim\(\)\) \|\| selectedResources\.length > 0/);
    assert.match(button, /onQueue=\{\(\) => void send\(\)\}/);
    assert.match(button, /onSteer=\{[\s\S]*?steering\.submit\(\)/);
    assert.match(button, /onStop=\{\(\) => void stop\(\)\}/);
    assert.doesNotMatch(source, />插入对话<|icon=\{<StopOutlined/);
    if (provider === 'app-server') assert.match(button, /\['Pi', 'DeepSeek Harness', 'Antigravity'\]\.includes\(providerName\)/);
  }
});

// Optional local delivery feedback must preserve the default managed send button.
test('shared send button uses loading and tooltip feedback without adding status controls', () => {
  const f = fixture();
  const normal = f.sendButton({});
  assert.equal(normal.props.title, '发送');
  assert.equal(normal.props.children.props.loading, false);
  assert.equal(normal.props.children.props.type, 'primary');
  assert.equal(normal.props.children.props.style.background, undefined);
  const pending = f.sendButton({ loading: true, disabled: true, hint: '正在发送' });
  assert.equal(pending.props.title, '正在发送');
  assert.equal(pending.props.children.props.loading, true);
  assert.equal(pending.props.children.props.disabled, true);
  assert.equal(pending.props.children.props['aria-label'], '发送');
});
