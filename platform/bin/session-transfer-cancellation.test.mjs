import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function fixture(dispatch) {
  const source = fs.readFileSync(new URL('../module/tasks/chat-session-transfer.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const api = {};
  new Function('exports', 'require', code)(api, (name) => name === '../agents/registry' ? { dispatchAction: dispatch } : {});
  return api;
}
const result = (value) => ({ ok: true, status: 200, body: { ok: true, result: value } });
const descriptor = { byteSize: 1, sha256: 'a'.repeat(64), provider: 'codex' };
const scope = { sourceAgentId: 'source', targetAgentId: 'target', chatId: 'chat', taskId: 'task', sessionId: 'session', provider: 'codex', transferId: 'transfer' };

test('cancellation while awaiting export stops before upload-init can recreate a cleaned cache', async () => {
  let active = true, entered, finish;
  const started = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { finish = resolve; });
  const operations = [];
  const api = fixture(async (_agent, action) => {
    operations.push(action.payload.operation);
    entered(); await blocked;
    return result(descriptor);
  });
  const pending = api.downloadChatSession({ ...scope, assertActive: async () => { if (!active) throw new Error('cancelled'); } });
  await started;
  active = false;
  finish();
  await assert.rejects(pending, /cancelled/);
  assert.deepEqual(operations, ['export-init']);
});

test('cancellation during export-read does not transmit the returned session bytes to the target', async () => {
  let active = true;
  const operations = [];
  const api = fixture(async (_agent, { payload }) => {
    operations.push(payload.operation);
    if (payload.operation === 'export-init') return result(descriptor);
    if (payload.operation === 'upload-init') return result({ nextOffset: 0 });
    if (payload.operation === 'export-read') { active = false; return result({ dataBase64: 'eA==' }); }
    throw new Error('unexpected data transfer after cancellation');
  });
  await assert.rejects(api.downloadChatSession({ ...scope, assertActive: async () => { if (!active) throw new Error('cancelled'); } }), /cancelled/);
  assert.deepEqual(operations, ['export-init', 'upload-init', 'export-read']);
});

test('terminal cleanup requires revocation acknowledgement; old Agents remain retryable and ordinary cleanup is compatible', async () => {
  let supported = false;
  const requests = [];
  const api = fixture(async (_agent, { payload }) => { requests.push(payload); return result({ cleaned: true, ...(supported && payload.revoke ? { revoked: true } : {}) }); });
  await assert.rejects(api.cleanupChatSessionTransfer('agent', 'transfer', true), /清理记录已保留/);
  assert.equal(requests[0].revoke, true);
  await api.cleanupChatSessionTransfer('agent', 'transfer');
  assert.equal(requests[1].revoke, undefined);
  supported = true;
  await api.cleanupChatSessionTransfer('agent', 'transfer', true);
});

test('WS accepted/running is not a completed transfer result or a cleanup acknowledgement', async () => {
  const api = fixture(async () => ({ ok: true, status: 202, body: { ok: true, status: 'running' } }));
  await assert.rejects(api.cleanupChatSessionTransfer('agent', 'transfer'), /result is not confirmed/);
  await assert.rejects(api.downloadChatSession(scope), /result is not confirmed/);
});
