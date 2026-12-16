import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (key) => {
    assert.ok(Object.hasOwn(modules, key), `unexpected import ${key}`);
    return modules[key];
  });
  return exports;
}
const helpers = load('../app/lib/globalFileSearch.ts');
const previews = load('../app/lib/filePreview.ts');
const identity = { ssoId: 'alice', email: 'alice@example.com', username: 'Alice' };
const machine = (id, extra = {}) => ({ agent_id: id, owner_sso_id: 'alice', name: id, status: 'online', ...extra });
const data = Buffer.from('hello world');
function chunk(bytes = data, offset = 0, length = 1024 * 1024) {
  const part = bytes.subarray(offset, offset + length);
  return { exists: true, kind: 'file', size: bytes.length, offset, contentLength: part.length,
    dataBase64: part.toString('base64'), eof: offset + part.length >= bytes.length };
}
function fixture(machines = [machine('a')], handler, getAgent) {
  const dispatches = [], lists = [];
  const service = load('../module/search/files.ts', {
    'server-only': {}, '../teams/http': { teamActorIds: () => ['alice', identity.email] },
    '../../app/lib/globalFileSearch': helpers,
    '../agents/registry': {
      listAgentsByOwner: async (owner) => { lists.push(owner); return machines.filter((m) => m.owner_sso_id === owner); },
      getAgent: getAgent ?? (async (id) => machines.find((m) => m.agent_id === id)),
      dispatchAction: async (agentId, action, options) => {
        dispatches.push({ agentId, action, options });
        return { ok: true, body: { ok: true, result: await (handler?.(agentId, action.payload) ?? chunk(data, action.payload.offset, action.payload.length)) } };
      },
    },
  });
  return { ...service, dispatches, lists };
}

test('paths support home, spaces, Unicode and over 200 characters; relative paths and controls are rejected', () => {
  for (const value of ['/tmp/a.png', '~/a b/你好.png', '/long/' + 'x'.repeat(300)]) assert.equal(helpers.isFileSearchPath(value), true);
  for (const value of ['query', 'https://host/image.png', '/', '/a\0b', '/a\nb', '/' + 'x'.repeat(4096)]) assert.equal(helpers.isFileSearchPath(value), false);
  assert.equal(previews.filePreviewKind('/tmp/test.SVG'), 'image');
  assert.equal(previews.filePreviewKind('/tmp/test.html'), null);
});

test('fanout checks only owned machines, handles aliases and reports partial failures without hiding hits', async () => {
  const f = fixture([machine('a', { device_type: 'devbox' }), machine('alias', { owner_sso_id: identity.email, device_type: 'local' }), machine('b'),
    machine('offline', { status: 'offline' }), machine('bob', { owner_sso_id: 'bob' })],
    (id, payload) => { if (id === 'b') throw new Error('private endpoint'); return chunk(data, payload.offset, payload.length); });
  const result = await f.searchFiles(identity, '/tmp/image.png');
  assert.deepEqual(result.results.map((r) => r.file.agentId), ['a', 'alias']);
  assert.deepEqual(result.results.map((r) => r.file.deviceType), ['devbox', 'local']);
  assert.deepEqual(f.lists.sort(), ['alice', identity.email]);
  assert.deepEqual(f.dispatches.map((d) => d.agentId).sort(), ['a', 'alias', 'b']);
  assert.ok(f.dispatches.every((d) => d.action.type === 'file-read' && d.action.payload.length === 1 && d.options.persist === false));
  assert.equal(result.warnings.length, 2);
  assert.ok(result.warnings.every((w) => !w.includes('private endpoint')));
  const normal = fixture();
  await normal.searchFiles(identity, 'keyword');
  assert.equal(normal.lists.length, 0);
});

test('missing files and directories are excluded; empty files remain downloadable', async () => {
  const f = fixture([machine('missing'), machine('dir'), machine('empty')], (id) => id === 'empty' ? chunk(Buffer.alloc(0))
    : { exists: id === 'dir', kind: id === 'dir' ? 'directory' : 'missing' });
  assert.deepEqual((await f.searchFiles(identity, '/tmp/f')).results.map((r) => r.file.size), [0]);
});

test('reads deny shared/cross-owner machines and recheck ownership after every response', async () => {
  const f = fixture([machine('bob', { owner_sso_id: 'bob' })]);
  await assert.rejects(f.readOwnedFileChunk(identity, 'bob', '/etc/file'), { status: 404 });
  assert.equal(f.dispatches.length, 0);
  let reads = 0;
  const revoked = fixture([machine('a')], undefined, async () => ++reads > 1 ? machine('a', { owner_sso_id: 'bob' }) : machine('a'));
  await assert.rejects(revoked.readOwnedFileChunk(identity, 'a', '/tmp/f'), { status: 404 });
  const invalid = fixture([machine('a')], () => ({ ...chunk(), contentLength: 999 }));
  await assert.rejects(invalid.readOwnedFileChunk(identity, 'a', '/tmp/f'), { status: 502 });
});

test('search uses at most four concurrent machines and discards late results after abort', async () => {
  let active = 0, max = 0;
  const controller = new AbortController();
  const f = fixture(Array.from({ length: 12 }, (_, i) => machine(`m${i}`)), async (_id, payload) => {
    active++; max = Math.max(max, active);
    await new Promise((resolve) => setImmediate(resolve)); active--; controller.abort(); return chunk(data, payload.offset, payload.length);
  });
  assert.deepEqual((await f.searchFiles(identity, '/tmp/f', { signal: controller.signal })).results, []);
  assert.equal(max, 4);
  assert.equal(f.dispatches.length, 4);
});

