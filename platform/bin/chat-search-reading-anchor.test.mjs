import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function fixture() {
  const slots = [], layouts = [], effects = [];
  let cursor = 0, subscribed = false, active = true, resetKey = 'chat-a', items = [];
  const starts = { first: 1000, next: 1100 };
  const listeners = new Map();
  const element = { scrollTop: 1018, getBoundingClientRect: () => ({ top: 100 }),
    addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener: (type) => listeners.delete(type),
    querySelectorAll: () => Object.entries(starts).map(([key, start]) => ({
      dataset: { chatRowKey: key },
      getBoundingClientRect: () => ({ top: 100 + start - element.scrollTop, bottom: 200 + start - element.scrollTop }),
    })),
  };
  const react = {
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useLayoutEffect(fn) { layouts.push(fn); },
    useEffect(fn) { if (!subscribed) { subscribed = true; effects.push(fn); } },
  };
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL('../app/components/useChatSearchReadingAnchor.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, () => react);
  const ref = { current: element };
  const render = (nextItems = items, nextActive = active, nextKey = resetKey) => {
    items = nextItems; active = nextActive; resetKey = nextKey; cursor = 0;
    exports.useChatSearchReadingAnchor(items, resetKey, ref, () => active);
    while (layouts.length) layouts.shift()();
    while (effects.length) effects.shift()();
  };
  render();
  return { element, starts, render, scroll(top) { element.scrollTop = top; listeners.get('scroll')(); } };
}

test('regrouping above the viewport preserves the same visible message and clipped offset', () => {
  const f = fixture();
  f.starts.first -= 124; f.starts.next -= 124;
  f.render(['regrouped']);
  assert.equal(f.element.scrollTop, 894);
  assert.equal(f.starts.first - f.element.scrollTop, -18);
});

test('intervening manual scrolling updates the anchor before a later SSE update', () => {
  const f = fixture();
  f.scroll(1050);
  f.starts.first -= 80; f.starts.next -= 80;
  f.render(['new operation']);
  assert.equal(f.element.scrollTop, 970);
  assert.equal(f.starts.first - f.element.scrollTop, -50);
});

test('explicit navigation and switching chats cannot be overridden by an old reading anchor', () => {
  const f = fixture();
  f.starts.first -= 124; f.starts.next -= 124;
  f.render(['changed'], false);
  assert.equal(f.element.scrollTop, 1018);
  f.render(['different chat'], true, 'chat-b');
  assert.equal(f.element.scrollTop, 1018);
});
