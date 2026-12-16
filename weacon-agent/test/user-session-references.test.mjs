import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chatSessionTransfer, prependChatSessionMentions } from '../dist/actions/chat-session-transfer.js';
import { cleanupTaskUserReferences, cleanupChatUserReferences, cleanupUserSessionReferences, readableUserReferenceDirectories } from '../dist/actions/user-session-references.js';

const taskId = 'target-task-1234';
const chatId = 'target-chat-1234';
const referenceId = 'user-reference-1234';
const sourceChatId = 'source-chat-1234';
const userId = 'user-source-1234';
const transferId = 'session-transfer-1234';
const scope = { taskId, chatId, referenceId };
function fixture(t) {
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-user-reference-'));
  process.env.HOME = home;
  const worktree = path.join(home, '.weacon', 'tasks', taskId, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, worktree, referenceRoot: path.join(worktree, '.weacon-context', 'user-sessions', chatId, referenceId) };
}
async function action(operation, extra = {}) {
  return chatSessionTransfer({ operation, ...scope, ...extra });
}
async function readyTransfer(contents = 'history\n') {
  const metadata = { provider: 'codex', byteSize: Buffer.byteLength(contents), sha256: crypto.createHash('sha256').update(contents).digest('hex'), snapshotAt: '2026-10-27T00:00:00.000Z' };
  assert.equal((await chatSessionTransfer({ operation: 'upload-init', chatId: transferId, ...metadata })).ok, true);
  assert.equal((await chatSessionTransfer({ operation: 'upload-chunk', chatId: transferId, offset: 0, dataBase64: Buffer.from(contents).toString('base64') })).ok, true);
  assert.equal((await chatSessionTransfer({ operation: 'upload-complete', chatId: transferId })).ok, true);
  return metadata;
}
async function publish(metadata) {
  assert.equal((await action('user-reference-init')).ok, true);
  const materialized = await action('user-reference-materialize', { transferId, sourceChatId, metadata });
  assert.equal(materialized.ok, true, materialized.error);
  assert.equal(materialized.result.sha256, metadata.sha256);
  assert.equal(materialized.result.snapshotAt, metadata.snapshotAt);
  return action('user-reference-publish', { manifest: { userId, userName: 'Alice', requirementId: '42', targetTaskId: taskId, targetChatId: chatId, sessions: [{ sourceChatId, title: 'Earlier work', ...metadata }] } });
}

test('publishes immutable independent user snapshots and resolves only from consuming scope', async (t) => {
  const { referenceRoot } = fixture(t);
  const metadata = await readyTransfer();
  const result = await publish(metadata);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.result.manifestPath, path.join(referenceRoot, 'manifest.json'));
  const manifest = JSON.parse(fs.readFileSync(result.result.manifestPath, 'utf8'));
  assert.equal(manifest.sessions[0].relativePath, `${sourceChatId}/session.jsonl`);
  await chatSessionTransfer({ operation: 'cleanup-transfer', chatId: transferId });
  assert.equal(fs.readFileSync(path.join(referenceRoot, sourceChatId, 'session.jsonl'), 'utf8'), 'history\n');
  const mention = { kind: 'user', userId, referenceId, label: 'Alice & Bob', path: '/ignored/path' };
  const prompt = prependChatSessionMentions(`@user:${userId} explain the design`, [mention], { taskId, chatId });
  assert.match(prompt, /<weacon-user-sessions user-id="user-source-1234" name="Alice &amp; Bob" reference-id="user-reference-1234">/);
  assert.ok(prompt.includes(path.join(referenceRoot, 'manifest.json')));
  assert.match(prompt, /explain the design$/);
  assert.throws(() => prependChatSessionMentions('question', [mention]), /consuming chat scope/);
  assert.throws(() => prependChatSessionMentions('question', [{ ...mention, userId: 'another-user' }], { taskId, chatId }), /scope mismatch/);
  assert.throws(() => prependChatSessionMentions('question', [{ ...mention, referenceId: '../../escape' }], { taskId, chatId }), /invalid referenceId/);
  assert.equal((await action('user-reference-init')).result.status, 'ready');
  assert.equal((await action('user-reference-materialize', { transferId, sourceChatId, metadata })).ok, false);

});

