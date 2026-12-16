import 'server-only';
import { randomUUID } from 'node:crypto';
import { dispatchAction, getAgent } from '../agents/registry';
import { clearMissingChatSession, getChatById, getTaskForChatOwner, getTaskRequirementPrompt, reserveChatSession, type TaskChatRow } from './registry';
import { buildWeaconChatContextSystemPrompt } from './chat-context-prompt';
import { providerAction } from './providers';
import { prepareSubagentTurn, subagentFullAccess } from './subagent-policy';
import { chatSettings } from './app-server';
import { dispatchSubagentResult } from './subagent-injection-control';
import { listPendingInjections, markSubagentRunInjected } from './subagent-runs';
import { listPendingResumeInjections, markSubagentTurnInjected } from './subagent-turns';

// Weacon Platform — subagent 结论回注（DB 驱动、不丢数据、自愈）
// ===========================================================================
// subagent 完成后，其结论要作为一条新 user turn 注入发起它的 main chat。
//
// 事实源是 DB：`weacon_subagent_runs` 里未回注的成功结论或带失败原因的终态就是「待
// 注入」。同步派发拒绝及历史无原因失败不回注。内存里只保留 per-main 锁（`draining`），用来串行化
// 注入（因为一个 chat 同时只能有一个活跃 turn），锁不承载数据、可随时丢失后自愈。
//
// 任何触发点（subagent 完成 / main chat 自己的 turn 结束）都调 drainMainChat：
//   - 从 DB 取最早的待注入 run → dispatch 一个 resume turn；成功才标 injected=1。
//   - main 正忙（agent 报 active turn）→ 保留、下次触发重试。
//   - 其它任何错误（超时/503/熔断…）→ 保留、下次触发重试，**绝不丢弃**（这是之前
//     漏注入的根因：旧实现对非 'active turn' 错误直接 shift 出队永久丢数据）。
// 因为每次 subagent 完成和每次 main turn 结束都会重新 drain，卡住的待注入项总会在
// 下一个事件到来时被重试，最终一致。
//
// 单实例 next（对齐 bus.ts）；水平扩展换分布式锁即可，DB 事实源不变。
// ===========================================================================

const KEY = Symbol.for('weacon.subagent.inject');
type Global = typeof globalThis & { [KEY]?: { draining: Set<string> } };

