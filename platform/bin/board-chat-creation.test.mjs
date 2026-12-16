import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}, globals = {}) {
  const exports = {};
  const js = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('exports', 'require', ...Object.keys(globals), js)(exports, (name) => modules[name] ?? {}, ...Object.values(globals));
  return exports;
}
const task = { taskId: 'task', agentId: 'machine', name: '开发', cwdPath: 'repo' };
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const request = () => ({ task, provider: 'codex', prompt: '请实现需求', images: [],
  attempt: { taskId: task.taskId, provider: 'codex', requestId: 'stable-request', resources: {} } });
function fixture(fetch, upload = async () => {}) {
  return load('app/lib/boardChatCreation.ts', {
    '@/module/tasks/providers': { CHAT_PROVIDERS: ['claude-code', 'codex', 'traex', 'pi'] },
    '../components/ChatResources': { uploadChatResource: upload }, './basePath': { withBase: (path) => '/weacon' + path },
  }, { fetch });
}

test('board creation uses ordinary create, image upload and first-turn send without a navigation step', async () => {
  const calls = [];
  const api = fixture(async (url, init) => {
    calls.push([url, JSON.parse(init.body)]);
    return response(url.endsWith('/chats') ? { ok: true, chatId: 'new-chat' } : { ok: true, actionId: 'action' });
  }, async (chatId, file) => { calls.push(['upload', chatId, file]); return { resourceId: 'image-resource' }; });
  const input = request(); input.images = [{ id: 'draft', file: 'image-file' }];
  assert.equal(await api.createBoardChat(input), 'new-chat');
  assert.deepEqual(calls, [
    ['/weacon/api/tasks/task/chats', { provider: 'codex' }], ['upload', 'new-chat', 'image-file'],
    ['/weacon/api/tasks/chat/send', { chatId: 'new-chat', text: input.prompt, cwdPath: 'repo', requestId: 'stable-request', resourceIds: ['image-resource'] }],
  ]);
  assert.equal(await api.createBoardChat(input), 'new-chat');
  assert.equal(calls.length, 3, 'a repeated success callback must not submit another turn');
});

test('upload retries reuse the created Chat and completed images and never send partial attachments', async () => {
  let created = 0, sent = 0, failed = false;
  const uploaded = [];
  const api = fixture(async (url) => {
    if (url.endsWith('/chats')) { created++; return response({ ok: true, chatId: 'same-chat' }); }
    sent++; return response({ ok: true });
  }, async (id, file) => {
    uploaded.push([id, file]);
    if (file === 'second' && !failed) { failed = true; throw new Error('上传失败'); }
    return { resourceId: file };
  });
  const input = request(); input.images = [{ id: '1', file: 'first' }, { id: '2', file: 'second' }];
  await assert.rejects(api.createBoardChat(input), /上传失败/);
  assert.equal(sent, 0);
  assert.equal(await api.createBoardChat(input), 'same-chat');
  assert.equal(created, 1); assert.equal(sent, 1);
  assert.deepEqual(uploaded, [['same-chat', 'first'], ['same-chat', 'second'], ['same-chat', 'second']]);
  await assert.rejects(api.createBoardChat({ ...input, task: { ...task, taskId: 'other' } }), /不能变更/);
});

test('unknown create or send outcomes are not retried and explicit preflight rejections retain the same Chat', async () => {
  for (const stage of ['create', 'send', 'http']) {
    let creates = 0, sends = 0;
    const api = fixture(async (url) => {
      if (url.endsWith('/chats')) {
        creates++; if (stage === 'create') throw new Error('network');
        return response({ ok: true, chatId: 'new-chat' });
      }
      sends++;
      if (stage === 'http') return response({ ok: false, error: '超时', actionId: 'action' }, 504);
      throw new Error('network');
    });
    const input = request();
    await assert.rejects(api.createBoardChat(input));
    await assert.rejects(api.createBoardChat(input), /待确认/);
    assert.equal(creates, 1); assert.equal(sends, stage === 'create' ? 0 : 1);
  }
  let count = 0, creates = 0;
  const api = fixture(async (url) => {
    if (url.endsWith('/chats')) { creates++; return response({ ok: true, chatId: 'kept' }); }
    return ++count === 1 ? response({ ok: false, error: '配置未就绪' }, 409) : response({ ok: true });
  });
  const input = request();
  await assert.rejects(api.createBoardChat(input), /配置未就绪/);
  assert.equal(await api.createBoardChat(input), 'kept'); assert.equal(creates, 1);
});

test('provider choices follow the selected DevBox capabilities and its image support', async () => {
  const api = fixture(async (url, init) => {
    assert.equal(url, '/weacon/api/agents/machine/action');
    assert.deepEqual(JSON.parse(init.body), { type: 'aiagent-capabilities' });
    return response({ ok: true, body: { ok: true, result: { providers: {
      codex: { available: true }, traex: { available: true, composer: { imageResources: false } },
      pi: { available: false }, unknown: { available: true },
    } } } });
  });
  assert.deepEqual(await api.probeBoardProviders('machine'), [{ provider: 'codex', images: true }, { provider: 'traex', images: false }]);
});

