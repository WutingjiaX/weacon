import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as chatMentions from '../app/lib/chatMentions.mjs';
import * as externalAppPolicy from '../module/user-bot-gateway/external-app-policy.mjs';
import * as commands from '../module/user-bot-gateway/commands.ts';

import { load, fixture, owner, email } from './digital-employee-fixture.mjs';

test('multiple grants normalize email, serialize duplicate additions, isolate owners and retain revoked IDs', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, '  EMPLOYEE@example.test  ');
  const [first] = await f.auth.listDigitalEmployees(owner);
  assert.equal(first.email, email);
  assert.deepEqual(await f.auth.listDigitalEmployees('another-owner'), []);
  const additions = await Promise.allSettled([f.auth.addDigitalEmployee(owner, email), f.auth.addDigitalEmployee(owner, email)]);
  assert.ok(additions.every((item) => item.status === 'rejected'));
  await f.auth.addDigitalEmployee('another-owner', email);
  await f.auth.revokeDigitalEmployee('another-owner', first.id);
  assert.equal((await f.auth.listDigitalEmployees(owner)).length, 1);
  await f.auth.revokeDigitalEmployee(owner, first.id);
  await f.auth.addDigitalEmployee(owner, email);
  assert.notEqual((await f.auth.listDigitalEmployees(owner))[0].id, first.id);
  assert.equal(f.state.rows[0].revoked, true);
  await f.auth.addDigitalEmployee(owner, 'second@example.test');
  assert.equal((await f.auth.listDigitalEmployees(owner)).length, 2);
});

test('invalid, unknown, and schema-unavailable additions never persist grants', async () => {
  const f = fixture();
  for (const value of [null, '', 'bad', '<x>@example.test', 'x @example.test']) await assert.rejects(f.auth.addDigitalEmployee(owner, value));
  f.state.visible = false;
  await assert.rejects(f.auth.addDigitalEmployee(owner, email), /未找到/);
  assert.deepEqual(f.state.rows, []);
  f.state.available = false;
  await assert.rejects(f.auth.addDigitalEmployee(owner, email), /066/);
  assert.equal(await f.gateway.resolveDigitalEmployee(f.config, 'user-employee'), null);
  assert.equal(f.state.calls, 0);
});

test('unregistered digital employees use owner access even with both collaboration gates off; apps and Team Bots cannot inherit it', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, email);
  const grant = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  assert.equal(grant.email, email);
  assert.equal(await f.gateway.resolveDigitalEmployee(f.config, ''), null);
  const requester = { sender_kind: 'user', sender_open_id: 'employee-open', sender_sso_id: null, digital_employee_json: JSON.stringify(grant) };
  assert.equal(await f.access.isGroupTasksCollaborator(f.config, requester), false);
  await f.access.authorizeGroupTasksRequester(f.config, requester, 7);
  await assert.rejects(f.gateway.authorizedDigitalEmployee({ ...f.config, teamId: 1 }, requester));
  await assert.rejects(f.gateway.authorizedDigitalEmployee(f.config, { ...requester, sender_kind: 'app' }));
  await assert.rejects(f.gateway.authorizedDigitalEmployee({ ...f.config, ownerSsoId: 'another-owner' }, requester));
  assert.equal(await f.gateway.resolveDigitalEmployee({ ...f.config, teamId: 1 }, 'user-employee'), null);
  assert.equal(await f.gateway.resolveDigitalEmployee(f.config, 'different-user'), null);
  f.state.email = 'changed@example.test';
  assert.equal(await f.gateway.resolveDigitalEmployee(f.config, 'user-employee'), null);
});

test('exact grant revocation, re-addition, Bot transfer/disable, and original-message loss cancel queued authorization', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, email);
  const grant = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  f.state.message = JSON.stringify(grant);
  assert.equal((await f.gateway.validateDigitalEmployeeMessage('user-bot:42', grant)).id, grant.id);
  f.state.enabled = 0;
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, grant), /关闭/);
  f.state.enabled = 1; f.state.botOwner = 'another-owner';
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, grant), /撤销|变更/);
  f.state.botOwner = owner;
  await f.auth.revokeDigitalEmployee(owner, grant.id);
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, grant), /撤销/);
  await f.auth.addDigitalEmployee(owner, email);
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, grant), /撤销/);
  f.state.message = null;
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage(42, grant), /原始消息/);
  await assert.rejects(f.gateway.validateDigitalEmployeeMessage('invalid', grant));
});

