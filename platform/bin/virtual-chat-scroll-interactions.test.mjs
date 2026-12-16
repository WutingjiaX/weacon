import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as diagnostics from '../app/lib/virtualChatDiagnostics.mjs';
import * as mentions from '../app/lib/chatMentions.mjs';
import * as devboxTarget from '../app/lib/chatDevboxTarget.mjs';

class ElementFixture {
  constructor(values = {}) {
    Object.assign(this, { parentElement: null, scrollTop: 0, scrollHeight: 1200, clientHeight: 600,
      style: { overflowY: 'auto', overscrollBehaviorY: 'auto' }, editable: false }, values);
  }
  querySelectorAll() { return []; }
  contains(target) {
    for (let node = target; node; node = node.parentElement) if (node === this) return true;
    return false;
  }
  closest() {
    for (let node = this; node; node = node.parentElement) if (node.editable) return node;
    return null;
  }
}

function load(relativePath, modules = {}, globals = {}) {
  const exports = {};
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function('exports', 'require', ...Object.keys(globals), code)(exports,
    (name) => { assert.ok(name in modules, `unexpected dependency ${name}`); return modules[name]; },
    ...Object.values(globals));
  return exports;
}

const anchorModule = load('../app/lib/virtualChatScrollAnchor.ts');
const inputModule = load('../app/lib/chatScrollInput.ts', {}, {
  Element: ElementFixture, getComputedStyle: (element) => element.style,
});
const historyModule = load('../app/lib/chatHistoryEntries.ts', {
  '../../module/user-bot-gateway/bot-prompt-context': load('../module/user-bot-gateway/bot-prompt-context.ts'),
  './chatMentions.mjs': mentions, './chatDevboxTarget.mjs': devboxTarget,
});
const navigationModule = load('../app/lib/chatSearchNavigation.ts');

function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node || typeof node !== 'object') return null;
  return predicate(node) ? node : find(node.props?.children, predicate);
}

// Exercise the actual handlers, scheduler and layout effects. queue() deliberately
// emits no virtualizer onChange, matching the installed library's iOS timer.
function fixture() {
  const slots = [], layouts = [], effects = [], frames = new Map(), timers = new Map();
  let cursor = 0, id = 0, dirty = false, tree, options, renders = 0, offsetCleanup;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const memo = (fn, deps) => {
    const index = cursor++;
    if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, value: fn() };
    return slots[index].value;
  };
  const effect = (queue) => (fn, deps) => {
    const index = cursor++;
    if (slots[index] && same(slots[index].deps, deps)) return;
    const previous = slots[index];
    slots[index] = { deps };
    queue.push(() => { previous?.cleanup?.(); slots[index].cleanup = fn(); });
  };
  const react = {
    useRef: (initial) => memo(() => ({ current: initial }), []),
    useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps),
    useLayoutEffect: effect(layouts), useEffect: effect(effects),
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, (next) => {
        const value = typeof next === 'function' ? next(slots[index].value) : next;
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
      }];
    },
  };
  let searchNavigation = null;
  const jumps = [];
  const scroller = new ElementFixture({ scrollTop: 600 });
  const virtualizer = { scrollOffset: 600, scrollAdjustments: 0, getVirtualItems: () => [], getTotalSize: () => 1200,
    measureElement() {}, scrollToIndex(index) { jumps.push(index); }, scrollRect: { height: 600 } };
  const jsx = (type, props) => ({ type, props });
  const fakeWindow = {
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame: (frame) => frames.delete(frame),
    setTimeout(fn) { timers.set(++id, fn); return id; }, clearTimeout: (timer) => timers.delete(timer),
  };
  const modules = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-dom': { flushSync(commit) { commit(); if (dirty) render(); } },
    './ChatSearch': { ChatSearch: 'search' },
    './useChatSearchReadingAnchor': { useChatSearchReadingAnchor: () => () => {} },
    './ChatSearchContext': { ChatSearchContext: { Provider: 'search-provider' }, ChatSearchExpansionContext: { Provider: 'group-provider' } },
    './useChatSearch': { useChatSearch: () => ({ enabled: true, navigation: searchNavigation, terms: ['needle'], clearNavigation() { searchNavigation = null; }, setNotice() {} }) },
    '../lib/chatSearchDom': { chatSearchDomRanges: () => [] },
    '../lib/chatSearchNavigation': navigationModule,
    '@tanstack/react-virtual': {
      useVirtualizer(next) { options = next; return virtualizer; },
      elementScroll(offset) { scroller.scrollTop = offset; },
      observeElementOffset() { return () => {}; }, measureElement() {},
    },
    antd: { Button: 'button' }, '@ant-design/icons': { ArrowDownOutlined: 'icon' },
    '@/theme/tokens': { space: { 3: 12, 4: 16 } }, './ChatHistoryNavigator': { ChatHistoryNavigator: 'history' },
    '../lib/virtualChatScrollAnchor': anchorModule, '../lib/chatScrollInput': inputModule,
    '../lib/chatHistoryEntries': historyModule, '@/app/lib/virtualChatDiagnostics.mjs': diagnostics,
  };
  const { VirtualChatList } = load('../app/components/VirtualChatList.tsx', modules, { window: fakeWindow });
  let props = { items: [{ key: 'one' }], resetKey: 'chat', getItemKey: (item) => item.key, renderItem: () => null };
  const handlers = () => find(tree, (node) => node.props?.onScroll).props;
  const render = (next = {}) => {
    props = { ...props, ...next }; cursor = 0; dirty = false; renders++;
    tree = VirtualChatList(props);
    handlers().ref.current = scroller;
    offsetCleanup ??= options.observeElementOffset(virtualizer, (offset) => {
      virtualizer.scrollOffset = offset;
      virtualizer.scrollAdjustments = 0;
    });
    while (layouts.length) layouts.shift()();
    while (effects.length) effects.shift()();
  };
  render();
  frames.clear(); // Initial bottom-follow frame is outside the scenario.
  return {
    scroller, virtualizer, render, jumps,
    search(navigation, items) { searchNavigation = navigation; render(items ? { items } : {}); },
    get renders() { return renders; },
    queue(delta) {
      virtualizer.scrollAdjustments += delta;
      options.scrollToFn(virtualizer.scrollOffset, { adjustments: delta }, virtualizer);
    },
    flushFrames() {
      const pending = [...frames.values()]; frames.clear();
      for (const fn of pending) fn();
      if (dirty) render();
    },
    wheel(deltaY, target = scroller) {
      handlers().onWheel({ currentTarget: scroller, target, deltaY, defaultPrevented: false });
      if (dirty) render();
    },
    key(key, target = scroller) {
      handlers().onKeyDown({ currentTarget: scroller, target, key, defaultPrevented: false });
      if (dirty) render();
    },
    get showsLatest() { return Boolean(find(tree, (node) => node.props?.['aria-label'] === '回到最新')); },
    get visibleHistoryIds() { return find(tree, (node) => node.type === 'history')?.props.visibleIds; },
    get renderedRange() { return handlers().children[0]; },
    get options() { return options; },
    unmount() { offsetCleanup(); for (const slot of slots) slot?.cleanup?.(); },
  };
}

