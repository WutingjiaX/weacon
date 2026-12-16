import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function compile(file, modules = {}, globals = {}) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', ...Object.keys(globals), code)(exports, (key) => modules[key] ?? {}, ...Object.values(globals));
  return exports;
}
const helpers = compile('../app/lib/globalSearch.ts');

test('search routes metadata and full-file requests independently, and literal highlighting preserves text', () => {
  assert.deepEqual(helpers.searchSources('all'), ['metadata', 'content', 'files']);
  assert.deepEqual(helpers.searchSources('message'), ['content']);
  assert.deepEqual(helpers.searchSources('task'), ['metadata']);
  const source = '<script>.* LOGIN login';
  const parts = helpers.searchHighlightParts(source, 'login');
  assert.equal(parts.map((part) => part.text).join(''), source);
  assert.deepEqual(parts.filter((part) => part.match).map((part) => part.text), ['LOGIN', 'login']);
  assert.deepEqual(helpers.searchHighlightParts('a.*b', '.*').filter((part) => part.match), [{ text: '.*', match: true }]);
});

function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node || typeof node !== 'object') return null;
  return predicate(node) ? node : find([node.props?.children, node.props?.title, node.props?.content], predicate);
}

function findAll(node, predicate) {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, predicate));
  if (!node || typeof node !== 'object') return [];
  return [...(predicate(node) ? [node] : []), ...findAll(node.props?.children, predicate)];
}

function fixture({ storage = new Map(), storageDisabled = false } = {}) {
  const reveals = [];
  const slots = [], effects = [], requests = [], timers = new Map(), listeners = new Map(), navigations = [], scopes = [];
  let cursor = 0, timerId = 0, focusCount = 0, dirty = false;
  const depsEqual = (a, b) => a && b && a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
  const memo = (fn, deps) => {
    const index = cursor++;
    if (!slots[index] || !depsEqual(slots[index].deps, deps)) slots[index] = { deps, value: fn() };
    return slots[index].value;
  };
  const react = {
    useCallback: (fn, deps) => memo(() => fn, deps), useMemo: memo,
    useId: () => memo(() => 'search-list', []),
    useRef: (value) => memo(() => ({ current: value }), []),
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: initial };
      return [slots[index].value, (next) => {
        const value = typeof next === 'function' ? next(slots[index].value) : next;
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
      }];
    },
    useEffect(fn, deps) {
      const index = cursor++;
      if (slots[index] && depsEqual(slots[index].deps, deps)) return;
      const previous = slots[index];
      slots[index] = { deps };
      effects.push(() => { previous?.cleanup?.(); slots[index].cleanup = fn(); });
    },
  };
  class Element {
    isConnected = true;
    constructor(key) { this.dataset = key ? { searchKey: key } : {}; }
    closest() { return this.dataset.searchKey ? this : null; }
    focus() { focusCount += 1; document.activeElement = this; }
  }
  const document = { activeElement: new Element() };
  let userId = 'alice';
  const window = {
    localStorage: {
      getItem(key) { if (storageDisabled) throw new Error('denied'); return storage.get(key) ?? null; },
      setItem(key, value) { if (storageDisabled) throw new Error('denied'); storage.set(key, value); },
      removeItem(key) { if (storageDisabled) throw new Error('denied'); storage.delete(key); },
    },
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener(key, handler) { listeners.set(key, handler); },
    removeEventListener(key, handler) { if (listeners.get(key) === handler) listeners.delete(key); },
  };
  const selectScope = (scope) => scopes.push(scope);
  const jsx = (type, props, key) => ({ type, props, key });
  const { GlobalSearch } = compile('../app/components/GlobalSearch.tsx', {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx },
    'next/link': { __esModule: true, default: 'link' },
    'next/navigation': { useRouter: () => ({ push: (href) => navigations.push(href) }) },
    antd: Object.fromEntries(['Popover', 'Button', 'Empty', 'Flex', 'Input', 'Modal', 'Spin', 'Tabs'].map((key) => [key, key]).concat([['Typography', { Text: 'Text' }]])),
    '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
    '@/theme/tokens': { getSemantic: () => ({}), radius: {}, space: {}, typography: { fontSize: {}, fontWeight: {} } },
    '../(shell)/TeamSpaceContext': { useTeamSpace: () => ({ selectScope, user: { id: userId } }) },
    '../lib/basePath': { withBase: (path) => '/weacon' + path },
    '../tasks-chat-reveal': { requestTaskChatReveal: (task, chat) => reveals.push([task, chat]) },
    '../lib/globalSearch': helpers,
    '../lib/globalFileSearch': compile('../app/lib/globalFileSearch.ts'),
    './FileResourcePreview': { FileResourcePreview: 'FileResourcePreview' },
    './GlobalSearchHistory': { GlobalSearchHistory: 'GlobalSearchHistory' },
    './useGlobalSearchHistory': compile('../app/components/useGlobalSearchHistory.ts', {
      react, '../lib/globalFileSearch': compile('../app/lib/globalFileSearch.ts'),
    }, { window }),
    './GlobalSearch.module.css': { __esModule: true, default: {} },
  }, {
    window, document, navigator: { platform: 'MacIntel' }, HTMLElement: Element,
    fetch(url, options) { return new Promise((resolve) => requests.push({ url, options, resolve })); },
  });
  return {
    requests, navigations, scopes, storage, reveals,
    switchUser(id) { userId = id; },
    element: (key) => new Element(key),
    get activeElement() { return document.activeElement; },
    unmount() { slots.forEach((slot) => slot.cleanup?.()); },
    get focusCount() { return focusCount; },
    render() {
      let tree, commits = 0;
      do {
        dirty = false; cursor = 0;
        tree = GlobalSearch({});
        while (effects.length) effects.shift()();
        assert.ok(++commits < 50, 'state updates must settle after committed effects');
      } while (dirty);
      return tree;
    },
    flushTimers() { const all = [...timers.values()]; timers.clear(); all.forEach((fn) => fn()); },
    key(event = {}) {
      let prevented = false;
      listeners.get('keydown')({ key: 'k', metaKey: true, preventDefault() { prevented = true; }, stopPropagation() {}, ...event });
      return prevented;
    },
    async resolve(request, results, warnings = [], extra = {}) {
      request.resolve({ ok: true, json: async () => ({ ok: true, query: new URL(request.url, 'http://weacon').searchParams.get('q'), results, warnings, hasMore: false, ...extra }) });
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function input(tree) { return find(tree, (node) => node.type === 'Input' && node.props.role === 'combobox'); }
function modal(tree) { return find(tree, (node) => node.type === 'Modal'); }
function result(id, type = 'task') { return { id, title: id, type, href: '/tasks?task=' + id, teamId: 4 }; }
function history(tree) { return find(tree, (node) => node.type === 'GlobalSearchHistory').props; }

test('history records only dispatched valid queries, deduplicates and supports deletion/clearing', () => {
  const f = fixture(); f.render(); f.key();
  const search = (value, dispatch = true) => {
    input(f.render()).props.onChange({ target: { value } });
    f.render(); if (dispatch) f.flushTimers(); return f.render();
  };
  search('未完成输入', false);
  assert.deepEqual(history(f.render()).history, []);
  search('   ');
  search('x'.repeat(201));
  assert.equal(f.requests.length, 0);
  search(' 登录 '); search('/tmp/example.txt'); search('登录');
  assert.deepEqual(history(f.render()).history, ['登录', '/tmp/example.txt']);
  assert.deepEqual([...f.storage.values()].map(JSON.parse), [['登录', '/tmp/example.txt']], 'persist text only');
  history(f.render()).onRemove('登录');
  assert.deepEqual(history(f.render()).history, ['/tmp/example.txt']);
  history(f.render()).onClear();
  assert.deepEqual(history(f.render()).history, []);
  assert.equal(f.storage.size, 0);
});

test('selecting history restores cached results, warnings and all categories without fetching again; retry bypasses cache', async () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: 'first' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[0], [result('cached')]);
  await f.resolve(f.requests[1], [], ['部分开发机离线']);
  input(f.render()).props.onChange({ target: { value: 'second' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[2], []); await f.resolve(f.requests[3], []);
  find(f.render(), node => node.type === 'Tabs').props.onChange('message');
  history(f.render()).onSelect('first');
  const tree = f.render(); f.flushTimers();
  assert.equal(f.requests.length, 4);
  assert.equal(input(tree).props.value, 'first');
  assert.equal(find(tree, node => node.type === 'Tabs').props.activeKey, 'all');
  assert.ok(find(tree, node => node.props?.href?.includes('cached')));
  assert.equal(find(modal(tree).props.title, node => node.type === 'Popover').props.title, '1 条搜索提示');
  find(tree, node => node.type === 'Button' && node.props.children === '重试搜索').props.onClick();
  f.render(); f.flushTimers();
  assert.equal(f.requests.length, 6);
});

test('refresh restores only query text and re-fetches results when a saved search is selected', async () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: 'saved' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[0], [result('private-result')]); await f.resolve(f.requests[1], []);
  f.render(); f.unmount();
  const refreshed = fixture({ storage: f.storage });
  let tree = refreshed.render();
  assert.deepEqual(history(tree).history, ['saved']);
  assert.equal(input(tree).props.value, '');
  assert.equal(refreshed.requests.length, 0);
  assert.equal(find(tree, node => node.props?.href?.includes('private-result')), undefined);
  history(tree).onSelect('saved'); tree = refreshed.render(); refreshed.flushTimers();
  assert.equal(refreshed.requests.length, 2);
});