test('requires all manifest sessions, verifies checksum and rejects symlink destinations', async (t) => {
  const { worktree } = fixture(t);
  const metadata = await readyTransfer();
  assert.equal((await action('user-reference-init')).ok, true);
  const wrong = await action('user-reference-materialize', { transferId, sourceChatId, metadata: { ...metadata, sha256: '0'.repeat(64) } });
  assert.equal(wrong.ok, false);
  assert.equal((await action('user-reference-materialize', { transferId, sourceChatId, metadata })).ok, true);
  const incomplete = await action('user-reference-publish', { manifest: { userId, sessions: [{ sourceChatId: 'missing-chat-1234' }] } });
  assert.equal(incomplete.ok, false);
  const duplicate = await action('user-reference-publish', { manifest: { userId, sessions: [{ sourceChatId }, { sourceChatId }] } });
  assert.equal(duplicate.ok, false);
  const directory = path.join(worktree, '.weacon-context', 'user-sessions', chatId, `${referenceId}.staging`, 'symlink-chat-1234');
  fs.symlinkSync(os.tmpdir(), directory, 'dir');
  const symlink = await action('user-reference-materialize', { transferId, sourceChatId: 'symlink-chat-1234', metadata });
  assert.equal(symlink.ok, false);
  assert.match(symlink.error, /unsafe session directory/);
});

test('cancel fence blocks queued materialize and retries, including after module restart', async (t) => {
  const { referenceRoot } = fixture(t);
  const metadata = await readyTransfer('history\n'.repeat(10000));
  await action('user-reference-init');
  const materialize = action('user-reference-materialize', { transferId, sourceChatId, metadata });
  const cleanup = action('user-reference-cleanup');
  assert.equal((await materialize).ok, false);
  assert.equal((await cleanup).ok, true);
  assert.equal(fs.existsSync(referenceRoot), false);
  assert.equal(fs.existsSync(`${referenceRoot}.staging`), false);
  assert.equal((await action('user-reference-init')).ok, false);
  const restarted = await import(`../dist/actions/user-session-references.js?restart=${Date.now()}`);
  assert.equal((await restarted.userReferenceTransfer({ operation: 'user-reference-init', ...scope })).ok, false);
});

test('source deletion invalidates bundle and refuses delayed publish', async (t) => {
  const { referenceRoot } = fixture(t);
  assert.equal((await publish(await readyTransfer())).ok, true);
  assert.equal((await action('user-reference-invalidate-source', { sourceChatId })).ok, true);
  assert.equal(fs.existsSync(referenceRoot), false);
  assert.equal((await action('user-reference-publish', { manifest: { userId, sessions: [{ sourceChatId }] } })).ok, false);
  assert.throws(() => prependChatSessionMentions('question', [{ kind: 'user', userId, referenceId }], { taskId, chatId }), /cancelled or deleted/);
});

test('Chat and Task cleanup persist fences and never recreate missing worktree', async (t) => {
  const { worktree, referenceRoot } = fixture(t);
  assert.equal((await publish(await readyTransfer())).ok, true);
  cleanupChatUserReferences(taskId, chatId);
  assert.equal(fs.existsSync(referenceRoot), false);
  assert.equal((await action('user-reference-init', { referenceId: 'another-reference-1234' })).ok, false);
  cleanupTaskUserReferences(taskId);
  fs.rmSync(worktree, { recursive: true });
  cleanupTaskUserReferences(taskId);
  assert.equal((await action('user-reference-cleanup')).ok, true);
  assert.equal((await action('user-reference-init', { chatId: 'another-chat-1234', referenceId: 'another-reference-1234' })).ok, false);
  assert.equal(fs.existsSync(worktree), false);
});

