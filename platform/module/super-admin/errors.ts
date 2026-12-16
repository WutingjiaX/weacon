export class SuperAdminError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'SUPER_ADMIN_ERROR',
  ) {
    super(message);
  }
}

export const superAdminErrors = {
  forbidden: () => new SuperAdminError('只有超级管理员可以执行此操作', 403, 'SUPER_ADMIN_FORBIDDEN'),
  invalidUser: () => new SuperAdminError('用户不存在', 404, 'ADMIN_USER_NOT_FOUND'),
  invalidEmail: () => new SuperAdminError('请输入有效的企业邮箱', 400, 'INVALID_USER_EMAIL'),
  duplicateUser: () => new SuperAdminError('该邮箱已经注册', 409, 'USER_ALREADY_EXISTS'),
  userInUse: () => new SuperAdminError('该账号仍关联团队、开发机或任务，不能删除', 409, 'USER_IN_USE'),
  cannotDeleteSelf: () => new SuperAdminError('不能删除当前超级管理员账号', 409, 'CANNOT_DELETE_SELF'),
  invalidTeam: () => new SuperAdminError('团队空间不存在', 404, 'ADMIN_TEAM_NOT_FOUND'),
  archivedTeam: () => new SuperAdminError('团队空间已归档，请先恢复后再管理成员', 409, 'TEAM_ARCHIVED'),
  invalidName: () => new SuperAdminError('名称不能为空且不能超过 128 个字符'),
  invalidDescription: () => new SuperAdminError('描述不能超过 512 个字符'),
  invalidRole: () => new SuperAdminError('角色非法（admin/member/observer）'),
  noUsers: () => new SuperAdminError('至少选择一位成员'),
  usersNotFound: (ids: string[]) => new SuperAdminError(`未找到用户：${ids.join(', ')}`, 400, 'USERS_NOT_FOUND'),
  memberNotFound: () => new SuperAdminError('该用户不在此团队空间', 404, 'TEAM_MEMBER_NOT_FOUND'),
  lastAdmin: () => new SuperAdminError('团队空间至少需要保留一位管理员', 409, 'LAST_TEAM_ADMIN'),
  invalidAgentVersion: () => new SuperAdminError('Agent 版本必须是 x.x.x 格式', 400, 'INVALID_AGENT_VERSION'),
};
