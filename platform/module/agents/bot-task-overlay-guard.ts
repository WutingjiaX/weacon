import 'server-only';
import { withWeaconTransaction, type WeaconExecuteResult, type WeaconTransaction } from '../rds';
import { agentChatSchemaAvailable } from '../rds/schema';

export class BotTaskOverlayConflict extends Error {}

export async function reserveBotTaskOverlayDispatch(input: {
  agentId: string;
  taskId: string;
  kind: 'legacy' | 'scoped';
}, insert: (write: WeaconTransaction['execute']) => Promise<WeaconExecuteResult | null>): Promise<WeaconExecuteResult | null> {
  const checkChatRefs = input.kind === 'legacy' && await agentChatSchemaAvailable();
  return withWeaconTransaction(async (transaction) => {
    const task = await transaction.queryOne<{ task_id: string }>(
      `SELECT task_id FROM weacon_tasks WHERE task_id = ? AND agent_id = ? AND archived_at IS NULL FOR UPDATE`,
      [input.taskId, input.agentId],
    );
    if (!task) throw new BotTaskOverlayConflict('群聊 Task 或开发机绑定已变化，请重新发送');

    if (checkChatRefs && await transaction.queryOne(
      `SELECT chat_id FROM weacon_agent_chat_refs WHERE task_id = ? AND chat_deleted_at IS NULL LIMIT 1`,
      [input.taskId],
    )) {
      throw new BotTaskOverlayConflict('当前 Task 已有独立 Agent 对话，请更新开发机 weacon-agent 以保留会话资产');
    }

    if (input.kind === 'scoped' && await transaction.queryOne(
      `SELECT action_id FROM weacon_action_dispatches
        WHERE agent_id = ?
          AND (status IN ('dispatching', 'unknown') OR (status = 'failed' AND response_status = 504
            AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(response_body, '$.type')), '') <> action_type))
          AND JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.taskId')) = ?
          AND JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.guardLegacyBotOverlay')) = 'true'
        LIMIT 1`,
      [input.agentId, input.taskId],
    )) {
      throw new BotTaskOverlayConflict('当前 Task 的 Bot 资产派发尚未确认，请稍后重试');
    }

    // The Task lock covers reservation and conflict detection, never DevBox I/O.
    return insert(transaction.execute);
  }, { isolationLevel: 'READ COMMITTED' });
}
