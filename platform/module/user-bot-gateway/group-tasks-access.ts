import { authorizedDigitalEmployee } from './digital-employees';
import { parseDigitalEmployeeGrant } from '../auth/digital-employees';
import type { DigitalEmployeeSender } from './digital-employees';
import { resolveRequirementForTask } from '../teams';
import type { UserBotRuntimeConfig } from '../user-bots/registry';
import type { ClaimedBotMessage } from './store';

export type GroupTasksRequester = Pick<ClaimedBotMessage,
  'sender_kind' | 'sender_open_id' | 'sender_sso_id' | 'sender_external_id'> & DigitalEmployeeSender;

type AccessConfig = Pick<UserBotRuntimeConfig,
  'ownerOpenId' | 'ownerSsoId' | 'allowGroupMentionsFromOthers' | 'allowCrossTeamGroupMentions'> & { teamId?: number | null };

/** The same admission gates as a normal group mention; execution still uses the Bot owner. */
export async function isGroupTasksCollaborator(config: AccessConfig, requester: GroupTasksRequester): Promise<boolean> {
  const employee = requester.digital_employee_json ? await authorizedDigitalEmployee(config, requester) : null;
  if (employee?.ownerSsoId === config.ownerSsoId) return false;
  if (requester.sender_kind !== 'app' && requester.sender_open_id && requester.sender_open_id === config.ownerOpenId) return false;
  if (!config.allowGroupMentionsFromOthers) throw new Error('Bot 未允许其他用户发起群聊协同');
  if (requester.sender_kind === 'app') {
    if (!config.allowCrossTeamGroupMentions) throw new Error('当前 Bot 未开放其他团队成员发起群聊协同。');
  } else if (!employee && !requester.sender_sso_id) {
    throw new Error('未找到对应的 Weacon 用户，请先登录平台后重试。');
  }
  return true;
}

export async function authorizeGroupTasksRequester(config: AccessConfig, requester: GroupTasksRequester, requirementId: number): Promise<void> {
  const collaborator = await isGroupTasksCollaborator(config, requester);
  if (collaborator && requester.sender_kind !== 'app' && !config.allowCrossTeamGroupMentions) {
    await resolveRequirementForTask(requirementId, parseDigitalEmployeeGrant(requester.digital_employee_json)?.ownerSsoId || requester.sender_sso_id!);
  }
}
