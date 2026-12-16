import * as agentAssets from '../app/lib/agentAssets.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as mentions from '../app/lib/chatMentions.mjs';
import * as devboxTarget from '../app/lib/chatDevboxTarget.mjs';

function load(file, modules = {}) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => {
    if (name === 'server-only') return {};
    if (name.endsWith('/agentAssets')) return agentAssets;
    if (name === 'node:crypto') return crypto;
    if (name.endsWith('/chatMentions.mjs')) return mentions;
    assert.ok(name in modules, `Missing fixture module ${name} in ${file}`);
    return modules[name];
  });
  return exports;
}
const registry = load('module/agent-configs/files.ts', { '../rds': {}, '../rds/schema': {} });
const actor = { ssoId: 'sender', email: 'sender@example.test', username: 'sender' };
const personal = { id: 7, name: '评审 Agent', agentsMd: 'Review code carefully.', version: 'personal-v1',
  skills: [{ path: 'review/SKILL.md', content: 'Review skill' }] };
const team = { ...personal, agentsMd: 'Review for the team.', version: 'team:1', skills: [{ path: 'team-review/SKILL.md', content: 'Team skill' }] };
const ref = (agentScope = 'personal', agentConfigId = 7, teamId = undefined) => {
  const value = { kind: 'agent', agentScope, agentConfigId, ...(teamId == null ? {} : { teamId }) };
  return { ...value, token: mentions.agentMentionToken(value), label: 'Untrusted client label' };
};
function serviceFixture(personalConfig = personal) {
  let selectedTeam = 10, available = true;
  const lookups = [];
  const api = load('module/tasks/chat-agent-mentions.ts', {
    '../rds/schema': { agentChatSchemaAvailable: async () => false },
    '../auth/user-settings': { getSelectedTeamId: async (id) => { assert.equal(id, actor.ssoId); return selectedTeam; } },
    '../agent-configs/team': {
      listTeamAgentConfigs: async (who, teamId) => { assert.equal(who.ssoId, actor.ssoId); assert.equal(teamId, selectedTeam); return [team]; },
      getTeamAgentConfig: async (who, teamId, id) => {
        lookups.push([who.ssoId, 'team', teamId, id]);
        if (!available || teamId !== 10) throw new registry.UserAgentConfigError('No access', 403);
        return team;
      },
    },
    '../user-agent-configs/registry': { ...registry,
      listUserAgentConfigs: async (id) => { assert.equal(id, actor.ssoId); return [personalConfig]; },
      resolveVisibleUserAgentConfig: async (id, configId) => { lookups.push([id, 'personal', configId]); return available && id === actor.ssoId && configId === 7 ? personalConfig : null; },
    },
  });
  return { api, lookups, selectTeam: (id) => { selectedTeam = id; }, revoke: () => { available = false; } };
}

test('Agent candidates contain personal and selected-team metadata without contents, even with identical names/IDs', async () => {
  const f = serviceFixture();
  const items = await f.api.listChatAgentCandidates(actor);
  assert.deepEqual(items.map((item) => item.id), ['agent:personal:7', 'agent:team:10:7']);
  assert.equal(items[0].label, items[1].label);
  for (const item of items) {
    assert.equal(item.skills, undefined); assert.equal(item.agentsMd, undefined);
    assert.equal(item.enabled, true);
  }
  f.selectTeam(null);
  assert.deepEqual((await f.api.listChatAgentCandidates(actor)).map((item) => item.agentScope), ['personal']);
});

test('only exact live Agent tokens survive deletion, suffix edits and pasted URLs', () => {
  const item = ref('team', 7, 10);
  assert.deepEqual(mentions.pruneChatMentions(`参考（${item.token}）。`, [item]), [item]);
  for (const text of ['继续', `${item.token}8`, `${item.token}-extra`, `https://host/${item.token}`]) {
    assert.deepEqual(mentions.pruneChatMentions(text, [item]), []);
  }
  assert.deepEqual(mentions.pruneChatMentions(item.token, [{ ...item, agentConfigId: 8 }]), []);
  assert.deepEqual(mentions.pruneChatMentions(item.token, []), []);
});