test('history is bounded, validates stored data and isolates both text and memory results by user', async () => {
  const f = fixture({ storage: new Map([['weacon:search-history:alice', JSON.stringify([
    null, 123, '', ' ', 'x'.repeat(201), ' saved ', 'saved', ...Array.from({ length: 25 }, (_, i) => `q${i}`),
  ])]]) });
  f.render(); f.key();
  assert.equal(history(f.render()).history.length, 20);
  assert.equal(history(f.render()).history[0], 'saved');
  history(f.render()).onSelect('saved'); f.render(); f.flushTimers();
  await f.resolve(f.requests[0], [result('alice-only')]); await f.resolve(f.requests[1], []);
  f.render(); f.switchUser('bob');
  let tree = f.render(); f.flushTimers();
  assert.deepEqual(history(tree).history, []);
  assert.equal(input(tree).props.value, '');
  assert.equal(find(tree, node => node.props?.href?.includes('alice-only')), undefined);
  assert.equal(f.requests.length, 2, 'switching account must not re-dispatch the previous account query');
  input(tree).props.onChange({ target: { value: 'saved' } });
  f.render(); f.flushTimers();
  assert.equal(f.requests.length, 4, 'previous account results must not be reused');
});

test('malformed storage and disabled localStorage never block search or in-memory history', () => {
  for (const options of [
    { storage: new Map([['weacon:search-history:alice', '{broken']]) },
    { storage: new Map([['weacon:search-history:alice', '{}']]) },
    { storageDisabled: true },
  ]) {
    const f = fixture(options); f.render(); f.key();
    assert.deepEqual(history(f.render()).history, []);
    input(f.render()).props.onChange({ target: { value: 'test' } });
    f.render(); f.flushTimers();
    assert.deepEqual(history(f.render()).history, ['test']);
    assert.equal(f.requests.length, 2);
  }
});

