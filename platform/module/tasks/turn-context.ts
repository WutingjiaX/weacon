import { parseDigitalEmployeeGrant } from '../auth/digital-employees';
import { getUserBySsoId } from '../auth/users';
import { queryOneWeaconRow } from '../rds';

export type TurnContext = {
  version: 1;
  actor:
    | { kind: 'user'; ssoId: string; name: string | null; email: string | null }
    | { kind: 'app'; id: string }
    | { kind: 'automation' | 'unknown' };
};

/** Resolve the authenticated message sender, never the Chat or DevBox owner. */
export async function userTurnContext(ssoId: string | null | undefined): Promise<TurnContext> {
  if (!ssoId?.trim()) return { version: 1, actor: { kind: 'unknown' } };
  const user = await getUserBySsoId(ssoId);
  return {
    version: 1,
    actor: {
      kind: 'user', ssoId,
      name: user?.name?.trim() || user?.username?.trim() || null,
      email: user?.email?.trim() || (ssoId.includes('@') ? ssoId : null),
    },
  };
}

export async function botTurnContext(
  row: { sender_kind: string | null; sender_sso_id: string | null; sender_external_id: string | null; sender_open_id: string; digital_employee_json?: unknown },
  config: { ownerOpenId: string; ownerSsoId: string },
): Promise<TurnContext> {
  if (row.sender_kind === 'app') return { version: 1, actor: { kind: 'app', id: row.sender_external_id || row.sender_open_id } };
  const employee = parseDigitalEmployeeGrant(row.digital_employee_json);
  if (employee) return { version: 1, actor: {
    kind: 'user', ssoId: employee.email, email: employee.email, name: `数字员工（由 ${employee.ownerSsoId} 授权）`,
  } };
  // Only an exact owner open_id match proves that a legacy row came from the owner.
  return userTurnContext(row.sender_sso_id || (row.sender_open_id === config.ownerOpenId ? config.ownerSsoId : null));
}

/** Legacy Bot queue items can recover their sender from the original inbox row. */
export async function queuedTurnContext(
  item: { turnContext?: TurnContext; origin?: string }, messageId: string,
): Promise<TurnContext | undefined> {
  if (item.origin !== 'user-bot') return undefined;
  if (item.turnContext) return item.turnContext;
  const botMessageId = /^user-bot:(\d+)$/.exec(messageId)?.[1];
  if (item.origin === 'user-bot' && botMessageId) {
    const sender = await queryOneWeaconRow<{ sender_kind: string | null; sender_external_id: string | null; sender_sso_id: string | null }>(
      'SELECT sender_kind, sender_external_id, sender_sso_id FROM weacon_user_bot_messages WHERE id = ?', [botMessageId],
    );
    if (sender?.sender_kind === 'app') return { version: 1, actor: { kind: 'app', id: sender.sender_external_id || 'app:unknown' } };
    if (sender?.sender_sso_id) return userTurnContext(sender.sender_sso_id);
  }
  return { version: 1, actor: { kind: 'unknown' } };
}


/** First-turn system text keeps identity readable by pre-turnContext Agents. */
export function firstTurnContextPrompt(context: TurnContext): string {
  const text = (value: string | null): string => (value?.trim() || '（未登记）')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;').replaceAll('\n', '&#10;');
  const actor = context.actor;
  const facts = actor.kind === 'user' ? [
    `本轮发起人 SSO ID：${text(actor.ssoId)}`,
    `本轮发起人姓名：${text(actor.name)}`,
    `本轮发起人邮箱：${text(actor.email)}`,
  ] : [actor.kind === 'app' ? `本轮发起主体：第三方飞书 Bot（${text(actor.id)}）`
    : actor.kind === 'automation' ? '本轮发起主体：平台自动任务' : '本轮发起人：未识别'];
  return ['<weacon-turn-context authority="platform">', ...facts, '</weacon-turn-context>'].join('\n');
}