test('delete-native clears imported user snapshots even when no native session exists', async (t) => {
  const { referenceRoot } = fixture(t);
  assert.equal((await publish(await readyTransfer())).ok, true);
  assert.equal((await chatSessionTransfer({ operation: 'delete-native', ...scope, provider: 'codex' })).ok, true);
  assert.equal(fs.existsSync(referenceRoot), false);
  assert.equal((await action('user-reference-init')).ok, false);
});


test('startup sweeper retries interrupted invalidation and expires only abandoned staging', async (t) => {
  const { home, referenceRoot } = fixture(t);
  assert.equal((await publish(await readyTransfer())).ok, true);
  const tombstones = path.join(home, '.weacon', 'user-reference-tombstones', taskId);
  fs.mkdirSync(tombstones, { recursive: true });
  // Simulate a crash after source fence persistence but before directory removal.
  fs.writeFileSync(path.join(tombstones, `${chatId}.${referenceId}.${sourceChatId}.deleted`), '');
  cleanupUserSessionReferences();
  assert.equal(fs.existsSync(referenceRoot), false);
  const abandoned = 'abandoned-reference-1234';
  assert.equal((await action('user-reference-init', { referenceId: abandoned })).ok, true);
  const directory = path.join(path.dirname(referenceRoot), `${abandoned}.staging`);
  const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(directory, past, past);
  cleanupUserSessionReferences();
  assert.equal(fs.existsSync(directory), false);
  assert.equal((await action('user-reference-init', { referenceId: abandoned })).ok, false);
  const current = 'current-reference-1234';
  assert.equal((await action('user-reference-init', { referenceId: current })).ok, true);
  cleanupUserSessionReferences();
  assert.equal((await action('user-reference-status', { referenceId: current })).result.status, 'preparing');
});


test('fork independently clones User snapshots and rewrites native scope, tags and structured mentions', async (t) => {
  const { home, referenceRoot } = fixture(t);
  assert.equal((await publish(await readyTransfer())).ok, true);
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const newChatId = 'fork-target-chat-1234';
  const newSessionId = '22222222-2222-4222-8222-222222222222';
  const sessionDir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(sessionDir, { recursive: true });
  const sourceManifest = path.join(referenceRoot, 'manifest.json');
  fs.writeFileSync(path.join(sessionDir, `${sessionId}.jsonl`), JSON.stringify({
    type: 'user', sessionId, uuid: 'message-1234', chatId,
    message: { content: `<weacon-user-sessions user-id="${userId}" reference-id="${referenceId}">${sourceManifest}</weacon-user-sessions> question` },
    mentions: [{ kind: 'user', userId, referenceId }],
  }) + '\n');
  const request = { operation: 'fork-native', taskId, chatId, sessionId, newChatId, newSessionId, provider: 'claude-code' };
  const fork = await chatSessionTransfer(request);
  assert.equal(fork.ok, true, fork.error);
  const mapping = fork.result.userReferenceMappings[0];
  assert.equal(mapping.sourceReferenceId, referenceId);
  assert.notEqual(mapping.targetReferenceId, referenceId);
  assert.equal(mapping.userId, userId);
  const childManifest = JSON.parse(fs.readFileSync(mapping.manifestPath, 'utf8'));
  assert.equal(childManifest.chatId, newChatId);
  assert.equal(childManifest.targetChatId, newChatId);
  assert.equal(childManifest.referenceId, mapping.targetReferenceId);
  assert.deepEqual((await chatSessionTransfer(request)).result, fork.result);
  const native = fs.readFileSync(path.join(sessionDir, `${newSessionId}.jsonl`), 'utf8');
  assert.ok(native.includes(mapping.manifestPath));
  assert.equal(native.includes(sourceManifest), false);
  assert.equal(JSON.parse(native).mentions[0].referenceId, mapping.targetReferenceId);
  cleanupChatUserReferences(taskId, chatId);
  assert.equal(fs.existsSync(referenceRoot), false);
  const mention = { kind: 'user', userId, referenceId: mapping.targetReferenceId };
  assert.match(prependChatSessionMentions('question', [mention], { taskId, chatId: newChatId }), /weacon-user-sessions/);
  assert.equal(fs.readFileSync(path.join(path.dirname(mapping.manifestPath), sourceChatId, 'session.jsonl'), 'utf8'), 'history\n');
  assert.deepEqual((await chatSessionTransfer(request)).result, fork.result);
  await chatSessionTransfer({ operation: 'delete-native', taskId, chatId: newChatId, sessionId: newSessionId, provider: 'claude-code' });
  assert.equal((await chatSessionTransfer(request)).ok, false);
});