function draining(): Set<string> {
  const g = globalThis as Global;
  if (!g[KEY]) g[KEY] = { draining: new Set() };
  return g[KEY]!.draining;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Wrap a subagent's conclusion as the text of a new user turn for the main chat.
 * The conclusion is wrapped in a stable <weacon-subagent-result> tag so the main
 * agent understands it's a background subagent's result AND the platform UI can
 * detect it and render a dedicated left-side card (see ChatSubagentResult.tsx),
 * mirroring the <weacon-chat-session> mention pattern.
 */
function wrapAnswer(answer: string, label: string | null, subagentChatId: string, runId?: string, status?: string, agentMessageId?: string): string {
  const labelAttr = label ? ` label="${xmlEscape(label)}"` : '';
  const roundAttr = runId ? ` run-id="${xmlEscape(runId)}" status="${xmlEscape(status ?? 'done')}"` : '';
  const agentAttr = agentMessageId ? ` agent-message-id="${xmlEscape(agentMessageId)}"` : '';
  return `<weacon-subagent-result subagent-chat-id="${xmlEscape(subagentChatId)}"${labelAttr}${roundAttr}${agentAttr}>\n${xmlEscape(answer)}\n</weacon-subagent-result>`;
}

/**
 * Inject every pending (done, not-yet-injected) subagent conclusion for one main chat,
 * one turn at a time. Idempotent and safe to call from any trigger. The in-memory lock only
 * prevents concurrent re-entry; correctness comes from the DB flag. Never drops a conclusion:
 * a failed dispatch leaves injected=0 so a later trigger retries.
 */
export async function drainMainChat(mainChatId: string): Promise<void> {
  const lock = draining();
  if (lock.has(mainChatId)) return;
  lock.add(mainChatId);
  try {
    let mainChat: TaskChatRow | null = null;
    let agentId = '';
    // Drain sequentially: after each successful inject the main chat has an active turn,
    // so the next item must wait for that turn's chat-done (which re-triggers drain). We
    // therefore inject at most one item per drain pass and return.
    const pending = [...await listPendingInjections(mainChatId), ...await listPendingResumeInjections(mainChatId)]
      .sort((a, b) => new Date(a.created_at ?? 0).getTime() - new Date(b.created_at ?? 0).getTime());
    if (pending.length === 0) return;

    mainChat = await getChatById(mainChatId).catch(() => null);
    if (!mainChat) return;
    if (chatSettings(mainChat.settings_json).subagentInjectionPauseId) return;
    const task = await getTaskForChatOwner(mainChat.owner_sso_id, mainChat.task_id).catch(() => null);
    if (!task || task.archived_at) return;
    agentId = task.agent_id;
    const agent = await getAgent(agentId).catch(() => null);
    if (!agent) return;
    const settings = chatSettings(mainChat.settings_json);

    for (const item of pending) {
      const injectionId = item.run_id ?? item.subagent_chat_id;
      const markInjected = () => item.run_id ? markSubagentTurnInjected(item.run_id) : markSubagentRunInjected(item.subagent_chat_id);
      const answer = item.answer ?? '';
      const child = !item.run_id ? await getChatById(item.subagent_chat_id) : null;
      const agentRef = child?.chat_kind === 'agent-chat'
        ? await (await import('./agent-chats')).readAgentChatRef(child.chat_id) : null;
      if (child?.chat_kind === 'agent-chat' && (!agentRef || item.status === 'failed' || agentRef.main_chat_id !== mainChatId)) {
        await markInjected();
        continue;
      }
      if (!mainChat.session_id && !agentRef) continue;
      if (!answer.trim()) {
        // Nothing to inject but mark injected so it doesn't wedge the queue head forever.
        await markInjected();
        continue;
      }

      const mentionMessageId = agentRef?.source_message_id ?? undefined;
      const initialId = agentRef ? (await import('./agent-chats')).agentChatFirstSessionId(injectionId) : '';
      const generatesSessionId = ['claude-code', 'pi', 'dsh'].includes(mainChat.provider);
      const first = !mainChat.session_id || Boolean(agentRef && mainChat.session_id === initialId && generatesSessionId);
      const requirementSystemPrompt = first ? [
        buildWeaconChatContextSystemPrompt({ chatId: mainChatId, taskId: mainChat.task_id, provider: mainChat.provider }),
        await getTaskRequirementPrompt(mainChat.task_id),
      ].filter(Boolean).join('\n\n') : undefined;
      let resultText = answer;
      if (mentionMessageId && item.prompt) {
        const { agentMentionHasDeliveredResult } = await import('./agent-chats');
        if (!await agentMentionHasDeliveredResult(mainChatId, mentionMessageId)) {
          resultText = `用户请求：\n${item.prompt}\n\nAgent 结论：\n${answer}`;
        }
      }
      const subagentEnabled = await prepareSubagentTurn(mainChat);
      const currentMain = mainChat;
      const dispatch = await dispatchSubagentResult(mainChatId, async () => {
        if (agentRef) {
          const latest = await getChatById(mainChatId);
          if (!latest || latest.session_id !== currentMain.session_id) return null;
          if (first && generatesSessionId && !latest.session_id && !await reserveChatSession(mainChatId, initialId)) return null;
        }
        return dispatchAction(
          agentId,
          {
            type: providerAction(mainChat.provider),
            payload: {
              operation: 'turn',
              subagentInjectionId: injectionId,
              taskId: mainChat.task_id,
              chatId: mainChatId,
              sessionId: currentMain.session_id ?? (generatesSessionId ? initialId : undefined),
              text: wrapAnswer(resultText, item.label, item.subagent_chat_id, item.run_id, item.result_status, mentionMessageId),
              resume: !first,
              ...(agentRef ? { agentMentionTurn: true, requirementSystemPrompt } : {}),
              cwdRepo: settings.cwdRepo,
              cwdPath: settings.cwdPath ?? '.',
              settings,
              fullAccess: subagentFullAccess(mainChat),
              // Injected main turns keep the subagent tool available.
              subagentEnabled,
            },
          },
          // The Agent deduplicates by subagentInjectionId. Transport failures must get
          // a fresh attempt ID: reverse SSE/WS retain terminal responses per actionId.
          // Bound this wait so a concurrent Stop is not held behind a slow receipt.
          { timeoutMs: 8_000, actionId: `subagent-result-${injectionId}__attempt_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
            agentChatActorSsoId: agentRef?.initiator_sso_id },
        );
      });
      if (dispatch?.notDispatched && first && generatesSessionId && initialId) await clearMissingChatSession(mainChatId, initialId);
      if (dispatch?.ok) {
        // Injected. The injected turn is now the chat's active turn; its chat-done re-triggers
        // drainMainChat for the next pending item. Mark injected only on success.
        await markInjected();
      }
      // On ANY failure (busy 'active turn', 503, timeout, …) we intentionally do nothing:
      // injected stays 0, and the next subagent-completion or main-turn-end re-triggers drain.
      return;
    }
  } catch (error) {
    console.warn('[weacon-subagent] injection deferred:', error instanceof Error ? error.message : String(error));
  } finally {
    lock.delete(mainChatId);
  }
}