test('local image drafts enforce resource limits and release object URLs on removal and cancel', async () => {
  const slots = [], cleanups = [], warnings = [], revoked = [];
  let index = 0;
  const hooks = {
    useState(initial) { const i = index++; slots[i] ??= { value: initial }; return [slots[i].value, (next) => { slots[i].value = next; }]; },
    useRef(initial) { const i = index++; slots[i] ??= { current: initial }; return slots[i]; },
    useCallback(fn) { return fn; }, useEffect(fn) { if (!cleanups.length) cleanups.push(fn()); },
  };
  let id = 0;
  const useDrafts = load('app/lib/useBoardImageDrafts.ts', {
    react: hooks, antd: { App: { useApp: () => ({ message: { warning: (value) => warnings.push(value) } }) } },
    '../components/ChatResources': { MAX_CHAT_RESOURCES: 4 },
  }, { crypto: { randomUUID: () => String(++id) }, URL: { createObjectURL: (file) => file.name, revokeObjectURL: (url) => revoked.push(url) } }).useBoardImageDrafts;
  const render = () => { index = 0; return useDrafts(); };
  const file = (name, type = 'image/png', size = 10) => ({ name, type, size });
  await render().addFiles([file('text', 'text/plain'), file('big', 'image/png', 11 * 1024 * 1024), ...['a', 'b', 'c', 'd', 'e'].map((name) => file(name))]);
  assert.equal(render().images.length, 4); assert.equal(warnings.length, 3);
  render().removeImage('1');
  assert.deepEqual(revoked, ['a']);
  cleanups.forEach((cleanup) => cleanup?.());
  assert.deepEqual(revoked, ['a', 'b', 'c', 'd']);
});

test('the modal probes before creation, validates Prompt and ignores double confirmation', async () => {
  const slots = [], effects = [], submitted = [];
  let index = 0, completed = 0, probes = 0, release;
  const hooks = {
    useState(initial) { const i = index++; slots[i] ??= { value: initial }; return [slots[i].value, (next) => {
      slots[i].value = typeof next === 'function' ? next(slots[i].value) : next;
    }]; },
    useRef(initial) { const i = index++; slots[i] ??= { current: initial }; return slots[i]; },
    useEffect(fn, deps) { const i = index++; if (!slots[i] || !deps.every((value, j) => Object.is(value, slots[i].deps[j]))) {
      slots[i]?.cleanup?.(); slots[i] = { deps }; effects.push(() => { slots[i].cleanup = fn(); });
    } },
  };
  const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  const antd = { ...Object.fromEntries(['Alert', 'Button', 'Modal', 'Select', 'Space'].map((name) => [name, name])),
    Input: { TextArea: 'textarea' }, Typography: { Text: 'text' }, theme: { useToken: () => ({ token: {} }) },
    App: { useApp: () => ({ message: { success() {} } }) } };
  const Component = load('app/components/CreateChatTaskModal.tsx', {
    react: hooks, 'react/jsx-runtime': jsx, antd, '@/theme/tokens': { space: {}, radius: {}, typography: { fontSize: {}, lineHeight: {} } },
    '../lib/boardChatCreation': { CHAT_PROVIDER_NAMES: { codex: 'Codex' }, probeBoardProviders: async () => { probes++; return [{ provider: 'codex', images: true }]; },
      createBoardChat: async (value) => { submitted.push(value); await new Promise((resolve) => { release = resolve; }); return 'chat'; } },
    '../lib/useBoardImageDrafts': { useBoardImageDrafts: () => ({ images: [], addFiles: async () => {}, removeImage() {} }) },
    './ChatResources': { useChatImagePaste: () => ({}), useChatResourceDrop: () => ({ dropHandlers: {} }) },
  }, { crypto: { randomUUID: () => 'request' } }).CreateChatTaskModal;
  const props = { tasks: [task], onCancel() {}, onCreated: () => completed++, onChanged() {} };
  function all(node, predicate) {
    if (Array.isArray(node)) return node.flatMap((child) => all(child, predicate));
    if (!node || typeof node !== 'object') return [];
    return [...(predicate(node) ? [node] : []), ...all(node.props?.children, predicate)];
  }
  const render = () => { index = 0; const node = Component(props); effects.splice(0).forEach((fn) => fn()); return node; };
  render(); await new Promise(setImmediate);
  let modal = render();
  assert.equal(probes, 1); assert.equal(submitted.length, 0); assert.equal(modal.props.okButtonProps.disabled, true);
  all(modal, (node) => node.type === 'textarea')[0].props.onChange({ target: { value: '实现需求' } });
  modal = render();
  assert.equal(modal.props.okButtonProps.disabled, false);
  modal.props.onOk(); modal.props.onOk();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].task.taskId, task.taskId); assert.equal(submitted[0].prompt, '实现需求');
  assert.equal(render().props.cancelButtonProps.disabled, true);
  release(); await new Promise(setImmediate);
  assert.equal(completed, 1);
});
