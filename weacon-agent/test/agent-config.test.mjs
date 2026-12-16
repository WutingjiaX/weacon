import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { legacySkillFiles } from '../dist/agent-assets.js';
import { agentConfigConnection } from '../dist/agent-config-client.js';
import { startServer } from '../dist/server.js';
import { mergeAgentBundle, readAgentBundle, safeAgentPath, validateBundle, writeAgentBundle } from '../dist/agent-config-files.js';
import { decodeAgentZip, encodeAgentZip } from '../dist/agent-config-zip.js';
import { publishLocalControl } from '../dist/local-control.js';
import { taskContextEnv, clearTaskContexts } from '../dist/task-context.js';

function cli(args, env, stdin = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/cli.js', 'agent-config', ...args], {
      cwd: path.resolve(import.meta.dirname, '..'), env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (data) => { stdout += data; }); child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject); child.on('exit', (code) => resolve({ code, stdout, stderr, body: stdout ? JSON.parse(stdout) : null }));
    child.stdin.end(stdin);
  });
}
const sample = { id: 8, name: '团队研发', scope: 'team', teamId: 12, version: 'v1', agentsMd: '# Rules\n',
  skills: [{ path: 'review/SKILL.md', content: '# Review' }, { path: 'review/old.md', content: 'retain me' }] };

test('bundle paths, bounded UTF-8 ZIP, symlinks, and explicit prune protect file boundaries', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bundle-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['../AGENTS.md', '/AGENTS.md', 'skills/../secret', 'skills//a', 'skills/a\\b', 'skills/a ']) assert.throws(() => safeAgentPath(name));
  assert.throws(() => validateBundle({ agentsMd: '', skills: [{ path: 'a', content: '' }, { path: 'a/b', content: '' }] }), /冲突/);
  assert.throws(() => validateBundle({ agentsMd: 'x'.repeat(10 * 1024 * 1024 + 1), skills: [] }), /MiB/);
  const modified = { agentsMd: '# Changed', skills: [{ path: 'review/SKILL.md', content: 'new' }] };
  const preserved = mergeAgentBundle(sample, modified);
  assert.equal(preserved.bundle.skills.length, 2);
  const pruned = mergeAgentBundle(sample, modified, true);
  assert.deepEqual(pruned.changes.find((c) => c.path.endsWith('old.md')), { path: 'skills/review/old.md', kind: 'delete' });
  const zip = path.join(root, 'agent.zip'); await writeAgentBundle(zip, sample);
  const roundtrip = await readAgentBundle(zip); assert.equal(roundtrip.bundle.agentsMd, sample.agentsMd);
  assert.deepEqual(new Map(roundtrip.bundle.skills.map(f => [f.path, f.content])), new Map(sample.skills.map(f => [f.path, f.content]))); assert.equal(roundtrip.manifest.version, 'v1');
  await assert.rejects(writeAgentBundle(zip, sample), /EEXIST/);
  const evil = encodeAgentZip(new Map([['../AGENTS.md', 'escape']])); assert.throws(() => decodeAgentZip(evil));
  const wrapped = decodeAgentZip(encodeAgentZip(new Map([
    ['研发/AGENTS.md', '\uFEFF# Wrapped'], ['研发/skills/review/SKILL.md', '# Review'],
    ['__MACOSX/研发/._AGENTS.md', 'Finder metadata'], ['研发/screenshot.png', 'ignored'],
  ])));
  assert.equal(wrapped.get('AGENTS.md').toString('utf8'), '\uFEFF# Wrapped'); assert.equal(wrapped.size, 3);
  assert.throws(() => decodeAgentZip(encodeAgentZip(new Map([['one/AGENTS.md', '1'], ['two/AGENTS.md', '2']]))));
  const corrupt = fs.readFileSync(zip); corrupt[corrupt.indexOf(Buffer.from('# Rules'))] ^= 1; assert.throws(() => decodeAgentZip(corrupt));
  const bom = path.join(root, 'bom'); await writeAgentBundle(bom, { ...sample, agentsMd: '\uFEFF# Content' });
  assert.equal((await readAgentBundle(bom)).bundle.agentsMd, '\uFEFF# Content');
  fs.writeFileSync(path.join(bom, 'AGENTS.md'), Buffer.from([0xc3, 0x28])); await assert.rejects(readAgentBundle(bom), /encoded data/);
  const directory = path.join(root, 'directory'); await writeAgentBundle(directory, sample);
  fs.symlinkSync(path.join(root, 'agent.zip'), path.join(directory, 'skills', 'link'));
  await assert.rejects(readAgentBundle(directory), /符号链接/);
  fs.symlinkSync(directory, path.join(root, 'alias')); await assert.rejects(readAgentBundle(path.join(root, 'alias')), /符号链接/);
});

