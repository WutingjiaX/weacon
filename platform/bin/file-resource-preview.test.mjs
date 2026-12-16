import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function compile(file, modules, globals = {}) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', ...Object.keys(globals), code)(exports,
    key => { assert.ok(Object.hasOwn(modules, key), key); return modules[key]; }, ...Object.values(globals));
  return exports;
}
const fileUrls = compile('../app/lib/globalFileSearch.ts', {});
const fileTypes = compile('../app/lib/filePreview.ts', {});
function fixture() {
  let cursor = 0, dirty = false, fetchCount = 0;
  const slots = [], effects = [], listeners = new Map();
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useRef(value) { const i = cursor++; slots[i] ??= { current: value }; return slots[i]; },
    useState(initial) {
      const i = cursor++; slots[i] ??= { value: initial };
      return [slots[i].value, next => { const value = typeof next === 'function' ? next(slots[i].value) : next;
        if (!Object.is(value, slots[i].value)) { slots[i].value = value; dirty = true; } }];
    },
    useEffect(fn, deps) { const i = cursor++, old = slots[i]; if (same(old?.deps, deps)) return;
      slots[i] = { deps }; effects.push(() => { old?.cleanup?.(); slots[i].cleanup = fn(); }); },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const document = { activeElement: null };
  const control = () => ({ getClientRects: () => [1], focus() { document.activeElement = this; } });
  const controls = [control(), control()];
  const panel = { querySelectorAll: () => controls, contains: element => controls.includes(element) };
  const { FileResourcePreview } = compile('../app/components/FileResourcePreview.tsx', {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx },
    antd: { Button: 'Button', Flex: 'Flex', Tooltip: 'Tooltip', Typography: { Text: 'Text' } },
    '@ant-design/icons': { DownloadOutlined: 'Download', FullscreenOutlined: 'Fullscreen', FullscreenExitOutlined: 'ExitFullscreen' },
    '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
    '@/theme/tokens': { getSemantic: () => ({}), space: {}, radius: {}, typography: { fontSize: {} } },
    '../lib/basePath': { withBase: value => value }, '../lib/globalFileSearch': fileUrls,
    '../lib/codeMirrorLanguage': { languageExtensionForPath: async () => [] }, '../lib/filePreview': fileTypes,
    './FileResourceContent': { FileResourceContent: 'FileResourceContent' },
    './TaskFileCodeEditor': { TaskFileCodeEditor: 'TaskFileCodeEditor' },
    './GlobalSearch.module.css': { default: { filePreview: 'preview', fullscreenPreview: 'fullscreen' } },
  }, { document, window: {
    addEventListener: (key, fn) => { if (!listeners.has(key)) listeners.set(key, new Set()); listeners.get(key).add(fn); },
    removeEventListener: (key, fn) => listeners.get(key)?.delete(fn),
  }, fetch: async () => { fetchCount++; return { ok: true, json: async () => ({ ok: true, content: 'file contents' }) }; } });
  return {
    controls, document,
    render() { let tree, count = 0; do { dirty = false; cursor = 0;
      tree = FileResourcePreview({ file: { agentId: 'mine', path: '/tmp/file.txt', size: 13 } });
      tree.props.ref.current = panel;
      while (effects.length) effects.shift()(); assert.ok(++count < 25);
    } while (dirty); return tree; },
    key(key, extra = {}) { let prevented = false, stopped = false;
      for (const fn of listeners.get('keydown') ?? []) fn({ key, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; }, ...extra });
      return { prevented, stopped }; },
    get fetchCount() { return fetchCount; },
    unmount() { slots.forEach(slot => slot.cleanup?.()); },
  };
}
function find(node, predicate, path = []) {
  if (Array.isArray(node)) return node.map((item, i) => find(item, predicate, [...path, i])).find(Boolean);
  if (!node || typeof node !== 'object') return;
  const next = [...path, [node.type, node.key]];
  return predicate(node) ? { node, path: next } : find(node.props?.children, predicate, next);
}
const toggle = tree => find(tree, n => n.type === 'Button' && /全屏/.test(n.props['aria-label'])).node.props.onClick();

test('fullscreen retains the editor reconciliation path and fetched content through enter and exit', async () => {
  const f = fixture(); f.render(); await new Promise(resolve => setImmediate(resolve));
  let tree = f.render();
  const before = find(tree, n => n.type === 'TaskFileCodeEditor');
  assert.equal(before.node.props.value, 'file contents');
  toggle(tree); tree = f.render();
  assert.equal(tree.type, 'section'); assert.equal(tree.props['aria-modal'], true);
  assert.deepEqual(find(tree, n => n.type === 'TaskFileCodeEditor').path, before.path);
  toggle(tree); tree = f.render();
  assert.deepEqual(find(tree, n => n.type === 'TaskFileCodeEditor').path, before.path);
  assert.equal(find(tree, n => n.type === 'TaskFileCodeEditor').node.props.value, 'file contents');
  assert.equal(f.fetchCount, 1); f.unmount();
});

test('fullscreen traps keyboard focus and Escape exits fullscreen without closing the outer search', () => {
  const f = fixture(); let tree = f.render(); toggle(tree); tree = f.render();
  const [first, last] = f.controls;
  f.document.activeElement = last;
  assert.equal(f.key('Tab').prevented, true); assert.equal(f.document.activeElement, first);
  assert.equal(f.key('Tab', { shiftKey: true }).prevented, true); assert.equal(f.document.activeElement, last);
  assert.deepEqual(f.key('Escape'), { prevented: true, stopped: true });
  tree = f.render(); assert.equal(tree.props['aria-modal'], undefined);
  toggle(tree); f.render(); f.key('k', { ctrlKey: true });
  assert.equal(f.render().props['aria-modal'], undefined); f.unmount();
});
