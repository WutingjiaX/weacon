import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveRequirement, verifyRequirement } from '../../dev-orchestrator/scripts/requirements.mjs';
import { approvalCard, groupMessage, requirementMessage } from '../../dev-orchestrator/scripts/messages.mjs';
const config = {
  WEACON_ORCHESTRATOR_TEAM_ID: '55',
  WEACON_ORCHESTRATOR_DEVBOX_ID: 'runner-a',
  WEACON_ORCHESTRATOR_TASK_ID: 'root-task',
};
Object.assign(process.env, config);
const { checkSource, requireWriteAccess, SOURCE } = await import('../../dev-orchestrator/scripts/execution.mjs');

const scripts = new URL('../../dev-orchestrator/scripts/', import.meta.url);
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const taskId = 'root-task';
const group_id = 'oc_group';
const initiator_open_id = 'ou_starter';
const items = [1, 2].map(n => ({ agentId: n, devboxId: 'box-' + n, targetVersion: String(n).repeat(64),
  text: 'Check $HOME\n' + n + ' <at id=all></at>' }));
const meego_url = 'https://meego.feishu.cn/project/story/detail/81';
const alias = 'https://meego.larkoffice.com/project/story/detail/81/?from=group#chat';
const plan = { meego_url, requirement_name: 'CI 缓存', group_id, initiator_open_id, request_message_id: 'om_first', title: '修复 CI', background: '需求背景', items };

test('team 55 writes require the fixed Weacon source and ready root Task, without selecting another machine', () => {
  assert.equal(SOURCE, 'runner-a');
  const source = { ok: true, teamId: 55, sourceDevboxId: SOURCE, agents: [] };
  const ready = { devboxId: SOURCE, status: 'online', tasks: [{ taskId }] };
  for (const change of [{ ok: false }, { teamId: 12 }, { sourceDevboxId: undefined }, { sourceDevboxId: 'other-devbox' }]) {
    assert.throws(() => checkSource({ ...source, ...change }), /固定来源/);
  }
  const probe = (change) => requireWriteAccess(args => {
    if (args[0] === 'orchestrator') {
      assert.deepEqual(args, ['orchestrator', 'agents', '--team-id', '55']);
      return source;
    }
    assert.deepEqual(args, ['chat', 'targets', '--devbox', SOURCE]);
    return { ok: true, devboxes: [{ ...ready, ...change }, { ...ready, devboxId: 'other' }] };
  });
  probe({});
  for (const change of [{ status: 'offline' }, { tasks: [] }, { devboxId: 'other' }]) {
    assert.throws(() => probe(change), /已停止写操作/);
  }
});

