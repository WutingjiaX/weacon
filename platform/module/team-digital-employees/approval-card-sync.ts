import 'server-only';
import { publicApprovalUrl } from '../analytics/bot-links';
import { updateCardMessage } from '../lark/messages';
import { executeWeacon, queryWeaconRows } from '../rds';
import type { Decision } from './approval-types';
import { fitsCard } from './orchestrator-approvals';

function link(id: string) {
  const url = publicApprovalUrl(id);
  return url ? { tag: 'markdown', content: `[在 Weacon 查看](${url})` } : null;
}

export function withApprovalLink(id: string, card: { body: { elements: unknown[] } }) {
  const entry = link(id);
  if (!entry) return card;
  const elements = [...card.body.elements];
  elements.splice(-1, 0, entry);
  const linked = { ...card, body: { ...card.body, elements } };
  return fitsCard(id, linked) ? linked : card;
}

interface CardUpdate {
  id: string;
  decision: Decision;
  message_id: string;
  decidedMs: number | string;
  card_sync_attempts: number;
}

function resultCard(row: CardUpdate) {
  const approved = row.decision === 'approve';
  const plain = (content: string) => ({ tag: 'plain_text', content });
  const time = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' })
    .format(Number(row.decidedMs));
  return {
    schema: '2.0', config: { update_multi: true, enable_forward: false },
    header: { template: approved ? 'green' : 'grey', title: plain(`数字员工派单 · ${approved ? '已同意' : '已拒绝'}`) },
    body: { elements: [
      { tag: 'div', text: plain(`已在 Weacon 处理 · ${time} 北京时间\n${approved ? '执行进度请查看派发回执。' : '本次指令不会发送。'}`) },
      link(row.id),
    ].filter(Boolean) },
  };
}

// Independent of the dispatch lease. A crash may repeat a PATCH to the same message,
// never a dispatch or a new notification. No copy of the original prompt is needed.
export async function syncApprovalCards() {
  const rows = await queryWeaconRows<CardUpdate>(
    `SELECT id, decision, message_id, UNIX_TIMESTAMP(decided_at) * 1000 AS decidedMs, card_sync_attempts
       FROM weacon_orchestrator_dispatch_approvals
      WHERE card_sync_at <= CURRENT_TIMESTAMP(3) AND decision_channel = 'web' AND message_id IS NOT NULL
      ORDER BY card_sync_at, id LIMIT 8`);
  await Promise.all(rows.map(async row => {
    const attempts = Number(row.card_sync_attempts);
    const claimed = await executeWeacon(
      `UPDATE weacon_orchestrator_dispatch_approvals
          SET card_sync_attempts = card_sync_attempts + 1, card_sync_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 2 MINUTE)
        WHERE id = ? AND card_sync_at <= CURRENT_TIMESTAMP(3) AND card_sync_attempts = ?`, [row.id, attempts]);
    if (!claimed.affectedRows) return;
    let retry = false;
    try {
      await updateCardMessage(row.message_id, resultCard(row));
    } catch {
      retry = attempts < 7;
      if (!retry) console.error('[orchestrator-approval] card update retries exhausted', row.id);
    }
    const delay = Math.min(300, 5 * 2 ** attempts);
    await executeWeacon(
      `UPDATE weacon_orchestrator_dispatch_approvals
          SET card_sync_at = ${retry ? `DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ${delay} SECOND)` : 'NULL'}
        WHERE id = ? AND card_sync_attempts = ?`, [row.id, attempts + 1]);
  }));
}
