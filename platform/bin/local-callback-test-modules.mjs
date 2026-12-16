import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as policy from '../module/local-chats/policy.mjs';

/** Load the real callback classifier against a fixture's persisted identities. */
export function loadCallbackPolicy(queryOneWeaconRow) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL('../module/local-chats/callback-policy.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => ({ 'server-only': {}, '../rds': { queryOneWeaconRow }, './policy.mjs': policy })[name]);
  return exports;
}

export function callbackPolicyForFixture(modules) {
  const rds = modules['@/module/rds'] ?? modules['../rds'];
  if (typeof rds?.queryOneWeaconRow === 'function') return loadCallbackPolicy(rds.queryOneWeaconRow);
  const registry = modules['@/module/tasks/registry'] ?? {};
  return loadCallbackPolicy(async (sql, [id]) => {
    if (sql.includes('FROM weacon_task_chats')) {
      const chat = typeof registry.getChatById === 'function' ? await registry.getChatById(id) : null;
      if (!chat) return null;
      const task = typeof registry.getTaskForChatOwner === 'function'
        ? await registry.getTaskForChatOwner(chat.owner_sso_id, chat.task_id) : null;
      return { chat_kind: chat.chat_kind ?? 'task-chat', workspace_kind: task?.workspace_kind ?? 'task' };
    }
    // Older callback fixtures have no task registry; that means no persisted target.
    return null;
  });
}