test('CLI and broker preserve trusted identity, snapshot import, CAS, directory sync and JSON failures', async (t) => {
  const keys = ['HOME', 'WEACON_URL', 'WEACON_AUTH', 'WEACON_AGENT_LOCAL_URL'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-cli-')); process.env.HOME = home;
  process.env.WEACON_AUTH = 'resident-secret';
  let current = structuredClone(sample), calls = [], conflict = false, createFailure = null;
  const platform = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()); calls.push({ body, auth: req.headers.authorization, url: req.url });
    let result = { ok: true, agent: structuredClone(current) }, status = 200;
    if (body.operation === 'update') {
      if (conflict || body.expectedVersion !== current.version) { status = 409; result = { ok: false, code: 'CONFIG_CHANGED', error: 'changed' }; }
      else { current = { ...current, ...Object.fromEntries(['name', 'description', 'defaultProvider', 'agentsMd', 'skills', 'files'].filter((k) => body[k] !== undefined).map((k) => [k, body[k]])), version: `${current.version}+` }; if (body.files) current.skills = legacySkillFiles(body.files); result.agent = structuredClone(current); }
    } else if (body.operation === 'create') {
      if (createFailure) { status = createFailure.status; result = { ok: false, ...createFailure }; }
      else result.agent = { ...current, scope: body.scope, teamId: body.scope === 'team' ? body.teamId ?? 12 : undefined,
        defaultProvider: body.defaultProvider ?? 'claude-code' };
    }
    res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(result));
  });
  await new Promise((r) => platform.listen(0, '127.0.0.1', r)); process.env.WEACON_URL = `http://127.0.0.1:${platform.address().port}/weacon`;
  const handle = await startServer(0), broker = handle.server;
  process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${broker.address().port}`;
  const local = publishLocalControl(broker.address().port);
  const taskEnv = taskContextEnv('task1', 'codex', 'chat1');
  const env = { ...process.env, ...taskEnv, WEACON_AUTH: '' };
  t.after(async () => {
    broker.closeAllConnections(); platform.closeAllConnections();
    await Promise.all([handle.close(), new Promise((r) => platform.close(r))]); clearTaskContexts();
    for (const [k, value] of Object.entries(saved)) { if (value === undefined) delete process.env[k]; else process.env[k] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const defaultCreate = await cli(['create', '--scope', 'team', '--name', 'Selected team', '--request-id', 'selected-team', '--json'], env);
  assert.equal(defaultCreate.code, 0, defaultCreate.stderr);
  assert.equal(defaultCreate.body.agent.teamId, 12);
  assert.equal(calls.at(-1).body.scope, 'team');
  assert.equal(calls.at(-1).body.operation, 'create');
  assert.equal(calls.at(-1).body.requestId, 'selected-team');
  assert.ok(!Object.hasOwn(calls.at(-1).body, 'teamId'), 'the platform resolves selection from the authenticated actor');
  assert.ok(!Object.hasOwn(calls.at(-1).body, 'defaultProvider'), 'legacy create leaves the default to Platform');
  const explicitCreate = await cli(['create', '--scope', 'team', '--team-id', '34', '--name', 'Explicit team', '--default-provider', 'antigravity', '--json'], env);
  assert.equal(explicitCreate.code, 0);
  assert.equal(explicitCreate.body.agent.teamId, 34);
  assert.equal(calls.at(-1).body.teamId, 34);
  assert.equal(calls.at(-1).body.defaultProvider, 'antigravity');
  assert.equal(explicitCreate.body.agent.defaultProvider, 'antigravity');
  const sourceDirectory = path.join(home, 'create-source');
  await writeAgentBundle(sourceDirectory, { ...sample, teamId: 99 });
  const defaultImport = await cli(['import', '--scope', 'team', '--from', sourceDirectory, '--json'], env);
  assert.equal(defaultImport.code, 0, defaultImport.stderr);
  assert.equal(defaultImport.body.agent.teamId, 12);
  assert.equal(calls.at(-1).body.operation, 'create');
  assert.equal(calls.at(-1).body.agentsMd, sample.agentsMd);
  assert.ok(!Object.hasOwn(calls.at(-1).body, 'teamId'), 'source manifest cannot override the selected destination');
  const personalCreate = await cli(['create', '--name', 'Personal default', '--json'], env);
  assert.equal(personalCreate.code, 0);
  assert.equal(calls.at(-1).body.scope, 'personal');
  createFailure = { status: 400, code: 'TEAM_SELECTION_REQUIRED', error: '请先选择团队空间' };
  const missingSelection = await cli(['create', '--scope', 'team', '--name', 'Missing selection', '--json'], env);
  assert.equal(missingSelection.code, 1);
  assert.equal(missingSelection.body.code, 'TEAM_SELECTION_REQUIRED');
  createFailure = null;
  const beforeInvalid = calls.length;
  for (const teamId of ['', '0', 'invalid']) {
    const invalid = await cli(['create', '--scope', 'team', '--team-id', teamId, '--name', 'Invalid team', '--json'], env);
    assert.equal(invalid.code, 1);
    assert.match(invalid.body.error, /--team-id 必须是正整数/);
  }
  assert.equal((await cli(['get', '8', '--scope', 'team', '--json'], env)).code, 1);
  assert.equal((await cli(['import', '--id', '8', '--scope', 'team', '--from', sourceDirectory, '--json'], env)).code, 1);
  assert.equal(calls.length, beforeInvalid, 'invalid teams and existing targets fail before contacting the broker');
  const flags = ['--scope', 'team', '--team-id', '12', '--json'];
  const invalidProvider = await cli(['update', '8', '--default-provider', 'unknown', ...flags], env);
  assert.equal(invalidProvider.code, 1);
  assert.equal(invalidProvider.body.code, 'INVALID_ARGUMENT');
  const missingProvider = await cli(['update', '8', ...flags], env);
  assert.equal(missingProvider.code, 1);
  assert.equal(missingProvider.body.code, 'INVALID_ARGUMENT');
  assert.equal(calls.length, beforeInvalid, 'bad flags fail before the broker receives a request');
  const original = structuredClone(current);
  const updated = await cli(['update', '8', '--default-provider', 'pi', ...flags], env);
  assert.equal(updated.code, 0, updated.stderr);
  assert.equal(updated.body.agent.defaultProvider, 'pi');
  const { sourceContext: _source, agentId: _agentId, ...request } = calls.at(-1).body;
  assert.deepEqual(request, { id: 8, scope: 'team', teamId: 12, operation: 'update', expectedVersion: original.version, defaultProvider: 'pi' });
  assert.deepEqual(current, { ...original, version: updated.body.agent.version, defaultProvider: 'pi' });
  const stale = await cli(['update', '8', '--default-provider', 'codex', '--expected-version', original.version, ...flags], env);
  assert.equal(stale.body.code, 'CONFIG_CHANGED');
  assert.equal(current.defaultProvider, 'pi');
  const described = await cli(['update', '8', '--description', 'Checks failures', ...flags], env);
  assert.equal(described.code, 0, described.body?.error ?? described.stderr);
  assert.equal(described.body.agent.description, 'Checks failures');
  assert.equal(described.body.agent.defaultProvider, 'pi');
  assert.equal(calls.at(-1).body.expectedVersion, updated.body.agent.version);
  const cleared = await cli(['update', '8', '--description', '', ...flags], env);
  assert.equal(cleared.code, 0, cleared.body?.error ?? cleared.stderr);
  assert.equal(cleared.body.agent.description, '');
  current.readonly = true;
  const readOnly = await cli(['update', '8', '--default-provider', 'codex', ...flags], env);
  assert.equal(readOnly.body.code, 'READ_ONLY');
  assert.match(readOnly.body.error, /团队 Agent.*查看权限/);
  assert.equal(calls.at(-1).body.operation, 'get');
  delete current.readonly;
  const put = await cli(['files', 'put', '8', 'skills/review/SKILL.md', '--content-file', '-', ...flags], env, '# Updated');
  assert.equal(put.code, 0, put.stderr); assert.equal(current.skills.find(file => file.path === 'review/SKILL.md').content, '# Updated');
  assert.equal(current.defaultProvider, 'pi');
  assert.deepEqual(calls.at(-1).body.sourceContext, { kind: 'task', taskId: 'task1', chatId: 'chat1', provider: 'codex' });
  assert.equal(calls.at(-1).auth, 'Bearer resident-secret'); assert.equal(calls.at(-1).url, '/weacon/api/agents/agent-configs');
  const binary = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 0xff]);
  const binarySource = path.join(home, 'input.pdf'); fs.writeFileSync(binarySource, binary);
  assert.equal((await cli(['files', 'put', '8', 'media/guide.pdf', '--content-file', binarySource, ...flags], env)).code, 0);
  const binaryOut = path.join(home, 'download.pdf');
  assert.equal((await cli(['files', 'get', '8', 'media/guide.pdf', '--out', binaryOut, ...flags], env)).code, 0);
  assert.deepEqual(fs.readFileSync(binaryOut), binary);
  const out = path.join(home, 'pulled'); assert.equal((await cli(['pull', '8', '--out', out, ...flags], env)).code, 0);
  fs.writeFileSync(path.join(out, 'AGENTS.md'), 'New rules'); fs.unlinkSync(path.join(out, 'skills/review/old.md'));
  const diff = await cli(['diff', '--from', out, '--json'], env); assert.equal(diff.body.changes.length, 1);
  assert.equal((await cli(['apply', '--from', out, '--json'], env)).code, 0);
  assert.equal(current.skills.length, 2); assert.equal(JSON.parse(fs.readFileSync(`${out}.weacon-agent-sync.json`)).version, current.version);
  const prune = await cli(['diff', '--from', out, '--prune', '--json'], env); assert.equal(prune.body.changes[0].kind, 'delete');
  current.version = 'other-person-change';
  const collision = await cli(['apply', '--from', out, '--json'], env); assert.equal(collision.code, 1); assert.equal(collision.body.code, 'CONFIG_CHANGED');
  const imported = await cli(['import-from-personal', '42', '--team-id', '12', '--json'], env);
  assert.equal(imported.code, 0); assert.equal(calls.at(-1).body.operation, 'import-from-personal');
  assert.equal(calls.at(-1).body.sourceId, 42); assert.equal(calls.at(-1).body.scope, 'team'); assert.ok(calls.at(-1).body.requestId);
  const bound = await cli(['bind', '8', '--bot-id', '9', '--bot-version', '3', ...flags], env);
  assert.equal(bound.code, 0); assert.equal(calls.at(-1).body.operation, 'bind');
  assert.equal(calls.at(-1).body.botId, 9); assert.equal(calls.at(-1).body.expectedConfigVersion, 3);
  assert.equal(calls.at(-1).body.expectedVersion, current.version);
  const badBotVersion = await cli(['bind', '8', '--bot-id', '9', '--bot-version', '0', ...flags], env);
  assert.equal(badBotVersion.code, 1); assert.equal(badBotVersion.body.code, 'INVALID_AGENT_CONFIG');
  const ambiguousImport = await cli(['import', '--share-token', 't'.repeat(43), '--from', out, '--json'], env);
  assert.equal(ambiguousImport.code, 1); assert.match(ambiguousImport.body.error, /不能与/);
  const forged = await fetch(`${local.url}/internal/agent-configs`, { method: 'POST', headers: { authorization: `Bearer ${local.token}` }, body: JSON.stringify({ operation: 'list', sourceContext: { kind: 'local' } }) });
  assert.equal(forged.status, 400);
  const expired = await cli(['list', '--json'], { ...env, WEACON_TASK_CONTEXT_TOKEN: 'expired' }); assert.equal(expired.code, 1); assert.equal(expired.body.code, 'INVALID_CONTEXT');
  const missing = await cli(['list', '--json'], { ...env, WEACON_TASK_CONTEXT_TOKEN: '' }); assert.equal(missing.body.code, 'CONTEXT_REQUIRED');
  const malformed = await cli(['get', '--json'], env); assert.equal(malformed.code, 1); assert.equal(malformed.body.code, 'INVALID_ARGUMENT');
  const host = { ...env }; delete host.WEACON_TASK_CONTEXT_TOKEN;
  assert.equal((await cli(['list', '--json'], host)).code, 0); assert.deepEqual(calls.at(-1).body.sourceContext, { kind: 'local' });
  assert.throws(() => agentConfigConnection({ WEACON_TASK_CONTEXT_TOKEN: 'token', WEACON_AGENT_LOCAL_URL: 'https://example.com' }), /回环/);
  const validated = await cli(['validate', '--from', out, '--json'], { ...env, WEACON_AGENT_LOCAL_URL: '' }); assert.equal(validated.code, 0);
  const maxText = '\u0000'.repeat(2 * 1024 * 1024);
  const huge = JSON.stringify({ operation: 'create', scope: 'personal', name: 'max-escaped', agentsMd: maxText,
    skills: Array.from({ length: 5 }, (_, i) => ({ path: `skill-${i}/SKILL.md`, content: maxText })) });
  assert.ok(Buffer.byteLength(huge) > 40 * 1024 * 1024);
  const response = await fetch(`${local.url}/internal/agent-configs`, { method: 'POST', headers: { authorization: `Bearer ${local.token}` }, body: huge });
  assert.equal(response.status, 200); await response.json(); assert.equal(calls.at(-1).body.skills.length, 5);
  let remaining = 400 * 1024 * 1024 + 1;
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  const over = await fetch(`${local.url}/internal/agent-configs`, { method: 'POST', headers: { authorization: `Bearer ${local.token}` },
    duplex: 'half', body: new ReadableStream({ pull(controller) {
      if (!remaining) { controller.close(); return; }
      const length = Math.min(remaining, chunk.length);
      controller.enqueue(chunk.subarray(0, length)); remaining -= length;
    } }) });
  assert.equal(over.status, 413); assert.equal((await over.json()).code, 'PAYLOAD_TOO_LARGE');
});