test('resolution uses actual sender and canonical names; personal/team ID collisions produce a combined runtime', async () => {
  const f = serviceFixture();
  const resolved = await f.api.resolveChatAgentMentions(actor, [ref(), ref('team', 7, 10), ref()]);
  assert.deepEqual(f.lookups, [['sender', 'personal', 7], ['sender', 'team', 10, 7]]);
  assert.equal(resolved.mentions.length, 2);
  assert.equal(resolved.mentions[0].label, personal.name);
  assert.match(resolved.systemPrompt, /Review code carefully/);
  assert.match(resolved.systemPrompt, /Review for the team/);
  assert.deepEqual(resolved.taskAgentRuntime.skills, [...personal.skills, ...team.skills]);
  assert.equal(resolved.taskAgentRuntime.revision.length, 64);
  const firstText = f.api.agentMentionTurnText(`${ref().token} 帮我评审`, resolved.systemPrompt, false, resolved.mentions);
  assert.equal(firstText, '@评审 Agent 帮我评审');
  const resumeText = f.api.agentMentionTurnText(`${ref().token} 继续`, resolved.systemPrompt, true, resolved.mentions);
  assert.match(resumeText, /^<weacon-agent-instructions>/);
  assert.match(resumeText, /@评审 Agent 继续$/);
});

test('send scope is selected-team bounded; queued resolution pins the selected team but rechecks membership', async () => {
  const f = serviceFixture();
  await assert.rejects(f.api.resolveChatAgentMentions(actor, [ref('team', 7, 11)]), /当前团队/);
  assert.deepEqual(f.lookups, []);
  f.selectTeam(11);
  await assert.rejects(f.api.resolveChatAgentMentions(actor, [ref('team', 7, 10)]), /当前团队/);
  assert.ok((await f.api.resolveChatAgentMentions(actor, [ref('team', 7, 10)], false)).taskAgentRuntime);
  f.revoke();
  await assert.rejects(f.api.resolveChatAgentMentions(actor, [ref('team', 7, 10)], false), /No access/);
  await assert.rejects(f.api.resolveChatAgentMentions(actor, [ref()]), /不可访问/);
});

test('invalid identity metadata and unsafe runtime paths fail before dispatch', async () => {
  const f = serviceFixture();
  for (const bad of [{ ...ref(), agentConfigId: -1 }, { ...ref(), agentScope: 'public' }, { ...ref(), teamId: 10 }]) {
    await assert.rejects(f.api.resolveChatAgentMentions(actor, [bad]), /引用无效/);
  }
  const old = personal.skills;
  try {
    personal.skills = [{ path: '../escape/SKILL.md', content: 'x' }];
    await assert.rejects(f.api.resolveChatAgentMentions(actor, [ref()]), /路径无效/);
    personal.skills = [{ path: team.skills[0].path, content: 'different content' }];
    await assert.rejects(f.api.resolveChatAgentMentions(actor, [ref(), ref('team', 7, 10)]), /文件冲突/);
  } finally { personal.skills = old; }
});

test('large Agent instructions are disabled in candidates and rejected on direct invocation', async () => {
  const f = serviceFixture();
  const old = personal.agentsMd;
  try {
    personal.agentsMd = 'x'.repeat(16_001);
    assert.equal((await f.api.listChatAgentCandidates(actor))[0].enabled, false);
    await assert.rejects(f.api.resolveChatAgentMentions(actor, [ref()]), /16000/);
  } finally { personal.agentsMd = old; }
});

