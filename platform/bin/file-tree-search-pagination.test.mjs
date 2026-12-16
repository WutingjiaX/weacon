import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Execute the real hook with a small deterministic hook scheduler and file API.
// Effects clean up on dependency changes; render-phase state updates re-render
// before effects, as React does. No server, timers, or production data involved.
function createHarness(config = {}) {
  const slots = [];
  let index = 0, dirty = false, effects = [], output;
  const timers = new Map();
  const requests = [];
  const actions = new Map();
  const cancelled = [];
  let query = 'Task', revision = 'v1';
  const options = { fuzzy: true, matchPath: false, scope: '', exclude: '' };
  const hooks = {
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial;
      return [slots[slot], (value) => {
        const next = typeof value === 'function' ? value(slots[slot]) : value;
        if (!Object.is(next, slots[slot])) { slots[slot] = next; dirty = true; }
      }];
    },
    useRef(value) { const slot = index++; return slots[slot] ??= { current: value }; },
    useEffect(effect, deps) {
      const slot = index++;
      if (slots[slot]?.deps.every((value, i) => Object.is(value, deps[i]))) return;
      effects.push(() => { slots[slot]?.cleanup?.(); slots[slot] = { deps, cleanup: effect() }; });
    },
  };
  const load = (file, dependencies) => {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const module = { exports: {} };
    new Function('require', 'module', 'exports', 'window', 'fetch', js)(
      (id) => dependencies[id], module, module.exports,
      { setTimeout(fn, delay) { const id = Symbol(); timers.set(id, { fn, delay }); return id; }, clearTimeout(id) { timers.delete(id); } },
      async (rawUrl, init) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(init.body);
          if (body.cancelActionId) { cancelled.push(body.cancelActionId); return { ok: true, json: async () => ({ ok: true }) }; }
          requests.push(body);
          actions.set(String(requests.length), body);
          return { ok: true, json: async () => ({ ok: true, actionId: String(requests.length) }) };
        }
        const request = actions.get(new URL(rawUrl, 'http://test').searchParams.get('actionId'));
        if (request.query === 'slow') return { ok: true, json: async () => ({ ok: true, status: 'running' }) };
        const page = Number(request.cursor || 0);
        if (config.slowPage === page) return { ok: true, json: async () => ({ ok: true, status: 'running' }) };
        if (config.failPage === page) return { ok: true, json: async () => ({ ok: true, status: 'failed', error: 'page failed' }) };
        const size = config.pageSize ?? 1;
        const count = config.pageCount ?? 2;
        const entries = Array.from({ length: size }, (_, index) => {
          const name = `Task-${page * size + index}.ts`;
          return { path: name, relativePath: name, name, type: 'file', match: true };
        });
        return { ok: true, json: async () => ({ ok: true, status: 'done', result: {
          entries, total: count * size, truncated: page < count - 1,
          nextCursor: page < count - 1 ? (config.repeatCursor ? '1' : String(page + 1)) : undefined,
          ...(config.omitScanStatus ? {} : { scanTruncated: config.scanTruncated === true }), searchVersion: 2,
        } }) };
      },
    );
    return module.exports;
  };
  const model = load('../app/components/fileTreeSearchModel.ts', {});
  const { useFileTreeSearch } = load('../app/components/useFileTreeSearch.ts', {
    react: hooks, '../lib/basePath': { withBase: (path) => path }, './fileTreeSearchModel': model,
  });
  function render() {
    for (let attempt = 0; attempt < 30; attempt++) {
      index = 0; dirty = false; effects = [];
      output = useFileTreeSearch('task', query, options, revision);
      if (dirty) continue;
      effects.forEach((effect) => effect());
      if (!dirty) return;
    }
    throw new Error('Render did not settle');
  }
  async function tick() {
    render();
    for (const [id, timer] of timers) if (timer.delay < 1000) { timers.delete(id); timer.fn(); }
    for (let i = 0; i < 8; i++) await Promise.resolve();
    render();
  }
  async function settle() {
    for (let attempt = 0; attempt < 30; attempt++) {
      await tick();
      if (!output.loading) return output;
    }
    throw new Error('Search did not settle');
  }
  return { settle, tick, requests, cancelled, get output() { return output; }, setQuery(value) { query = value; }, refresh() { revision = 'v2'; } };
}

