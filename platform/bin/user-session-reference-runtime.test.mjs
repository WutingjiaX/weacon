import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(modules, globals = {}) {
  const source = fs.readFileSync(new URL('../module/tasks/user-session-reference-runtime.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', ...Object.keys(globals), code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `Missing mock ${name}`);
    return modules[name];
  }, ...Object.values(globals));
  return exports;
}

test('candidate acceptance can prepare leased references before cutover while retired releases remain inactive', async () => {
  for (const releaseId of ['candidate', 'retired']) {
    let claims = 0;
    const api = load({
      'server-only': {}, 'node:fs': { default: { readFileSync: () => JSON.stringify({ live: { id: 'live' }, candidate: { id: 'candidate' } }) } },
      '../agents/registry': {}, './chat-session-transfer': {}, './user-session-reference-sources': {}, './user-session-references': {},
      '../rds/schema': { userSessionReferenceSchemaAvailable: async () => true },
      './user-session-reference-store': {
        expireUnusedUserSessionReferences: async () => {}, listUserSessionReferenceTransferCleanup: async () => [],
        listUserSessionReferenceCleanup: async () => [], claimUserSessionReference: async () => { claims += 1; return null; },
      },
    }, { globalThis: {}, process: { env: { NODE_ENV: 'production', WEACON_RELEASE_ID: releaseId, WEACON_PLATFORM_RUNTIME_STATE: 'state' } },
      setInterval: () => ({ unref() {} }) });
    api.startUserSessionReferenceRuntime();
    await new Promise(setImmediate);
    assert.equal(claims, releaseId === 'candidate' ? 1 : 0);
  }
});
function fixture(options = {}) {
  const ref = { id: 'reference', target_agent_id: 'target-agent', target_task_id: 'target-task', target_chat_id: 'target-chat',
    requirement_id: 7, actor_sso_id: 'actor', user_id: 'alice', user_name: 'Alice', status: 'preparing', lease_token: 'lease-old' };
  const current = { ...ref };
  const source = { chatId: 'source-chat', taskId: 'source-task', agentId: 'source-agent', ownerSsoId: 'alice',
    sessionId: 'session', provider: 'codex', title: 'Title' };
  const session = { reference_id: ref.id, source_chat_id: source.chatId, source_task_id: source.taskId,
    source_agent_id: source.agentId, session_id: source.sessionId, transfer_id: 'transfer', status: 'pending',
    provider: 'codex', title: 'Title', byte_size: null, sha256: null, snapshot_at: null };
  const events = [];
  const shared = { ref, current, source, session, events };
  let sourceQueries = 0;
  const modules = {
    'server-only': {}, 'node:fs': { default: fs }, '../rds/schema': { userSessionReferenceSchemaAvailable: async () => true },
    '../agents/registry': { dispatchAction: async (_agent, action) => {
      events.push(action.payload.operation);
      await options.onAction?.(action.payload, shared);
      if (options.pendingAction === action.payload.operation) return { ok: true, status: 202, body: { ok: true, status: 'running' } };
      return { ok: true, status: 200, body: { ok: true, result: {} } };
    } },
    './chat-session-transfer': {
      downloadChatSession: async (input) => {
        events.push('download');
        await input.assertActive();
        await options.onDownload?.(input, shared);
        await input.assertActive();
        return { byteSize: 10, sha256: 'checksum', snapshotAt: new Date().toISOString(), provider: 'codex' };
      },
      cleanupChatSessionTransfer: async (agent, transfer, revoke) => {
        events.push(`cleanup:${agent}:${transfer}`);
        await options.onCleanup?.(agent, transfer, shared, revoke);
      },
    },
    './user-session-reference-sources': { listUserSessionReferenceCandidates: async () => {
      sourceQueries += 1;
      return options.sourceDeleted && sourceQueries > 1 ? [] : [{ userId: 'alice', sources: [source] }];
    } },
    './user-session-references': {
      userReferenceActorIds: async () => ['actor'],
      userReferenceContext: async () => ({ task: { task_id: ref.target_task_id, agent_id: ref.target_agent_id, requirement_id: ref.requirement_id } }),
      requireUserReferenceCapability: async () => {},
    },
    './user-session-reference-store': {
      getUserSessionReference: async () => ({ ...current }),
      renewUserSessionReferenceLease: async (_id, token) => current.lease_token === token,
      listUserSessionReferenceSessions: async () => [{ ...session }],
      updateUserSessionReferenceSession: async (_id, _source, token, snapshot) => {
        if (current.lease_token !== token || current.status !== 'preparing') return false;
        Object.assign(session, { status: 'ready', byte_size: snapshot.byteSize, sha256: snapshot.sha256, snapshot_at: snapshot.snapshotAt });
        events.push('snapshot-recorded');
        return true;
      },
      markUserSessionReferenceTransferCleaned: async () => { events.push('transfer-cleaned'); },
      markUserSessionReferenceReady: async (_id, token) => {
        if (current.lease_token !== token || current.status !== 'preparing') return false;
        current.status = 'ready'; events.push('ready'); return true;
      },
      failUserSessionReference: async (_id, token, error) => {
        if (current.lease_token !== token || current.status !== 'preparing') return false;
        Object.assign(current, { status: 'failed', error }); events.push('failed'); return true;
      },
      markUserSessionReferenceDeleted: async (_id, token) => {
        if (current.lease_token !== token) return false;
        current.status = 'deleted'; events.push('deleted'); return true;
      },
    },
  };
  return { ...shared, api: load(modules) };
}

