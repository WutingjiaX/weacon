import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Exercise the real components' hooks and handlers. Geometry is verified in
// the browser separately; the virtualizer here records navigation requests.
function fixture(component) {
  const slots = [], effects = [], jumps = [], selected = [];
  const frames = new Map(), listeners = new Map(), captures = new Set();
  let now = 0, frameId = 0;
  const rail = {
    scrollTop: 0, clientHeight: 32, scrollHeight: 32,
    getBoundingClientRect: () => ({ left: 4, right: 32, top: 100, bottom: 100 + rail.clientHeight, height: rail.clientHeight }),
    setPointerCapture: (id) => captures.add(id),
    hasPointerCapture: (id) => captures.has(id),
    releasePointerCapture: (id) => captures.delete(id),
    contains: () => false,
    querySelector: () => null,
  };
  const events = {
    addEventListener: (name, listener) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
    },
    removeEventListener: (name, listener) => listeners.get(name)?.delete(listener),
  };
  const browserWindow = { ...events,
    requestAnimationFrame: (fn) => { frames.set(++frameId, fn); return frameId; },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  const browserDocument = { ...events, hidden: false };
  let cursor = 0, tree, rangeStart = 0, rangeEnd = Infinity;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const memo = (fn, deps) => {
    const index = cursor++;
    if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, value: fn() };
    return slots[index].value;
  };
  const effect = (fn, deps) => {
    const index = cursor++;
    if (slots[index] && same(slots[index].deps, deps)) return;
    const previous = slots[index];
    slots[index] = { deps };
    effects.push(() => { previous?.cleanup?.(); slots[index].cleanup = fn(); });
  };
  const react = {
    useRef: (initial) => memo(() => ({ current: initial }), []),
    useEffect: effect,
    useLayoutEffect: effect,
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: initial };
      return [slots[index].value, (next) => { slots[index].value = typeof next === 'function' ? next(slots[index].value) : next; }];
    },
  };
  let options;
  const virtualizer = {
    scrollToIndex: (index) => jumps.push(index),
    getTotalSize: () => options.count * options.estimateSize(),
    getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, key: options.getItemKey(index), start: index * options.estimateSize() }))
      .filter((row) => row.index >= rangeStart && row.index < rangeEnd),
    measureElement() {},
  };
  const jsx = (type, props) => ({ type, props });
  const source = readFileSync(new URL('../app/components/ChatHistoryNavigator.tsx', import.meta.url), 'utf8')
    + '\nexport { HistoryRail };';
  const exports = {};
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const modules = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx },
    '@tanstack/react-virtual': { useVirtualizer: (next) => { options = next; return virtualizer; } },
    antd: { Typography: { Text: 'text' } },
    '@/theme/tokens': { space: { 4: 16 }, radius: {}, typography: { fontSize: {} } },
    './ChatHistoryNavigator.module.css': new Proxy({}, { get: (_, key) => key === '__esModule' ? false : key }),
  };
  const touchExports = {};
  const touchSource = readFileSync(new URL('../app/components/useHistoryRailTouch.ts', import.meta.url), 'utf8');
  const touchCode = ts.transpileModule(touchSource, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  new Function('exports', 'require', 'window', 'document', 'performance', touchCode)(touchExports,
    (name) => modules[name] ?? {}, browserWindow, browserDocument, { now: () => now });
  modules['./useHistoryRailTouch'] = touchExports;
  new Function('exports', 'require', 'window', code)(exports, (name) => modules[name] ?? {},
    { requestAnimationFrame: (fn) => fn() });
  const entries = [1, 2].map((index) => ({ id: `u${index}`, targetKey: `u${index}`, index: index - 1,
    endIndex: index - 1, promptIndexes: [index - 1], title: `提问${index}`, preview: `回复${index}` }));
  let props = { entries, scrollAnchorId: 'u1', visibleIds: new Set(['u1']), onNavigate: (entry) => selected.push(entry.id) };
  return {
    jumps, selected, entries, rail, frames, captures, browserDocument,
    setVirtualRange(start, end) { rangeStart = start; rangeEnd = end; },
    advance(milliseconds) {
      for (let elapsed = 0; elapsed < milliseconds; elapsed += 16) {
        now += 16;
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach((fn) => fn(now));
      }
    },
    dispatch(name, event = {}) { listeners.get(name)?.forEach((listener) => listener(event)); },
    unmount() { slots.forEach((slot) => slot?.cleanup?.()); },
    pointer(name, x, y, extra = {}) {
      const event = { pointerId: 1, pointerType: 'touch', isPrimary: true,
        clientX: x, clientY: y, currentTarget: rail, preventDefault() {}, ...extra };
      tree.props[name](event);
      return event;
    },
    click(index, detail = 1) {
      let stopped = false;
      tree.props.onClickCapture({ detail, preventDefault() {}, stopPropagation() { stopped = true; } });
      if (!stopped) find(tree, (node) => node.props?.['data-history-index'] === index).props.onClick();
    },
    render(next = {}) {
      props = { ...props, ...next };
      cursor = 0;
      tree = exports[component](props);
      tree.props.ref.current = rail;
      while (effects.length) effects.shift()();
      return tree;
    },
  };
}

