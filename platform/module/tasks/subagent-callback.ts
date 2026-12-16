import 'server-only';
import { getChatById, updateChatSession } from './registry';
import { chatSettings } from './app-server';
import { getSubagentRunByChatId, markSubagentRunDone, markSubagentRunFailed, updateSubagentSession } from './subagent-runs';
import { drainMainChat } from './subagent-inject';
import { finishSubagentTurn, getSubagentTurnByAction, markSubagentTurnDispatched } from './subagent-turns';

/** DB errors must propagate so the durable Agent callback is retried. */
export async function settleSubagentCallback(chatId: string, actionId: string | undefined, stage: string, payload: Record<string, unknown>) {
  const run = await getSubagentRunByChatId(chatId);
  if (!run) return null;
  if (actionId?.startsWith('subagent-resume-')) {
    const turn = await getSubagentTurnByAction(chatId, actionId);
    if (!turn) return run;
    if (stage === 'started') await markSubagentTurnDispatched(turn.run_id);
    if (stage === 'chat-done' || stage === 'chat-failed') {
      const answer = stage === 'chat-done'
        ? (typeof payload.answer === 'string' && payload.answer.trim() ? payload.answer : 'Subagent 本轮已完成，未返回文本结论。')
        : payload.interrupted === true ? 'Subagent 本轮续聊已停止。' : `Subagent 本轮续聊失败：${typeof payload.error === 'string' ? payload.error : '未知错误'}`;
      await finishSubagentTurn(turn.run_id, stage === 'chat-done' ? 'done' : 'failed', answer);
      void drainMainChat(turn.main_chat_id);
    }
    return run;
  }
  const chat = await getChatById(chatId);
  const expectedActionId = chatSettings(chat?.settings_json).subagentDispatchActionId;
  if (run.status === 'dispatched' && (!expectedActionId || expectedActionId === actionId)) {
    if (typeof payload.sessionId === 'string' && payload.sessionId
      && !(chat?.chat_kind === 'agent-chat' && payload.sessionExists === false)) {
      await updateChatSession(chatId, payload.sessionId);
      await updateSubagentSession(chatId, payload.sessionId);
    }
    if (stage === 'chat-done') {
      const answer = typeof payload.answer === 'string' && payload.answer.trim() ? payload.answer : null;
      await markSubagentRunDone(chatId, answer ?? (chat?.chat_kind === 'agent-chat' ? 'Agent 已完成，未返回文本结论。' : null));
      void drainMainChat(run.main_chat_id);
    } else if (stage === 'chat-failed') {
      const answer = payload.interrupted === true ? 'Subagent 已停止。'
        : `Subagent 执行失败：${typeof payload.error === 'string' && payload.error.trim() ? payload.error : '未知错误'}`;
      await markSubagentRunFailed(chatId, answer);
      void drainMainChat(run.main_chat_id);
    }
  } else if (run.status === 'done' || run.status === 'failed') void drainMainChat(run.main_chat_id);
  return run;
}