test('shortcut works with input focus, ignores IME, and closing preserves in-flight searches', async () => {
  const f = fixture(); f.render();
  assert.equal(f.key({ isComposing: true }), false);
  assert.equal(modal(f.render()).props.open, false);
  assert.equal(f.key(), true);
  let tree = f.render();
  assert.equal(modal(tree).props.open, true);
  input(tree).props.onChange({ target: { value: '登录' } });
  tree = f.render(); f.flushTimers();
  assert.equal(f.requests.length, 2);
  modal(tree).props.onCancel();
  assert.ok(f.requests.every((request) => !request.options.signal.aborted));
  tree = f.render();
  modal(tree).props.afterOpenChange(false);
  assert.equal(f.focusCount, 1);
  assert.equal(modal(f.render()).props.open, false);
  f.key(); f.render(); f.flushTimers();
  assert.equal(f.requests.length, 2, 'reopening must reuse the requests already running');
  modal(f.render()).props.onCancel(); f.render();
  await f.resolve(f.requests[0], [result('cached')]);
  await f.resolve(f.requests[1], [], ['开发机暂不可用']);
  f.render(); f.key(); tree = f.render(); f.flushTimers();
  assert.equal(f.requests.length, 2, 'completed background responses must survive reopening');
  assert.ok(find(tree, (node) => node.type === 'link' && node.props.href.includes('cached')));
  assert.equal(find(modal(tree).props.title, (node) => node.type === 'Popover').props.title, '1 条搜索提示');
  assert.equal(input(tree).props.value, '登录');
  input(tree).props.onChange({ target: { value: '新搜索' } });
  f.render(); f.flushTimers(); f.unmount();
  assert.ok(f.requests.every((request) => request.options.signal.aborted), 'unmount must still cancel pending work');
});

test('reopening completed searches retains category, selection and empty responses without new requests', async () => {
  for (const empty of [false, true]) {
    const f = fixture(); f.render(); f.key();
    let tree = f.render();
    input(tree).props.onChange({ target: { value: 'hello' } });
    find(tree, (node) => node.type === 'Tabs').props.onChange('schedule');
    f.render(); f.flushTimers();
    await f.resolve(f.requests[0], empty ? [] : [result('first', 'schedule'), result('selected', 'schedule')]);
    tree = f.render();
    if (!empty) input(tree).props.onKeyDown({ key: 'ArrowDown', nativeEvent: {}, preventDefault() {} });
    modal(f.render()).props.onCancel(); f.render();
    f.key(); tree = f.render(); f.flushTimers();
    assert.equal(f.requests.length, 2);
    assert.equal(find(tree, (node) => node.type === 'Tabs').props.activeKey, 'schedule');
    if (empty) assert.equal(find(tree, (node) => node.type === 'Empty').props.description, '未找到结果，试试其他关键词或文件路径');
    else assert.match(find(tree, (node) => node.type === 'link' && node.props['aria-selected']).props.href, /selected/);
  }
});

test('metadata appears before content, stale results cannot replace a newer query, and Enter switches team', async () => {
  const f = fixture(); f.render(); f.key();
  let tree = f.render(); input(tree).props.onChange({ target: { value: '旧词' } });
  f.render(); f.flushTimers();
  const old = f.requests[0];
  await f.resolve(old, [result('old')]);
  tree = f.render();
  assert.ok(find(tree, (node) => node.type === 'link' && node.props.href.includes('old')));
  assert.ok(find(tree, (node) => node.type === 'Spin'));
  input(tree).props.onChange({ target: { value: '新词' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[2], [result('new')]);
  await f.resolve(f.requests[1], [result('stale', 'message')]);
  tree = f.render();
  assert.ok(find(tree, (node) => node.type === 'link' && node.props.href.includes('new')));
  assert.equal(find(tree, (node) => node.type === 'link' && node.props.href.includes('stale')), undefined);
  input(tree).props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} });
  assert.deepEqual(f.scopes, [{ kind: 'team', teamId: 4 }]);
  assert.deepEqual(f.navigations, ['/tasks?task=new']);
  assert.deepEqual(f.reveals, [['new', null]]);
});

test('a search started on the message tab also fills the shared cache, and modified clicks retain native Link navigation', async () => {
  const f = fixture(); f.render(); f.key();
  let tree = f.render();
  find(tree, (node) => node.type === 'Tabs').props.onChange('message');
  input(tree).props.onChange({ target: { value: 'hello' } });
  f.render(); f.flushTimers();
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every((request) => new URL(request.url, 'http://weacon').searchParams.get('type') === 'all'));
  assert.match(f.requests[1].url, /source=content/);
  await f.resolve(f.requests[1], [result('chat', 'message')]);
  tree = f.render();
  let prevented = false;
  find(tree, (node) => node.type === 'link').props.onClick({ button: 0, metaKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.deepEqual(f.navigations, []);
});

test('all categories filter the same completed results without any extra requests', async () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: 'hello' } });
  f.render(); f.flushTimers();
  const metadata = helpers.SEARCH_TYPES.filter((type) => type !== 'message' && type !== 'file').map((type) => result(type, type));
  await f.resolve(f.requests[0], metadata);
  await f.resolve(f.requests[1], [result('message', 'message')]);
  const options = (tree) => {
    const list = find(tree, (node) => node.props?.role === 'tree');
    return findAll(list, (node) => node.props?.role === 'treeitem');
  };
  for (const tab of ['all', ...helpers.SEARCH_TYPES, 'all']) {
    find(f.render(), (node) => node.type === 'Tabs').props.onChange(tab);
    const tree = f.render(); f.flushTimers();
    assert.equal(f.requests.length, 2, `${tab} must reuse the same two source responses`);
    assert.deepEqual(options(tree).map((node) => node.props.href),
      (tab === 'all' ? ['session', 'chat', 'task', 'message', 'schedule', 'requirement', 'bot'] : tab === 'file' ? [] : [tab]).map((type) => '/tasks?task=' + type));
  }
});