test('search automatically drains every page and caches only the complete result', async () => {
  const h = createHarness();
  assert.equal((await h.settle()).result.entries.length, 2);
  assert.deepEqual(h.requests.map((request) => request.cursor), ['', '1']);
  assert.ok(h.requests.every((request) => request.path === ''));
  h.setQuery(''); await h.settle();
  h.setQuery('Task');
  const restarted = await h.settle();
  assert.deepEqual(restarted.result.entries.map((entry) => entry.name), ['Task-0.ts', 'Task-1.ts']);
  assert.equal(restarted.result.nextCursor, undefined);
  assert.equal(h.requests.length, 2);
});

test('query switches and refresh cannot reuse an earlier page cursor', async () => {
  const h = createHarness();
  await h.settle();
  h.setQuery('other'); await h.settle();
  assert.deepEqual(h.requests.slice(-2).map((request) => request.cursor), ['', '1']);
  h.setQuery('Task');
  assert.equal((await h.settle()).result.entries[0].name, 'Task-0.ts');
  h.refresh(); await h.settle();
  assert.deepEqual(h.requests.slice(-2).map((request) => request.cursor), ['', '1']);
});

test('all 800 results render without the previous 200 or 500 item display limits', async () => {
  const h = createHarness({ pageCount: 4, pageSize: 200 });
  const result = (await h.settle()).result;
  assert.equal(result.entries.length, 800);
  assert.equal(result.matched, 800);
  assert.equal(result.truncated, false);
  assert.equal(result.entries.at(-1).name, 'Task-799.ts');
  assert.deepEqual(h.requests.map((request) => request.cursor), ['', '1', '2', '3']);
});

test('later-page failures never publish or cache a partial search and retry starts at page one', async () => {
  const config = { failPage: 1 };
  const h = createHarness(config);
  assert.equal((await h.settle()).error, 'page failed');
  assert.equal(h.output.result, undefined);
  delete config.failPage;
  h.output.retry();
  assert.equal((await h.settle()).result.entries.length, 2);
  assert.deepEqual(h.requests.map((request) => request.cursor), ['', '1', '', '1']);
});

test('clearing an active search cancels its action and prevents later pages', async () => {
  const h = createHarness();
  h.setQuery('slow');
  await h.tick();
  await h.tick();
  h.setQuery('');
  await h.settle();
  assert.equal(h.output.result, undefined);
  assert.deepEqual(h.cancelled, ['1']);
  assert.equal(h.requests.length, 1);
});

test('clearing while a later page is pending discards the earlier pages and cancels that action', async () => {
  const h = createHarness({ slowPage: 1, pageCount: 3 });
  for (let i = 0; i < 10 && h.requests.length < 2; i++) await h.tick();
  assert.equal(h.requests.length, 2);
  assert.equal(h.output.result, undefined);
  h.setQuery('');
  await h.settle();
  assert.equal(h.output.result, undefined);
  assert.deepEqual(h.cancelled, ['2']);
  assert.equal(h.requests.length, 2);
});

test('truncated scans and repeated cursors fail explicitly instead of claiming all results', async () => {
  const truncated = createHarness({ scanTruncated: true });
  assert.match((await truncated.settle()).error, /未完整搜索/);
  assert.equal(truncated.output.result, undefined);
  const unknown = createHarness({ omitScanStatus: true });
  assert.match((await unknown.settle()).error, /更新开发机/);
  assert.equal(unknown.output.result, undefined);
  const repeated = createHarness({ pageCount: 4, repeatCursor: true });
  assert.match((await repeated.settle()).error, /分页/);
  assert.equal(repeated.requests.length, 2);
});