function routeFixture(provider, resume, shared = false) {
  const f = serviceFixture(), dispatched = [], dispatchOptions = [], queued = [], steered = [], attributed = [];
  const requestIdentity = load('module/tasks/chat-request-identity.ts');
  const chat = { chat_id: 'chat', task_id: 'task', owner_sso_id: 'owner', provider, title: 'Existing title',
    session_id: resume ? 'native-session' : null, viewer_access: shared ? 'shared' : 'owner', allow_shared_continue: true };
  let closeSharingBeforeDispatch = false;
  const noop = async () => {};
  const modules = {
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => actor },
    '@/module/tasks/chat-request-identity': requestIdentity,
    '@/module/tasks/chat-message-attributions': { recordMessageAttribution: async (input) => attributed.push(input) },
    '@/module/tasks/chat-agent-mentions': f.api,
    '@/module/tasks/subagent-injection-control': { captureSubagentInjectionPause: () => null, dispatchUserTurn: (_chat, run) => {
      if (closeSharingBeforeDispatch) chat.allow_shared_continue = false;
      return run();
    } },
    '@/module/tasks/registry': { getChatForOperator: async (_viewer, _chat, options) => {
      if (shared && (!options?.allowSharedContinue || !chat.allow_shared_continue)) return null;
      return chat;
    }, getChatById: async () => chat,
      getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'machine' }),
      getTaskRequirementPrompt: async () => 'Requirement background', reserveChatSession: async () => true,
      touchChatUserMessage: noop, updateChatSettings: noop, setInitialChatTitle: noop },
    '@/module/tasks/app-server': { chatSettings: () => ({}) },
    '@/module/tasks/feature-chat-initialization': { featureSessionsPrompt: () => null },
    '@/module/tasks/chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => 'Platform context' },
    '@/module/tasks/chat-title': {},
    '@/module/tasks/subagent-policy': { prepareSubagentTurn: async () => false },
    '@/module/tasks/providers': { isAppServerProvider: (value) => value !== 'claude-code', providerAction: () => provider },
    '@/module/tasks/resources': { markResourcesUsed: noop, resolveReadyResources: async () => [] },
    '@/module/tasks/chat-session-transfer': { inspectNativeChatSession: async () => ({ supported: true, exists: true, active: false }) },
    '@/module/tasks/setup-readiness': { blockingSetupFailure: () => null },
    '@/module/analytics/events': { analyticsEventId: () => 'event', recordAnalyticsBestEffort: noop,
      markAnalyticsEventSucceededBestEffort: noop, deleteAnalyticsEventBestEffort: noop },
    '@/module/tasks/chat-working-directory-settings': { saveChatWorkingDirectory: noop },
    '@/module/tasks/session-consistency.mjs': { shouldRollbackReservedSession: () => false },
    '@/module/agents/access': { DevboxAccessError: class extends Error {}, requireDevboxUse: noop },
    '@/module/tasks/linked-chat-sessions': {}, '@/module/tasks/chat-steering': { steerChatMessage: async (input) => {
      steered.push(input);
      return { ok: true, status: 200 };
    } },
    '@/module/agents/registry': { dispatchAction: async (_agent, action, options) => {
      dispatched.push(action); dispatchOptions.push(options);
      return { ok: true, body: {}, actionId: 'action', status: 200 };
    } },
    '@/module/tasks/chat-message-origin': {},
    '@/module/tasks/chat-message-queue': { enqueueChatMessage: async (input) => queued.push(input), drainChatMessageQueue: noop },
  };
  const send = load('app/api/tasks/chat/send/route.ts', modules);
  const queue = load('app/api/tasks/chat/[chatId]/queue/route.ts', modules);
  const post = (api, text, refs, { cli = true, origin, canAuthorizeOwnerTurn, body, headers } = {}) => {
    const request = new Request('http://weacon.internal/chat', {
      method: 'POST', body: JSON.stringify({ chatId: 'chat', text, mentions: refs, ...body }), headers,
    });
    const submit = () => api.POST(request, { params: { chatId: 'chat' } });
    return cli ? requestIdentity.withChatRequestIdentity(request, actor, submit, { origin, canAuthorizeOwnerTurn }) : submit();
  };
  return { ...f, chat, dispatched, dispatchOptions, queued, steered, attributed,
    closeSharingOnDispatch: () => { closeSharingBeforeDispatch = true; },
    send: (text, refs, options) => post(send, text, refs, options),
    queue: (text, refs, options) => post(queue, text, refs, options),
  };
}
for (const provider of ['claude-code', 'codex', 'traex', 'pi', 'dsh']) {
  for (const resume of [false, true]) {
    test(`${provider} ${resume ? 'resume' : 'initial'} sends Agent instructions and runtime with existing protocol`, async () => {
      const f = routeFixture(provider, resume, true);
      const result = await f.send(`${ref().token} 评审`, [ref()]);
      assert.equal(result.body.ok, true, JSON.stringify(result));
      assert.deepEqual(f.lookups, [['sender', 'personal', 7]]);
      const payload = f.dispatched[0].payload;
      assert.deepEqual(payload.taskAgentRuntime.skills, personal.skills);
      assert.equal(payload.mentions[0].label, personal.name);
      assert.match(resume ? payload.text : payload.requirementSystemPrompt, /Review code carefully/);
      assert.match(resume ? payload.text : payload.requirementSystemPrompt, /~\/\.weacon\/tasks\/task\/agent-runtime\/skills/);
      assert.match(payload.text, /@评审 Agent 评审$/);
      if (!resume) assert.match(payload.requirementSystemPrompt, /Requirement background/);
    });
  }
}

