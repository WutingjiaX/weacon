import assert from 'node:assert/strict';
import test from 'node:test';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

test('history snapshots keep the workspace choice but omit the raw instruction, grant and source identifiers', () => {
  const { approvalDisplay } = groupInitializationLoader()('module/team-digital-employees/approval-display.ts');
  const input = {
    kind: 'agent', text: 'private instruction', targetLabel: 'private original label',
    grant: { source: { actorSsoId: 'private identity' }, workspace: { taskId: 'private task' },
      requirementId: 17, shareRevision: 'private revision' },
    cardContext: { agentName: 'Example', agentScope: 'team', ownerName: 'private owner', taskName: 'Fix' },
  };
  const info = approvalDisplay(input);
  assert.equal(info.workspace, 'reuse');
  assert.equal(info.requirementId, 17);
  assert.equal(info.agentScope, 'team');
  assert.equal(approvalDisplay({ ...input, grant: {}, cardContext: undefined }).workspace, 'unknown');
  assert.doesNotMatch(JSON.stringify(info), /private/);
  assert.doesNotMatch(JSON.stringify(approvalDisplay({ ...input, kind: 'chat' })), /private/);
});

test('failed card updates retry only the original message, without dispatching again or retaining the input', async () => {
  const row = { id: 'approval', message_id: 'om_original', decision: 'approve', decidedMs: 1700000000000, card_sync_attempts: 0 };
  const attempts = [];
  const updates = [];
  const { syncApprovalCards, withApprovalLink } = groupInitializationLoader({
    'module/rds': {
      queryWeaconRows: async () => [row],
      executeWeacon: async (sql, args) => { updates.push({ sql, args }); return { affectedRows: 1 }; },
    },
    'module/lark/messages': {
      updateCardMessage: async (id, card) => {
        attempts.push({ id, card });
        if (attempts.length === 1) throw new Error('unavailable');
      },
    },
    'module/analytics/bot-links': { publicApprovalUrl: id => `https://example.test/approvals?approval=${id}` },
    'module/team-digital-employees/orchestrator-approvals': { fitsCard: () => false },
  })('module/team-digital-employees/approval-card-sync.ts');
  const original = { body: { elements: [{ tag: 'div' }, { tag: 'column_set' }] } };
  assert.equal(withApprovalLink(row.id, original), original, 'the optional link cannot displace an oversized instruction');
  await syncApprovalCards();
  assert.match(updates.at(-1).sql, /DATE_ADD/);
  row.card_sync_attempts++;
  await syncApprovalCards();
  assert.equal(attempts[0].id, row.message_id);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.match(JSON.stringify(attempts[0]), /已同意/);
  assert.doesNotMatch(JSON.stringify(attempts), /callback|orchestratorApprovalId/);
  assert.match(updates.at(-1).sql, /card_sync_at = NULL/);
});

const receipts = groupInitializationLoader({
  'module/rds': {}, 'module/rds/schema': {}, 'module/tasks/registry': {}, 'module/tasks/providers': {},
})('module/team-digital-employees/approval-progress.ts');

test('Agent delivery does not rewrite an execution outcome when the workspace later becomes unavailable', () => {
  const queue = { dispatched_at: null, completed_at: null };
  const progress = (status, overrides = {}) => receipts.agentProgress('failed', { ...queue, status, ...overrides });
  assert.deepEqual(progress('succeeded'), { dispatch: 'accepted', execution: 'succeeded' });
  assert.deepEqual(progress('cancelled'), { dispatch: 'cancelled' });
  assert.deepEqual(progress('dispatch_unknown'), { dispatch: 'unknown' });
  assert.deepEqual(progress('failed', { dispatched_at: 'sent' }), { dispatch: 'failed' });
  assert.deepEqual(progress('failed', { completed_at: 'done' }), { dispatch: 'accepted', execution: 'failed' });
});

test('queue cancellation respects uncertain delivery and authoritative execution callbacks', () => {
  const cancelled = { status: 'cancelled', dispatched_at: null };
  const op = { status: 'queued', http_status: 202, result_json: { status: 'queued', ok: true, queueDeliveryTracking: 1 } };
  assert.equal(receipts.chatProgress(op, cancelled).dispatch, 'cancelled');
  op.result_json.dispatchAttemptedActionId = 'started';
  assert.equal(receipts.chatProgress(op, cancelled).dispatch, 'unknown');
  assert.equal(receipts.chatProgress(op, { ...cancelled, status: 'dispatch_unknown' }).dispatch, 'unknown');
  op.status = 'accepted';
  op.result_json.executionStatusSource = 'callback';
  op.result_json.executionStatus = 'succeeded';
  assert.deepEqual(receipts.chatProgress(op, cancelled), { dispatch: 'accepted', execution: 'succeeded' });
  op.result_json.executionStatus = 'interrupted';
  assert.deepEqual(receipts.chatProgress(op, null), { dispatch: 'accepted', execution: 'cancelled' });
});