test('a timer-only correction schedules a commit without a virtualizer notification', () => {
  const f = fixture();
  f.wheel(-20); f.scroller.scrollTop = 400;
  f.queue(120); f.queue(120);
  assert.equal(f.scroller.scrollTop, 400);
  const renders = f.renders;
  f.flushFrames();
  assert.equal(f.scroller.scrollTop, 640);
  assert.equal(f.virtualizer.scrollOffset, 640, 'render the corrected logical range');
  assert.equal(f.virtualizer.scrollAdjustments, 0, 'retire adjustments before measuring the next range');
  assert.equal(f.renders, renders + 1, 'coalesce the batch into one scheduled render');
});

test('observed row resizes restore the reading anchor before the next animation frame', async () => {
  const f = fixture();
  f.wheel(-20);
  f.scroller.scrollTop = 400;
  const renders = f.renders;
  for (const height of [180, 200]) {
    f.options.measureElement(
      { getAttribute: () => '0' },
      { borderBoxSize: [{ blockSize: height }] },
      { itemSizeCache: new Map() },
    );
    f.queue(20);
  }
  assert.equal(f.scroller.scrollTop, 400);
  await Promise.resolve();
  assert.equal(f.scroller.scrollTop, 440);
  assert.equal(f.renders, renders + 1);
  f.flushFrames();
  assert.equal(f.renders, renders + 1);
});

test('reset or unmount cancels a pending correction frame', () => {
  const reset = fixture();
  reset.queue(240); reset.render({ resetKey: 'other-chat' }); reset.flushFrames();
  assert.notEqual(reset.scroller.scrollTop, 840);
  const unmounted = fixture();
  unmounted.queue(240); unmounted.unmount();
  const renders = unmounted.renders;
  unmounted.flushFrames();
  assert.equal(unmounted.renders, renders);
  assert.equal(unmounted.scroller.scrollTop, 600);
});

test('upward input in a conversation that fits does not unpin it', () => {
  const f = fixture();
  Object.assign(f.scroller, { scrollTop: 0, scrollHeight: 500 });
  f.wheel(-60); f.key('PageUp');
  assert.equal(f.showsLatest, false);
});

test('an inner scroller consumes wheel input until its upward boundary', () => {
  const f = fixture();
  const inner = new ElementFixture({ parentElement: f.scroller, scrollTop: 80 });
  f.wheel(-60, inner);
  assert.equal(f.showsLatest, false);
  inner.scrollTop = 0;
  f.wheel(-60, inner);
  assert.equal(f.showsLatest, true, 'scroll chaining now reaches the outer conversation');
});