function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node || typeof node !== 'object') return null;
  return predicate(node) ? node : find(node.props?.children, predicate) ?? find(node.props?.content, predicate);
}

for (const surface of ['tick', 'titleButton', 'previewText']) {
  test(`${surface} selection releases the focus lock so reading-position changes follow again`, () => {
    const f = fixture('HistoryRail');
    const tree = f.render();
    find(tree, (node) => node.props?.['data-history-index'] === 0).props.onFocus();
    const target = surface === 'tick'
      ? find(tree, (node) => node.props?.['data-history-index'] === 0)
      : find(tree, (node) => node.props?.className === surface);
    target.props.onClick();
    assert.deepEqual(f.selected, ['u1']);
    f.render({ scrollAnchorId: 'u2', visibleIds: new Set(['u2']) });
    assert.deepEqual(f.jumps, [0, 1]);
  });
}

test('keyboard browsing retains focus until the user selects a destination', () => {
  const f = fixture('HistoryRail');
  const tree = f.render();
  const tick = find(tree, (node) => node.props?.['data-history-index'] === 0);
  tick.props.onFocus();
  tick.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} });
  const browsed = f.render({ scrollAnchorId: 'u2', visibleIds: new Set(['u2']) });
  assert.deepEqual(f.jumps, [0, 1]);
  find(browsed, (node) => node.props?.['data-history-index'] === 1).props.onClick();
  f.render({ scrollAnchorId: 'u1', visibleIds: new Set(['u1']) });
  assert.deepEqual(f.jumps, [0, 1, 0]);
});

test('every visible prompt is dark, independent of the rail scroll anchor', () => {
  const f = fixture('HistoryRail');
  const tree = f.render({ visibleIds: new Set(['u1', 'u2']) });
  for (const index of [0, 1]) {
    const tick = find(tree, (node) => node.props?.['data-history-index'] === index);
    assert.equal(tick.props['data-in-viewport'], true);
    assert.ok(!('aria-current' in tick.props));
    assert.ok(!('aria-selected' in tick.props));
  }
});

test('hovering and clicking an offscreen prompt do not create a selected or dark state', () => {
  const f = fixture('HistoryRail');
  const tree = f.render({ visibleIds: new Set() });
  find(tree, (node) => typeof node.props?.onOpenChange === 'function').props.onOpenChange(true);
  const hovered = f.render();
  const tick = find(hovered, (node) => node.props?.['data-history-index'] === 0);
  assert.equal(tick.props['data-in-viewport'], false);
  tick.props.onClick();
  const clicked = f.render();
  assert.equal(find(clicked, (node) => node.props?.['data-history-index'] === 0).props['data-in-viewport'], false);
  assert.deepEqual(f.selected, ['u1']);
  const onscreen = f.render({ visibleIds: new Set(['u1']) });
  assert.equal(find(onscreen, (node) => node.props?.['data-history-index'] === 0).props['data-in-viewport'], true);
});

const preview = (tree) => find(tree, (node) => node.props?.open === true);

