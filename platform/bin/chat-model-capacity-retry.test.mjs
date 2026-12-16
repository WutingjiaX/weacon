import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const capacity = 'Selected model is at capacity. Please try a different model.';

function fixture() {
  const refs = [], states = [];
  let cursor = 0;
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      useRef(value) { const index = cursor++; return refs[index] ??= { current: value }; },
      useState(value) {
        const index = cursor++;
        states[index] ??= value;
        return [states[index], (next) => { states[index] = next; }];
      },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    antd: { Button: 'button' },
    '@ant-design/icons': { RedoOutlined: 'redo' },
    './ChatTimelineNotice': { ChatTimelineNotice: 'chat-timeline-notice' },
  };
  const exports = {};
  const source = readFileSync(new URL('../app/components/ChatModelCapacityError.tsx', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function('exports', 'require', compiled)(exports, (name) => modules[name] ?? {});
  const drafts = [], errors = [];
  let options = { disabled: false, cwdRepo: 'repo', cwdPath: 'packages/devbox', fullAccess: false,
    enqueue: async (draft) => { drafts.push(draft); }, onError: (error) => errors.push(error) };
  return {
    drafts, errors,
    hook(next = {}) { options = { ...options, ...next }; cursor = 0; return exports.useChatCapacityRetry(options); },
    render: (props = {}) => exports.ChatModelCapacityError({ text: capacity, s: {}, ...props }),
  };
}

const button = (tree) => tree.props.action;

test('only capacity errors offer a retry, and read-only errors retain their text', () => {
  const f = fixture();
  for (const text of [capacity, 'selected MODEL is at capacity.', 'Error: Selected model\nis at capacity.']) {
    const tree = f.render({ text, onRetry: async () => {} });
    assert.equal(tree.type, 'chat-timeline-notice');
    assert.equal(tree.props.kind, 'error');
    assert.equal(tree.props.text, text);
    assert.equal(button(tree).props.children, '重试');
    assert.equal(button(tree).props.style.flexShrink, 0);
  }
  assert.equal(button(f.render({ text: 'Connection failed', onRetry: async () => {} })), false);
  assert.equal(button(f.render({ text: 'Agent exited', detail: capacity, onRetry: async () => {} })).props.children, '重试');
  const readOnly = f.render();
  assert.equal(readOnly.props.text, capacity);
  assert.equal(button(readOnly), undefined);
});

test('clicking retry enqueues only 继续 with the current directory and access setting', async () => {
  const f = fixture();
  const retry = f.hook();
  const tree = f.render({ onRetry: retry.retry });
  button(tree).props.onClick();
  await Promise.resolve();
  assert.equal(f.drafts.length, 1);
  assert.deepEqual(f.drafts[0], {
    id: f.drafts[0].id, text: '继续', resources: [], mentions: [], collaborationTarget: null,
    cwdRepo: 'repo', cwdPath: 'packages/devbox', fullAccess: false,
  });
  assert.match(f.drafts[0].id, /^[a-f0-9-]{36}$/);
});

test('concurrent clicks across error messages submit a single continuation', async () => {
  const f = fixture();
  let finish;
  const retry = f.hook({ enqueue: (draft) => { f.drafts.push(draft); return new Promise((resolve) => { finish = resolve; }); } });
  const first = retry.retry();
  await retry.retry();
  const pending = f.hook();
  assert.equal(pending.busy, true);
  await pending.retry();
  assert.equal(f.drafts.length, 1);
  assert.equal(button(f.render({ onRetry: pending.retry, busy: pending.busy })).props.disabled, true);
  finish();
  await first;
  assert.equal(f.hook().busy, false);
});

test('disabled retries cannot submit and enqueue failures allow another attempt', async () => {
  const f = fixture();
  await f.hook({ disabled: true }).retry();
  assert.equal(f.drafts.length, 0);
  await f.hook({ disabled: false, enqueue: async () => { throw new Error('队列已满'); } }).retry();
  assert.deepEqual(f.errors, ['队列已满']);
  assert.equal(f.hook().busy, false);
  await f.hook({ enqueue: async (draft) => { f.drafts.push(draft); } }).retry();
  assert.equal(f.drafts.length, 1);
});