test('overscroll containment and editable keyboard targets retain bottom following', () => {
  const f = fixture();
  const inner = new ElementFixture({ parentElement: f.scroller,
    style: { overflowY: 'auto', overscrollBehaviorY: 'contain' } });
  f.wheel(-60, inner);
  assert.equal(f.showsLatest, false);
  f.key('ArrowUp', new ElementFixture({ parentElement: f.scroller, editable: true }));
  assert.equal(f.showsLatest, false);
  f.key('PageUp');
  assert.equal(f.showsLatest, true);
});

test('a contained inner scroller still blocks chaining when its content fits', () => {
  const f = fixture();
  const inner = new ElementFixture({ parentElement: f.scroller, scrollHeight: 100, clientHeight: 100,
    style: { overflowY: 'auto', overscrollBehaviorY: 'contain' } });
  f.wheel(-60, inner);
  assert.equal(f.showsLatest, false);
  inner.style.overscrollBehaviorY = 'auto';
  f.wheel(-60, inner);
  assert.equal(f.showsLatest, true);
});

test('per-item gaps are included in size estimates but excluded from prompt visibility', () => {
  const f = fixture();
  const items = [
    { key: 'u', type: 'message', message: { key: 'u', kind: 'user', text: '问题' } },
    { key: 'tools', type: 'operations' },
  ];
  f.virtualizer.getVirtualItems = () => [
    { key: 'u', index: 0, start: 0, end: 84 },
    { key: 'tools', index: 1, start: 84, end: 104 },
  ];
  Object.assign(f.scroller, { scrollTop: 80, clientHeight: 1 });
  f.render({ items, historyEntries: historyModule.buildChatHistoryEntries(items),
    estimateSize: () => 80, getItemGap: (_item, next) => next ? 4 : 0 });
  f.render(); // Commit the visible-id state scheduled by the layout effect.
  assert.equal(f.options.gap, 0);
  assert.equal(f.options.estimateSize(0), 84);
  assert.deepEqual([...f.visibleHistoryIds], [], 'the trailing gap is not visible prompt content');
  f.scroller.scrollTop = 79;
  f.render();
  f.render();
  assert.deepEqual([...f.visibleHistoryIds], ['u']);
});

test('mounted rows use flow layout between the virtual start and end spacers', () => {
  const f = fixture();
  const items = ['earlier', 'reply', 'image', 'later'].map((key) => ({ key }));
  f.virtualizer.getVirtualItems = () => [
    { key: 'reply', index: 1, start: 120.25, end: 450.75 },
    { key: 'image', index: 2, start: 466.75, end: 750.5 },
  ];
  f.render({ items });

  const range = f.renderedRange.props;
  assert.equal(range.style.flexDirection, 'column');
  assert.equal(range.style.boxSizing, 'border-box', 'spacers are included in the committed total');
  assert.equal(range.style.minHeight, 1200, 'hold the scroll extent while a mounted row shrinks');
  assert.equal(range.style.paddingTop, 120.25);
  assert.equal(range.style.paddingBottom, 449.5);
  assert.equal(range.style.rowGap, f.options.gap);
  assert.deepEqual(range.children.map((row) => row.props['data-chat-row-key']), ['reply', 'image']);
  for (const { props } of range.children) {
    assert.notEqual(props.style.position, 'absolute');
    assert.equal(props.style.transform, undefined);
    assert.equal(props.ref, f.virtualizer.measureElement);
  }

  f.render({ getItemGap: () => 4 });
  assert.equal(f.renderedRange.props.style.rowGap, 0);
  assert.equal(f.renderedRange.props.children[0].props.style.paddingBottom, 4);
  assert.equal(f.options.measureElement(
    { getAttribute: () => '1' },
    { borderBoxSize: [{ blockSize: 361.625 }] },
    { itemSizeCache: new Map() },
  ), 361.625);
});


for (const interruption of ['wheel', 'completed']) {
  test(`search navigation is consumed after ${interruption}, so regrouping cannot jump again`, () => {
    const f = fixture();
    f.search({ id: 'one', rowKey: 'one', requestId: 1 });
    if (interruption === 'wheel') f.wheel(50);
    else for (let frame = 0; frame < 8; frame++) f.flushFrames();
    const count = f.jumps.length;
    f.search({ id: 'one', rowKey: 'operations:one', requestId: 1 }, [{ key: 'operations:one' }]);
    assert.equal(f.jumps.length, count, 'parent changes cannot resurrect the consumed request');
    f.search({ id: 'one', rowKey: 'operations:one', requestId: 2 });
    assert.ok(f.jumps.length > count, 'an explicit selection still navigates');
  });
}
