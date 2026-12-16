import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { chatDraftDisposition, chatSendError, isActiveTurnConflict } from '../app/lib/chatQueueDispatch.mjs';
import { queueTerminalStatus } from '../module/tasks/chat-message-queue-state.mjs';

test('recognizes active Claude, Codex, and TraeX turns as queue back-pressure', () => {
  assert.equal(isActiveTurnConflict('task-chat-send: chat already has an active turn'), true);
  assert.equal(isActiveTurnConflict('task-chat-send-codex: Codex thread already has an active turn'), true);
  assert.equal(isActiveTurnConflict('task-chat-send-traex: TraeX thread already has an active turn'), true);
  assert.equal(isActiveTurnConflict('network unavailable'), false);
});

test('extracts the nested Agent dispatch error returned by the send route', () => {
  assert.equal(chatSendError({ ok: false, body: { error: 'agent rejected turn' } }), 'agent rejected turn');
  assert.equal(chatSendError({ ok: false, error: 'route failed' }), 'route failed');
});

test('all chat panels retain a directly submitted draft when dispatch is deferred', () => {
  for (const file of ['app/tasks-claude-chat-panel.tsx', 'app/tasks-app-server-chat-panel.tsx']) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /sent === CHAT_QUEUE_DISPATCH_DEFERRED[\s\S]*await enqueueMessage\(draft\)/);
    assert.match(source, /await enqueueMessage\(draft\)[\s\S]*catch[\s\S]*setInput\(text\)/);
    assert.match(source, /historyCheckpoint\?\.chatId !== chatId/);
  }
});

test('ordinary follow-ups queue durably while idle collaboration remains direct', () => {
  assert.equal(chatDraftDisposition({ collaboration: false, sessionInitialized: true, running: false, queueLength: 0 }), 'queue');
  assert.equal(chatDraftDisposition({ collaboration: false, sessionInitialized: false, running: true, queueLength: 0 }), 'queue');
  assert.equal(chatDraftDisposition({ collaboration: false, sessionInitialized: false, running: false, queueLength: 0 }), 'direct');
  assert.equal(chatDraftDisposition({ collaboration: true, sessionInitialized: true, running: false, queueLength: 0 }), 'direct');
  assert.equal(chatDraftDisposition({ collaboration: true, sessionInitialized: true, running: true, queueLength: 0 }), 'block-collaboration');
  assert.equal(chatDraftDisposition({ collaboration: true, sessionInitialized: true, running: false, queueLength: 1 }), 'block-collaboration');
  for (const file of ['app/tasks-claude-chat-panel.tsx', 'app/tasks-app-server-chat-panel.tsx']) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /if \(!composerReady\)[\s\S]*对话状态仍在加载/);
    assert.match(source, /const disposition = chatDraftDisposition/);
    assert.match(source, /disposition === 'queue'[\s\S]*await enqueueMessage\(draft, !running && messageQueue\.length === 0(?:, getTraexHistoryBaseline\(\))?\)[\s\S]*clearMatchingDraft\(/);
    assert.match(source, /sent === CHAT_QUEUE_DISPATCH_DEFERRED[\s\S]*draft\.collaborationTarget[\s\S]*setCollaborationTarget\(draft\.collaborationTarget\)/);
  }
});