test('touch immediately previews, slides without navigation, and commits the release position once', () => {
  const f = fixture('HistoryRail');
  f.render();
  f.pointer('onPointerDownCapture', 12, 105);
  assert.equal(preview(f.render()).props.content.props.children[0].props.children, '提问1');
  f.pointer('onPointerMove', 12, 124);
  assert.equal(preview(f.render()).props.content.props.children[0].props.children, '提问2');
  assert.deepEqual(f.selected, []);
  // The release can differ from the last move; it is always hit-tested again.
  f.pointer('onPointerUp', 12, 105);
  assert.deepEqual(f.selected, ['u1']);
  assert.equal(preview(f.render()), null);
  f.click(0);
  assert.deepEqual(f.selected, ['u1']);
  assert.equal(f.captures.size, 0);
});

test('touch keeps the same popup open while switching ticks and replacing virtual rows', () => {
  const f = fixture('HistoryRail');
  const entries = Array.from({ length: 40 }, (_, index) => ({
    id: `u${index}`, title: `提问${index}`, preview: '', targetKey: `u${index}`,
  }));
  f.setVirtualRange(0, 2);
  f.rail.scrollHeight = 640;
  f.render({ entries });
  f.pointer('onPointerDownCapture', 12, 105);
  const initial = preview(f.render());
  assert.ok(initial.props.ref);
  assert.equal(initial.props.motion.motionName, '');
  const popupRef = initial.props.ref;
  let alignments = 0;
  popupRef.current = { forceAlign: () => { alignments += 1; } };
  for (const index of [1, 10, 11, 25, 30, 2, 0]) {
    // Simulate the browser virtualizer unmounting the previous trigger row.
    f.rail.scrollTop = index * 16;
    f.setVirtualRange(index, index + 2);
    f.pointer('onPointerMove', 12, 105);
    const tree = f.render();
    const current = preview(tree);
    assert.equal(current.props.ref, popupRef);
    assert.equal(current.props.open, true);
    assert.equal(current.props.content.props.children[0].props.children, `提问${index}`);
    assert.equal(current.props.children.props.style.transform, `translateY(${index * 16}px)`);
    assert.equal(find(tree, (node) => typeof node.props?.onOpenChange === 'function').props.open, false);
  }
  assert.equal(alignments, 7);
  assert.deepEqual(f.selected, []);
  f.pointer('onPointerUp', 100, 105);
  assert.equal(preview(f.render()), null);
});

for (const [x, y] of [[3, 105], [32, 105], [12, 99], [12, 132], [200, 120]]) {
  test(`release outside the rail (${x}, ${y}) cancels even without a preceding move`, () => {
    const f = fixture('HistoryRail');
    f.render();
    f.pointer('onPointerDownCapture', 12, 105);
    f.pointer('onPointerUp', x, y);
    assert.equal(preview(f.render()), null);
    f.click(0);
    assert.deepEqual(f.selected, []);
  });
}

test('leaving closes the preview; returning restores it and allows a release to commit', () => {
  const f = fixture('HistoryRail');
  f.render();
  f.pointer('onPointerDownCapture', 12, 105);
  f.pointer('onPointerMove', 100, 124);
  assert.equal(preview(f.render()), null);
  f.pointer('onPointerMove', 12, 124);
  assert.ok(preview(f.render()));
  f.pointer('onPointerUp', 12, 124);
  assert.deepEqual(f.selected, ['u2']);
});

test('touch blocks delayed hover/focus popovers and reading-position recentering', () => {
  const f = fixture('HistoryRail');
  const initial = f.render();
  const delayed = find(initial, (node) => typeof node.props?.onOpenChange === 'function');
  f.pointer('onPointerDownCapture', 12, 124);
  delayed.props.onOpenChange(true);
  let tree = f.render({ scrollAnchorId: 'u2', visibleIds: new Set(['u2']) });
  assert.equal(preview(tree).props.content.props.children[0].props.children, '提问2');
  assert.deepEqual(f.jumps, [0]);
  assert.deepEqual(preview(tree).props.trigger, []);
  f.pointer('onPointerUp', 12, 124);
  delayed.props.onOpenChange(true);
  assert.equal(preview(f.render()), null);
  f.pointer('onPointerMove', 12, 105, { pointerType: 'mouse' });
  tree = f.render();
  assert.equal(preview(tree).props.content.props.children[0].props.children, '提问1');
  find(tree, (node) => typeof node.props?.onOpenChange === 'function').props.onOpenChange(true);
  assert.ok(preview(f.render()));
  f.pointer('onPointerDownCapture', 12, 105, { pointerType: 'mouse' });
  f.click(0);
  assert.deepEqual(f.selected, ['u2', 'u1']);
});

