import 'server-only';

import jwt from 'jsonwebtoken';
import { sessionSecret } from '../auth';
import { queryOneWeaconRow } from '../rds';
import { resolveRequirementForTask } from '../teams';
import { parseStoredWorktreeActions } from '../user-bots/worktree-welcome';

const AUDIENCE = 'weacon-user-bot-card-action';

interface Claims { outboxId: number; actionIndex: number }

function publicBaseUrl(): string {
  return (process.env.WEACON_PUBLIC_URL?.trim() || 'http://127.0.0.1:4600/weacon').replace(/\/+$/, '');
}

export function createUserBotCardActionUrl(outboxId: number, actionIndex: number): string {
  const token = jwt.sign({ outboxId, actionIndex } satisfies Claims, sessionSecret(), {
    algorithm: 'HS256', audience: AUDIENCE, issuer: 'weacon', noTimestamp: true,
  });
  return `${publicBaseUrl()}/api/user-bot/card-action/open-url?t=${encodeURIComponent(token)}`;
}

function parseClaims(token: string): Claims | null {
  try {
    const decoded = jwt.verify(token, sessionSecret(), { algorithms: ['HS256'], audience: AUDIENCE, issuer: 'weacon' });
    if (typeof decoded === 'string' || !Number.isSafeInteger(decoded.outboxId) || !Number.isSafeInteger(decoded.actionIndex)) return null;
    return { outboxId: Number(decoded.outboxId), actionIndex: Number(decoded.actionIndex) };
  } catch {
    return null;
  }
}

export async function resolveUserBotCardActionUrl(token: string, requesterSsoId: string): Promise<string | null> {
  const claims = parseClaims(token);
  if (!claims) return null;
  const row = await queryOneWeaconRow<{
    card_kind: string;
    receive_id_type: string;
    feishu_chat_id: string;
    worktree_welcome_actions_json: string | unknown[] | null;
    help_actions_json: string | unknown[] | null;
    owner_sso_id: string;
    allow_group_mentions_from_others: number | boolean;
    allow_cross_team_group_mentions: number | boolean;
    chat_type: string | null;
    requirement_id: number | null;
  }>(
    `SELECT outbox.card_kind, outbox.receive_id_type, outbox.feishu_chat_id, outbox.worktree_welcome_actions_json,
            outbox.help_actions_json, bot.owner_sso_id, bot.allow_group_mentions_from_others,
            bot.allow_cross_team_group_mentions, message.chat_type, binding.requirement_id
       FROM weacon_user_bot_outbox outbox
       JOIN weacon_user_bots bot ON bot.id = outbox.bot_id AND bot.conversation_enabled = 1
       LEFT JOIN weacon_user_bot_messages message ON message.id = outbox.source_message_id
       LEFT JOIN weacon_user_bot_group_worktrees binding
         ON binding.bot_id = outbox.bot_id AND binding.feishu_chat_id = outbox.feishu_chat_id
      WHERE outbox.id = ? AND outbox.card_state = 'conclusion'
        AND outbox.card_kind IN ('worktree_setup','help')`,
    [claims.outboxId],
  );
  if (!row) return null;
  const group = row.card_kind === 'worktree_setup' || row.chat_type === 'group';
  if (requesterSsoId !== row.owner_sso_id) {
    if (row.receive_id_type === 'open_id') return null;
    if (!group || !row.allow_group_mentions_from_others || !row.requirement_id) return null;
    try {
      await resolveRequirementForTask(row.requirement_id,
        row.allow_cross_team_group_mentions ? row.owner_sso_id : requesterSsoId);
    } catch {
      return null;
    }
  }
  const actions = parseStoredWorktreeActions(row.card_kind === 'worktree_setup'
    ? row.worktree_welcome_actions_json : row.help_actions_json);
  const action = actions[claims.actionIndex];
  return action?.type === 'url' ? action.value : null;
}
