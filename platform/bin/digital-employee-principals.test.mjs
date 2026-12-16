import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as commands from '../module/user-bot-gateway/commands.ts';
import * as externalAppPolicy from '../module/user-bot-gateway/external-app-policy.mjs';
import * as replyRouting from '../module/user-bot-gateway/reply-routing.mjs';
import { load, fixture, owner, email } from './digital-employee-fixture.mjs';

const botOwner = 'user2@example.test';
async function delegated() {
  const f = fixture();
  f.state.principals = true;
  f.state.botOwner = botOwner;
  f.state.allowOthers = true;
  f.config.ownerSsoId = botOwner;
  f.config.allowGroupMentionsFromOthers = true;
  await f.auth.addDigitalEmployee(owner, email);
  const grant = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  f.state.message = grant;
  return { ...f, grant };
}
const requester = (grant) => ({ sender_kind: 'user', sender_open_id: 'employee-open', sender_sso_id: null,
  sender_external_id: 'user:employee-open', digital_employee_json: grant });

test('user1 employee can mention user2 Bot without an employee Weacon account, using user1 ACL', async () => {
  const f = await delegated();
  assert.equal(f.grant.ownerSsoId, owner);
  assert.equal(f.grant.botOwnerSsoId, botOwner);
  assert.equal(f.grant.version, 2);
  assert.equal(await f.access.isGroupTasksCollaborator(f.config, requester(f.grant)), true);
  await f.access.authorizeGroupTasksRequester(f.config, requester(f.grant), 7);
  assert.deepEqual(f.state.requirementActors, [owner]);
  assert.equal((await f.gateway.validateDigitalEmployeeMessage(42, f.grant)).ownerSsoId, owner);
  const context = load('module/tasks/turn-context.ts', { '../auth/digital-employees': f.auth });
  const identity = await context.botTurnContext(requester(f.grant), f.config);
  assert.equal(identity.actor.email, email);
  assert.match(identity.actor.name, new RegExp(owner));
  assert.notEqual(identity.actor.ssoId, owner);
  assert.notEqual(identity.actor.ssoId, botOwner);
});

test('admission and /tasks follow the delegator permissions for every switch combination', async () => {
  const f = await delegated();
  const store = load('module/user-bot-gateway/store.ts', { './commands': commands, './external-app-policy.mjs': externalAppPolicy,
    './command-policy': { commandNeedsGroupTarget: () => true } });
  const input = { botId: 1, ownerSsoId: botOwner, ownerOpenId: 'owner-open', senderKind: 'user', senderOpenId: 'employee-open',
    senderSsoId: null, digitalEmployee: f.grant, chatType: 'group', mentionedBot: true, messageType: 'text', content: 'question', groupTargetReady: true };
  for (const others of [false, true]) for (const cross of [false, true]) {
    f.config.allowGroupMentionsFromOthers = others;
    f.config.allowCrossTeamGroupMentions = cross;
    f.state.requirementActors = [];
    assert.equal(store.classifyIncomingBotMessage({ ...input, allowGroupMentionsFromOthers: others, allowCrossTeamGroupMentions: cross }).ingressResult,
      others ? 'accepted' : 'rejected');
    const authorization = f.access.authorizeGroupTasksRequester(f.config, requester(f.grant), 7);
    if (!others) await assert.rejects(authorization, /未允许/);
    else {
      await authorization;
      assert.deepEqual(f.state.requirementActors, cross ? [] : [owner]);
    }
  }
  f.config.allowGroupMentionsFromOthers = true;
  f.config.allowCrossTeamGroupMentions = false;
  f.state.requirementAllowed = false;
  await assert.rejects(f.access.authorizeGroupTasksRequester(f.config, requester(f.grant), 7), /团队不存在/);
});

