import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Requires Node 22+. */ }
function load(file, modules = {}) {
  const code = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => modules[name] ?? {});
  return exports;
}
function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

for (const provider of ['codex', 'traex', 'dsh', 'antigravity']) {
  test(provider + ': FIFO rereads preferences after preparation and locks through acceptance', { skip: !DatabaseSync }, async t => {
    const id = randomUUID();
    const db = new DatabaseSync(':memory:'); t.after(() => db.close());
    db.exec(`CREATE TABLE weacon_task_chats (chat_id TEXT, allow_shared_continue INTEGER);
      CREATE TABLE weacon_chat_message_queue (id INTEGER PRIMARY KEY, message_id TEXT, action_id TEXT,
        chat_id TEXT, task_id TEXT, owner_sso_id TEXT, prompt_text TEXT, payload_json TEXT, status TEXT,
        completed_at TEXT, dispatched_at TEXT, lease_expires_at TEXT, last_error TEXT, attempt_count INTEGER DEFAULT 0);`);
    db.prepare('INSERT INTO weacon_task_chats VALUES (?, 1)').run(id);
    db.prepare(`INSERT INTO weacon_chat_message_queue
      (message_id, action_id, chat_id, task_id, owner_sso_id, prompt_text, payload_json, status)
      VALUES ('message', 'action', ?, 'task', 'owner', 'hello', ?, 'queued')`)
      .run(id, JSON.stringify({ text: 'hello', mentions: [], resourceIds: [], origin: 'user' }));
    const sql = value => value.replaceAll(' FOR UPDATE', '')
      .replaceAll('DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 2 MINUTE)', "datetime('now', '+2 minutes')")
      .replaceAll('CURRENT_TIMESTAMP(3)', 'CURRENT_TIMESTAMP');
    const tx = {
      queryOne: async (query, args) => db.prepare(sql(query)).get(...args),
      execute: async (query, args) => ({ affectedRows: db.prepare(sql(query)).run(...args).changes }),
    };
    const lock = load('module/tasks/chat-preference-lock.ts');
    const preparing = gate(), prepared = gate(), dispatching = gate(), accepted = gate();
    let settings = { model: 'old-model', collaborationMode: 'plan', dshPlanRevision: 'old-revision',
      ...(provider === 'traex' ? { modelProviderId: 'old-provider', effort: 'low' } : {}) };
    let sent;
    const modules = {
      '../rds': { withWeaconTransaction: async work => work(tx), executeWeacon: tx.execute },
      '../rds/schema': { ensureChatMessageQueueSchema: async () => {} },
      './registry': {
        getChatById: async () => ({ chat_id: id, task_id: 'task', owner_sso_id: 'owner', provider,
          session_id: 'session', settings_json: JSON.stringify(settings) }),
        getTaskForChatOwner: async () => ({ task_id: 'task', agent_id: 'agent' }), touchChatUserMessage: async () => {},
      },
      '../agents/registry': { getAgent: async () => ({}), dispatchAction: async (_id, action) => {
        sent = action.payload.settings; dispatching.resolve(); await accepted.promise; return { ok: true };
      } },
      './app-server': { chatSettings: value => JSON.parse(value) },
      './resources': { resolveReadyResources: async () => { preparing.resolve(); await prepared.promise; return []; }, markResourcesUsed: async () => {} },
      './subagent-policy': { prepareSubagentTurn: async () => false },
      '../../app/lib/chatMentions.mjs': { pruneChatMentions: (_text, mentions) => mentions, assertNoSelfChatMention: () => {} },
      './chat-preference-lock': lock,
      './subagent-injection-control': { dispatchUserTurn: async (_id, work) => work() },
      './turn-context': { queuedTurnContext: async () => undefined },
      './providers': { providerAction: () => 'task-chat-send-' + provider },
    };
    const queue = load('module/tasks/chat-message-queue.ts', modules);
    const draining = queue.drainChatMessageQueue(id);
    try {
      await preparing.promise;
      await lock.withChatPreferenceLock(id, async () => {
        settings = { model: 'new-model', collaborationMode: 'default', dshPlanRevision: 'new-revision',
          ...(provider === 'traex' ? { modelProviderId: 'new-provider', effort: 'high' } : {}) };
      });
      prepared.resolve(); await dispatching.promise;
      assert.deepEqual(sent, settings, 'prepared snapshots must not undo a committed model or Plan change');
      let saved = false;
      const saving = lock.withChatPreferenceLock(id, async () => { saved = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(saved, false, 'settings cannot race the already dispatched turn snapshot');
      accepted.resolve(); await draining; await saving;
      assert.equal(saved, true);
    } finally { prepared.resolve(); accepted.resolve(); await draining; }
  });
}