test('group templates separate a scannable approval from verbatim instructions and summarize mixed receipts by owner', () => {
  const sample = { ...plan, biz_id: 'dev_test', title: '登录 IP 检测三端对齐',
    requirement: { id: 289, name: '登录 IP 检测', meegoUrl: meego_url, meegoSource: 'manual' },
    items: ['前端', '安卓', '后端'].map((label, i) => ({
      label, summary: '登录提示 ' + i, text: '【' + label + '】实际交付全文\n<at id=all></at> ' + i,
      workspaceMode: 'new', agentId: [77, 80, 76][i], agentName: label + '开发',
      ownerMemberId: i === 1 ? 2 : 1, ownerName: i === 1 ? 'mobile' : 'lead',
    })) };
  const draft = approvalCard(sample, 55);
  assert.equal(draft.header.template, 'blue');
  assert.match(draft.header.subtitle.content, /3 项任务.*2 位审批人/);
  const panel = draft.body.elements.find(e => e.tag === 'collapsible_panel');
  assert.equal(panel.expanded, false);
  const visible = JSON.stringify(draft.body.elements.filter(e => e !== panel));
  assert.doesNotMatch(visible, /实际交付全文|<at id=all>/);
  assert.equal(visible.match(/自动选机/g).length, 1);
  for (const task of sample.items) {
    assert.ok(panel.elements.some(e => e.text?.content === task.text));
    assert.ok(visible.includes(task.summary));
  }
  const approved = { operator_open_id: initiator_open_id, label: '发起人已同意', verdict: 'approve', time: '2026-12-14T10:28:18.043Z' };
  const results = ['pending_approval', 'cancelled', 'pending_approval'].map(status => ({ status }));
  const root = 'https://example.test/tasks?task=t&chat=c';
  const update = approvalCard(sample, 55, approved, results, root);
  assert.equal(update.header.template, 'orange');
  assert.match(update.header.subtitle.content, /2 项待机主审批.*1 项已取消/);
  assert.match(JSON.stringify(update), /2026-12-14 18:28 北京时间/);
  assert.doesNotMatch(JSON.stringify(update), /"tag":"button"|<at id=ou_starter>|T10:28/);
  const reply = groupMessage(sample, approved, results, root);
  assert.match(reply, /前端、后端.*lead/);
  assert.match(reply, /安卓.*已取消.*mobile/);
  assert.ok(reply.indexOf('安卓') < reply.indexOf('前端'));
  assert.ok(reply.includes('[总对话](' + root + ')'));
  assert.doesNotMatch(reply, /拒绝|未创建|ou_starter|实际交付全文/);
  assert.match(reply, /未说明取消原因/);
  assert.doesNotMatch(groupMessage(sample, approved, results.map(() => ({ status: 'succeeded' }))), /已验收/);
  const oversized = { ...sample, items: sample.items.map(item => ({ ...item, text: '正文'.repeat(2000) })) };
  const compact = approvalCard(oversized, 55, approved, results);
  assert.ok(!compact.body.elements.some(element => element.tag === 'collapsible_panel'));
  assert.match(compact.header.subtitle.content, /1 项已取消/);
  const hostile = { ...sample, items: [{ ...sample.items[0], label: '<at id=all>', summary: '[假链接](https:\/\/other.test)' }] };
  const safe = approvalCard(hostile, 55);
  assert.doesNotMatch(JSON.stringify(safe.body.elements.filter(e => e.tag === 'markdown')), /<at id=all>|other.test/);
  assert.doesNotMatch(requirementMessage({ ...sample.requirement, url: 'javascript:alert(1)' }), /javascript/);
});

function memoryJournal() {
  const records = new Map();
  return {
    read: key => records.get(key),
    once(key, value) {
      if (records.has(key)) return false;
      records.set(key, value);
      return true;
    },
  };
}

test('a confirmed primary item skips creation even after a lost import reply', () => {
  const store = memoryJournal();
  const requirements = [];
  let writes = 0;
  const cli = args => {
    if (args[1] === 'list') return { ok: true, teamId: 55, requirements, associationFields: [] };
    assert.equal(args[1], 'create');
    assert.equal(args[args.indexOf('--meego-url') + 1], meego_url);
    writes++;
    requirements.push({ id: 71, name: 'CI', meegoUrl: alias });
    return { ok: false, status: 'unknown' };
  };
  const input = { ...plan, meego_urls: [meego_url + '2', alias] };
  assert.throws(() => resolveRequirement(cli, 55, store, input), /回执未确认/);
  const requirement = resolveRequirement(cli, 55, store, input);
  assert.equal(requirement.id, 71);
  assert.equal(verifyRequirement(cli, 55, store, { requirement }), 71);
  assert.equal(writes, 1);
  assert.throws(() => verifyRequirement(cli, 55, store, {}), /重新发起审批/);
  assert.throws(() => resolveRequirement(cli, 55, store, { ...input, initiator_open_id: 'ou_other' }), /发起人/);
});