test('global additions serialize different owners and reject historical ambiguous mappings', async () => {
  const f = fixture();
  f.state.principals = true;
  const results = await Promise.allSettled([f.auth.addDigitalEmployee(owner, email), f.auth.addDigitalEmployee(botOwner, email)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.state.rows.length, 1);
  assert.equal(f.state.identityLocks, 2);
  f.state.principals = false;
  await f.auth.addDigitalEmployee(botOwner, email); // Valid legacy configuration.
  f.state.principals = true;
  await assert.rejects(f.gateway.resolveDigitalEmployee(f.config, 'user-employee'), /多个有效授权人/);
  await f.auth.revokeDigitalEmployee(botOwner, f.state.rows[1].id);
  assert.equal((await f.gateway.resolveDigitalEmployee(f.config, 'user-employee')).ownerSsoId, owner);
});

test('a new owner can replace an orphaned grant without reviving its old authorization', async () => {
  const f = fixture();
  f.state.principals = true;
  await f.auth.addDigitalEmployee(owner, email);
  const original = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  f.state.absentOwners.add(owner);
  await f.auth.addDigitalEmployee(botOwner, email);
  const current = await f.auth.findDigitalEmployeePrincipal('user-employee', email);
  assert.equal(current.ownerSsoId, botOwner);
  assert.notEqual(current.id, original.id);
  assert.equal(f.state.rows[0].revoked, true);
  await assert.rejects(f.auth.validateDigitalEmployeeGrant(owner, original), /撤销|变更/);
  await assert.rejects(f.auth.addDigitalEmployee('third-owner', email), /其他用户授权/);
});

test('queued v2 inputs recheck exact grant, switches, ACL, Bot owner and binding', async () => {
  const f = await delegated();
  f.state.allowOthers = false;
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, f.grant), /未允许/);
  f.state.allowOthers = true; f.state.requirementAllowed = false;
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, f.grant), /团队不存在/);
  f.state.requirementAllowed = true; f.state.binding = false;
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, f.grant), /绑定已失效/);
  f.state.binding = true; f.state.botOwner = 'new-owner@example.test';
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, f.grant), /所有者已变更/);
  f.state.botOwner = botOwner;
  f.state.targetTaskId = 'old-task'; f.state.targetRequirementId = 99;
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, f.grant), /绑定已发生变化/);
  f.state.targetRequirementId = 7;
  await f.auth.revokeDigitalEmployee(owner, f.grant.id);
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, f.grant), /撤销/);
  await f.auth.addDigitalEmployee(owner, email);
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, f.grant), /撤销/);
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, { ...f.grant, userId: 'forged' }), /身份已发生变化/);
});

test('cross-owner employees cannot execute target Bot management commands', async () => {
  const f = await delegated();
  let sideEffects = 0;
  const failures = [];
  const dispatcher = load('module/user-bot-gateway/dispatcher.ts', {
    './digital-employees': f.gateway, './commands': commands,
    '../analytics/bot-links': { publicBotTasksUrl: () => 'https://example.test' },
    './group-tasks-resume': { GroupTasksEnqueueUnknownError: class extends Error {} },
    './group-worktrees': { getGroupWorktreeBinding: async () => ({ requirement_id: 7 }), connectGroupRequirementToMeego: async () => { sideEffects++; } },
    './store': { getBotConversation: async () => ({}), botMessageContent: () => '/connect-meego https://meego.test/7', botMessageAttachmentRefs: () => [],
      completeBotCommand: async (_id, message) => failures.push(message), failBotMessage: async () => {} },
  });
  const result = await dispatcher.processBotMessage({ ...requester(f.grant), id: 42, bot_id: 1,
    chat_type: 'group', feishu_chat_id: 'group', command: 'connect-meego' }, f.config);
  assert.equal(result.kind, 'failed');
  assert.equal(sideEffects, 0);
  assert.match(failures[0], /只有 Bot 所有者/);
});