test('direct and queued sends prune deleted tokens; queue stores only identity metadata under the real submitter', async () => {
  const f = routeFixture('codex', true, true);
  await f.send('继续', [ref()]);
  assert.equal(f.dispatched[0].payload.taskAgentRuntime, undefined);
  assert.deepEqual(f.lookups, []);
  assert.equal((await f.queue(`${ref().token} 评审`, [ref()])).status, 202);
  assert.equal(f.queued[0].payload.submittedBySsoId, actor.ssoId);
  assert.deepEqual(f.queued[0].payload.mentions, [ref()]);
  assert.equal(f.queued[0].payload.taskAgentRuntime, undefined);
  f.revoke();
  assert.equal((await f.queue(`${ref().token} 评审`, [ref()])).status, 403);
  assert.equal((await f.send(`${ref().token} 评审`, [ref()])).status, 403);
  assert.equal(f.queued.length, 1);
  assert.equal(f.dispatched.length, 1);
});

test('verified owner CLI operations preserve origin without relying on shared continuation', async () => {
  const f = routeFixture('codex', true);
  f.chat.owner_sso_id = actor.ssoId;
  f.chat.allow_shared_continue = false;
  const origin = { chatId: 'source-chat', taskId: 'source-task' };
  const options = { origin, canAuthorizeOwnerTurn: true };
  assert.equal((await f.send('hi', [], options)).status, 200);
  assert.equal((await f.queue('later', [], options)).status, 202);
  assert.equal((await f.send('now', [], { ...options, body: { steer: true } })).status, 200);
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.dispatchOptions[0].chatCreationActorSsoId, actor.ssoId);
  assert.deepEqual(f.attributed.map(({ actorSsoId, source, origin }) => ({ actorSsoId, source, origin })),
    [{ actorSsoId: actor.ssoId, source: 'cli', origin }]);
  assert.deepEqual(f.queued[0].payload.messageOrigin, origin);
  assert.equal(f.queued[0].payload.sharedContinue, false);
  assert.equal(f.queued[0].payload.messageSource, 'cli');
  assert.equal(f.queued[0].payload.cliOwnerTurn, true);
  assert.deepEqual(f.steered[0].messageOrigin, origin);
  assert.equal(f.steered[0].sharedContinue, false);
  assert.equal(f.steered[0].messageSource, 'cli');
});

test('sharing revocation before dispatch rejects a web visitor send and permits an owner CLI send', async () => {
  const visitor = routeFixture('codex', true, true);
  visitor.closeSharingOnDispatch();
  const rejected = await visitor.send('hi', [], { cli: false });
  assert.equal(rejected.body.status, 403);
  assert.equal(rejected.body.notDispatched, true);
  assert.equal(visitor.dispatched.length, 0);

  const owner = routeFixture('codex', true);
  owner.chat.owner_sso_id = actor.ssoId;
  owner.closeSharingOnDispatch();
  const origin = { chatId: 'source-chat', taskId: 'source-task' };
  assert.equal((await owner.send('hi', [], { origin, canAuthorizeOwnerTurn: true })).status, 200);
  assert.equal(owner.chat.allow_shared_continue, false);
  assert.equal(owner.dispatched.length, 1);
});