test('switching tabs during a search keeps requests running and scopes loading, warnings and more-results hints', async () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: 'hello' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[0], [result('task', 'task'), result('chat', 'chat')], [], { hasMore: true, hasMoreTypes: ['chat'] });
  const more = (tree) => find(tree, (node) => node.props?.children === '还有更多结果，请补充关键词缩小范围。');
  find(f.render(), (node) => node.type === 'Tabs').props.onChange('task');
  let tree = f.render(); f.flushTimers();
  assert.equal(find(tree, (node) => node.type === 'Spin'), undefined);
  assert.equal(more(tree), undefined, 'another category being truncated must not imply more Task results');
  assert.equal(find(modal(tree).props.title, (node) => node.type === 'Popover'), undefined);
  find(tree, (node) => node.type === 'Tabs').props.onChange('chat');
  tree = f.render(); assert.ok(more(tree));
  find(tree, (node) => node.type === 'Tabs').props.onChange('message');
  tree = f.render(); f.flushTimers();
  assert.ok(find(tree, (node) => node.type === 'Spin'));
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every((request) => !request.options.signal.aborted));
  await f.resolve(f.requests[1], [result('message', 'message')], ['开发机暂不可用']);
  tree = f.render();
  assert.equal(find(tree, (node) => node.type === 'Spin'), undefined);
  assert.equal(find(modal(tree).props.title, (node) => node.type === 'Popover').props.title, '1 条搜索提示');
  find(tree, (node) => node.type === 'Tabs').props.onChange('task');
  tree = f.render(); f.flushTimers();
  assert.equal(find(modal(tree).props.title, (node) => node.type === 'Popover'), undefined);
  assert.equal(f.requests.length, 2);
});

test('late content keeps keyboard selection while hover and focus retain the automatic choice', async () => {
  for (const selection of ['keyboard', 'hover', 'focus']) {
    const f = fixture(); f.render(); f.key();
    let tree = f.render();
    input(tree).props.onChange({ target: { value: 'hello' } });
    f.render(); f.flushTimers();
    await f.resolve(f.requests[0], [result('schedule', 'schedule'), result('wanted', 'requirement')]);
    tree = f.render();
    const wanted = find(tree, (node) => node.type === 'link' && node.props.href.includes('wanted'));
    if (selection === 'keyboard') input(tree).props.onKeyDown({ key: 'ArrowDown', nativeEvent: {}, preventDefault() {} });
    else wanted.props[selection === 'hover' ? 'onMouseMove' : 'onFocus']?.();
    f.render();
    await f.resolve(f.requests[1], [result('late', 'message')]);
    tree = f.render();
    const active = find(tree, (node) => node.type === 'link' && node.props['aria-selected']);
    assert.match(active.props.href, selection === 'keyboard' ? /wanted/ : /schedule/);
    assert.equal(input(tree).props['aria-activedescendant'], active.props.id);
    input(tree).props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} });
    assert.deepEqual(f.navigations, ['/tasks?task=' + (selection === 'keyboard' ? 'wanted' : 'schedule')]);
  }
});

test('implicit first choice is stable, removed selections fall back, and new searches reset selection', async () => {
  const first = result('first', 'schedule'), wanted = result('wanted', 'requirement'), late = result('late', 'message');
  assert.equal(helpers.selectedSearchIndex([late, first], helpers.searchResultKey(first)), 1);
  assert.equal(helpers.selectedSearchIndex([late], helpers.searchResultKey(first)), 0);
  const f = fixture(); f.render(); f.key();
  let tree = f.render(); input(tree).props.onChange({ target: { value: 'one' } });
  f.render(); f.flushTimers(); await f.resolve(f.requests[0], [first, wanted]);
  f.render(); await f.resolve(f.requests[1], [late]);
  tree = f.render();
  assert.match(find(tree, (n) => n.type === 'link' && n.props['aria-selected']).props.href, /first/);
  input(tree).props.onKeyDown({ key: 'ArrowDown', nativeEvent: {}, preventDefault() {} });
  tree = f.render(); input(tree).props.onChange({ target: { value: 'two' } });
  f.render(); f.flushTimers(); await f.resolve(f.requests[2], [first, wanted]);
  tree = f.render();
  assert.match(find(tree, (n) => n.type === 'link' && n.props['aria-selected']).props.href, /first/);
});

