import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const code = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => {
    if (name === 'server-only') return {};
    assert.ok(name in modules, `unexpected dependency ${name}`);
    return modules[name];
  });
  return exports;
}
const checksum = name => createHash('sha256').update(readFileSync(new URL(`../module/rds/migrations/${name}`, import.meta.url))).digest('hex');

test('applied archive activation is restored byte-for-byte after the bridge', () => {
  const migrations = readdirSync(new URL('../module/rds/migrations/', import.meta.url));
  assert.ok(migrations.includes('072_local_folder_archive_bridge.sql'));
  assert.ok(migrations.includes('073_local_folder_archive_activation.sql'));
  assert.match(readFileSync(new URL('../module/rds/migrations/073_local_folder_archive_activation.sql', import.meta.url), 'utf8'), /ADD UNIQUE KEY .*uk_local_active_folder/);
  assert.equal(checksum('073_local_folder_archive_activation.sql'), 'df4b33cfc4c2436e0b25ded9ce5f1a8b5d12065ad6c477efe620487eb18e7f5b');
});

test('archive activation requires both exact migrations, and missing gates can become ready without restart', async () => {
  const rows = new Map();
  const schema = load('module/rds/schema.ts', { './index': {
    queryOneWeaconRow: async (_sql, [version]) => rows.get(version) ?? null,
  } });
  assert.equal(await schema.localFolderArchiveBridgeAvailable(), false);
  assert.equal(await schema.localFolderArchiveSchemaAvailable(), false);
  rows.set('073', { checksum: checksum('073_local_folder_archive_activation.sql') });
  assert.equal(await schema.localFolderArchiveSchemaAvailable(), false);
  rows.set('072', { checksum: 'mismatch' });
  await assert.rejects(schema.localFolderArchiveSchemaAvailable(), /checksum mismatch/);
  rows.set('072', { checksum: checksum('072_local_folder_archive_bridge.sql') });
  assert.equal(await schema.localFolderArchiveBridgeAvailable(), true);
  rows.set('073', { checksum: 'mismatch' });
  await assert.rejects(schema.localFolderArchiveSchemaAvailable(), /checksum mismatch/);
  rows.set('073', { checksum: checksum('073_local_folder_archive_activation.sql') });
  assert.equal(await schema.localFolderArchiveSchemaAvailable(), true);
});

test('folder archive endpoint uses the signed-in owner, never request-supplied ownership', async () => {
  let identity = null;
  const calls = [];
  const route = load('app/api/tasks/local-folders/[folderId]/archive/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => Response.json(body, options) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'cookie' }) }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => identity },
    '@/module/local-chats/http': { localChatHttpError: error => Response.json({ ok: false }, { status: error.status }) },
    '@/module/local-chats/folder-archive': { archiveLocalFolder: async (...args) => {
      calls.push(args); return { folderId: args[1], archivedAt: '2026-11-30T08:00:00Z' };
    } },
  });
  const request = () => new Request('http://fixture/api/folder/archive', { method: 'POST', body: '{"ownerSsoId":"forged"}' });
  const context = { params: { folderId: 'folder' } };
  assert.equal((await route.POST(request(), context)).status, 401);
  assert.equal(calls.length, 0);
  identity = { ssoId: 'owner' };
  assert.equal((await route.POST(request(), context)).status, 200);
  assert.deepEqual(calls, [['owner', 'folder']]);
});