test('web visitors depend on sharing and cannot supply CLI authority or origin', async () => {
  const f = routeFixture('codex', true, true);
  const fakeOrigin = { chatId: 'spoofed-chat', taskId: 'spoofed-task' };
  const options = { cli: false, body: { messageOrigin: fakeOrigin, messageSource: 'cli', requiresSharedContinue: false },
    headers: { 'x-weacon-chat-source': 'cli', 'x-weacon-chat-origin': JSON.stringify(fakeOrigin) } };
  assert.equal((await f.queue('later', [], options)).status, 202);
  assert.equal((await f.send('now', [], { ...options, body: { ...options.body, steer: true } })).status, 200);
  assert.equal(f.queued[0].payload.messageSource, 'web');
  assert.equal(f.queued[0].payload.messageOrigin, undefined);
  assert.equal(f.queued[0].payload.sharedContinue, true);
  assert.equal(f.steered[0].messageSource, 'web');
  assert.equal(f.steered[0].messageOrigin, undefined);
  assert.equal(f.steered[0].sharedContinue, true);
  f.chat.allow_shared_continue = false;
  assert.equal((await f.queue('later', [], options)).status, 404);
  assert.equal((await f.send('hi', [], options)).status, 404);
  assert.equal(f.queued.length, 1);
  assert.equal(f.dispatched.length, 0);
});

function drainFixture(plugin = false) {
  const f = serviceFixture();
  const row = { id: 1, chat_id: randomUUID(), action_id: randomUUID(), message_id: randomUUID(), status: 'queued',
    payload_json: { text: `${ref('team', 7, 10).token} 继续`, mentions: [ref('team', 7, 10)], resourceIds: [], submittedBySsoId: actor.ssoId } };
  const dispatched = [], writes = [], validated = [];
  if (plugin) row.payload_json = { text: 'alpha\n\nbeta', mentions: [], resourceIds: [], submittedBySsoId: actor.ssoId,
    messageSource: 'cli', agentTaskDispatchId: 'plugin-request' };
  const tx = {
    queryOne: async (sql) => sql.includes("status IN ('dispatching'") ? null : row.status === 'queued' ? row : null,
    execute: async (sql) => { if (sql.includes("SET status = 'dispatching'")) row.status = 'dispatching'; return { affectedRows: 1 }; },
  };
  const noop = async () => {};
  const api = load('module/tasks/chat-message-queue.ts', {
    '../rds': { withWeaconTransaction: (run) => run(tx), executeWeacon: async (sql, args) => {
      writes.push({ sql, args });
      if (sql.includes("SET status = 'running'")) row.status = 'running';
      else { row.status = args[0]; row.last_error = args[1]; }
      return { affectedRows: 1 };
    } },
    '../rds/schema': { ensureChatMessageQueueSchema: noop },
    '../agents/registry': { getAgent: async () => ({}), dispatchAction: async (_agent, action) => { dispatched.push(action); return { ok: true }; } },
    './registry': { getChatById: async () => ({ chat_id: row.chat_id, owner_sso_id: 'owner', task_id: 'task',
      session_id: plugin ? null : 'native', provider: 'claude-code', chat_kind: plugin ? 'agent-chat' : 'task-chat' }),
      getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'machine', worktree_status: 'ready' }),
      touchChatUserMessage: noop, getTaskRequirementPrompt: noop, reserveChatSession: async () => true },
    './app-server': { chatSettings: () => ({}) }, './chat-preference-lock': {}, './chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => 'context' },
    './setup-readiness': { blockingSetupFailure: () => null },
    './agent-task-dispatch': { validateAgentTaskFirstTurn: (...args) => { validated.push(args); } },
    './subagent-injection-control': { dispatchUserTurn: (_id, run) => run() },
    './linked-chat-sessions': {}, './providers': { providerAction: () => 'task-chat-send' },
    './resources': { resolveReadyResources: async () => [], markResourcesUsed: noop },
    './subagent-policy': { prepareSubagentTurn: async () => false },
    '../auth/user-settings': {}, '../../app/lib/claudeAutoContinue.mjs': {}, './chat-message-queue-state.mjs': {},
    './bus': {}, './chat-steering': {}, './chat-delivery-ledger': {}, '../user-bot-gateway/group-task-permissions': {}, './chat-queue-retry': {},
    './turn-context': { queuedTurnContext: async () => null },
    './chat-agent-mentions': f.api,
    '../auth/users': { getUserBySsoId: async (id) => { assert.equal(id, actor.ssoId); return { sso_id: id, email: actor.email, username: actor.username }; } },
  });
  return { ...f, row, dispatched, writes, validated, drain: () => api.drainChatMessageQueue(row.chat_id) };
}