test('retry and category changes start from the first result instead of retaining an old selection', async () => {
  const first = result('first', 'schedule'), second = result('second', 'schedule');
  const f = fixture(); f.render(); f.key();
  let tree = f.render(); input(tree).props.onChange({ target: { value: 'hello' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[0], [first, second], ['可以重试']);
  await f.resolve(f.requests[1], []);
  tree = f.render();
  input(tree).props.onKeyDown({ key: 'ArrowDown', nativeEvent: {}, preventDefault() {} });
  tree = f.render();
  find(tree, n => n.type === 'Button' && n.props.children === '重试搜索').props.onClick();
  f.render(); f.flushTimers();
  await f.resolve(f.requests[2], [first, second]);
  tree = f.render();
  assert.match(find(tree, n => n.type === 'link' && n.props['aria-selected']).props.href, /first/);
  input(tree).props.onKeyDown({ key: 'ArrowDown', nativeEvent: {}, preventDefault() {} });
  tree = f.render(); find(tree, n => n.type === 'Tabs').props.onChange('schedule');
  f.render(); f.flushTimers();
  assert.equal(f.requests.length, 4, 'category changes must not repeat either source request');
  tree = f.render();
  assert.match(find(tree, n => n.type === 'link' && n.props['aria-selected']).props.href, /first/);
});

test('partial empty results offer retry without changing the query or reporting a definitive miss', async () => {
  const f = fixture(); f.render(); f.key();
  let tree = f.render();
  input(tree).props.onChange({ target: { value: '重连' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[0], []);
  await f.resolve(f.requests[1], [], ['开发机暂不可用']);
  tree = f.render();
  assert.equal(find(tree, (node) => node.type === 'Empty').props.description, '部分内容未完成搜索，请重试');
  find(tree, (node) => node.type === 'Button' && node.props.children === '重试搜索').props.onClick();
  f.render(); f.flushTimers();
  assert.equal(f.requests.length, 4);
  assert.ok(f.requests.slice(2).every((request) => new URL(request.url, 'http://weacon').searchParams.get('q') === '重连'));
  assert.equal(input(f.render()).props.value, '重连');
});

const chat = (id = 'chat-1', taskId = 'task-1') => ({ id, taskId, title: `Search ${id}`, taskName: 'Search Task',
  href: `/tasks?task=${taskId}&chat=${id}`, teamId: 4 });
const chatHit = (context = chat()) => ({ id: context.id, type: 'chat', title: context.title,
  href: context.href, chat: context, teamId: context.teamId, matchedFields: [{ field: 'Chat 标题', text: context.title }] });
const messageHit = (line = 8, context = chat()) => ({ id: `${context.id}:${line}`, type: 'message',
  title: context.title, href: context.href, chat: context, snippet: `Search at ${line}`, lineNumber: line });

test('Task fields, Chat fields and native lines aggregate by Chat before expansion and category filtering', () => {
  const one = chat(), two = chat('chat-2');
  const task = { ...result('task-1'), chats: [one, two], matchedFields: [
    { field: 'Task 名称', text: 'Search Task' }, { field: 'Task 描述', text: 'Search description' },
  ] };
  const hits = [task, chatHit(one), messageHit(8), messageHit(9)];
  const entries = helpers.buildSearchEntries([...hits, messageHit(8)], 'all');
  assert.deepEqual(entries.map((entry) => [entry.key, entry.matches.length]), [['chat:chat-1', 5], ['chat:chat-2', 2]]);
  assert.deepEqual(entries[0].matches.map((match) => match.label),
    ['Task 名称', 'Task 描述', 'Chat 标题', '聊天记录 · 原始文件第 8 行', '聊天记录 · 原始文件第 9 行']);
  assert.equal(entries[0].matches[0].result.href, '/tasks?task=task-1');
  assert.equal(helpers.searchEntryRows(entries, new Set()).length, 2);
  assert.equal(helpers.searchEntryRows(entries, new Set(['chat:chat-1'])).length, 7);
  assert.deepEqual(helpers.buildSearchEntries(hits, 'task').map((entry) => entry.matches.length), [2, 2]);
  assert.deepEqual(helpers.buildSearchEntries(hits, 'chat').map((entry) => entry.matches.length), [1]);
  assert.deepEqual(helpers.buildSearchEntries(hits, 'message').map((entry) => entry.matches.length), [2]);
});

test('Tasks with no discoverable Chat remain standalone and legacy responses join by their Chat links', () => {
  const task = { ...result('task-1'), chats: [] };
  assert.equal(helpers.buildSearchEntries([task], 'all')[0].type, 'task');
  const context = chat();
  const legacy = [{ ...chatHit(), chat: undefined, matchedFields: undefined },
    { ...messageHit(), chat: undefined, lineNumber: undefined }];
  const entries = helpers.buildSearchEntries([task, ...legacy], 'all');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].matches.length, 3);
  assert.equal(entries[0].chat.id, context.id);
});

test('Chat parent toggles instead of navigating, children support keyboard selection and modified links', async () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: 'Search' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[0], [chatHit()]);
  await f.resolve(f.requests[1], [messageHit(8), messageHit(9)]);
  let tree = f.render();
  const key = (key, extra = {}) => input(tree).props.onKeyDown({ key, nativeEvent: {}, preventDefault() {}, ...extra });
  const parent = () => find(tree, (node) => node.props?.['aria-expanded'] !== undefined && node.props.role === 'treeitem');
  assert.equal(parent().props['aria-expanded'], false);
  key('Enter'); tree = f.render();
  assert.deepEqual(f.navigations, []);
  assert.equal(parent().props['aria-expanded'], true);
  assert.equal(findAll(tree, (node) => node.props?.['aria-level'] === 2).length, 3);
  key('ArrowDown'); tree = f.render();
  assert.equal(find(tree, (node) => node.type === 'link' && node.props['aria-selected']).props['aria-level'], 2);
  key('ArrowLeft'); tree = f.render();
  assert.equal(parent().props['aria-selected'], true);
  key('ArrowLeft'); tree = f.render();
  assert.equal(parent().props['aria-expanded'], false);
  key('ArrowRight'); tree = f.render();
  key('ArrowRight'); tree = f.render();
  const selected = find(tree, (node) => node.type === 'link' && node.props['aria-selected']);
  let prevented = false;
  selected.props.onClick({ button: 0, ctrlKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.deepEqual(f.navigations, []);
  assert.deepEqual(f.reveals, []);
  key('Enter');
  assert.deepEqual(f.navigations, [chat().href]);
  assert.deepEqual(f.reveals, [['task-1', 'chat-1']]);
  assert.deepEqual(f.scopes, [{ kind: 'team', teamId: 4 }]);
});

test('late content merges without losing Chat expansion, selection or cached state on reopening', async () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: 'Search' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[0], [{ ...result('task-1'), chats: [chat()] }, chatHit()]);
  let tree = f.render();
  find(tree, (node) => node.props?.['aria-expanded'] !== undefined && node.props.role === 'treeitem')
    .props.onClick({ button: 0, preventDefault() {} });
  tree = f.render();
  const selected = find(tree, (node) => node.type === 'link' && node.props['aria-level'] === 2);
  input(tree).props.onKeyDown({ key: 'ArrowDown', nativeEvent: {}, preventDefault() {} }); f.render();
  await f.resolve(f.requests[1], [messageHit(8)]);
  tree = f.render();
  assert.equal(find(tree, (node) => node.props?.['aria-selected'] && node.type === 'link').props.id, selected.props.id);
  assert.equal(find(tree, (node) => node.props?.['aria-expanded'] !== undefined && node.props.role === 'treeitem').props['aria-expanded'], true);
  modal(tree).props.onCancel(); f.render(); f.key(); tree = f.render(); f.flushTimers();
  assert.equal(f.requests.length, 2);
  assert.equal(findAll(tree, (node) => node.props?.['aria-level'] === 2).length, 3);
  find(tree, (node) => node.type === 'Tabs').props.onChange('message'); tree = f.render();
  assert.equal(findAll(tree, (node) => node.props?.role === 'treeitem').length, 1);
  assert.equal(find(tree, (node) => node.props?.role === 'treeitem').type, 'link');
});