test('shared feature worktrees isolate Task cleanup even after symlink and Task directory disappear', async (t) => {
  const { home, worktree, referenceRoot } = fixture(t);
  const featureRoot = path.join(home, '.weacon', 'feature', '42', 'chat');
  fs.mkdirSync(featureRoot, { recursive: true });
  fs.rmSync(worktree, { recursive: true });
  fs.symlinkSync(featureRoot, worktree, 'dir');
  const otherTask = 'other-task-1234';
  const otherChat = 'other-chat-1234';
  const otherWorktree = path.join(home, '.weacon', 'tasks', otherTask, 'worktree');
  fs.mkdirSync(path.dirname(otherWorktree), { recursive: true });
  fs.symlinkSync(featureRoot, otherWorktree, 'dir');
  const metadata = await readyTransfer();
  assert.equal((await publish(metadata)).ok, true);
  const otherScope = { taskId: otherTask, chatId: otherChat, referenceId: 'other-reference-1234' };
  assert.equal((await action('user-reference-init', otherScope)).ok, true);
  assert.equal((await action('user-reference-materialize', { ...otherScope, sourceChatId, transferId, metadata })).ok, true);
  const other = await action('user-reference-publish', { ...otherScope, manifest: { userId, sessions: [{ sourceChatId, ...metadata }] } });
  assert.equal(other.ok, true, other.error);
  const firstRoot = fs.realpathSync(referenceRoot);
  const otherRoot = path.dirname(other.result.manifestPath);
  // Only the persisted locator survives; cleanup must not create a Task or follow another Task's scope.
  fs.rmSync(path.join(home, '.weacon', 'tasks', taskId), { recursive: true });
  cleanupTaskUserReferences(taskId);
  assert.equal(fs.existsSync(firstRoot), false);
  assert.equal(fs.existsSync(otherRoot), true);
  cleanupUserSessionReferences();
  assert.equal(fs.existsSync(otherRoot), true);
  assert.match(prependChatSessionMentions('question', [{ kind: 'user', userId, referenceId: otherScope.referenceId }], { taskId: otherTask, chatId: otherChat }), /weacon-user-sessions/);
});

test('failed native fork rolls back User copies and stable reference IDs recover on retry', async (t) => {
  const { home } = fixture(t);
  assert.equal((await publish(await readyTransfer())).ok, true);
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const newChatId = 'fork-retry-chat-1234';
  const newSessionId = '22222222-2222-4222-8222-222222222222';
  const sessionDir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', message: { content: 'question' } }) + '\n');
  const request = { operation: 'fork-native', taskId, chatId, sessionId, newChatId, newSessionId, provider: 'claude-code' };
  t.mock.method(fs.promises, 'link', async () => { throw new Error('injected native publish failure'); });
  assert.equal((await chatSessionTransfer(request)).ok, false);
  const receiptFile = path.join(home, '.weacon', 'tmp', 'chat-session', newChatId, 'fork.json');
  const failed = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  assert.equal(failed.state, 'failed');
  const mapping = failed.result.userReferenceMappings[0];
  assert.equal(fs.existsSync(mapping.manifestPath), false);
  t.mock.restoreAll();
  const retry = await chatSessionTransfer(request);
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.result.userReferenceMappings[0].targetReferenceId, mapping.targetReferenceId);
  assert.equal(fs.existsSync(mapping.manifestPath), true);
  // Recover the crash window after independent bundles published but before native history was linked.
  const native = path.join(sessionDir, `${newSessionId}.jsonl`);
  fs.rmSync(native);
  failed.state = 'preparing';
  fs.writeFileSync(receiptFile, JSON.stringify(failed));
  const recovered = await chatSessionTransfer(request);
  assert.equal(recovered.ok, true, recovered.error);
  assert.deepEqual(recovered.result.userReferenceMappings, retry.result.userReferenceMappings);
});