test('a new required team field can be supplied after rejection, while unknown responses freeze the write', () => {
  const store = memoryJournal();
  const writes = [];
  const cli = args => {
    if (args[1] === 'list') return { ok: true, teamId: 55, requirements: [],
      associationFields: writes.length ? [{ name: 'PRD', required: true }] : [] };
    writes.push(args);
    return writes.length === 1 ? { ok: false, requestId: args.at(-1),
      code: 'REQUIREMENT_FIELDS_REQUIRED', missingFields: ['associationValues.PRD'] } : { ok: false, status: 'unknown' };
  };
  assert.throws(() => resolveRequirement(cli, 55, store, plan), { missingFields: ['association_values.PRD'] });
  assert.throws(() => resolveRequirement(cli, 55, store, { ...plan, association_values: { PRD: 'doc' } }), /回执未确认/);
  assert.throws(() => resolveRequirement(cli, 55, store, { ...plan, association_values: { PRD: 'changed' } }), /回执未确认/);
  assert.equal(writes[0].at(-1), writes[1].at(-1));
  assert.ok(writes[1].includes('{"PRD":"doc"}'));
  assert.deepEqual(writes[2], writes[1]);
});

test('missing or ambiguous evidence cannot authorize an import or an unlinked dispatch', () => {
  const row = { id: 71, meegoUrl: meego_url };
  for (const response of [
    { teamId: 22, requirements: [] }, { nextCursor: 3, requirements: [] },
    { requirements: [{ id: 71 }] }, { requirements: [row, { id: 72, meegoUrl: alias }] },
  ]) {
    const cli = args => {
      assert.equal(args[1], 'list');
      return { ok: true, teamId: 55, ...response };
    };
    assert.throws(() => resolveRequirement(cli, 55, memoryJournal(), plan), /清单不完整|重复/);
  }
  const mismatch = args => args[1] === 'list' ? { ok: true, teamId: 55, requirements: [], associationFields: [] } :
    { ok: true, teamId: 55, requestId: args.at(-1), requirementId: 71, requirement: { id: 71, meegoUrl: meego_url + '2' } };
  assert.throws(() => resolveRequirement(mismatch, 55, memoryJournal(), plan), /回执与 Meego 工作项不匹配/);
});