test('clicking the already-focused search trigger reopens after focus restoration', () => {
  const f = fixture(); f.render(); f.key();
  let tree = f.render(); modal(tree).props.onCancel();
  tree = f.render(); modal(tree).props.afterOpenChange(false);
  const trigger = find(tree, (node) => node.type === 'Input' && node.props['aria-label'] === '全局搜索');
  trigger.props.onClick();
  assert.equal(modal(f.render()).props.open, true);
});

test('late results preserve the Chat link and its ancestor identity as a single hit becomes expandable', async () => {
  function pathTo(node, id, path = []) {
    if (Array.isArray(node)) return node.map((child) => pathTo(child, id, path)).find(Boolean);
    if (!node || typeof node !== 'object') return;
    const next = [...path, [node.type, node.key]];
    return node.props?.id === id ? next : pathTo(node.props?.children, id, next);
  }
  for (const firstSource of [0, 1]) {
    const f = fixture(); f.render(); f.key();
    input(f.render()).props.onChange({ target: { value: 'Search' } });
    f.render(); f.flushTimers();
    await f.resolve(f.requests[firstSource], firstSource ? [messageHit()] : [chatHit()]);
    let tree = f.render();
    const first = find(tree, (node) => node.props?.role === 'treeitem');
    first.props.onFocus?.(); tree = f.render();
    const identity = pathTo(tree, first.props.id);
    await f.resolve(f.requests[1 - firstSource], firstSource ? [chatHit()] : [messageHit()]);
    tree = f.render();
    const parent = find(tree, (node) => node.props?.id === first.props.id);
    assert.equal(parent.type, 'link');
    assert.equal(parent.props['aria-expanded'], false);
    assert.equal(parent.props['aria-selected'], true);
    assert.deepEqual(pathTo(tree, first.props.id), identity, 'React must retain the focused DOM node and its ancestors');
  }
});

test('hover does not change the Chat opened by Enter in the tree or search input', async () => {
  for (const fromInput of [false, true]) {
    const f = fixture(); f.render(); f.key();
    input(f.render()).props.onChange({ target: { value: 'Search' } });
    f.render(); f.flushTimers();
    const one = chat(), two = chat('chat-2');
    await f.resolve(f.requests[0], [chatHit(one), chatHit(two)]);
    let tree = f.render();
    const [first, second] = findAll(tree, (node) => node.props?.role === 'treeitem');
    const element = f.element(first.props['data-search-key']);
    element.focus(); first.props.onFocus?.();
    second.props.onMouseMove?.(); tree = f.render();
    const event = { key: 'Enter', nativeEvent: {}, preventDefault() {},
      ...(fromInput ? {} : { target: element, currentTarget: f.element() }) };
    (fromInput ? input(tree) : find(tree, (node) => node.props?.role === 'tree')).props.onKeyDown(event);
    assert.deepEqual(f.navigations, [one.href]);
  }
});

test('tree arrow keys expand and traverse the focused branch despite hover on another Chat', async () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: 'Search' } });
  f.render(); f.flushTimers();
  await f.resolve(f.requests[0], [chatHit(), chatHit(chat('chat-2'))]);
  await f.resolve(f.requests[1], [messageHit(), messageHit(9, chat('chat-2'))]);
  let tree = f.render();
  const items = () => findAll(tree, (node) => node.props?.['aria-level'] === 1);
  const parent = f.element(items()[0].props['data-search-key']);
  items()[0].props.ref(parent); parent.focus(); items()[0].props.onFocus?.();
  const key = (key, target = parent) => find(tree, (node) => node.props?.role === 'tree').props.onKeyDown({
    key, target, currentTarget: f.element(), nativeEvent: {}, preventDefault() {},
  });
  items()[1].props.onMouseMove?.(); tree = f.render(); key('ArrowRight'); tree = f.render();
  assert.deepEqual(items().map((node) => node.props['aria-expanded']), [true, false]);
  const childNode = find(tree, (node) => node.props?.['aria-level'] === 2);
  const child = f.element(childNode.props['data-search-key']); childNode.props.ref(child);
  items()[1].props.onMouseMove?.(); tree = f.render(); key('ArrowDown'); tree = f.render();
  assert.equal(f.activeElement, child);
  items()[1].props.onMouseMove?.(); tree = f.render(); key('ArrowLeft', child); tree = f.render();
  assert.equal(f.activeElement, parent);
  items()[1].props.onMouseMove?.(); tree = f.render(); key(' '); tree = f.render();
  assert.deepEqual(items().map((node) => node.props['aria-expanded']), [false, false]);
  let prevented = false;
  input(tree).props.onKeyDown({ key: ' ', nativeEvent: {}, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'typing a space in the query must not activate a Chat');
});