test('Claude manual and plan turns can read scoped User snapshots from a child cwd, including resumes', async (t) => {
  const { home, worktree, referenceRoot } = fixture(t);
  assert.equal((await publish(await readyTransfer())).ok, true);
  const { taskChatSend, listActiveChatIds } = await import('../dist/actions/tasks.js');
  assert.deepEqual(readableUserReferenceDirectories({ taskId, chatId }), [referenceRoot]);
  assert.deepEqual(readableUserReferenceDirectories({ taskId, chatId: 'unrelated-chat-1234' }), []);
  const repo = path.join(worktree, 'repo');
  fs.mkdirSync(repo);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(home, 'claude-args.jsonl');
  const saved = { PATH: process.env.PATH, WEACON_URL: process.env.WEACON_URL };
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--append-system-prompt'); process.exit(0); }
if (args.includes('--version')) { console.log('claude-test'); process.exit(0); }
// The supplementary context probe is not a user turn; do not log it as one.
if (args.includes('/context')) { console.log('{}'); process.exit(0); }
const granted = args.flatMap((arg, index) => arg === '--add-dir' ? [args[index + 1]] : []);
const manifest = ${JSON.stringify(path.join(referenceRoot, 'manifest.json'))};
const referenceRoot = path.dirname(manifest);
const mode = args[args.indexOf('--permission-mode') + 1];
// Model the CLI workspace boundary: a sibling of cwd requires explicit --add-dir.
const allowed = granted.includes(referenceRoot) && !args.includes('--dangerously-skip-permissions');
let record = { args, cwd: process.cwd(), mode, allowed };
if (allowed) {
  const value = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  record.contents = fs.readFileSync(path.join(referenceRoot, value.sessions[0].relativePath), 'utf8');
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(record) + String.fromCharCode(10));
process.stdin.once('data', () => { console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'done', is_error: false })); process.exit(0); });
`, { mode: 0o700 });
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  delete process.env.WEACON_URL;
  const sessionId = '11111111-1111-4111-8111-111111111111';
  for (const mode of ['manual', 'plan']) {
    const response = await taskChatSend({
      taskId, chatId, sessionId, text: 'analyze earlier context', cwdPath: 'repo',
      resume: mode === 'plan', settings: { claudePermissionMode: mode },
      // Resume deliberately has no mentions: prior snapshots still need directory access.
      ...(mode === 'manual' ? { mentions: [{ kind: 'user', userId, referenceId, path: '/etc' }] } : {}),
    });
    assert.equal(response.ok, true, response.error);
    const deadline = Date.now() + 5000;
    while (listActiveChatIds().includes(chatId) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(listActiveChatIds().includes(chatId), false);
  }
  const records = fs.readFileSync(log, 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).map(JSON.parse);
  assert.equal(records.length, 2);
  assert.deepEqual(records.map((record) => record.mode), ['manual', 'plan']);
  for (const record of records) {
    assert.equal(record.cwd, repo);
    assert.equal(record.allowed, true);
    assert.equal(record.contents, 'history\n');
    assert.equal(record.args.includes('/etc'), false);
    assert.equal(record.args.includes(path.dirname(referenceRoot)), false);
  }
  assert.throws(() => prependChatSessionMentions('question', [{ kind: 'user', userId, referenceId }], { taskId, chatId: 'unrelated-chat-1234' }));
  cleanupChatUserReferences(taskId, chatId);
  assert.deepEqual(readableUserReferenceDirectories({ taskId, chatId }), []);
});

test('fork copies only the Platform frozen reference identities and keeps them across failed retries', async (t) => {
  const { home } = fixture(t);
  const metadata = await readyTransfer();
  assert.equal((await publish(metadata)).ok, true);
  const addReference = async (nextId) => {
    await action('user-reference-init', { referenceId: nextId });
    assert.equal((await action('user-reference-materialize', { referenceId: nextId, sourceChatId, transferId, metadata })).ok, true);
    assert.equal((await action('user-reference-publish', { referenceId: nextId, manifest: { userId, sessions: [{ sourceChatId, ...metadata }] } })).ok, true);
  };
  await addReference('second-reference-1234');
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const sessionDir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', message: { content: 'question' } }) + '\n');
  const targetId = (newChatId, sourceReferenceId) => {
    const bytes = crypto.createHash('sha256').update(`weacon-user-reference-fork:${newChatId}:${sourceReferenceId}`).digest().subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  const newChatId = 'frozen-target-chat-1234';
  const selection = { sourceReferenceId: referenceId, targetReferenceId: targetId(newChatId, referenceId), userId, path: '/ignored/client-path' };
  const request = { operation: 'fork-native', taskId, chatId, sessionId, provider: 'claude-code', newChatId, newSessionId: '22222222-2222-4222-8222-222222222222', userReferenceMappings: [selection] };
  t.mock.method(fs.promises, 'link', async () => { throw new Error('injected native publish failure'); });
  assert.equal((await chatSessionTransfer(request)).ok, false);
  t.mock.restoreAll();
  await addReference('third-reference-1234');
  // Unknown/restarted retry must retain the receipt's original scope even if the source grew.
  const retried = await chatSessionTransfer({ ...request, userReferenceMappings: undefined });
  assert.equal(retried.ok, true, retried.error);
  assert.deepEqual(retried.result.userReferenceMappings.map((row) => row.sourceReferenceId), [referenceId]);
  assert.equal(retried.result.userReferenceMappings[0].targetReferenceId, selection.targetReferenceId);
  assert.equal(fs.existsSync(retried.result.userReferenceMappings[0].manifestPath), true);
  const root = path.dirname(path.dirname(retried.result.userReferenceMappings[0].manifestPath));
  assert.deepEqual(fs.readdirSync(root).filter((name) => name !== '.scope.json'), [selection.targetReferenceId]);

  const empty = await chatSessionTransfer({ ...request, newChatId: 'empty-frozen-chat-1234', newSessionId: '33333333-3333-4333-8333-333333333333', userReferenceMappings: [] });
  assert.equal(empty.ok, true, empty.error);
  assert.deepEqual(empty.result.userReferenceMappings, []);
  const invalid = await chatSessionTransfer({ ...request, newChatId: 'bad-frozen-chat-1234', newSessionId: '44444444-4444-4444-8444-444444444444', userReferenceMappings: [selection] });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /invalid fork user reference identity/);
  const mismatchChat = 'mismatch-frozen-chat-1234';
  const mismatch = await chatSessionTransfer({ ...request, newChatId: mismatchChat, newSessionId: '55555555-5555-4555-8555-555555555555', userReferenceMappings: [{ ...selection, targetReferenceId: targetId(mismatchChat, referenceId), userId: 'different-user' }] });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /fork user reference user mismatch/);

  const revokedChat = 'revoked-frozen-chat-1234';
  const revokedId = targetId(revokedChat, referenceId);
  assert.equal((await action('user-reference-cleanup', { chatId: revokedChat, referenceId: revokedId })).ok, true);
  const revoked = await chatSessionTransfer({ ...request, newChatId: revokedChat, newSessionId: '66666666-6666-4666-8666-666666666666', userReferenceMappings: [{ ...selection, targetReferenceId: revokedId }] });
  assert.equal(revoked.ok, false);
  assert.match(revoked.error, /cancelled or deleted/);
  assert.equal(fs.existsSync(path.join(root, '..', revokedChat, revokedId)), false);
});

test('legacy fork receipts freeze their first complete ready set before future source references appear', async (t) => {
  const { home } = fixture(t);
  const metadata = await readyTransfer();
  assert.equal((await publish(metadata)).ok, true);
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const sessionDir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', message: { content: 'question' } }) + '\n');
  const request = { operation: 'fork-native', taskId, chatId, sessionId, provider: 'claude-code', newChatId: 'legacy-frozen-chat-1234', newSessionId: '22222222-2222-4222-8222-222222222222' };
  t.mock.method(fs.promises, 'link', async () => { throw new Error('injected native publish failure'); });
  assert.equal((await chatSessionTransfer(request)).ok, false);
  t.mock.restoreAll();
  const nextId = 'late-reference-1234';
  await action('user-reference-init', { referenceId: nextId });
  await action('user-reference-materialize', { referenceId: nextId, sourceChatId, transferId, metadata });
  await action('user-reference-publish', { referenceId: nextId, manifest: { userId, sessions: [{ sourceChatId, ...metadata }] } });
  const retry = await chatSessionTransfer(request);
  assert.equal(retry.ok, true, retry.error);
  assert.deepEqual(retry.result.userReferenceMappings.map((row) => row.sourceReferenceId), [referenceId]);
});

test('an initially empty fork receipt stays empty when a lost response is retried after a new User reference', async (t) => {
  const { home } = fixture(t);
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const sessionDir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', message: { content: 'question' } }) + '\n');
  const request = { operation: 'fork-native', taskId, chatId, sessionId, provider: 'claude-code', newChatId: 'initial-empty-chat-1234', newSessionId: '22222222-2222-4222-8222-222222222222', userReferenceMappings: [] };
  t.mock.method(fs.promises, 'link', async () => { throw new Error('injected native publish failure'); });
  assert.equal((await chatSessionTransfer(request)).ok, false);
  t.mock.restoreAll();
  assert.equal((await publish(await readyTransfer())).ok, true);
  const retry = await chatSessionTransfer({ ...request, userReferenceMappings: undefined });
  assert.equal(retry.ok, true, retry.error);
  assert.deepEqual(retry.result.userReferenceMappings, []);
});


test('upgrading a legacy sealed ready fork normalizes missing User mappings to an empty immutable snapshot', async (t) => {
  const { home } = fixture(t);
  // A User reference added after the original fork must never join its old sealed snapshot.
  assert.equal((await publish(await readyTransfer())).ok, true);
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const newSessionId = '22222222-2222-4222-8222-222222222222';
  const newChatId = 'old-ready-fork-chat-1234';
  const provider = 'claude-code';
  const sessionDir = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'claude', 'projects', 'project');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', message: { content: 'new source state' } }) + '\n');
  const oldNative = JSON.stringify({ type: 'user', message: { content: 'old sealed state' } }) + '\n';
  const target = path.join(sessionDir, `${newSessionId}.jsonl`);
  fs.writeFileSync(target, oldNative);
  const oldResult = { chatId: newChatId, sessionId: newSessionId, snapshotVersion: 1, snapshotAt: '2026-10-01T00:00:00.000Z', resourceMappings: [] };
  const receiptFile = path.join(home, '.weacon', 'tmp', 'chat-session', newChatId, 'fork.json');
  fs.mkdirSync(path.dirname(receiptFile), { recursive: true });
  fs.writeFileSync(receiptFile, JSON.stringify({
    scope: JSON.stringify([chatId, newChatId, taskId, sessionId, newSessionId, provider]),
    state: 'ready', result: oldResult,
  }));
  const request = { operation: 'fork-native', taskId, chatId, sessionId, newChatId, newSessionId, provider, userReferenceMappings: [] };
  const recovered = await chatSessionTransfer(request);
  assert.equal(recovered.ok, true, recovered.error);
  assert.deepEqual(recovered.result, { ...oldResult, userReferenceMappings: [] });
  assert.equal(fs.readFileSync(target, 'utf8'), oldNative);
  const normalized = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  assert.deepEqual(normalized.userReferenceSelection, []);
  assert.deepEqual(normalized.result.userReferenceMappings, []);
  const retried = await chatSessionTransfer({ ...request, userReferenceMappings: undefined });
  assert.deepEqual(retried.result, recovered.result);
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree', '.weacon-context', 'user-sessions', newChatId)), false);
});