test('plugin queue opens a top-level Chat once with the native first-turn receipt and original combined text', async () => {
  const f = drainFixture(true);
  await f.drain();
  assert.equal(f.row.status, 'running');
  assert.equal(f.validated.length, 2);
  assert.deepEqual(f.validated[0], ['plugin-request', f.row.chat_id, f.row.message_id]);
  assert.equal(f.dispatched.length, 1);
  const { payload } = f.dispatched[0];
  assert.equal(payload.text, 'alpha\n\nbeta');
  assert.equal(payload.resume, false);
  assert.equal(payload.sessionId, f.row.chat_id);
  assert.equal(payload.subagentInjectionId, f.row.action_id);
  assert.equal(payload.agentMentionTurn, true);
});

test('queue drain re-resolves Agent as original submitter after switching teams, then sends instructions and Skills', async () => {
  const f = drainFixture(); f.selectTeam(11);
  await f.drain();
  assert.equal(f.row.status, 'running');
  assert.deepEqual(f.lookups, [['sender', 'team', 10, 7]]);
  assert.deepEqual(f.dispatched[0].payload.taskAgentRuntime.skills, team.skills);
  assert.match(f.dispatched[0].payload.text, /Review for the team/);
  assert.match(f.dispatched[0].payload.text, /@评审 Agent 继续$/);
});

test('queue drain fails without provider I/O when permission is revoked or original sender is missing', async () => {
  for (const missingActor of [false, true]) {
    const f = drainFixture();
    if (missingActor) delete f.row.payload_json.submittedBySsoId;
    else f.revoke();
    await f.drain();
    assert.equal(f.row.status, 'failed');
    assert.equal(f.dispatched.length, 0);
    assert.match(f.row.last_error, missingActor ? /发送者身份/ : /No access/);
  }
});

function callback(file, name, bindings) {
  const source = fs.readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let body;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) body = node.initializer.arguments[0].getText(ast);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.ok(body);
  const code = ts.transpileModule(`const callback = ${body};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), `${code}; return callback;`)(...Object.values(bindings));
}
for (const [file, name] of [['tasks-app-server-chat-panel.tsx', 'selectMention'], ['tasks-claude-chat-panel.tsx', 'selectOption']]) {
  test(`${file} selects personal and team Agents independently and preserves existing references`, () => {
    let chosen = [{ kind: 'chat', chatId: 'another', token: '@chat:another' }], input = '@';
    const select = callback(file, name, {
      replaceTrigger: (value) => { input += value; },
      setSelectedMentions: (update) => { chosen = update(chosen); },
      setMentionItems: () => {}, setMenuDismissed: () => {}, agentMentionToken: mentions.agentMentionToken,
    });
    const choose = (mention) => select(name === 'selectOption' ? { type: 'mention', mention } : mention);
    choose(ref()); choose(ref('team', 7, 10)); choose(ref());
    assert.deepEqual(chosen.map((item) => item.token), ['@chat:another', '@agent:team:10:7', '@agent:personal:7']);
    assert.match(input, /@agent:team:10:7/);
    choose({ ...ref('personal', 8), enabled: false });
    assert.equal(chosen.length, 3);
  });
}

test('historical Agent instruction blocks are hidden even when combined with session references', () => {
  const api = load('app/lib/chatSessionPrompt.ts', {
    './userReferencePrompt.mjs': { parseLeadingUserSessionPrompt: () => null },
    './claudeProtocolMessage.mjs': {},
    './chatDevboxTarget.mjs': devboxTarget,
  });
  const block = '<weacon-agent-instructions>\n<bound-user-agent>Large private instructions</bound-user-agent>\n</weacon-agent-instructions>\n\n';
  const result = api.parseChatSessionPrompt(`<weacon-chat-session chat-id="other">/tmp/session.jsonl</weacon-chat-session>\n${block}@评审 Agent 继续`);
  assert.equal(result.text, '@评审 Agent 继续');
  assert.equal(result.references.length, 1);
  assert.equal(api.parseChatSessionPrompt(`普通代码 ${block}`).text, `普通代码 ${block}`.trimStart());
});

test('running Agent references are rejected before steering preparation or provider I/O', async () => {
  const source = fs.readFileSync(new URL('../module/tasks/chat-steering.ts', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/from ['"]([^'"]+)['"]/g)].map((match) => match[1]);
  const api = load('module/tasks/chat-steering.ts', Object.fromEntries(imports.map((name) => [name, {}])));
  const result = await api.steerChatMessage({ messageId: randomUUID(), payload: { text: ref().token, mentions: [ref()], resourceIds: [] } });
  assert.equal(result.delivery, 'rejected');
  assert.match(result.error, /Agent 引用.*队列/);
});

test('display names never overwrite a longer Agent ID or a literal URL', () => {
  const short = { ...ref(), label: '$& Alice' }, long = { ...ref('personal', 70), label: 'Bob' };
  assert.equal(mentions.agentMentionDisplayText(`${short.token} ${long.token} https://host/${short.token}`, [short, long]), '@$& Alice @Bob https://host/@agent:personal:7');
});