test('Session ID results stay direct links before grouped matches and Enter opens another user Chat', async () => {
  for (const tab of ['all', 'session']) {
    const f = fixture(); f.render(); f.key();
    let tree = f.render();
    const tabs = find(tree, (node) => node.type === 'Tabs');
    assert.ok(tabs.props.items.some((item) => item.key === 'session' && item.label === 'Session ID'));
    tabs.props.onChange(tab);
    input(tree).props.onChange({ target: { value: 'native-bob' } });
    f.render(); f.flushTimers();
    const session = { id: 'bob-chat', type: 'session', title: 'Bob local conversation',
      subtitle: 'Codex · Bob project', snippet: 'Session ID：native-bob',
      href: '/tasks?task=bob-task&chat=bob-chat' };
    await f.resolve(f.requests[0], [chatHit(), session]);
    await f.resolve(f.requests[1], [messageHit()]);
    tree = f.render();
    const first = findAll(tree, (node) => node.props?.role === 'treeitem')[0];
    assert.equal(first.props.href, session.href);
    assert.equal(first.props['aria-expanded'], undefined);
    assert.equal(helpers.buildSearchEntries([session], tab)[0].chat, undefined);
    input(tree).props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} });
    assert.deepEqual(f.navigations, [session.href]);
    assert.deepEqual(f.scopes, [], 'cross-owner Session links must not select an inaccessible team');
    assert.equal(modal(f.render()).props.open, false);
  }
});

test('late Session ID hits replace automatic selection but preserve explicit choices and survive reopening', async () => {
  for (const selection of ['implicit', 'keyboard', 'hover', 'focus', 'reopen', 'query', 'tab', 'retry']) {
    const f = fixture(); f.render(); f.key();
    input(f.render()).props.onChange({ target: { value: 'native-bob' } });
    f.render(); f.flushTimers();
    const first = chat('alice-first', 'alice-task'), wanted = chat('alice-wanted', 'alice-task');
    const content = [messageHit(8, first), messageHit(9, wanted)];
    await f.resolve(f.requests[1], content, selection === 'retry' ? ['可重试'] : []);
    let tree = f.render();
    assert.equal(find(tree, node => node.props?.role === 'treeitem' && node.props['aria-selected']).props.href, first.href);
    if (['keyboard', 'query', 'tab', 'retry'].includes(selection)) input(tree).props.onKeyDown({ key: 'ArrowDown', nativeEvent: {}, preventDefault() {} });
    if (['hover', 'focus'].includes(selection)) {
      find(tree, node => node.props?.role === 'treeitem' && node.props.href === wanted.href)
        .props[selection === 'hover' ? 'onMouseMove' : 'onFocus']?.();
    }
    if (selection === 'reopen') modal(tree).props.onCancel();
    tree = f.render();
    let metadataRequest = 0;
    if (selection === 'query' || selection === 'retry') {
      if (selection === 'query') input(tree).props.onChange({ target: { value: 'native-bob-next' } });
      else find(tree, node => node.type === 'Button' && node.props.children === '重试搜索').props.onClick();
      f.render(); f.flushTimers();
      await f.resolve(f.requests[3], content);
      tree = f.render(); metadataRequest = 2;
    }
    if (selection === 'tab') {
      find(tree, node => node.type === 'Tabs').props.onChange('message'); tree = f.render();
      find(tree, node => node.type === 'Tabs').props.onChange('all'); f.render();
    }
    const session = { id: 'bob-chat', type: 'session', title: 'Bob conversation',
      snippet: 'Session ID：native-bob', href: '/tasks?task=bob-task&chat=bob-chat' };
    await f.resolve(f.requests[metadataRequest], [session]);
    tree = f.render();
    if (selection === 'reopen') { f.key(); tree = f.render(); }
    const expected = selection === 'keyboard' ? wanted.href : session.href;
    const active = find(tree, node => node.props?.role === 'treeitem' && node.props['aria-selected']);
    assert.equal(active.props.href, expected, selection);
    assert.equal(input(tree).props['aria-activedescendant'], active.props.id);
    input(tree).props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} });
    assert.deepEqual(f.navigations, [expected], selection);
  }
});

test('file paths search all sources once, preview in the dialog and retain results across tabs/reopening', async () => {
  const f = fixture(); f.render(); f.key();
  const path = '/tmp/composer screenshot.png';
  input(f.render()).props.onChange({ target: { value: path } });
  f.render(); f.flushTimers();
  assert.equal(f.requests.length, 3);
  assert.equal(new URL(f.requests[2].url, 'http://weacon').searchParams.get('source'), 'files');
  const file = { agentId: 'mine', path, size: 42 };
  const hit = { id: `mine:${path}`, type: 'file', title: 'composer screenshot.png', subtitle: 'My laptop', snippet: path, href: '/download', file };
  await f.resolve(f.requests[2], [hit]);
  let tree = f.render();
  const preview = find(tree, (n) => n.type === 'FileResourcePreview');
  assert.deepEqual(preview.props.file, file);
  const row = find(tree, (n) => n.props?.role === 'treeitem');
  assert.equal(row.type, 'button');
  row.props.onClick();
  input(tree).props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} });
  assert.deepEqual(f.navigations, []);
  assert.equal(modal(f.render()).props.open, true);
  find(tree, n => n.type === 'Tabs').props.onChange('task'); f.render();
  find(f.render(), n => n.type === 'Tabs').props.onChange('file'); tree = f.render();
  assert.ok(find(tree, n => n.type === 'FileResourcePreview'));
  modal(tree).props.onCancel(); tree = f.render();
  assert.equal(find(tree, n => n.type === 'FileResourcePreview'), undefined);
  f.key(); tree = f.render(); f.flushTimers();
  assert.equal(f.requests.length, 3);
  assert.ok(find(tree, n => n.type === 'FileResourcePreview'));
});