function routeFixture(bytes = data, options = {}) {
  const reads = [];
  class FileSearchError extends Error { constructor(status, message) { super(message); this.status = status; } }
  const resource = load('../module/agents/file-resource.ts', {
    'server-only': {}, 'next/server': { NextResponse: Response }, '../../app/lib/filePreview': previews,
    './files': {
      readAgentTextFile: async () => ({ exists: true, kind: options.missing ? 'missing' : 'file', size: bytes.length,
        binary: bytes.includes(0), content: bytes.includes(0) ? undefined : bytes.subarray(0, 1024 * 1024).toString(), truncated: bytes.length > 1024 * 1024 }),
      readAgentFileBinaryChunk: async (...args) => {
        reads.push(args);
        if (options.missing) return { exists: false };
        return chunk(options.changed && reads.length > 1 ? bytes.subarray(0, 1) : bytes, args[4], args[5]);
      },
    },
  });
  const route = load('../app/api/agents/[id]/files/route.ts', {
    'next/headers': { cookies: () => ({ get: () => options.loggedOut ? undefined : { value: 'session' } }) },
    'next/server': { NextResponse: Response },
    '@/module/auth': { SESSION_COOKIE_NAME: 'weacon_session', parseSession: () => identity },
    '@/app/lib/globalFileSearch': helpers,
    '@/module/agents/files': {},
    '@/module/agents/access': { requireDevboxOwner: async () => {
      if (options.denied) throw new Error('DevBox 不存在');
      return { owner_sso_id: identity.ssoId };
    } },
    '@/module/agents/file-resource': resource,
  });
  return { reads, get: (format = 'preview', path = '/tmp/file.txt', range) => route.GET(new Request(
    `http://localhost/api/agents/a/files?${new URLSearchParams({ absolutePath: path,
      operation: format === 'binary' ? 'preview-absolute' : format === 'download' ? 'download-absolute' : 'read-absolute' })}`,
    { headers: range ? { range } : {} },
  ), { params: { id: 'a' } }) };

}

test('file API requires login, validates paths and denies resources owned by another user', async () => {
  assert.equal((await routeFixture(data, { loggedOut: true }).get()).status, 401);
  const f = routeFixture();
  assert.equal((await f.get('preview', '../escape')).status, 400);
  assert.equal(f.reads.length, 0);
  assert.equal((await routeFixture(data, { denied: true }).get()).status, 404);
  assert.equal((await routeFixture(data, { missing: true }).get()).status, 404);
});

test('text previews reuse the existing bounded reader and binary detection', async () => {
  assert.equal((await (await routeFixture().get()).json()).content, 'hello world');
  assert.equal((await (await routeFixture(Buffer.from('<script>alert(1)</script>')).get('preview', '/tmp/x.html')).json()).content, '<script>alert(1)</script>');
  for (const bytes of [Buffer.from([0, 1])]) {
    assert.equal((await (await routeFixture(bytes).get()).json()).binary, true);
  }
  const big = await (await routeFixture(Buffer.alloc(2 * 1024 * 1024, 65)).get()).json();
  assert.equal(big.content.length, 1024 * 1024);
  assert.equal(big.truncated, true);
  assert.equal((await routeFixture().get('binary', '/tmp/pic.png')).headers.get('content-type'), 'image/png');
});

test('downloads stream exact bytes across chunks and ranges, including suffixes and empty files', async () => {
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 17, 42);
  const f = routeFixture(bytes);
  const result = await f.get('download', '/tmp/你好.bin');
  assert.equal(result.headers.get('cache-control'), 'private, no-store');
  assert.equal(result.headers.get('content-type'), 'application/octet-stream');
  assert.match(result.headers.get('content-disposition'), /attachment; filename\*=UTF-8''%E4/);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
  assert.equal(f.reads.length, 3);
  for (const [range, expected] of [['bytes=3-6', data.subarray(3, 7)], ['bytes=-4', data.subarray(-4)], ['bytes=4-', data.subarray(4)]]) {
    const response = await routeFixture().get('download', '/tmp/file.bin', range);
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
  }
  for (const range of ['bytes=99-', 'bytes=2-1', 'bytes=-', 'bytes=1-2,4-5']) {
    const response = await routeFixture().get('download', '/tmp/f', range);
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), 'bytes */11');
  }
  assert.equal((await (await routeFixture(Buffer.alloc(0)).get('download')).arrayBuffer()).byteLength, 0);
  const svg = await routeFixture(Buffer.from('<svg/>')).get('binary', '/tmp/file.svg');
  assert.match(svg.headers.get('content-security-policy'), /sandbox/);
  assert.equal(svg.headers.get('x-content-type-options'), 'nosniff');
});

test('downloads detect changing/truncated files and stop requesting chunks after cancellation', async () => {
  const bytes = Buffer.alloc(2 * 1024 * 1024, 42);
  await assert.rejects((await routeFixture(bytes, { changed: true }).get('download')).arrayBuffer(), /文件已变化/);
  const f = routeFixture(bytes);
  const result = await f.get('download');
  await result.body.cancel();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.reads.length, 1);
});