test('ingress persists the real sender and delegation separately, including owner-equivalent commands', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, email);
  const grant = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  let persisted;
  const store = load('module/user-bot-gateway/store.ts', {
    'node:crypto': { randomUUID }, './commands': commands, './external-app-policy.mjs': externalAppPolicy, './command-policy': { commandNeedsGroupTarget: () => true },
    '../rds/schema': { ...f.schema, ensureUserBotTopicSchema: async () => {} },
    '../user-bots/credentials': { encryptBotSecret: (text) => text },
    '../analytics/bot-links': { publicBotTasksUrl: () => 'https://example.test' },
    '../rds': { withWeaconTransaction: async (fn) => fn({
      queryOne: async (sql) => sql.includes('conversation_id FROM') ? { conversation_id: 'conversation' } : { id: 42, action_id: 'action' },
      execute: async (sql, args) => {
        assert.equal((sql.match(/\?/g) ?? []).length, args.length);
        if (sql.includes('INSERT INTO weacon_user_bot_messages')) persisted = { sql, args };
        return { affectedRows: 1 };
      },
    }) },
  });
  const input = { botId: 1, ownerSsoId: owner, ownerOpenId: 'owner-open', senderKind: 'user', senderOpenId: 'employee-open',
    senderExternalId: 'user:employee-open', senderSsoId: null, senderAppId: null, senderOpenBotId: null,
    digitalEmployee: grant, chatType: 'group', mentionedBot: true, messageType: 'text', content: 'implement',
    privateTargetConfigured: true, groupTargetReady: true, allowGroupMentionsFromOthers: false, allowCrossTeamGroupMentions: false };
  assert.equal(store.classifyIncomingBotMessage(input).ingressResult, 'accepted');
  assert.equal(store.classifyIncomingBotMessage({ ...input, content: '/archive' }).command.name, 'archive');
  assert.equal(store.classifyIncomingBotMessage({ ...input, digitalEmployee: null }).status, 'rejected_sender');
  assert.equal(store.classifyIncomingBotMessage({ ...input, chatType: 'p2p' }).status, 'rejected_sender');
  assert.equal(store.classifyIncomingBotMessage({ ...input, senderKind: 'app' }).status, 'rejected_sender');
  await store.recordIncomingBotMessage(input);
  assert.equal(persisted.args[7], 'employee-open');
  assert.equal(persisted.args[12], null, 'never replace sender SSO with owner');
  assert.deepEqual(JSON.parse(persisted.args.at(-1)), grant);
});

test('model identity preserves the verified employee email and delegated owner without requiring Weacon registration', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, email);
  const grant = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  const context = load('module/tasks/turn-context.ts', { '../auth/digital-employees': f.auth });
  const result = await context.botTurnContext({ sender_kind: 'user', sender_sso_id: null, sender_open_id: 'employee-open', digital_employee_json: grant }, f.config);
  assert.equal(result.actor.email, email);
  assert.notEqual(result.actor.ssoId, owner);
  assert.match(context.firstTurnContextPrompt(result), /数字员工/);
  assert.match(context.firstTurnContextPrompt(result), /由 owner@example.test 授权/);
});

test('feature migration has an exact checksum and is optional for legacy messages', () => {
  const migration = readFileSync(new URL('../module/rds/migrations/066_main_bot_notify.sql', import.meta.url));
  const schema = readFileSync(new URL('../module/rds/schema.ts', import.meta.url), 'utf8');
  assert.ok(schema.includes(createHash('sha256').update(migration).digest('hex')));
  assert.match(migration.toString(), /digital_employee_json.*json DEFAULT NULL/);
});

test('question cards allow the original employee and owner takeover, reject other employees and revoked grants before writing answers', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, email);
  const grant = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  f.state.message = JSON.stringify(grant);
  let writes = 0;
  const row = { outbox_id: 1, source_message_id: 42, owner_sso_id: owner, owner_open_id: 'owner-open', operator_open_id: 'employee-open',
    request_id: 'request', task_id: 'task', chat_id: 'chat', status: 'pending', questions_json: '[{"answerKey":"answer"}]' };
  const question = load('module/user-bot-gateway/ask-user-question.ts', {
    'node:crypto': { randomUUID }, './digital-employees': f.gateway,
    '../rds': { queryOneWeaconRow: async () => row, withWeaconTransaction: async (fn) => fn({ execute: async () => { writes++; return { affectedRows: 1 }; } }) },
    '../lark/card-interaction-input': { parseAnswerInteractionInput: () => ({ answer: 'approved' }) },
    '../user-bots/credentials': { encryptBotSecret: (value) => value },
  });
  const input = { botId: 1, messageId: 'message', rawEvent: {} };
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'other-employee-open' }), 'forbidden');
  assert.equal(writes, 0);
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'employee-open' }), 'queued');
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'owner-open' }), 'queued');
  await f.auth.revokeDigitalEmployee(owner, grant.id);
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'employee-open' }), 'forbidden');
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'owner-open' }), 'queued');
  assert.equal(writes, 3);
});