test('Claude unlocks after core state while other providers unlock after full initialization', () => {
  const claude = fs.readFileSync(new URL('../app/tasks-claude-chat-panel.tsx', import.meta.url), 'utf8');
  const appServer = fs.readFileSync(new URL('../app/tasks-app-server-chat-panel.tsx', import.meta.url), 'utf8');
  assert.match(claude, /params\.set\('core', '1'\)[\s\S]*finally \{[\s\S]*setComposerReady\(true\)[\s\S]*params\.delete\('core'\)/);
  assert.match(appServer, /finally \{[\s\S]*setComposerReady\(true\)/);
});

test('Claude keeps model validation behind background capability discovery', () => {
  const source = fs.readFileSync(new URL('../app/tasks-claude-chat-panel.tsx', import.meta.url), 'utf8');
  assert.match(source, /finally \{[\s\S]*setComposerCapabilitiesReady\(true\)/);
  assert.match(source, /if \(!running && text\.startsWith\('\/'\)\) \{\s*if \(!composerCapabilitiesReady\) \{\s*message\.info\('命令与 Skill 列表仍在加载，请稍后重试'\);\s*return;\s*\}\s*const commandName =[^\n]+\s*if \(commandName === 'model'\)/);
});

test('the persistent queue is server-backed and refreshes without a mounted consumer', () => {
  const source = fs.readFileSync(new URL('../app/components/ChatMessageQueue.tsx', import.meta.url), 'utf8');
  assert.match(source, /\/api\/tasks\/chat\/\$\{encodeURIComponent\(chatId\)\}\/queue/);
  assert.match(source, /window\.setInterval\(\(\) => void refresh\(\)\.catch/);
  assert.match(source, /window\.localStorage\.removeItem\(key\)/);
  // Mutation rejection and draft preservation are exercised behaviorally in
  // chat-queue-recovery.test.mjs, including the 409 refresh branch.
  assert.match(source, /<PaperClipOutlined \/> ×\{item\.attachmentCount \?\? item\.resources\?\.length\}/);
  assert.match(source, /const item = items\.find/);
});

test('all chat panels allow attachments while a turn is running and restore a cancelled queue item', () => {
  for (const file of ['app/tasks-claude-chat-panel.tsx', 'app/tasks-app-server-chat-panel.tsx']) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /disabled: Boolean\(collaborationTarget\)/);
    assert.match(source, /uploading=\{resourceUpload\.uploading\}/);
    assert.match(source, /removeQueuedMessage\(id\)\.then\(\(item\)/);
    assert.match(source, /setSelectedResources\(item\.resources\)/);
  }
});

test('server callback settles and drains the durable FIFO', () => {
  const queue = fs.readFileSync(new URL('../module/tasks/chat-message-queue.ts', import.meta.url), 'utf8');
  const runtime = fs.readFileSync(new URL('../module/tasks/chat-message-queue-runtime.ts', import.meta.url), 'utf8');
  const callback = fs.readFileSync(new URL('../app/api/callback/route.ts', import.meta.url), 'utf8');
  const route = fs.readFileSync(new URL('../app/api/tasks/chat/[chatId]/queue/route.ts', import.meta.url), 'utf8');
  const schema = fs.readFileSync(new URL('../module/rds/schema.ts', import.meta.url), 'utf8');
  const instrumentation = fs.readFileSync(new URL('../instrumentation.ts', import.meta.url), 'utf8');
  assert.match(queue, /status = 'queued' ORDER BY id LIMIT 1 FOR UPDATE/);
  assert.match(queue, /clientUserMessageId: row\.message_id/);
  assert.match(queue, /dispatch\.status === 504[\s\S]*\? 'dispatch_unknown'/);
  assert.match(queue, /SET status = \?, lease_expires_at = NULL, last_error = \?[\s\S]*status = 'dispatching'/);
  assert.match(queue, /state\.pending\.add\(chatId\)/);
  assert.match(queue, /state\.pending\.delete\(chatId\)[\s\S]*drainChatMessageQueue\(chatId\)/);
  assert.match(queue, /origin\?: 'user' \| 'user-bot' \| 'claude-auto-continue'/);
  assert.match(queue, /input\.actionId \?\? existing\?\.action_id \?\? randomUUID\(\)/);
  assert.match(queue, /item\.origin === 'user-bot'[\s\S]*markQueuedBotTurnRunning/);
  assert.match(queue, /item\.origin === 'user-bot' && status === 'cancelled'[\s\S]*settleBotTurn/);
  assert.match(queue, /!chat \|\| !task \|\| task\.archived_at \|\| !agent \|\| \(!chat\.session_id[\s\S]*claimedPayload\.origin === 'user-bot'[\s\S]*settleBotTurn/);
  assert.match(queue, /status IN \('queued','dispatching','dispatch_unknown','running'\)/);
  assert.doesNotMatch(queue, /row\.status === 'queued'.*return null/);
  assert.match(queue, /settleChatMessage[\s\S]*withWeaconTransaction[\s\S]*status IN \('queued','dispatching','dispatch_unknown','running'\) FOR UPDATE/);
  assert.match(queue, /markQueuedBotTurnRunning\(row\.id, row\.action_id\)/);
  assert.match(queue, /busy \? `active-turn:\$\{error\}` : error/);
  assert.match(queue, /旧协同队列消息无法自动迁移/);
  assert.match(callback, /settleChatMessage/);
  assert.match(callback, /body\.type === 'chat-failed' && p\.interrupted === true/);
  assert.match(callback, /void drainMainChat\(chatId\);[\s\S]*void drainChatMessageQueue\(chatId\);/);
  assert.match(callback, /drainChatMessageQueue\(chatId\)/);
  assert.match(queue, /getClaudeAutoContinueEnabled/);
  assert.match(queue, /status = 'cancelled'/);
  assert.match(queue, /status IN \('queued','steering','dispatch_unknown','failed'\)/);
  assert.match(queue, /cancelChatMessage[\s\S]*drainChatMessageQueue\(chatId\)/);
  assert.match(queue, /listRecoverableChatQueueIds[\s\S]*lease_expires_at < CURRENT_TIMESTAMP/);
  assert.match(queue, /recoverOrphanedRunningChatMessages[\s\S]*agent\.instance_started_at > queued\.dispatched_at/);
  assert.match(queue, /INTERVAL 2 MINUTE[\s\S]*NOT JSON_CONTAINS/);
  assert.match(queue, /stage: 'chat-failed'[\s\S]*interrupted: true[\s\S]*orphaned: true/);
  assert.match(runtime, /recoverOrphanedRunningChatMessages[\s\S]*listRecoverableChatQueueIds[\s\S]*drainChatMessageQueue/);
  assert.match(instrumentation, /startChatMessageQueueRuntime/);
  assert.match(schema, /ensureChatMessageQueueSchema/);
  assert.match(schema, /assertAppliedMigration\('待发送队列', '024', '44e370b4/);
  assert.match(route, /需要 Weacon schema \\d\+/);
  assert.match(route, /resolveReadyResources[\s\S]*\.catch\(\(\) => \{/);
  assert.match(route, /attachmentCount: resourceIds\.length/);
  assert.match(route, /blocked: row\.status === 'dispatch_unknown' \|\| row\.status === 'failed' \|\| resourceError !== null/);
});

test('stopping a running queue item cancels it so the next FIFO item can run', () => {
  assert.equal(queueTerminalStatus({ succeeded: false, interrupted: true, origin: 'user' }), 'cancelled');
  assert.equal(queueTerminalStatus({ succeeded: false, interrupted: false, origin: 'user' }), 'failed');
  assert.equal(queueTerminalStatus({ succeeded: true, interrupted: false, origin: 'user' }), 'succeeded');
});

test('stop restores the interrupted draft only after success, including attachments', () => {
  for (const file of ['app/tasks-claude-chat-panel.tsx', 'app/tasks-app-server-chat-panel.tsx']) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /if \(!json\.ok\) throw[\s\S]*setInput\(recovered\.text\)/);
    assert.match(source, /setSelectedResources\(latestPendingUser\?\.resources \?\? latestUserMessage\?\.resources \?\? \[\]\)/);
    assert.match(source, /restoreDevboxTargetDraft\(latestPendingUser\?\.text \?\? latestUserMessage\?\.text \?\? '',\s*latestPendingUser\?\.mentions \?\? latestUserMessage\?\.mentions/);
    assert.match(source, /setSelectedMentions\(recovered\.mentions\)/);
    assert.match(source, /resources: draft\.resources, mentions: draft\.mentions, status: 'sending'/);
    assert.match(source, /json\.reconciled \|\| json\.result\?\.interrupted === false[\s\S]*setRunning\(false\)/);
  }
  const claudePanel = fs.readFileSync(new URL('../app/tasks-claude-chat-panel.tsx', import.meta.url), 'utf8');
  assert.match(claudePanel, /if \(!input\.trim\(\)\) \{\s*const recovered = restoreDevboxTargetDraft\([\s\S]*setInput\(recovered\.text\)[\s\S]*setSelectedMentions\(recovered\.mentions\)/);
  assert.match(claudePanel, /if \(selectedResources\.length === 0\) \{[\s\S]*setSelectedResources/);
  const commandRoute = fs.readFileSync(new URL('../app/api/tasks/chat/[chatId]/command/route.ts', import.meta.url), 'utf8');
  assert.match(commandRoute, /confirmedInactive[\s\S]*cancelInactiveRunningChatMessage/);
  assert.match(commandRoute, /reconciled/);
});

test('all supported queue composers delegate insertion to the shared durable delivery client', () => {
  const queueComponent = fs.readFileSync(new URL('../app/components/ChatMessageQueue.tsx', import.meta.url), 'utf8');
  const hook = fs.readFileSync(new URL('../app/components/useChatSteering.ts', import.meta.url), 'utf8');
  assert.match(queueComponent, /EnterOutlined/);
  assert.match(queueComponent, /onInject\(item\.id\)/);
  assert.match(queueComponent, /disabled=\{injectingId === item\.id \|\| item\.status === 'steering'\}/);
  for (const file of ['tasks-app-server-chat-panel.tsx', 'tasks-claude-chat-panel.tsx']) {
    const panel = fs.readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8');
    assert.match(panel, /void steering\.submit\(item\)/);
    assert.match(panel, /item\.status === 'queued' && !item\.blocked && !item\.collaborationTarget/);
    assert.doesNotMatch(panel, /steeredUserEvent/);
  }
  assert.match(hook, /operation: 'steer', expectedRunId: latest\.runId/);
  assert.match(hook, /persist\([\s\S]*dispatched = true;[\s\S]*await fetch/);
});

test('terminal history reconciliation retains the next queued turn started concurrently', () => {
  for (const file of ['app/tasks-claude-chat-panel.tsx', 'app/tasks-app-server-chat-panel.tsx']) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /historyReconcileFloor\.current = receivedOrder\.current;[\s\S]*setHistoryRefreshVersion/);
    assert.match(source, /liveSinceReconcile = current\.filter\(\(event\) => event\.receivedOrder >= reconcileFloor\)/);
    assert.match(source, /mergeEvents\(history, \[\.\.\.localSubmissions, \.\.\.acceptedMessages, \.\.\.liveSinceReconcile\]\)/);
  }
});
