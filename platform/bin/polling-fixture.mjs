import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

export function compile(source, modules = {}, globals = {}) {
  const exports = {};
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  new Function('exports', 'require', ...Object.keys(globals), compiled)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected dependency ${name}`);
    return modules[name];
  }, ...Object.values(globals));
  return exports;
}

export const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
export const load = (file, modules, globals) => compile(read(file), modules, globals);
export const flush = async () => { await new Promise((resolve) => setImmediate(resolve)); };
export function gate() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function hookFixture(globals = {}) {
  const slots = [], effects = [], timers = new Map();
  let cursor = 0, nextTimer = 0;
  const same = (a, b) => a?.length === b?.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value) => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useCallback(value, deps) {
      const index = cursor++;
      if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { value, deps };
      return slots[index].value;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (slots[index] && same(slots[index].deps, deps)) return;
      effects.push(() => {
        slots[index]?.cleanup?.();
        slots[index] = { deps, cleanup: effect() };
      });
    },
  };
  const window = {
    setInterval(fn, interval) { const id = ++nextTimer; timers.set(id, { fn, interval }); return id; },
    clearInterval(id) { timers.delete(id); },
  };
  const refresh = load('app/lib/serializedRefresh.ts');
  const polling = load('app/lib/useKeyedPollingRefresh.ts', { react, './serializedRefresh': refresh }, { window });
  return {
    react, window, polling, timers,
    load: (file, modules = {}) => load(file, {
      react, '../lib/useKeyedPollingRefresh': polling, '../lib/basePath': { withBase: (path) => path }, ...modules,
    }, { window, ...globals }),
    render(fn) { cursor = 0; const result = fn(); effects.splice(0).forEach((effect) => effect()); return result; },
    async tick() { for (const { fn } of [...timers.values()]) fn(); await flush(); },
    unmount() { slots.forEach((slot) => slot?.cleanup?.()); },
  };
}