test('first mention dispatches on user2 DevBox as user1 collaborator; quoted resume retains identity in FIFO', async () => {
  const f = await delegated();
  const task = { task_id: 'task', agent_id: 'agent-user2', owner_sso_id: botOwner, status: 'ready', repos: [] };
  const chat = { chat_id: 'chat', task_id: 'task', owner_sso_id: botOwner, provider: 'codex', title: 'existing', session_id: null, settings_json: {} };
  const dispatched = [], queued = [], collaborations = [], events = [], observers = [];
  const identity = load('module/tasks/turn-context.ts', { '../auth/digital-employees': f.auth });
  const modules = {
    '../user-bots/agent-config-bindings': load('module/user-bots/agent-config-bindings.ts'),
    'node:crypto': { randomUUID }, './digital-employees': f.gateway, './reply-routing.mjs': replyRouting,
    './attachment-policy': load('module/user-bot-gateway/attachment-policy.ts'),
    '../tasks/turn-context': identity,
    '../tasks/subagent-injection-control': { captureSubagentInjectionPause: () => null, dispatchUserTurn: (_chat, run) => run() },
    '../tasks/subagent-policy': { prepareSubagentTurn: async (_chat, collaborator) => { assert.equal(collaborator, true); return false; } },
    '../tasks/registry': { getTask: async (actor) => { assert.equal(actor, botOwner); return task; }, getChatById: async () => chat,
      listChats: async () => [], createChatCollaboration: async (input) => collaborations.push(input),
      setInitialChatTitle: async () => {}, getTaskRequirementPrompt: async () => '', updateChatSettings: async () => {}, touchChatUserMessage: async () => {} },
    '../tasks/providers': { isChatProvider: () => true, isAppServerProvider: () => true, providerAction: () => 'task-chat-send-codex' },
    '../tasks/app-server': { chatSettings: () => ({}) },
    '../tasks/chat-context-prompt': { buildWeaconChatContextSystemPrompt: () => '' },
    '../tasks/collaboration-prompt': { buildObserverInquiryPrompt: (input) => { observers.push(input); return `observer:${input.question}`; } },
    '../tasks/resources': { markResourcesUsed: async () => {} },
    '../rds': { withWeaconTransaction: async run => run({}) },
    '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
    '../tasks/chat-message-queue': { enqueueChatMessageInTransaction: async (_tx, input) => queued.push(input), drainChatMessageQueue: async () => {} },
    '../teams': { resolveRequirementForTask: async (_id, actor) => { assert.equal(actor, owner); return { id: 7, team_id: 1 }; } },
    '../team-collaboration-config': { getTeamCollaborationPrompt: async () => '' },
    '../user-bots/global-system-prompt': { getUserBotGlobalSystemPrompt: async () => '' },
    '../analytics/events': { analyticsEventId: (_event, id) => id, recordAnalyticsBestEffort: async (event) => events.push(event), markAnalyticsEventSucceededBestEffort: async () => {} },
    '../analytics/bot-links': { createTrackedBotLink: () => ({ url: 'https://example.test' }), publicBotTasksUrl: () => 'https://example.test' },
    '../agents/registry': { dispatchAction: async (agent, action) => { dispatched.push({ agent, action }); return { ok: true, body: {} }; } },
    './group-tasks-resume': { GroupTasksEnqueueUnknownError: class extends Error {} },
    './group-worktrees': { getGroupWorktreeBinding: async () => ({ task_id: 'task', agent_id: 'agent-user2', requirement_id: 7, worktree_provider: 'codex' }) },
    './store': { getBotConversation: async () => ({}), botMessageContent: () => 'question', botMessageAttachmentRefs: () => [],
      createAndBindBotChat: async () => {}, markBotMessageDispatching: async () => {}, queueBotProcessingCard: async () => {},
      markBotMessageQueuedForChat: async () => {}, queueBotQueuedCard: async () => {}, markBotMessageRunning: async () => {},
      resolveReferencedBotTurn: async () => ({ taskId: 'task', chatId: 'chat', provider: 'codex', content: 'previous answer' }) },
  };
  const dispatcher = load('module/user-bot-gateway/dispatcher.ts', modules);
  const config = { ...f.config, appId: 'cli_bot', systemPrompt: '', worktreeProvider: 'codex' };
  const row = { ...requester(f.grant), id: 42, bot_id: 1, chat_type: 'group', feishu_chat_id: 'group', feishu_message_id: 'message' };
  assert.equal((await dispatcher.processBotMessage(row, config)).kind, 'dispatched');
  assert.equal(dispatched[0].agent, 'agent-user2');
  assert.equal(dispatched[0].action.payload.turnContext.actor.email, email);
  assert.equal(observers[0].initiator.displayId, owner);
  assert.equal(collaborations[0].sourceOwnerSsoId, owner);
  assert.equal(collaborations[0].targetOwnerSsoId, botOwner);
  const prompt = events.find((event) => event.eventName === 'prompt_submitted');
  assert.equal(prompt.actorSsoId, null);
  assert.equal(prompt.properties.collaboration, true);
  chat.session_id = 'native-session';
  assert.equal((await dispatcher.processBotMessage({ ...row, feishu_parent_message_id: 'old-card' }, config)).kind, 'queued');
  assert.equal(queued[0].chat.session_id, 'native-session');
  assert.equal(queued[0].payload.digitalEmployeeGrant.ownerSsoId, owner);
  assert.equal(queued[0].payload.turnContext.actor.email, email);
  assert.equal(queued[0].payload.subagentAllowed, false);
});

