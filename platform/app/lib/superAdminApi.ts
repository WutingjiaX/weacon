import type {
  AdminOverview,
  AdminTeamDetail,
  AdminTeamInput,
  AdminUser,
  AdminUserInput,
  AdminUserStats,
  AgentRelease,
} from '@/module/super-admin/types';
import type { NotifyPermissions } from '@/module/bot/notify-permissions';
import type { TeamRole } from '@/module/teams/types';
import type { BotAnalyticsFilters, BotAnalyticsReport } from '@/module/analytics/types';
import type { WebhookLog, WebhookLogPage } from '@/module/webhooks/logs';
import type { UserBotLogEvent, UserBotLogSummary } from '@/module/user-bot-gateway/logs';
import { withBase } from './basePath';

interface ApiEnvelope {
  ok: boolean;
  error?: string;
}

async function api<T extends ApiEnvelope>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(withBase(path), {
    ...init,
    cache: 'no-store',
    headers: { 'content-type': 'application/json', ...init?.headers },
  });
  const body = (await response.json()) as T;
  if (!response.ok || !body.ok) throw new Error(body.error || `请求失败（${response.status}）`);
  return body;
}

export const superAdminApi = {
  mainBotNotifyPermissions: async () =>
    (await api<ApiEnvelope & { permissions: NotifyPermissions }>('/api/super-admin/main-bot-notify-permissions')).permissions,
  updateMainBotNotifyPermissions: async (userIds: number[], expectedVersion: string) =>
    (await api<ApiEnvelope & { permissions: NotifyPermissions }>('/api/super-admin/main-bot-notify-permissions', {
      method: 'PUT', body: JSON.stringify({ userIds, expectedVersion }),
    })).permissions,
  overview: async () =>
    (await api<ApiEnvelope & { overview: AdminOverview }>('/api/super-admin/overview')).overview,
  webhookLogs: async (filters: { page: number; pageSize: number; webhookName?: string; outcome?: string; keyword?: string; from?: string; to?: string }) => {
    const params = new URLSearchParams({
      page: String(filters.page),
      pageSize: String(filters.pageSize),
      ...(filters.webhookName ? { webhookName: filters.webhookName } : {}),
      ...(filters.outcome ? { outcome: filters.outcome } : {}),
      ...(filters.keyword ? { keyword: filters.keyword } : {}),
      ...(filters.from ? { from: filters.from } : {}),
      ...(filters.to ? { to: filters.to } : {}),
    });
    return (await api<ApiEnvelope & { page: WebhookLogPage }>(`/api/super-admin/webhook-logs?${params}`)).page;
  },
  webhookLog: async (id: number) =>
    (await api<ApiEnvelope & { log: WebhookLog }>(`/api/super-admin/webhook-logs/${id}`)).log,
  userBotLogs: async (filters: { page: number; pageSize: number; result?: string; chatType?: string; keyword?: string; from?: string; to?: string }) => {
    const params = new URLSearchParams(Object.fromEntries(Object.entries(filters)
      .filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])));
    return (await api<ApiEnvelope & { page: { items: UserBotLogSummary[]; total: number; page: number; pageSize: number } }>(
      `/api/super-admin/user-bot-logs?${params}`,
    )).page;
  },
  userBotLog: async (traceId: string) =>
    (await api<ApiEnvelope & { events: UserBotLogEvent[] }>(`/api/super-admin/user-bot-logs/${encodeURIComponent(traceId)}`)).events,
  botAnalytics: async (filters: BotAnalyticsFilters) => {
    const params = new URLSearchParams({
      days: String(filters.days),
      ...(filters.cardType ? { cardType: filters.cardType } : {}),
      ...(filters.provider ? { provider: filters.provider } : {}),
    });
    return (await api<ApiEnvelope & { report: BotAnalyticsReport }>(
      `/api/super-admin/analytics/bot-ctr?${params}`,
    )).report;
  },
  agentRelease: async () =>
    await api<ApiEnvelope & { release: AgentRelease; versions: string[] }>(
      '/api/super-admin/agent-release',
    ),
  updateAgentRelease: async (version: string) =>
    (
      await api<ApiEnvelope & { release: AgentRelease }>('/api/super-admin/agent-release', {
        method: 'PUT',
        body: JSON.stringify({ version }),
      })
    ).release,
  userBotSystemPrompt: async () =>
    (await api<ApiEnvelope & { systemPrompt: string }>('/api/super-admin/user-bot-system-prompt')).systemPrompt,
  updateUserBotSystemPrompt: async (systemPrompt: string) =>
    (await api<ApiEnvelope & { systemPrompt: string }>('/api/super-admin/user-bot-system-prompt', {
      method: 'PUT',
      body: JSON.stringify({ systemPrompt }),
    })).systemPrompt,
  userStats: async (userId: number) =>
    (await api<ApiEnvelope & { stats: AdminUserStats }>(`/api/super-admin/users/${userId}`)).stats,
  createUser: async (body: AdminUserInput) =>
    (
      await api<ApiEnvelope & { user: AdminUser }>('/api/super-admin/users', {
        method: 'POST',
        body: JSON.stringify(body),
      })
    ).user,
  updateUser: async (userId: number, body: Pick<AdminUserInput, 'name' | 'username' | 'avatar'>) =>
    (
      await api<ApiEnvelope & { user: AdminUser }>(`/api/super-admin/users/${userId}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      })
    ).user,
  deleteUser: (userId: number) =>
    api<ApiEnvelope>(`/api/super-admin/users/${userId}`, { method: 'DELETE' }),
  teamDetail: async (teamId: number) =>
    (await api<ApiEnvelope & { detail: AdminTeamDetail }>(`/api/super-admin/teams/${teamId}`)).detail,
  createTeam: async (body: AdminTeamInput) =>
    (
      await api<ApiEnvelope & { detail: AdminTeamDetail }>('/api/super-admin/teams', {
        method: 'POST',
        body: JSON.stringify(body),
      })
    ).detail,
  updateTeam: async (
    teamId: number,
    body: { name?: string; description?: string | null; archived?: boolean },
  ) =>
    (
      await api<ApiEnvelope & { detail: AdminTeamDetail }>(`/api/super-admin/teams/${teamId}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      })
    ).detail,
  addMembers: async (teamId: number, userIds: string[], role: TeamRole) =>
    (
      await api<ApiEnvelope & { detail: AdminTeamDetail }>(`/api/super-admin/teams/${teamId}/members`, {
        method: 'POST',
        body: JSON.stringify({ userIds, role }),
      })
    ).detail,
  setMemberRole: async (teamId: number, userId: string, role: TeamRole) =>
    (
      await api<ApiEnvelope & { detail: AdminTeamDetail }>(
        `/api/super-admin/teams/${teamId}/members/${encodeURIComponent(userId)}`,
        { method: 'PUT', body: JSON.stringify({ role }) },
      )
    ).detail,
  removeMember: async (teamId: number, userId: string) =>
    (
      await api<ApiEnvelope & { detail: AdminTeamDetail }>(
        `/api/super-admin/teams/${teamId}/members/${encodeURIComponent(userId)}`,
        { method: 'DELETE' },
      )
    ).detail,
};