test('Platform Bot verifies the reverse user_id/email mapping before a setting can bind an employee', async () => {
  const requests = [];
  let returnedEmail = email;
  const lark = load('module/lark/users.ts', { './client': { larkRequest: async (path, input) => {
    requests.push({ path, input });
    if (path.includes('batch_get_id')) return { code: 0, data: { user_list: [{ user_id: 'employee-user', email }] } };
    return { code: 0, data: { user: { email: returnedEmail } } };
  } } });
  assert.deepEqual(await lark.resolveLarkUserByEmail(email), { userId: 'employee-user' });
  assert.equal(requests[0].path, '/contact/v3/users/batch_get_id?user_id_type=user_id');
  assert.deepEqual(JSON.parse(requests[0].input.body), { emails: [email] });
  assert.equal(requests[1].path, '/contact/v3/users/employee-user?user_id_type=user_id');
  returnedEmail = 'other@example.test';
  assert.equal(await lark.resolveLarkUserByEmail(email), null);
});

test('settings routes derive the owner solely from the authenticated session and reject unauthenticated callers', async () => {
  let loggedIn = true;
  const calls = [];
  const modules = {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    'next/headers': { cookies: () => ({ get: () => loggedIn ? { value: 'session' } : undefined }) },
    '@/module/auth': { SESSION_COOKIE_NAME: 'session', parseSession: () => ({ ssoId: owner }) },
    '@/module/rds/schema': { digitalEmployeesSchemaAvailable: async () => true, digitalEmployeePrincipalsSchemaAvailable: async () => false },
    '@/module/auth/digital-employees': {
      DigitalEmployeeInputError: class extends Error {}, listDigitalEmployees: async (id) => { calls.push(['list', id]); return []; },
      addDigitalEmployee: async (...args) => calls.push(['add', ...args]),
      revokeDigitalEmployee: async (...args) => calls.push(['revoke', ...args]),
    },
  };
  const collection = load('app/api/user/digital-employees/route.ts', modules);
  const detail = load('app/api/user/digital-employees/[id]/route.ts', modules);
  assert.equal((await collection.GET()).status, 200);
  assert.equal((await collection.POST({ json: async () => ({ email, ownerSsoId: 'victim' }) })).status, 200);
  assert.equal((await detail.DELETE({}, { params: { id: '12' } })).status, 200);
  assert.deepEqual(calls, [['list', owner], ['add', owner, email], ['list', owner], ['revoke', owner, '12']]);
  loggedIn = false;
  assert.equal((await collection.GET()).status, 401);
  assert.equal((await collection.POST({})).status, 401);
  assert.equal((await detail.DELETE({}, { params: { id: '12' } })).status, 401);
  assert.equal(calls.length, 4);
});

test('revoking a digital employee while a queued turn waits for the preference lock cancels it before Provider I/O', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, email);
  const grant = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  f.state.message = JSON.stringify(grant);
  let status = 'queued', dispatched = 0, settled = 0;
  const chatId = randomUUID();
  const row = { id: 1, action_id: 'action', message_id: 'user-bot:42', chat_id: chatId, payload_json: {
    origin: 'user-bot', text: 'implement', resourceIds: [], mentions: [], digitalEmployeeGrant: grant,
  } };
  const queue = load('module/tasks/chat-message-queue.ts', {
    'node:crypto': { randomUUID }, '../../app/lib/chatMentions.mjs': chatMentions,
    '../rds': { withWeaconTransaction: async (fn) => fn({ execute: async () => {},
      queryOne: async (sql) => sql.includes("status = 'queued'") && status === 'queued' ? row : null,
    }), executeWeacon: async (_sql, args) => { status = args[0]; } },
    '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
    './registry': { getChatById: async () => ({ chat_id: chatId, task_id: 'task', owner_sso_id: owner, session_id: 'native', provider: 'codex' }),
      getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'agent' }) },
    '../agents/registry': { getAgent: async () => ({ agent_id: 'agent' }), dispatchAction: async () => { dispatched++; } },
    './app-server': { chatSettings: (value) => value ?? {} },
    './resources': { resolveReadyResources: async () => [] },
    './subagent-policy': { prepareSubagentTurn: async () => false },
    './subagent-injection-control': { dispatchUserTurn: (_id, dispatch) => dispatch() },
    './chat-preference-lock': { withChatPreferenceLock: async (_id, run) => { await f.auth.revokeDigitalEmployee(owner, grant.id); return run(); } },
    '../user-bot-gateway/digital-employees': f.gateway,
    '../user-bot-gateway/store': { settleBotTurn: async () => { settled++; } },
  });
  await queue.drainChatMessageQueue(chatId);
  assert.equal(dispatched, 0);
  assert.equal(status, 'cancelled');
  assert.equal(settled, 1);
});