test('large transfer cancellation stops before materialization and preserves persistent deleting state', async () => {
  const f = fixture({ onDownload: async (_input, { current }) => {
    // Represents a source deletion or consumer cancellation committed between chunks.
    current.status = 'deleting'; current.lease_token = null;
  } });
  await f.api.prepareClaimedUserSessionReference(f.ref);
  assert.equal(f.current.status, 'deleting');
  assert.equal(f.events.includes('user-reference-materialize'), false);
  assert.equal(f.events.includes('user-reference-publish'), false);
  assert.equal(f.events.includes('ready'), false);
});

test('source deletion immediately before publish invalidates the bundle and schedules failed cleanup', async () => {
  const f = fixture({ sourceDeleted: true });
  await f.api.prepareClaimedUserSessionReference(f.ref);
  assert.equal(f.current.status, 'failed');
  assert.match(f.current.error, /来源会话已失效/);
  assert.equal(f.events.includes('user-reference-materialize'), true);
  assert.equal(f.events.includes('user-reference-publish'), false);
});

test('cleanup outage retains metadata for a later lease and only marks deleted after all agent caches are removed', async () => {
  let offline = true;
  const f = fixture({ onCleanup: async (agent) => { if (offline && agent === 'source-agent') throw new Error('offline'); } });
  f.ref.status = 'deleting'; f.current.status = 'deleting';
  await assert.rejects(f.api.cleanupClaimedUserSessionReference(f.ref), /offline/);
  assert.equal(f.current.status, 'deleting');
  assert.equal(f.events.includes('deleted'), false);
  assert.ok(f.events.includes('cleanup:target-agent:transfer'), 'an offline source must not prevent cleanup of the reachable target');
  offline = false;
  await f.api.cleanupClaimedUserSessionReference(f.ref);
  assert.equal(f.current.status, 'deleted');
  assert.deepEqual(f.events.slice(-3), ['cleanup:source-agent:transfer', 'cleanup:target-agent:transfer', 'deleted']);
});

test('unsupported source revocation retains the index while still revoking target uploads', async () => {
  const f = fixture({ onCleanup: async (agent, _transfer, _shared, revoke) => {
    assert.equal(revoke, true);
    if (agent === 'source-agent') throw new Error('upgrade required for permanent revocation');
  } });
  f.ref.status = 'deleting'; f.current.status = 'deleting';
  await assert.rejects(f.api.cleanupClaimedUserSessionReference(f.ref), /upgrade required/);
  assert.equal(f.current.status, 'deleting');
  assert.equal(f.events.includes('deleted'), false);
  assert.ok(f.events.includes('cleanup:target-agent:transfer'));
});

test('consumer outage does not prevent source and target transfer revocation or erase the cleanup index', async () => {
  const f = fixture({ onAction: async ({ operation }) => { if (operation === 'user-reference-cleanup') throw new Error('consumer offline'); } });
  f.ref.status = 'deleting'; f.current.status = 'deleting';
  await assert.rejects(f.api.cleanupClaimedUserSessionReference(f.ref), /consumer offline/);
  assert.ok(f.events.includes('cleanup:source-agent:transfer'));
  assert.ok(f.events.includes('cleanup:target-agent:transfer'));
  assert.equal(f.events.includes('deleted'), false);
});

test('reclaimed worker recovers a publication whose Agent acknowledgement preceded a Platform restart', async () => {
  const f = fixture();
  // Native bundle and per-source metadata were published, while row still says preparing.
  Object.assign(f.session, { status: 'ready', byte_size: 10, sha256: 'checksum', snapshot_at: new Date().toISOString() });
  await f.api.prepareClaimedUserSessionReference(f.ref);
  assert.equal(f.current.status, 'ready');
  assert.equal(f.events.includes('download'), false);
  assert.equal(f.events.includes('user-reference-publish'), true);
  assert.equal(f.events.includes('user-reference-cleanup'), false);
});

test('old worker losing its lease after publication cannot tombstone the new worker bundle', async () => {
  const f = fixture({ onAction: async ({ operation }, { current }) => {
    if (operation === 'user-reference-publish') {
      current.lease_token = 'lease-new';
      current.status = 'ready';
    }
  } });
  await f.api.prepareClaimedUserSessionReference(f.ref);
  assert.equal(f.current.status, 'ready');
  assert.equal(f.events.includes('user-reference-cleanup'), false);
});

test('an accepted WS publication cannot mark an unfinished User bundle ready', async () => {
  const f = fixture({ pendingAction: 'user-reference-publish' });
  await f.api.prepareClaimedUserSessionReference(f.ref);
  assert.equal(f.current.status, 'failed');
  assert.match(f.current.error, /尚未确认完成/);
  assert.equal(f.events.includes('ready'), false);
});

test('an accepted WS cleanup cannot discard the durable transfer cleanup index', async () => {
  const f = fixture({ pendingAction: 'user-reference-cleanup' });
  f.ref.status = 'deleting'; f.current.status = 'deleting';
  await assert.rejects(f.api.cleanupClaimedUserSessionReference(f.ref), /尚未确认完成/);
  assert.equal(f.current.status, 'deleting');
  assert.equal(f.events.includes('deleted'), false);
});