test('history recall uses user1 membership rather than inheriting user2 owner access', async () => {
  const f = await delegated();
  const source = { agentId: 'agent', taskId: 'task', chatId: 'chat', provider: 'codex', turnId: 'turn' };
  const access = load('module/bot-context/access.ts', {
    '../user-bot-gateway/digital-employees': f.gateway,
    '../rds/schema': { botContextSchemaAvailable: async () => true },
    '../rds': { queryOneWeaconRow: async (sql) => sql.includes('origin.bot_id')
      ? { bot_id: '1', app_id: 'app', owner_sso_id: botOwner, owner_open_id: 'owner-open', team_id: '7', allow_group_mentions_from_others: 1 }
      : requester(f.grant), queryWeaconRows: async (_sql, args) => [{ sso_id: args[0] }] },
  });
  const result = await access.authorizeBotContextSource(source);
  assert.equal(result.isOwner, false);
  assert.deepEqual(result.actorIds, [owner]);
  const predicate = access.botContextPredicates(result);
  assert.ok(predicate.params.includes(owner));
  assert.ok(predicate.params.includes(botOwner));
});

test('card and notify form entrypoints apply the same user1 access to the employee and user1', async () => {
  const f = await delegated();
  const captured = [];
  const welcome = load('module/user-bot-gateway/worktree-welcome-actions.ts', {
    './digital-employees': f.gateway,
    './group-worktrees': { getGroupWorktreeBinding: async () => ({ requirement_id: 7 }) },
    '../teams': { resolveRequirementForTask: async (_id, actor) => { assert.equal(actor, owner); if (!f.state.requirementAllowed) throw Error('团队不存在'); } },
  });
  const forms = load('module/user-bot-gateway/notify-form-interactions.ts', {
    './worktree-welcome-actions': welcome,
    '../rds': { queryOneWeaconRow: async () => ({ target_group_id: 'group', owner_sso_id: botOwner, task_id: 'task', chat_id: 'chat', provider: 'codex', schema_encrypted: '{}' }) },
    '../user-bots/credentials': { decryptBotSecret: (value) => value },
    '../bot/notify-form': { parseNotifyFormSchema: () => ({}), resolveNotifyFormCardAction: () => ({ key: 'submit', conversationKind: 'resume_chat' }),
      parseNotifyFormAnswers: () => ({}), renderNotifyFormPrompt: () => 'question' },
    './attachments': { encodeBotMessage: (value) => value },
    './store': { recordIncomingBotMessage: async (input) => { captured.push(input); return 'action'; } },
  });
  const employee = { config: f.config, feishuChatId: 'group', operatorOpenId: 'employee-open', operatorSsoId: null, digitalEmployee: f.grant };
  const user1 = { ...employee, operatorOpenId: 'user1-open', operatorSsoId: owner, digitalEmployee: null };
  for (const input of [employee, user1]) {
    assert.equal(await welcome.authorizedOperator(input), true);
    assert.equal(await forms.enqueueNotifyFormChat({ ...input, chatId: 'group', messageId: 'card', eventId: 'event', actionIdentity: {}, rawEvent: {} }), 'queued');
  }
  assert.equal(captured[0].senderSsoId, null);
  assert.equal(captured[0].digitalEmployee.ownerSsoId, owner);
  assert.equal(captured[1].senderSsoId, owner);
  f.state.requirementAllowed = false;
  await assert.rejects(welcome.authorizedOperator(employee), /授权人.*无需单独注册/);
  assert.equal(await welcome.authorizedOperator(user1), false);
  f.state.requirementAllowed = true;
  f.config.allowGroupMentionsFromOthers = false;
  await assert.rejects(welcome.authorizedOperator(employee), /未允许/);
  assert.equal(await welcome.authorizedOperator(user1), false);
});

test('user1 can take over employee questions after revocation, and still obeys user1 live ACL', async () => {
  const f = await delegated();
  await f.auth.revokeDigitalEmployee(owner, f.grant.id);
  const takeover = await f.gateway.digitalEmployeeOwnerTakeover(f.grant, 'user1-open', 'user1-tenant');
  assert.equal(takeover, undefined, 'an employee email cannot prove its owner');
  f.state.email = owner;
  const verified = await f.gateway.digitalEmployeeOwnerTakeover(f.grant, 'user1-open', 'user1-tenant');
  assert.deepEqual(verified, { ssoId: owner, openId: 'user1-open', userId: 'user1-tenant' });
  assert.equal((await f.gateway.validateDigitalEmployeeMessage(42, undefined, verified)).id, f.grant.id);
  f.state.allowOthers = false;
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, undefined, verified), /未允许/);
  f.state.allowOthers = true;
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, undefined, { ssoId: botOwner, openId: 'owner-open' }), /所有者已变更/);
});