test('dispatcher treats digital employees as owners for group management commands and checks revocation before side effects', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, email);
  const grant = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  f.state.message = JSON.stringify(grant);
  let connected = 0, completed = 0, failed = 0, errorCards = 0;
  const dispatcher = load('module/user-bot-gateway/dispatcher.ts', {
    './digital-employees': f.gateway, './commands': commands,
    './group-tasks-resume': { GroupTasksEnqueueUnknownError: class extends Error {} },
    './group-worktrees': { getGroupWorktreeBinding: async () => ({ requirement_id: 7 }),
      connectGroupRequirementToMeego: async ({ config, chatId }) => { assert.equal(config.ownerSsoId, owner); assert.equal(chatId, 'group'); connected++; } },
    '../analytics/bot-links': { publicBotTasksUrl: () => 'https://example.test' },
    './store': { getBotConversation: async () => ({ conversation_id: 'conversation' }),
      botMessageContent: () => '/connect-meego https://meego.example.test/work/7', botMessageAttachmentRefs: () => [],
      completeBotCommand: async (_id, _message, _url, error) => { if (error) errorCards++; else completed++; }, failBotMessage: async () => { failed++; } },
  });
  const row = { id: 42, bot_id: 1, conversation_id: 'conversation', chat_type: 'group', feishu_chat_id: 'group',
    sender_kind: 'user', sender_open_id: 'employee-open', sender_sso_id: null, digital_employee_json: grant, command: 'connect-meego' };
  assert.equal((await dispatcher.processBotMessage(row, f.config)).kind, 'command_completed');
  assert.equal(connected, 1);
  await f.auth.revokeDigitalEmployee(owner, grant.id);
  assert.equal((await dispatcher.processBotMessage(row, f.config)).kind, 'failed');
  assert.equal(connected, 1);
  assert.equal(completed, 1);
  assert.equal(failed, 1);
  assert.equal(errorCards, 1);
});

test('pre-batch candidate checks do not call contacts and a miss preserves ordinary identity resolution', async () => {
  const f = fixture();
  assert.equal(await f.gateway.isDigitalEmployeeCandidate(f.config, 'user-employee'), false);
  await f.auth.addDigitalEmployee(owner, email);
  assert.equal(await f.gateway.isDigitalEmployeeCandidate(f.config, 'user-employee'), true);
  assert.equal(await f.gateway.isDigitalEmployeeCandidate(f.config, 'ordinary-user'), false);
  assert.equal(await f.gateway.isDigitalEmployeeCandidate({ ...f.config, teamId: 3 }, 'user-employee'), false);
  assert.equal(f.state.calls, 0);
  await f.auth.revokeDigitalEmployee(owner, f.state.rows[0].id);
  assert.equal(await f.gateway.isDigitalEmployeeCandidate(f.config, 'user-employee'), false);
});

test('employee delegation verifies a fresh email even when a cached mapping exists', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, email);
  f.state.cachedEmail = email;
  f.state.email = 'changed@example.test';
  const resolveEmail = f.gateway.senderEmailResolver('user-employee');
  assert.equal(await resolveEmail(), email);
  assert.equal(await f.gateway.resolveDigitalEmployee(f.config, 'user-employee', resolveEmail), null);
  assert.equal(await resolveEmail(), 'changed@example.test');
  assert.equal(f.state.calls, 1);
  f.state.email = 'updated@example.test';
  assert.equal(await resolveEmail(), 'changed@example.test');
  const resolveNextEmail = f.gateway.senderEmailResolver('user-employee');
  assert.equal(await f.gateway.resolveDigitalEmployee(f.config, 'user-employee', resolveNextEmail), null);
  assert.equal(await resolveNextEmail(), 'updated@example.test');
  assert.equal(f.state.calls, 2);
});