test('paths over 200 characters still search files without launching invalid metadata/content requests', () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: '/tmp/' + 'x'.repeat(250) } });
  f.render(); f.flushTimers();
  assert.equal(f.requests.length, 1);
  assert.equal(new URL(f.requests[0].url, 'http://weacon').searchParams.get('source'), 'files');
});

test('oversized ordinary queries show validation instead of pretending a search found nothing', async () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: 'a'.repeat(201) } });
  let tree = f.render(); f.flushTimers();
  assert.equal(f.requests.length, 0);
  assert.equal(input(tree).props['aria-invalid'], true);
  assert.equal(find(tree, n => n.props?.role === 'alert').props.children,
    '普通关键词最多 200 字；完整文件路径最多 4096 字。');
  assert.equal(find(tree, n => n.type === 'Empty'), undefined);
  input(tree).props.onChange({ target: { value: 'a'.repeat(200) } });
  tree = f.render(); f.flushTimers();
  assert.equal(input(tree).props['aria-invalid'], false);
  assert.equal(find(tree, n => n.props?.role === 'alert'), undefined);
  assert.equal(f.requests.length, 2);
});

test('long file paths still search and explain the limit when switching to a metadata category', () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: '/tmp/' + 'x'.repeat(250) } });
  f.render(); f.flushTimers();
  find(f.render(), n => n.type === 'Tabs').props.onChange('task');
  let tree = f.render();
  assert.equal(f.requests.length, 1);
  assert.equal(input(tree).props['aria-invalid'], true);
  assert.equal(find(tree, n => n.type === 'Empty'), undefined);
  find(tree, n => n.type === 'Tabs').props.onChange('file');
  tree = f.render(); f.flushTimers();
  assert.equal(input(tree).props['aria-invalid'], false);
  assert.equal(f.requests.length, 1);
});


test('file hits group by machine identity with expanded children, including legacy machine metadata', () => {
  const hit = (agentId, path, deviceType) => ({ id: `${agentId}:${path}`, type: 'file', title: path.split('/').at(-1),
    subtitle: 'Same device name', href: '/download', file: { agentId, path, size: 42, deviceType } });
  const entries = helpers.buildSearchEntries([hit('a', '/a.ts', 'devbox'), hit('b', '/a.ts', 'local'),
    hit('a', '/b.ts', 'devbox'), hit('legacy', '/a.ts'), hit('a', '/a.ts', 'devbox')], 'file');
  assert.deepEqual(entries.map(e => [e.key, e.matches.length, e.machine.deviceType]), [
    ['machine:a', 2, 'devbox'], ['machine:b', 1, 'local'], ['machine:legacy', 1, undefined],
  ]);
  const rows = helpers.searchEntryRows(entries, new Set());
  assert.equal(rows.length, 7);
  assert.equal(new Set(rows.map(r => r.key)).size, 7);
  assert.deepEqual(helpers.searchEntryRows(entries, new Set(), new Set(['machine:a'])).map(r => r.key),
    rows.filter(r => r.entry.key !== 'machine:a' || !r.match).map(r => r.key));
});

test('file machine hierarchy supports default preview, parent traversal, collapse and second-machine preview', async () => {
  const f = fixture(); f.render(); f.key();
  input(f.render()).props.onChange({ target: { value: '/tmp/file.tsx' } });
  f.render(); f.flushTimers();
  const hit = agentId => ({ id: `${agentId}:/tmp/file.tsx`, type: 'file', title: 'file.tsx', subtitle: agentId,
    href: '/download', file: { agentId, path: '/tmp/file.tsx', size: 42, deviceType: agentId === 'a' ? 'devbox' : 'local' } });
  await f.resolve(f.requests[2], [hit('a'), hit('b')]);
  let tree = f.render();
  const selected = () => find(tree, n => n.props?.role === 'treeitem' && n.props['aria-selected']);
  const key = value => { input(tree).props.onKeyDown({ key: value, nativeEvent: {}, preventDefault() {} }); tree = f.render(); };
  assert.equal(selected().props['aria-level'], 2);
  assert.equal(find(tree, n => n.type === 'FileResourcePreview').props.file.agentId, 'a');
  key('ArrowLeft');
  assert.equal(selected().props['data-search-key'], 'machine:a');
  assert.equal(selected().props['aria-expanded'], true);
  key('ArrowLeft');
  assert.equal(selected().props['aria-expanded'], false);
  assert.equal(findAll(tree, n => n.props?.role === 'treeitem').length, 3);
  key('ArrowDown');
  assert.equal(selected().props['data-search-key'], 'machine:b');
  key('ArrowRight');
  assert.equal(selected().props['aria-level'], 2);
  assert.equal(find(tree, n => n.type === 'FileResourcePreview').props.file.agentId, 'b');
  key('Enter');
  assert.equal(modal(tree).props.open, true);
  assert.deepEqual(f.navigations, []);
  assert.equal(f.requests.length, 3);
});