test('question card submit and answer worker persist user1 takeover and reject user2 substitution', async () => {
  const f = await delegated();
  await f.auth.revokeDigitalEmployee(owner, f.grant.id);
  f.state.email = owner;
  const row = { outbox_id: 1, source_message_id: 42, owner_sso_id: botOwner, owner_open_id: 'owner-open', operator_open_id: 'employee-open',
    request_id: 'question', task_id: 'task', chat_id: 'chat', provider: 'codex', status: 'pending', questions_json: '[{"answerKey":"answer"}]',
    queued_payload_json: { groupTaskResume: { botId: 1, actorSsoId: botOwner, requirementId: 7, requester: requester(f.grant) } } };
  const submitted = [], guards = [];
  const question = load('module/user-bot-gateway/ask-user-question.ts', {
    'node:crypto': { randomUUID }, './digital-employees': f.gateway,
    '../rds': { queryOneWeaconRow: async (sql) => sql.startsWith('SELECT * FROM weacon_user_bot_messages') ? { digital_employee_json: f.grant } : row,
      withWeaconTransaction: async (fn) => fn({ query: async () => [row], execute: async (sql, args) => {
        if (sql.includes('interaction_answers_json = ?')) {
          row.answers_json = args[0]; row.submission_action_id = args[1]; row.interaction_submitter_json = args.at(-2);
        }
        return { affectedRows: 1 };
      } }), executeWeacon: async () => {} },
    '../lark/card-interaction-input': { parseAnswerInteractionInput: () => ({ answer: 'yes' }) },
    '../user-bots/credentials': { encryptBotSecret: (value) => value },
    '../tasks/claude': { getInteractiveChatContext: async (actor) => { assert.equal(actor, botOwner); return { chat: { task_id: 'task', session_id: 'session' }, task: { agent_id: 'user2-agent' } }; } },
    '../tasks/providers': { isChatProvider: () => true, providerAction: () => 'task-chat-send-codex' },
    './group-tasks': { validateGroupTaskResume: async (_chat, _task, guard) => guards.push(guard) },
    '../agents/registry': { dispatchAction: async (agent, action) => { submitted.push({ agent, action }); return { ok: true, body: { ok: true } }; } },
    '../lark/card-interaction-policy': { classifyCardDispatch: () => 'accepted' },
  });
  const input = { botId: 1, messageId: 'card', rawEvent: {} };
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'employee-open', operatorUserId: 'user-employee' }), 'forbidden');
  f.state.email = botOwner;
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'owner-open', operatorUserId: 'user2-tenant' }), 'forbidden');
  f.state.email = owner;
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'user1-open', operatorUserId: 'user1-tenant' }), 'queued');
  assert.equal(JSON.parse(row.interaction_submitter_json).ssoId, owner);
  row.status = 'queued';
  await question.processUserBotInteractions();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].agent, 'user2-agent');
  assert.equal(guards[0].requester.sender_sso_id, owner);
  assert.equal(guards[0].requester.digital_employee_json, undefined);
  f.state.requirementAllowed = false;
  await question.processUserBotInteractions();
  assert.equal(submitted.length, 1);
});

test('old snapshots retain owner-scoped semantics and missing 067 cannot authorize v2', async () => {
  const f = await delegated();
  const legacy = { ...f.grant }; delete legacy.version; delete legacy.botOwnerSsoId;
  await assert.rejects(f.gateway.authorizedDigitalEmployee(f.config, requester(legacy)), /撤销|变更/);
  f.state.principals = false;
  assert.equal(await f.gateway.resolveDigitalEmployee(f.config, 'user-employee'), null);
  await assert.rejects(f.gateway.authorizedDigitalEmployee(f.config, requester(f.grant)), /067/);
});

test('067 gate checks its immutable checksum without raising the ordinary Platform baseline', async () => {
  const migration = readFileSync(new URL('../module/rds/migrations/067_digital_employee_principals.sql', import.meta.url));
  const checksum = createHash('sha256').update(migration).digest('hex');
  let applied = false;
  const schema = load('module/rds/schema.ts', { './index': { queryOneWeaconRow: async (_sql, args) =>
    args[0] === '066' ? { checksum: 'e50f28acc4598448d0ce0604e3bfd1135636f1758a29477ea487ea90cc39ed00' }
      : applied ? { checksum } : null } });
  assert.equal(await schema.digitalEmployeePrincipalsSchemaAvailable(), false);
  applied = true;
  assert.equal(await schema.digitalEmployeePrincipalsSchemaAvailable(), true);
  assert.equal(await schema.digitalEmployeePrincipalsSchemaAvailable(), true);
});