for (const interruption of ['onPointerCancel', 'onLostPointerCapture', 'blur', 'visibilitychange', 'second-finger']) {
  test(`${interruption} cancels preview and prevents a subsequent release from navigating`, () => {
    const f = fixture('HistoryRail');
    f.render();
    f.pointer('onPointerDownCapture', 12, 105);
    if (interruption.startsWith('on')) f.pointer(interruption, 12, 105);
    else if (interruption === 'second-finger') f.dispatch('pointerdown', { pointerId: 2 });
    else {
      f.browserDocument.hidden = true;
      f.dispatch(interruption);
    }
    assert.equal(preview(f.render()), null);
    f.pointer('onPointerUp', 12, 105);
    assert.deepEqual(f.selected, []);
    assert.equal(f.frames.size, 0);
  });
}

test('a non-primary finger cannot start browsing, and unrelated pointer releases cannot commit', () => {
  const f = fixture('HistoryRail');
  f.render();
  f.pointer('onPointerDownCapture', 12, 105, { isPrimary: false });
  assert.equal(preview(f.render()), null);
  f.pointer('onPointerDownCapture', 12, 105);
  f.pointer('onPointerUp', 12, 124, { pointerId: 2 });
  assert.deepEqual(f.selected, []);
  assert.ok(preview(f.render()));
  f.pointer('onPointerUp', 12, 105);
  assert.deepEqual(f.selected, ['u1']);
});

function longRail() {
  const f = fixture('HistoryRail');
  const entries = Array.from({ length: 100 }, (_, index) => ({
    id: `u${index + 1}`, title: `提问${index + 1}`, preview: '', targetKey: `u${index + 1}`,
  }));
  f.rail.clientHeight = 160;
  f.rail.scrollHeight = 1600;
  f.render({ entries });
  return f;
}

test('edge dwell scrolls only the rail after a delay and commits the newly revealed prompt', () => {
  const f = longRail();
  f.pointer('onPointerDownCapture', 12, 255);
  f.advance(240);
  assert.equal(f.rail.scrollTop, 0);
  f.advance(800);
  assert.ok(f.rail.scrollTop > 60);
  assert.deepEqual(f.selected, []);
  const index = Math.floor((155 + f.rail.scrollTop) / 16);
  assert.equal(preview(f.render()).props.content.props.children[0].props.children, `提问${index + 1}`);
  f.pointer('onPointerUp', 12, 255);
  assert.deepEqual(f.selected, [`u${index + 1}`]);
  assert.equal(f.frames.size, 0);
});

test('edge scrolling stops outside and restarts its delay on reentry', () => {
  const f = longRail();
  f.pointer('onPointerDownCapture', 12, 255);
  f.advance(800);
  f.pointer('onPointerMove', 100, 255);
  const scrollTop = f.rail.scrollTop;
  f.advance(800);
  assert.equal(f.rail.scrollTop, scrollTop);
  assert.equal(preview(f.render()), null);
  f.pointer('onPointerMove', 12, 255);
  f.advance(240);
  assert.equal(f.rail.scrollTop, scrollTop);
  f.advance(400);
  assert.ok(f.rail.scrollTop > scrollTop);
  f.unmount();
  assert.equal(f.frames.size, 0);
  f.dispatch('blur');
});

test('top dwell scrolls toward earlier prompts and respects the start boundary', () => {
  const f = longRail();
  f.rail.scrollTop = 100;
  f.pointer('onPointerDownCapture', 12, 105);
  f.advance(3000);
  assert.equal(f.rail.scrollTop, 0);
  assert.equal(f.frames.size, 0);
  f.pointer('onPointerUp', 12, 105);
  assert.deepEqual(f.selected, ['u1']);
});

test('keyboard-generated clicks remain usable after touch cancellation', () => {
  const f = fixture('HistoryRail');
  f.render();
  f.pointer('onPointerDownCapture', 12, 105);
  f.pointer('onPointerUp', 100, 105);
  find(f.render(), (node) => node.props?.['data-history-index'] === 1).props.onFocus();
  assert.ok(preview(f.render()));
  f.click(1, 0);
  assert.deepEqual(f.selected, ['u2']);
});