test('owner takeover survives employee revocation through queued answering and keeps group resume target guards', async () => {
  const f = fixture();
  await f.auth.addDigitalEmployee(owner, email);
  const grant = await f.gateway.resolveDigitalEmployee(f.config, 'user-employee');
  f.state.message = JSON.stringify(grant);
  await f.auth.revokeDigitalEmployee(owner, grant.id);
  const row = { outbox_id: 1, source_message_id: 42, owner_sso_id: owner, owner_open_id: 'owner-open', operator_open_id: 'employee-open',
    request_id: 'request', task_id: 'task', chat_id: 'chat', status: 'pending', questions_json: '[{"answerKey":"answer"}]', provider: 'codex', attempt_count: 1,
    queued_payload_json: { groupTaskResume: { botId: 1, actorSsoId: owner, requirementId: 7, sessionId: 'session', requester: { sender_kind: 'user', digital_employee_json: grant } } } };
  const writes = [], dispatched = [], guards = [];
  const question = load('module/user-bot-gateway/ask-user-question.ts', {
    'node:crypto': { randomUUID }, './digital-employees': f.gateway,
    '../rds': {
      queryOneWeaconRow: async () => row,
      withWeaconTransaction: async (fn) => fn({
        execute: async (sql, args = []) => {
          if (sql.includes('interaction_answers_json = ?')) {
            assert.match(sql, /interaction_submitter_json = \?/);
            row.answers_json = args[0]; row.submission_action_id = args[1]; row.interaction_submitter_json = args.at(-2);
          }
          return { affectedRows: 1 };
        }, query: async () => [row],
      }), executeWeacon: async (...args) => { writes.push(args); },
    },
    '../lark/card-interaction-input': { parseAnswerInteractionInput: () => ({ answer: 'yes' }) },
    '../user-bots/credentials': { encryptBotSecret: (value) => value },
    '../tasks/claude': { getInteractiveChatContext: async (actor) => { assert.equal(actor, owner); return { chat: { task_id: 'task', session_id: 'session' }, task: { agent_id: 'agent' } }; } },
    '../tasks/providers': { isChatProvider: () => true, providerAction: () => 'task-chat-send-codex' },
    './group-tasks': { validateGroupTaskResume: async (_chat, _task, guard) => { guards.push(guard); assert.equal(guard.requester.sender_open_id, 'owner-open'); assert.equal(guard.requester.digital_employee_json, undefined); } },
    '../agents/registry': { dispatchAction: async (...args) => { dispatched.push(args); return { ok: true, body: { ok: true } }; } },
    '../lark/card-interaction-policy': { classifyCardDispatch: () => 'accepted' },
  });
  const input = { botId: 1, messageId: 'card', rawEvent: {} };
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'employee-open' }), 'forbidden');
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'other-open' }), 'forbidden');
  assert.equal(await question.answerUserBotInteraction({ ...input, operatorOpenId: 'owner-open' }), 'queued');
  assert.deepEqual(JSON.parse(row.interaction_submitter_json), { ssoId: owner, openId: 'owner-open' });
  row.status = 'queued';
  await question.processUserBotInteractions();
  assert.equal(dispatched.length, 1);
  assert.equal(guards[0].sessionId, 'session');
  assert.equal(guards[0].requirementId, 7);
  assert.ok(writes.some(([sql]) => sql.includes("interaction_status = 'submitted'")));
  // An employee's queued answer still fails after revocation; it cannot reuse the owner's snapshot.
  row.interaction_submitter_json = null;
  await question.processUserBotInteractions();
  assert.equal(dispatched.length, 1);
  // A saved owner answer also cannot cross a Bot ownership transfer.
  row.interaction_submitter_json = JSON.stringify({ ssoId: owner, openId: 'owner-open' });
  f.state.botOwner = 'new-owner@example.test';
  await question.processUserBotInteractions();
  assert.equal(dispatched.length, 1);
});