for (const provider of ['claude-code', 'codex', 'traex', 'pi', 'dsh']) {
  test(`${provider} Agent search uses only configuration metadata without touching device files or provider options`, async () => {
    const f = serviceFixture();
    const api = load('app/api/tasks/chat/[chatId]/mentions/route.ts', {
      'next/server': { NextResponse: { json: (body) => body } },
      'next/headers': { cookies: () => ({ get: () => ({ value: 'session' }) }) },
      '@/module/auth': { parseSession: () => actor },
      '@/module/tasks/claude': { getInteractiveChatContext: async () => ({ chat: { provider, settings_json: '{}' }, task: { task_id: 'task', repos: [] } }) },
      '@/module/tasks/app-server': { chatSettings: () => ({}), queryAppServerOptions: assert.fail },
      '@/module/tasks/chat-agent-mentions': f.api,
      '@/module/agents/access': {}, '@/module/agents/files': {}, '@/module/tasks/shared-chat-file-candidates': {},
      '@/module/tasks/registry': {}, '@/module/tasks/user-session-reference-sources': {}, '@/module/teams/http': {}, '@/app/lib/skillSearch.mjs': {},
    });
    const result = await api.GET({ url: 'http://local/mentions?kinds=agent&q=团队' }, { params: { chatId: 'chat' } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].teamId, 10);
  });
}

test('unavailable Agents remain listed with their reason while disabled Skills retain their existing filtering', () => {
  const options = callback('tasks-app-server-chat-panel.tsx', 'composerOptions', {
    mentionQuery: '', mentionTrigger: '@', activeCategory: 'agent',
    mentionItems: [{ kind: 'agent', id: 'agent:personal:7', enabled: false, detail: 'AGENTS.md 超过 16000 字符' },
      { kind: 'skill', id: 'skill:x', enabled: false }], compareComposerMentionGroups: () => 0,
  })();
  assert.equal(options.length, 1);
  assert.equal(options[0].mention.enabled, false);
  assert.match(options[0].mention.detail, /16000/);
});


test('a single @Agent preserves the original entrypoint bytes in its complete runtime snapshot', async () => {
  const f = serviceFixture();
  const resolved = await f.api.resolveChatAgentMentions(actor, [ref()]);
  assert.equal(resolved.taskAgentRuntime.agentsMd, personal.agentsMd);
  assert.deepEqual(resolved.taskAgentRuntime.files, personal.skills.map((file) => ({ ...file, path: `skills/${file.path}` })));
});


test('@Agent carries sibling wiki and binary assets even when the legacy Skills projection is empty', async () => {
  const config = { ...personal, agentsMd: '\uFEFF# Entry\r\nRead wiki/a.md\r\n', skills: [], files: [
    { path: 'wiki/a.md', content: '# Knowledge' },
    { path: 'media/a.bin', content: 'AP8=', encoding: 'base64' },
    { path: 'skills/review/SKILL.md', content: '# Skill' },
  ] };
  const f = serviceFixture(config);
  const result = await f.api.resolveChatAgentMentions(actor, [ref()], true, 'task-assets');
  assert.equal(result.taskAgentRuntime.agentsMd, config.agentsMd);
  assert.deepEqual(new Map(result.taskAgentRuntime.files.map((file) => [file.path, file])), new Map(config.files.map((file) => [file.path, file])));
  assert.match(result.systemPrompt, /agent-runtime\/files/);
});
