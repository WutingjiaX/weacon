import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { Virtualizer } from '@tanstack/react-virtual';

const exports = {};
const source = readFileSync(new URL('../app/lib/virtualChatScrollAnchor.ts', import.meta.url), 'utf8');
new Function('exports', ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText)(exports);

// Use the installed virtualizer: in particular, its offset eagerly advances
// before the consumer has rendered the new sizer/row positions.
function fixture(offset = 10030) {
  const anchor = new exports.VirtualChatScrollAnchor();
  const writes = [];
  let scrollTop = offset;
  const instance = new Virtualizer({
    count: 200, getScrollElement: () => null, getItemKey: (index) => `message:${index}`,
    estimateSize: () => 88, initialRect: { width: 900, height: 600 }, initialOffset: offset,
    overscan: 6, gap: 16, paddingStart: 16, paddingEnd: 50,
    observeElementRect: () => () => {}, observeElementOffset: () => () => {},
    scrollToFn: (_offset, options) => anchor.add(options.adjustments ?? 0, scrollTop),
  });
  instance.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, virtualizer) =>
    anchor.shouldAdjust(item, virtualizer.getVirtualItems(), virtualizer.scrollOffset ?? 0);
  instance.scrollDirection = 'backward';
  instance.isScrolling = true;
  const initialRows = instance.getVirtualItems();
  const visibleKey = initialRows.find((row) => row.end > scrollTop).key;
  const position = () => instance.getVirtualItems().find((row) => row.key === visibleKey).start - scrollTop;
  return {
    anchor, instance, writes, position,
    userScroll(delta) {
      scrollTop += delta;
      // The offset observer translates physical user movement while the DOM
      // still has the old layout, so the virtual range retains the anchor.
      instance.scrollOffset = anchor.observeOffset(scrollTop);
    },
    commit() {
      // React has applied the new total height and transforms before this write.
      scrollTop = Math.min(scrollTop, instance.getTotalSize() - 600);
      const target = anchor.take(scrollTop);
      const delta = target - scrollTop;
      if (delta !== 0) { scrollTop = target; writes.push(scrollTop); }
      return delta;
    },
  };
}

test('first measurements above the viewport are batched into one anchor-preserving DOM write', () => {
  const f = fixture();
  const before = f.position();
  f.instance.resizeItem(90, 320);
  f.instance.resizeItem(91, 200);
  assert.deepEqual(f.writes, [], 'measurement must not scroll the old DOM layout');
  assert.equal(f.commit(), 344);
  assert.equal(f.writes.length, 1);
  assert.equal(f.position(), before);
});

test('resizing the partially visible row does not scroll its visible text away', () => {
  const f = fixture();
  const before = f.position();
  f.instance.resizeItem(96, 350);
  assert.equal(f.commit(), 0);
  assert.equal(f.position(), before);
});

test('repeated image/tool resizes above the viewport retain the anchor while scrolling backward', () => {
  const f = fixture();
  const before = f.position();
  f.instance.resizeItem(90, 320);
  f.commit();
  f.instance.resizeItem(90, 360);
  assert.equal(f.commit(), 40);
  assert.equal(f.position(), before);
  f.instance.resizeItem(90, 120);
  assert.equal(f.commit(), -240);
  assert.equal(f.position(), before);
});

test('user movement between measurement and commit is preserved', () => {
  const f = fixture();
  const before = f.position();
  f.instance.resizeItem(90, 320);
  f.userScroll(-20);
  f.commit();
  assert.equal(f.position(), before + 20);
});

test('below-viewport changes do not shift reading position', () => {
  const f = fixture();
  f.instance.resizeItem(105, 350);
  assert.equal(f.commit(), 0);
  assert.deepEqual(f.writes, []);
});

test('explicit navigation or chat reset discards pending compensation', () => {
  const f = fixture();
  f.instance.resizeItem(90, 320);
  f.anchor.reset();
  assert.equal(f.commit(), 0);
  assert.deepEqual(f.writes, []);
});

test('a shrinking sizer at the bottom does not compensate browser clamping twice', () => {
  const f = fixture(20250);
  const before = f.position();
  f.instance.resizeItem(190, 38);
  f.commit();
  assert.equal(f.position(), before);
});
