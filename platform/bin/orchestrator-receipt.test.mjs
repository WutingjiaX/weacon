import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalCard, groupMessage } from '../../dev-orchestrator/scripts/messages.mjs';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const requestId = '12345678-1234-4234-8234-123456789abc';
const row = { status: 'sent', decision: 'approve', request_id: requestId, agent_config_id: 80,
  team_id: 55, actor_sso_id: 'caller', target_owner_sso_id: 'owner', source_agent_id: 'source', chat_id: '' };
const grant = { source: { teamId: 55, actorSsoId: 'caller', agentId: 'source' }, configId: 80, ownerSsoId: 'owner', requirementId: 290 };
const dispatch = { status: 'succeeded', grant, taskId: 'task', chatId: 'child', devboxId: 'private-box' };
const base = 'https://weacon.example.test/custom';
const root = base + '/tasks?task=parent&chat=root';
const child = base + '/tasks?task=task&chat=child';

function fixture(current = dispatch) {
  const load = groupInitializationLoader({
    'module/analytics/bot-links': {}, 'module/rds': {}, 'module/rds/schema': {}, 'module/lark/config': {},
    'module/tasks/chat-operation-requests': {}, 'module/user-bot-gateway/card-elements': {},
    'module/team-digital-employees/orchestrator-access': {},
    'module/tasks/agent-task-dispatch': { readOrchestratorAgentDispatch: async () => current },
    'module/team-digital-employees/orchestrator-agent-access': { canReadAgentReceiptChat: async () => true },
  });
  return load('module/team-digital-employees/orchestrator-approvals.ts').orchestratorAgentApprovalReceipt;
}

test('same-owner receipts retain the device and public fields only, including on dispatch failure', async () => {
  const same = { ...row, actor_sso_id: 'owner' };
  const result = await fixture()(same);
  assert.deepEqual(result, { statusCode: 200, body: {
    ok: true, requestId, agentConfigId: 80, status: 'succeeded', taskId: 'task', chatId: 'child',
    devboxId: 'private-box', chatUrl: '/tasks?task=task&chat=child',
  } });
  const failed = await fixture({ ...dispatch, status: 'failed' })(same);
  assert.equal(failed.statusCode, 409);
  assert.equal(failed.body.ok, false);
  assert.equal(failed.body.chatUrl, result.body.chatUrl);
});

test('an Agent creator cannot discover another owner’s private DevBox from a dispatch receipt', async () => {
  const approvalDevice = { ownerSsoId: 'peer', devboxId: dispatch.devboxId, ownerName: 'Peer', memberId: 7, agentOnly: true };
  const receipt = fixture({ ...dispatch, grant: { ...grant, ownerSsoId: row.actor_sso_id, approvalDevice } });
  const result = await receipt({ ...row, target_owner_sso_id: 'peer' });
  assert.equal(result.body.chatId, dispatch.chatId);
  assert.equal(result.body.approverName, 'Peer');
  assert.ok(!('devboxId' in result.body));
});

test('cross-owner discovery requires the original approved grant and a created Chat', async () => {
  const receipt = fixture();
  const visible = (await receipt(row)).body;
  assert.equal(visible.chatUrl, '/tasks?task=task&chat=child');
  assert.ok(!('devboxId' in visible) && !('grant' in visible));
  for (const mismatch of [{ decision: null }, { actor_sso_id: 'other' }, { team_id: 56 },
    { chat_id: 'other' }, { source_agent_id: 'other' }, { agent_config_id: 81 }, { target_owner_sso_id: 'other' }]) {
    const { body } = await receipt({ ...row, ...mismatch });
    assert.equal(body.chatLinkError.code, 'CHAT_LINK_RESTRICTED');
    assert.equal(body.status, 'succeeded');
    assert.ok(!('chatUrl' in body) && !('chatId' in body) && !('taskId' in body) && !('devboxId' in body));
  }
  const preparing = await fixture({ ...dispatch, status: 'initializing', chatId: null })(row);
  assert.equal(preparing.body.chatLinkError, undefined);
  assert.equal(preparing.body.taskId, undefined);
});

test('owning the execution machine does not confer access to the Agent account’s private Chat', async () => {
  const approvalDevice = { ownerSsoId: 'caller', devboxId: 'private-box', ownerName: 'Device owner', memberId: 7 };
  const receipt = fixture({ ...dispatch, grant: { ...grant, approvalDevice } });
  const visible = (await receipt({ ...row, target_owner_sso_id: 'caller' })).body;
  assert.equal(visible.approverName, 'Device owner');
  assert.ok(!('devboxId' in visible));
  const restricted = (await receipt({ ...row, target_owner_sso_id: 'caller', decision: null })).body;
  assert.equal(restricted.chatLinkError.code, 'CHAT_LINK_RESTRICTED');
  assert.ok(!('chatUrl' in restricted));
});

test('group progress and cards show only matching child links and provide a fallback for old and restricted receipts', () => {
  const plan = { title: '验收', background: '回执', items: [{ text: '开发', ownerName: 'Mobile', agentId: 80 }] };
  const approved = { verdict: 'approve', operator_open_id: 'ou_approver', label: '已同意' };
  const render = result => [
    groupMessage(plan, approved, [result], root, true),
    JSON.stringify(approvalCard(plan, 55, approved, [result], root)),
  ];
  const legacy = { requestId, status: 'succeeded' };
  const visible = { ...legacy, chatId: 'child', taskId: 'task', chatUrl: child };
  for (const output of render(visible)) {
    assert.ok(output.includes('[查看对话](' + child + ')'));
    assert.ok(!output.includes(requestId));
  }
  for (const result of [legacy, { ...visible, chatUrl: child.replace('child', 'previous') },
    { ...visible, chatUrl: child.replace('weacon.', 'other.') }, { ...visible, chatUrl: child + '&chat=other' },
    { ...visible, chatLinkError: { code: 'CHAT_LINK_RESTRICTED' } }]) {
    for (const output of render(result)) {
      assert.ok(output.includes('Mobile') && output.includes(requestId) && output.includes('索取对话链接'));
      assert.equal(output.includes('链接受限'), Boolean(result.chatLinkError));
      assert.ok(!output.includes('[查看对话]'));
    }
  }
  for (const output of render({ requestId, status: 'pending_approval' })) assert.ok(!output.includes(requestId));
});
