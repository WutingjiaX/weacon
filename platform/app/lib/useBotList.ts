'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { App } from 'antd';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTeamSpace } from '../(shell)/TeamSpaceContext';
import type { UserBot } from '../components/userBotTypes';
import type { GroupTeamAgentConfig, GroupUserAgentConfig } from '../components/UserBotGroupConfigCard';
import type { TeamSummary } from '@/module/teams/types';
import { withBase } from './basePath';
import { useTeamBotLink, type TeamBotLink } from './useTeamBotLink';
export type { TeamBotLink } from './useTeamBotLink';

interface BotAgent { agent_id: string; name: string | null; hostname: string | null; is_default?: boolean; default_ai_agent_provider?: string | null; status?: 'online' | 'offline' }
export interface BotTask { task_id: string; agent_id: string; name: string; status: string; archived_at: string | null }
interface AgentConfigResponse { ok?: boolean; agents?: GroupUserAgentConfig[]; error?: string; code?: string }

const isMissingTeamSchema = (response: Response, body: AgentConfigResponse) => response.status === 503 && body.code === 'SCHEMA_REQUIRED';

async function loadTeamAgentConfigs(teams: TeamSummary[]) {
  const results = await Promise.allSettled(teams.filter((team) => !team.archived_at && team.my_role !== 'observer').map(async (team) => {
    const response = await fetch(withBase(`/api/teams/${team.id}/agent-configs?view=summary`), { cache: 'no-store' });
    const body = await response.json() as AgentConfigResponse;
    if (isMissingTeamSchema(response, body) || body.code === 'TEAM_NOT_FOUND' || body.code === 'TEAM_ARCHIVED') return [];
    if (!response.ok || !body.ok) throw new Error(body.error || '加载团队 Agent 配置失败');
    return (body.agents ?? []).map(({ id, name }) => ({ id, name, teamName: team.name }));
  }));
  return {
    entries: results.flatMap((result) => result.status === 'fulfilled' ? result.value : []),
    failed: results.some((result) => result.status === 'rejected'),
  };
}

