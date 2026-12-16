import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';

const id = 'a63d3121-f250-4342-839a-ff83e0071558';
const deadline = Date.parse('2026-12-14T16:30:00Z');

function fixture(base = 'https://weacon.example.test/custom/') {
  // Exercise the real link builder without reading a live release's environment.
  const source = readFileSync(new URL('../module/analytics/bot-links.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const links = {};
  new Function('exports', 'require', 'process', code)(links, () => ({}), { env: { WEACON_PUBLIC_URL: base } });
  const load = groupInitializationLoader({
    'module/analytics/bot-links': links, 'module/rds': {}, 'module/rds/schema': {}, 'module/lark/config': {},
    'module/lark/messages': {}, 'module/tasks/chat-operation-requests': {}, 'module/user-bot-gateway/card-elements': {},
    'module/team-digital-employees/orchestrator-access': {},
  });
  const { buildOrchestratorApprovalCard } = load('module/team-digital-employees/orchestrator-approvals.ts');
  const { withApprovalLink } = load('module/team-digital-employees/approval-card-sync.ts');
  return (input, decision) => {
    const { card, link } = buildOrchestratorApprovalCard(id, input, decision, deadline);
    assert.equal(link, undefined);
    return decision ? card : withApprovalLink(id, card);
  };
}

const render = fixture();
const input = {
  kind: 'agent', text: '对齐登录弹窗的 IP 检测说明。', targetLabel: '示例前端',
  grant: { source: { teamId: 55, actorSsoId: 'source-id' }, configId: 77, requirementId: 289,
    ownerSsoId: 'owner-id', parentChatId: 'private-parent', shareRevision: 'private-grant' },
  cardContext: { agentName: '示例前端', account: 'sender', ownerName: '审批用户', requirementName: '登录弹窗 IP 检测' },
};
const content = card => card.body.elements.map(item => item.text?.content ?? item.content).join('\n');

test('Agent card identifies the target, shows a stable Beijing deadline and keeps both platform callbacks', () => {
  const pending = render(input);
  assert.deepEqual(pending, render(input));
  assert.equal(pending.schema, '2.0');
  assert.equal(pending.config.enable_forward, false);
  assert.equal(pending.config.update_multi, true);
  assert.match(pending.header.subtitle.content, /示例前端 #77.*团队 55/);
  assert.equal(pending.header.text_tag_list[0].text.content, '待审批');
  const text = content(pending);
  assert.match(text, /新建 Task.*自动选机/);
  assert.match(text, /2026-12-15 00:30 北京时间/);
  assert.match(text, /派单账号  sender/);
  assert.match(text, /#289 登录弹窗 IP 检测/);
  assert.ok(text.includes('https://weacon.example.test/custom/requirements?requirement=289&view=work'));
  assert.match(text, /只读查看/);
  assert.ok(text.includes(`https://weacon.example.test/custom/approvals?approval=${id}`));
  assert.doesNotMatch(content(fixture('http://insecure.example.test')(input)), /在 Weacon 查看/);
  assert.doesNotMatch(JSON.stringify(pending), /private-parent|private-grant|owner-id|source-id/);
  assert.deepEqual(pending.body.elements.at(-1).columns.map(c => c.elements[0].behaviors), ['approve', 'reject'].map(decision =>
    [{ type: 'callback', value: { orchestratorApprovalId: id, decision } }]));
  assert.equal(pending.body.elements.filter(e => e.text?.content === input.text).length, 1);
  const unlinked = render({ ...input, grant: { ...input.grant, requirementId: undefined } });
  assert.doesNotMatch(content(unlinked), /需求|只读查看/);
  assert.doesNotMatch(content(fixture('https://user:pw@example.test/private')(input)), /查看需求|user:pw/);
});

test('device and workspace choices are visible before the owner decides', () => {
  const device = { devboxId: 'box-a', targetVersion: 'do-not-show' };
  const pinned = render({ ...input, grant: { ...input.grant, device }, cardContext: { ...input.cardContext, deviceName: '安卓机' } });
  assert.match(content(pinned), /指定 DevBox 安卓机/);
  assert.doesNotMatch(JSON.stringify(pinned), /自动选机|do-not-show/);
  const task = { taskId: 'task-a', devboxId: 'box-a' };
  for (const reuse of [false, true]) {
    const card = render({ ...input, grant: { ...input.grant, workspace: reuse ? task : undefined },
      cardContext: { ...input.cardContext, boundWorkspace: reuse ? undefined : task, taskName: '登录改造', deviceName: '前端机' } });
    assert.match(content(card), reuse ? /复用 Task.*登录改造/ : /已绑定的 Task.*登录改造/);
    assert.match(content(card), /前端机.*\n.*未提交的改动/);
    assert.doesNotMatch(content(card), /自动选机|task-a|box-a/);
    assert.match(JSON.stringify(card), /task-a.*box-a/);
  }
});

test('long instructions remain verbatim inside a plain text panel in every state, including older approvals', () => {
  const text = '请更新登录提示并核对明暗主题。\n' + '<at id=all></at> [按钮](https://other.test)'.repeat(8) + '\n不可省略的末句';
  const untrusted = { ...input, text, cardContext: { ...input.cardContext, requirementName: '<at id=all></at>' } };
  for (const decision of [undefined, 'approve', 'reject']) {
    const card = render(untrusted, decision);
    const panel = card.body.elements.find(e => e.tag === 'collapsible_panel');
    assert.equal(panel.expanded, false);
    assert.deepEqual(panel.elements[0].text, { tag: 'plain_text', content: text });
    assert.doesNotMatch(JSON.stringify(card.body.elements.filter(e => e.tag === 'markdown')), /<at|other.test/);
    assert.ok(!content(card).includes('不可省略的末句'));
    if (!decision) continue;
    assert.doesNotMatch(JSON.stringify(card), /"button"|审批截止|orchestratorApprovalId/);
    assert.match(content(card), /审批人  审批用户.*北京时间/);
    assert.match(content(card), decision === 'approve' ? /已授权平台派发/ : /不会启动任务/);
    if (decision === 'reject') assert.doesNotMatch(content(card), /就绪后启动/);
    assert.equal(card.header.template, decision === 'approve' ? 'green' : 'grey');
  }
  const legacy = render({ ...input, cardContext: undefined, targetLabel: '旧 Agent / DevBox\n关联需求 #289 旧需求' });
  assert.match(content(legacy), /旧 Agent.*DevBox\n关联需求 #289 旧需求/);
  assert.doesNotMatch(content(legacy), /undefined|自动选机/);
});

test('near-limit in-flight approvals retain the full instruction with a compact layout', () => {
  const text = 'x'.repeat(28_000);
  const card = render({ ...input, cardContext: undefined, text });
  assert.ok(card.body.elements.some(e => e.text?.content === text));
  assert.ok(Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) })) < 29_700);
  assert.equal(card.body.elements.at(-1).columns.length, 2);
});