test('Feishu orchestration runs the real CLI against a local broker and never sends to the root', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dev-orch-test-'));
  mkdirSync(join(home, '.weacon'));
  writeFileSync(join(home, '.weacon', 'agent-id'), SOURCE);
  for (const file of ['orchestrate.mjs', 'messages.mjs', 'requirements.mjs', 'execution.mjs']) {
    copyFileSync(new URL(file, scripts), join(home, file));
  }
  const script = join(home, 'orchestrate.mjs');
  const calls = [];
  let description = 'private capability';
  let shareDevices = true;
  let deviceFailure = false;
  let ownerChanged = false;
  let deviceChanged = false;
  let workspaceMode = 'new';
  let sourceDevboxId = SOURCE;
  let ready = true;
  const configuredItems = [77, 76].map(agentId => ({ agentId, text: '开发任务 ' + agentId }));
  let root;
  let delayReceipt = false;
  let mismatch = false;
  const receipts = new Map();
  let unavailable = false;
  let importTimeout = false;
  const requirements = [{ id: 60, name: 'Different project', meegoUrl: meego_url.replace('project', 'another') },
    { id: 61, name: 'Different type', meegoUrl: meego_url.replace('story', 'bug') }];
  const broker = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const input = body.input ?? body;
    calls.push(input);
    const { operation, cursor, requestId } = input;
    const index = cursor ? 1 : 0;
    const { agentId, devboxId, targetVersion } = items[index];
    const page = { ok: true, teamId: 55, nextCursor: index ? null : 1 };
    if (body.input) assert.equal(body.teamId, 55);
    let result;
    switch (operation) {
      case 'agents':
        result = { ...page, sourceDevboxId, agents: [
          { id: agentId, name: 'Agent ' + agentId, ownerName: 'Owner ' + agentId, workspaceMode: 'new',
            ownerMemberId: agentId, devboxes: shareDevices ? [{ devboxId, targetVersion }] : [] },
          { id: configuredItems[index].agentId, name: index ? '后端开发' : '前端开发', scope: 'team',
            ownerName: 'Owner', ownerMemberId: ownerChanged ? 30 : 20, workspaceMode,
            devboxes: shareDevices ? [{ devboxId, targetVersion }] : [] },
        ] };
        break;
      case 'list':
        result = deviceFailure ? { ok: false, error: '设备目录不可用' } :
          { ...page, devboxes: shareDevices ? [{ devboxId, name: devboxId, ownerName: 'Other', status: 'online', descriptionStatus: 'ready', description }] : [] };
        break;
      case 'targets':
        assert.equal(input.devboxId, SOURCE);
        result = { ok: true, devboxes: [{ devboxId: SOURCE, status: 'online', tasks: ready ? [{ taskId }] : [] }] };
        break;
      case 'create':
        root = { ok: true, status: 'accepted', taskId, requestId, devboxId: SOURCE, chatId: 'empty-root' };
        result = { ok: false, status: 'unknown' }; // committed but the initial response was lost
        break;
      case 'create-receipt': result = delayReceipt ? { ok: false, status: 'unknown' } : root; break;
      case 'requirement-create-from-url':
        if (importTimeout) {
          result = { ok: false, requestId, status: 'unknown' };
          break;
        }
        requirements.push({ id: 71, name: 'CI 缓存', meegoUrl: input.meegoUrl, meegoSource: 'manual' });
        result = { ok: true, requestId, teamId: 55, requirementId: 71, requirement: requirements.at(-1), existing: false };
        break;
      case 'requirement-list':
        result = unavailable ? { ok: false, error: '查询失败' } : { ok: true, teamId: 55, requirements, associationFields: [{ name: 'PRD', required: true }] };
        break;
      case 'plan-agent':
        assert.equal(input.requirementId, 71);
        assert.ok(!input.requestId && !input.text);
        result = { ok: true, teamId: 55, sourceDevboxId, agentConfigId: input.agentConfigId,
          approverName: 'Other', approverMemberId: 88, devboxName: input.devboxId, approvalVersion: (deviceChanged ? 'b' : 'a').repeat(64) };
        break;
      case 'dispatch-agent-planned':
        assert.equal(input.approvalVersion, 'a'.repeat(64));
        assert.equal(input.requirementId, 71);
        result = mismatch
          ? { ok: true, status: 'succeeded', agentConfigId: 999, chatUrl: 'wrong-chat' }
          : { ok: true, status: 'pending_approval', requestId, agentConfigId: input.agentConfigId };
        break;
      case 'receipt': {
        const sent = calls.find(c => c.requestId === requestId && c.operation.startsWith('dispatch-agent-'));
        result = { ok: true, status: 'running', requestId, agentConfigId: sent.agentConfigId, ...receipts.get(requestId) };
        break;
      }
      default: assert.fail('unexpected operation ' + operation);
    }
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => broker.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => broker.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  writeFileSync(join(home, 'weacon-agent'), '#!/bin/sh\nexec "$NODE_BIN" "$CLI" "$@"\n', { mode: 0o700 });
  const env = { ...config, HOME: home, PATH: home, NODE_BIN: process.execPath, CLI: cli, WEACON_TASK_CONTEXT_TOKEN: 'local-test',
    WEACON_CHAT_CREATION_TOKEN: 'test-turn', WEACON_AGENT_LOCAL_URL: 'http://127.0.0.1:' + broker.address().port };
  function run(cmd, input, expected = 0) {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [script, cmd], { env }, (error, stdout, stderr) => {
        try {
          assert.equal(error?.code ?? 0, expected, stderr + stdout);
          resolve(JSON.parse(stdout));
        } catch (e) { reject(e); }
      });
      child.stdin.end(JSON.stringify(input));
    });
  }
  async function post(input) {
    const { biz_id, card, requirement_id } = await run('prepare', input);
    assert.equal(requirement_id, 71);
    assert.match(card.body.elements[0].content, /Weacon 需求 #71/);
    assert.ok(card.body.elements.some(e => e.text?.content.includes('手填关联')));
    assert.ok(card.body.elements[0].content.includes(meego_url));
    const beforeSend = await run('status', { group_id, request_message_id: input.request_message_id });
    assert.equal(beforeSend.message_id, null);
    assert.deepEqual(beforeSend.draft, card);
    const values = card.body.elements.at(-1).columns.map(c => c.elements[0].behaviors[0].value);
    assert.deepEqual(values, ['approve', 'reject'].map(verdict => ({ kind: 'approval_card', biz_id, verdict })));
    assert.match(card.body.elements.at(-2).content, /<at id=ou_starter>/);
    assert.ok(!JSON.stringify(card).includes(description));
    const message_id = 'om_' + biz_id;
    await run('sent', { group_id, biz_id, message_id });
    return { group_id, message_id, operator_open_id: initiator_open_id, value: values[0] };
  }
  const writes = () => calls.filter(c => c.operation === 'create' || c.operation.startsWith('dispatch-agent-'));
  const imports = () => calls.filter(c => c.operation === 'requirement-create-from-url');
  const source = { group_id, initiator_open_id, request_message_id: plan.request_message_id };
  await run('requirement', source, 1);
  await run('requirement', { ...source, meego_urls: [alias, meego_url + '2'] }, 1);
  await run('requirement', { ...source, meego_url: 'https://untrusted.test/project/story/detail/81' }, 1);
  await run('requirement', { ...source, meego_urls: [meego_url], meego_url: meego_url + '2' }, 1);
  await run('requirement', { ...source, create_requirement: true }, 1);
  assert.equal(calls.length, 0);
  const selected = { ...source, meego_urls: [meego_url + '?from=group', alias] };
  unavailable = true;
  await run('requirement', selected, 1);
  assert.equal(imports().length, 0, 'lookup failure never means missing');
  unavailable = false;
  const missing = await run('requirement', selected, 1);
  assert.deepEqual(missing.missingFields, ['requirement_name', 'association_values.PRD']);
  assert.match(missing.groupMessage, /需求名称\n• PRD/);
  const blocked = { ...selected, request_message_id: 'om_blocked', requirement_name: 'Blocked', association_values: { PRD: 'doc' } };
  sourceDevboxId = 'another-source';
  assert.match((await run('requirement', blocked, 1)).error, /固定来源/);
  await run('discover', {}, 1);
  sourceDevboxId = SOURCE;
  ready = false;
  assert.match((await run('requirement', blocked, 1)).error, /停止写操作/);
  ready = true;
  assert.equal(imports().length, 0);
  importTimeout = true;
  await run('requirement', { ...selected, requirement_name: 'CI 缓存', requirement_description: '背景',
    association_values: { PRD: 'example' } }, 1);
  assert.equal((await run('status', source)).status, 'unconfirmed');
  importTimeout = false;
  const requirement = await run('requirement', { ...source, meego_url: alias });
  assert.equal(requirement.requirement_id, 71);
  assert.equal(requirement.existing, false);
  assert.match(requirement.groupMessage, /已创建需求/);
  assert.equal((await run('status', source)).status, 'requirement_ready');
  assert.deepEqual(imports().map(c => c.meegoUrl), [meego_url, meego_url]);
  assert.equal(new Set(imports().map(c => c.requestId)).size, 1);
  assert.deepEqual(imports()[0], imports()[1]);
  assert.equal(imports()[0].name, 'CI 缓存');
  assert.equal(imports()[0].description, '背景');
  assert.deepEqual(imports()[0].associationValues, { PRD: 'example' });
  assert.equal(imports()[0].requestId, requirement.requirementRequestId);
  assert.equal(writes().length, 0);
  await run('prepare', { ...plan, meego_url: meego_url + '2' }, 1);
  await run('prepare', { ...plan, request_message_id: 'om_unlinked', meego_url: undefined }, 1);
  const event = await post({ ...plan, meego_url: undefined, requirement_id: requirement.requirement_id,
    items: items.map((item, i) => ({ ...item, label: i ? '后端' : '前端', summary: '调整提示' })) });
  assert.deepEqual(calls.slice(-8).map(c => c.operation), ['agents', 'agents', 'list', 'list', 'targets', 'requirement-list', 'plan-agent', 'plan-agent']);
  assert.equal((await run('prepare', plan)).duplicate, true);
  await run('callback', { ...event, operator_open_id: 'ou_ineligible' }, 1);
  await run('callback', { ...event, message_id: 'om_other' }, 1);
  await run('callback', { ...event, group_id: 'oc_other' }, 1);
  await run('callback', { ...event, value: { ...event.value, decision: 'approve' } }, 1);
  const key = { group_id, biz_id: event.value.biz_id };
  await run('recover', key, 1);
  assert.equal(writes().length, 0);
  const results = await Promise.all([run('callback', event), run('callback', event)]);
  assert.equal(results.filter(r => r.duplicate).length, 1);
  const final = results.find(r => r.card);
  assert.match(final.groupMessage, /前端.*待机主审批.*Other/);
  assert.equal(final.items[0].ownerName, 'Other');
  assert.equal(final.items[0].agentOwnerName, 'Owner ' + items[0].agentId);
  assert.ok(!JSON.stringify(final.card).includes('button'));
  assert.deepEqual(final.items.map(i => i.status), ['pending_approval', 'pending_approval']);
  assert.equal(writes().length, 3);
  const [create, ...dispatched] = writes();
  assert.equal(create.task, taskId);
  assert.equal(create.title, plan.title);
  assert.equal(create.devboxId, SOURCE);
  assert.equal(new Set(writes().map(w => w.requestId)).size, 3);
  assert.deepEqual(dispatched.map(({ agentConfigId: agentId, devboxId, targetVersion, text, parentChatId }) =>
    ({ agentId, devboxId, targetVersion, text, parentChatId })), items.map(i => ({ ...i, parentChatId: 'empty-root' })));
  assert.deepEqual((await run('status', key)).items.map(i => i.status), ['running', 'running']);
  await run('recover', key);
  assert.equal(writes().length, 3);
  receipts.set(dispatched[1].requestId, { status: 'succeeded', taskId: 'existing', chatId: 'first-chat', devboxId: items[1].devboxId });
  const followUp = await post({ ...plan, meego_url: undefined, request_message_id: 'om_more', parent_biz_id: key.biz_id, items: [items[1]] });
  mismatch = true;
  const extra = await run('callback', followUp);
  assert.equal(extra.rootChatId, final.rootChatId);
  assert.ok(!JSON.stringify(extra).includes('wrong-chat'));
  assert.equal(extra.items[0].status, 'running');
  assert.ok(extra.items[0].started.observedAt);
  mismatch = false;
  assert.equal(writes().length, 4);
  assert.equal(writes().at(-1).parentChatId, final.rootChatId);
  assert.equal(writes().at(-1).operation, 'dispatch-agent-planned');
  assert.equal(writes().at(-1).taskId, 'existing');
  assert.equal(writes().at(-1).fromRequestId, dispatched[1].requestId);
  assert.equal(extra.items[0].round, 2);
  assert.equal(extra.items[0].fromChatId, 'first-chat');
  assert.equal(extra.items[0].workspaceMode, 'reuse');
  assert.match(JSON.stringify(extra.card), /复用 Task existing/);
  assert.equal(extra.requirement_id, 71);
  const independent = { ...plan, items: items.map(item => ({ ...item, newTaskReason: '独立分支验收' })) };
  const declined = await post({ ...independent, request_message_id: 'om_no' });
  const rejection = await run('callback', { ...declined, value: { ...declined.value, verdict: 'reject' } });
  assert.ok(!JSON.stringify(rejection.card).includes('button'));
  assert.equal((await run('callback', declined)).outcome.verdict, 'reject');
  const changed = await post({ ...independent, request_message_id: 'om_changed' });
  description = 'different';
  assert.match((await run('callback', changed, 1)).error, /说明已变化/);
  assert.equal(writes().length, 4);
  const interrupted = await post({ ...independent, request_message_id: 'om_delayed' });
  delayReceipt = true;
  const pending = await run('callback', interrupted, 1);
  assert.deepEqual(pending.items.map(i => i.status), ['not_submitted', 'not_submitted']);
  delayReceipt = false;
  const lookup = { group_id, biz_id: interrupted.value.biz_id };
  assert.equal((await run('status', lookup)).rootChatId, root.chatId);
  assert.equal(writes().length, 5);
  await run('recover', lookup);
  assert.equal(writes().length, 7);
  assert.equal(writes().filter(w => w.operation === 'create').length, 2);

  const reused = await run('requirement', { ...source, request_message_id: 'om_reuse', meego_url: alias });
  assert.match(reused.groupMessage, /已复用需求/);
  assert.equal(reused.existing, true);
  assert.equal(reused.requirement_id, 71);
  const explicit = await run('requirement', { ...source, request_message_id: 'om_existing', requirement_id: 71 });
  assert.equal(explicit.meego_url, meego_url);
  await run('prepare', { ...plan, request_message_id: 'om_diff', parent_biz_id: key.biz_id, requirement_id: 72 }, 1);
  await run('prepare', { ...plan, request_message_id: 'om_diff_item', parent_biz_id: key.biz_id, meego_url: meego_url + '2' }, 1);
  const auto = { ...plan, request_message_id: 'om_auto', items: configuredItems };
  shareDevices = false;
  const start = calls.length;
  const directory = await run('discover', {});
  assert.equal(directory.rootReady, true);
  assert.deepEqual(directory.devboxes, []);
  assert.ok(directory.agents.every(a => a.devboxes.length === 0));
  const automatic = await post(auto);
  const autoKey = { group_id, biz_id: automatic.value.biz_id };
  const draft = (await run('status', autoKey)).draft;
  assert.match(JSON.stringify(draft), /自动选机/);
  assert.match(JSON.stringify(draft), /机主 Other 审批/);
  assert.doesNotMatch(JSON.stringify(draft), /undefined|Owner 审批|approvalVersion/);
  assert.equal(writes().length, 7);
  const accepted = await run('callback', automatic);
  assert.deepEqual(accepted.items.map(i => [i.agentId, i.workspaceMode, i.status]),
    [[77, 'new', 'pending_approval'], [76, 'new', 'pending_approval']]);
  const batch = calls.slice(start);
  assert.ok(!batch.some(c => c.operation === 'list'));
  assert.deepEqual(batch.filter(c => c.operation === 'create').map(c => c.devboxId), [SOURCE]);
  const sent = batch.filter(c => c.operation === 'dispatch-agent-planned');
  assert.deepEqual(sent.map(c => c.agentConfigId), [77, 76]);
  for (const c of sent) {
    assert.ok(!('devboxId' in c) && !('targetVersion' in c));
    assert.equal(c.parentChatId, 'empty-root');
    assert.equal(c.requirementId, 71);
  }
  await run('recover', autoKey);
  assert.equal(writes().length, 10);
  const localHistory = { group_id, requirement_id: 71 };
  assert.ok((await run('history', localHistory)).plans.some(p => p.biz_id === autoKey.biz_id));
  assert.deepEqual((await run('history', { ...localHistory, group_id: 'oc_other' })).plans, []);
  assert.deepEqual((await run('history', { ...localHistory, requirement_id: 72 })).plans, []);
  const warning = { ...auto, request_message_id: 'om_warning', items: [{ agentId: 77, text: '调整 warning 样式' }] };
  assert.match((await run('prepare', warning, 1)).error, /parent_biz_id/);
  warning.parent_biz_id = autoKey.biz_id;
  assert.match((await run('prepare', warning, 1)).error, /running/);
  receipts.set(sent[0].requestId, { status: 'succeeded' });
  const warningCard = await post(warning);
  const warningKey = { group_id, biz_id: warningCard.value.biz_id };
  const warningDraft = (await run('status', warningKey)).draft;
  assert.match(JSON.stringify(warningDraft), /复用 原派单/);
  assert.doesNotMatch(JSON.stringify(warningDraft), /自动选机|新建 Task/);
  const warningResult = await run('callback', warningCard);
  assert.equal(warningResult.items[0].fromRequestId, sent[0].requestId);
  assert.equal(writes().length, 11);
  assert.equal(writes().at(-1).operation, 'dispatch-agent-planned');
  assert.equal(writes().at(-1).fromRequestId, sent[0].requestId);
  assert.equal(writes().at(-1).parentChatId, sent[0].parentChatId);
  assert.equal(writes().at(-1).taskId, undefined);
  assert.equal(writes().at(-1).devboxId, undefined);
  await run('recover', warningKey);
  assert.equal(writes().length, 11);
  receipts.set(sent[1].requestId, { status: 'succeeded' });
  const api = await post({ ...auto, parent_biz_id: warningKey.biz_id, request_message_id: 'om_api', items: [configuredItems[1]] });
  await run('callback', api);
  assert.equal(writes().at(-1).fromRequestId, sent[1].requestId);
  assert.equal(writes().length, 12);
  await run('prepare', { ...plan, request_message_id: 'om_pinned_missing' }, 1);
  workspaceMode = 'bound';
  shareDevices = true;
  deviceFailure = true;
  assert.match((await run('discover', {})).deviceWarning, /仍可按 Agent 配置派单/);
  const bound = await post({ ...auto, request_message_id: 'om_bound', items: [configuredItems[0]] });
  const boundResult = await run('callback', bound);
  assert.match(JSON.stringify(boundResult.card), /已绑定/);
  assert.equal(boundResult.items[0].workspaceMode, 'bound');
  assert.ok(!('devboxId' in writes().at(-1)));
  const moved = await post({ ...auto, request_message_id: 'om_device_change' });
  deviceChanged = true;
  assert.match((await run('callback', moved, 1)).error, /目标 DevBox 或审批人已变化/);
  deviceChanged = false;
  const ownerChange = await post({ ...auto, request_message_id: 'om_owner_change' });
  ownerChanged = true;
  assert.match((await run('callback', ownerChange, 1)).error, /配置负责人/);
  ownerChanged = false;
  const modeChange = await post({ ...auto, request_message_id: 'om_mode_change' });
  workspaceMode = 'new';
  assert.match((await run('callback', modeChange, 1)).error, /工作区模式/);
  deviceFailure = false;
  assert.equal(writes().length, 14);
  const linkPlan = await post({ ...independent, request_message_id: 'om_meego', meego_url: alias });
  assert.equal(imports().length, 2, 'existing links skip the create command');
  requirements.at(-1).meegoUrl = meego_url + '2';
  const stale = await run('callback', linkPlan, 1);
  assert.match(stale.error, /不匹配/);
  assert.equal(writes().length, 14, 'a changed requirement blocks root creation and dispatch');
  assert.ok(writes().filter(c => c.operation !== 'create').every(c => c.requirementId === 71));
  assert.equal(imports().length, 2, 'approval and recovery never import a requirement');
});