export function useBotList(scope: 'user' | 'team', initialLink?: TeamBotLink, initialLinkError?: string) {
  const { message } = App.useApp();
  const teamSpace = useTeamSpace();
  const router = useRouter();
  const params = useSearchParams();
  const query = params.toString();
  const requestedBotId = Number(params.get('bot'));
  const { waitingForLink, linkError, linkedBotId } = useTeamBotLink(scope === 'team', initialLink, initialLinkError);
  const [bots, setBots] = useState<UserBot[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [agents, setAgents] = useState<BotAgent[]>([]);
  const [tasks, setTasks] = useState<BotTask[]>([]);
  const [userAgentConfigs, setUserAgentConfigs] = useState<GroupUserAgentConfig[]>([]);
  const [teamConfigs, setTeamConfigs] = useState<{ teams: TeamSummary[]; entries: GroupTeamAgentConfig[]; failed: boolean }>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [loadedScope, setLoadedScope] = useState('');
  const requestRef = useRef(0);
  const pendingBotRef = useRef<{ id: number; query: string } | null>(null);
  const teamId = scope === 'team' ? teamSpace.selectedTeam?.id : undefined;
  const personalBotTeams = scope === 'user' ? teamSpace.teams : null;
  const scopeKey = `${scope}:${teamId ?? ''}`;
  const currentTeamRef = useRef(teamId);
  currentTeamRef.current = teamId;
  const selectBot = useCallback((botId: number) => {
    pendingBotRef.current = { id: botId, query };
    setSelectedId(botId);
    const next = new URLSearchParams(query);
    next.set('bot', String(botId));
    if (scope === 'team' && teamId) next.set('team', String(teamId));
    router.replace(`${scope === 'team' ? '/team-bots' : '/bots'}?${next}`, { scroll: false });
  }, [query, router, scope, teamId]);

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoadError('');
    if (waitingForLink || linkError) { setLoading(waitingForLink); return; }
    setLoading(true);
    const teamConfigsLoad = personalBotTeams && loadTeamAgentConfigs(personalBotTeams).then((result) => {
      if (requestId === requestRef.current) setTeamConfigs({ teams: personalBotTeams, ...result });
    });
    try {
      if (scope === 'team' && !teamId) { setAgents([]); setTasks([]); setUserAgentConfigs([]); return; }
      const [botResponse, agentResponse, taskResponse, userAgentResponse] = await Promise.all([
        fetch(withBase(teamId ? `/api/teams/${teamId}/bots` : '/api/user/bots'), { cache: 'no-store' }),
        fetch(withBase(teamId ? `/api/teams/${teamId}/shared-devboxes` : '/api/agents'), { cache: 'no-store' }),
        fetch(withBase('/api/tasks'), { cache: 'no-store' }),
        fetch(withBase(teamId ? `/api/teams/${teamId}/agent-configs?view=summary` : '/api/user/agent-configs?view=summary'), { cache: 'no-store' }),
      ]);
      const body = await botResponse.json() as { ok?: boolean; bots?: UserBot[]; error?: string };
      const agentBody = await agentResponse.json() as { ok?: boolean; agents?: BotAgent[]; error?: string };
      const taskBody = await taskResponse.json() as { ok?: boolean; tasks?: BotTask[]; error?: string };
      const userAgentBody = await userAgentResponse.json() as AgentConfigResponse;
      if (!botResponse.ok || !body.ok) throw new Error(body.error || '加载机器人失败');
      if (!agentResponse.ok || !agentBody.ok) throw new Error(agentBody.error || '加载 DevBox 失败');
      if (!taskResponse.ok || !taskBody.ok) throw new Error(taskBody.error || '加载 Task 失败');
      const missingTeamSchema = scope === 'team' && isMissingTeamSchema(userAgentResponse, userAgentBody);
      if ((!userAgentResponse.ok || !userAgentBody.ok) && !missingTeamSchema) throw new Error(userAgentBody.error || '加载 Agent 配置失败');
      if (requestId !== requestRef.current || currentTeamRef.current !== teamId) return;
      const next = body.bots ?? [];
      if (linkedBotId && !next.some((bot) => bot.id === linkedBotId)) throw new Error('目标机器人已不可用，请检查链接或刷新重试。');
      setBots(next); setAgents(agentBody.agents ?? []); setTasks(taskBody.tasks ?? []);
      setUserAgentConfigs(missingTeamSchema ? [] : userAgentBody.agents ?? []);
      setLoadedScope(scopeKey);
    } catch (error) {
      if (requestId !== requestRef.current || currentTeamRef.current !== teamId) return;
      const text = error instanceof Error ? error.message : String(error);
      if (linkedBotId) setLoadError(text); else message.error(text);
    } finally {
      if (requestId === requestRef.current) setLoading(false);
      await teamConfigsLoad;
    }
  }, [message, scope, teamId, scopeKey, personalBotTeams, waitingForLink, linkError, linkedBotId]);
  useEffect(() => { setBots([]); setUserAgentConfigs([]); setSelectedId(null); pendingBotRef.current = null; }, [teamId, scope]);
  useEffect(() => { void load(); return () => { requestRef.current++; }; }, [load]);
  useEffect(() => {
    if (loading || loadedScope !== scopeKey || waitingForLink || linkError || loadError || !bots.length) return;
    if (pendingBotRef.current?.query === query && requestedBotId !== pendingBotRef.current.id) return;
    pendingBotRef.current = null;
    const routeBot = Number.isSafeInteger(requestedBotId) ? bots.find((bot) => bot.id === requestedBotId) : undefined;
    const nextId = routeBot?.id ?? bots[0].id;
    setSelectedId((current) => current === nextId ? current : nextId);
    if (requestedBotId !== nextId) selectBot(nextId);
  }, [bots, loading, loadedScope, scopeKey, waitingForLink, linkError, loadError, requestedBotId, query, selectBot]);

  const visibleTeamConfigs = teamConfigs?.teams === personalBotTeams ? teamConfigs : undefined;
  return { query, bots, setBots, selectedId, setSelectedId, agents, tasks, setTasks, userAgentConfigs, visibleTeamConfigs,
    loading, load, selectBot, waitingForLink, linkError: linkError || loadError };
}