test('runtime identity resolution keeps legacy owners, ordinary collaborators, Team Bots and missing migrations working with one contact call', async () => {
  const source = readFileSync(new URL('../module/user-bot-gateway/runtime.ts', import.meta.url), 'utf8');
  const principal = source.slice(source.indexOf('async function resolveMessagePrincipal('), source.indexOf('\nfunction externalBotHash('));
  const sso = source.slice(source.indexOf('async function resolveSenderSsoId('), source.indexOf('\nfunction senderResolutionMessage('));
  const compiled = ts.transpileModule(`${principal}\n${sso}\nexport { resolveMessagePrincipal };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const f = fixture();
  const userLookups = [];
  const api = {};
  new Function('exports', 'senderEmailResolver', 'resolveDigitalEmployee', 'authorizedDigitalEmployee', 'queryOneWeaconRow', 'rawMessageSender', 'tenantUserId', 'nonEmptyString', compiled)(
    api, f.gateway.senderEmailResolver, f.gateway.resolveDigitalEmployee, f.gateway.authorizedDigitalEmployee,
    async (_sql, [senderEmail]) => { userLookups.push(senderEmail); return { sso_id: 'member@example.test' }; },
    (message) => message.raw.sender, (message) => message.raw.sender.sender_id.user_id, (value) => value,
  );
  const config = { ...f.config, allowGroupMentionsFromOthers: true };
  const message = (userId, senderId = 'member-open') => ({ chatType: 'group', senderId,
    raw: { sender: { sender_type: 'user', sender_id: { user_id: userId } } } });
  await f.auth.addDigitalEmployee(owner, email);
  let result = await api.resolveMessagePrincipal(config, {}, message('ordinary-user'), true);
  assert.equal(result.ssoId, 'member@example.test');
  assert.equal(result.digitalEmployee, null);
  assert.equal(f.state.calls, 1);
  // A stale email mapping must also reuse its already-resolved email for the ordinary ACL path.
  f.state.email = 'changed@example.test';
  result = await api.resolveMessagePrincipal(config, {}, message('user-employee'), true);
  assert.equal(result.ssoId, 'member@example.test');
  assert.equal(f.state.calls, 2);
  assert.deepEqual(userLookups, [email, 'changed@example.test']);
  result = await api.resolveMessagePrincipal(config, {}, message('owner-user', 'owner-open'), true);
  assert.equal(result.ssoId, owner);
  assert.equal(f.state.calls, 2);
  result = await api.resolveMessagePrincipal({ ...config, teamId: 7 }, {}, message('ordinary-user'), true);
  assert.equal(result.ssoId, 'member@example.test');
  assert.equal(f.state.calls, 3);
  f.state.available = false;
  result = await api.resolveMessagePrincipal(config, {}, message('ordinary-user'), true);
  assert.equal(result.ssoId, 'member@example.test');
  assert.equal(f.state.calls, 4);

  // Regular group messages keep the live email verified before batching.
  f.state.available = true;
  f.state.cachedEmail = email;
  const resolveEmail = f.gateway.senderEmailResolver('user-employee');
  const employee = await f.gateway.resolveDigitalEmployee(config, 'user-employee', resolveEmail);
  assert.equal(employee, null);
  await api.resolveMessagePrincipal(config, {}, {
    ...message('user-employee'), weaconDigitalEmployee: employee, weaconSenderEmailResolver: resolveEmail,
  }, true);
  assert.equal(userLookups.at(-1), 'changed@example.test');
  assert.equal(f.state.calls, 5);
});

test('legacy question cards preserve the original submitter rule and SQL when migration 066 is absent', async () => {
  const f = fixture();
  f.state.available = false;
  const row = { outbox_id: 1, source_message_id: 42, owner_sso_id: owner, owner_open_id: 'owner-open', operator_open_id: 'member-open',
    request_id: 'q', task_id: 'task', chat_id: 'chat', status: 'pending', questions_json: '[{"answerKey":"answer"}]' };
  const writes = [];
  const api = load('module/user-bot-gateway/ask-user-question.ts', {
    'node:crypto': { randomUUID }, './digital-employees': f.gateway,
    '../rds': { queryOneWeaconRow: async () => row, withWeaconTransaction: async (fn) => fn({ execute: async (sql, args) => {
      assert.doesNotMatch(sql, /interaction_submitter_json/);
      assert.equal((sql.match(/\?/g) ?? []).length, args.length);
      writes.push(args); return { affectedRows: 1 };
    } }) },
    '../lark/card-interaction-input': { parseAnswerInteractionInput: () => ({ answer: 'yes' }) },
    '../user-bots/credentials': { encryptBotSecret: (value) => value },
  });
  const input = { botId: 1, messageId: 'card', rawEvent: {} };
  assert.equal(await api.answerUserBotInteraction({ ...input, operatorOpenId: 'owner-open' }), 'forbidden');
  assert.equal(await api.answerUserBotInteraction({ ...input, operatorOpenId: 'member-open' }), 'queued');
  assert.equal(writes.length, 1);
});
