'use client';
// 开发机详情；机器操作由 home-view 管理。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Badge, Button, Empty, Form, List, Space, Switch, Table, Timeline, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  DownOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { withBase } from '../lib/basePath';
import { AgentProviderIcon } from './AgentProviderIcon';
import { fmtLocalTime } from '../lib/datetime';
import { useIsMobile } from '../lib/useIsMobile';
import { EventItem, StageTag, stageColor, type ActionRun, type ActionEvent } from './actionHistory';
import { useTheme } from '@/theme/ThemeProvider';
import type { RepositoryTemplate } from '@/module/repository-templates';
import { getSemantic, space, typography, radius } from '@/theme/tokens';
import { DevboxDetailHeader } from './DevboxDetailHeader';
import {
  AddRepoModal,
  repoNameFromGitUrl,
  type AddRepoForm,
  type AddRepoMode,
} from './AddRepoModal';
import { DevboxRepoSection, type RepoRow } from './DevboxRepoSection';
import { RenameRepoModal } from './RenameRepoModal';
import { AiAgentConfigDrawer, type ConfigurableAiAgentProvider } from './AiAgentConfigDrawer';
import { AiAgentInstallModal } from './AiAgentInstallModal';
import { useTeamSpace } from '../(shell)/TeamSpaceContext';
import { teamApi } from '../lib/teamApi';
import { DevboxSharingConfig } from './DevboxSharingConfig';
import { DevboxShellModal } from './DevboxShellModal';
import type { DeviceUpdate } from '@/module/agents/update-flow';
import { useDevboxPlugin } from './useDevboxPlugin';
import { useDevboxRestart } from '../lib/useDevboxRestart';
import { CHAT_PROVIDERS, providerLabel, type ChatProvider } from '@/module/tasks/providers';

const { Text } = Typography;

interface AgentRow {
  agent_id: string;
  ip: string;
  port: number;
  hostname: string | null;
  name: string | null;
  version: string | null;
  status: string;
  last_report_at: string;
  is_default?: boolean;
  default_ai_agent_provider?: string | null;
  access_role?: 'owner' | 'shared';
  shared_teams?: Array<{ id: number; name: string }>;
  active_chats?: string[] | null;
}

type AiAgentProvider = ChatProvider;

interface AiAgentRow {
  provider: AiAgentProvider;
  name: string;
  available: boolean;
  needsUpgrade: boolean;
}

type ConfigurableAiAgentRow = AiAgentRow & { provider: ConfigurableAiAgentProvider };

function aiAgentRows(providers: Record<string, { available?: boolean }> = {}): AiAgentRow[] {
  return CHAT_PROVIDERS.map(provider => ({
    provider, name: providerLabel(provider), available: providers[provider]?.available === true,
    needsUpgrade: provider === 'antigravity' && providers[provider] === undefined,
  }));
}

interface DevboxDetailProps {
  agent: AgentRow;
  devboxPickerAction?: React.ReactNode;
  reconnectVisible: boolean;
  onReconnect: () => void;
  onPing: () => void;
  onUpdate: () => void;
  onDelete: () => void;
  pinging?: boolean;
  updating?: boolean;
  deviceUpdate?: DeviceUpdate;
  deleting?: boolean;
  onNameSaved: (name: string) => void;
  onDefaultChanged: (isDefault: boolean) => void;
  /** 深链：历史 run 列表加载后自动展开该 run（只触发一次）。 */
  initialRun?: string | null;
  /** 深链：自动打开 Add repo，并预填需要 clone 的仓库。 */
  initialAddRepos?: Array<{ name: string; url: string | null }> | null;
}

export function DevboxDetail({
  agent,
  devboxPickerAction,
  reconnectVisible,
  onReconnect,
  onPing,
  onUpdate,
  onDelete,
  pinging,
  updating,
  deviceUpdate,
  deleting,
  onNameSaved,
  onDefaultChanged,
  initialRun,
  initialAddRepos,
}: DevboxDetailProps) {
  const { message, modal } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const isMobile = useIsMobile();
  const teamSpace = useTeamSpace();
  const teamId = teamSpace.scope.kind === 'team' ? teamSpace.scope.teamId : null;
  const agentId = agent.agent_id;
  const manageable = agent.access_role !== 'shared';
  const restart = useDevboxRestart(agentId, manageable, agent.active_chats ?? []);
  const title = agent.name ?? agent.hostname ?? agentId.slice(0, 8);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(title);
  const [savingName, setSavingName] = useState(false);
  const [savingDefault, setSavingDefault] = useState(false);
  const [savingDefaultAiAgent, setSavingDefaultAiAgent] = useState<AiAgentProvider | null>(null);
  const [defaultAiAgentProvider, setDefaultAiAgentProvider] = useState<string | null>(agent.default_ai_agent_provider ?? null);
  const patchDefaults = useCallback(async (body: Record<string, unknown>) => {
    const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}`), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || '保存默认配置失败');
  }, [agentId]);

  const [aiAgents, setAiAgents] = useState<AiAgentRow[]>(() => aiAgentRows());
  const [pluginSupported, setPluginSupported] = useState<boolean | null>(null);
  const [pluginUninstallSupported, setPluginUninstallSupported] = useState<boolean | null>(null);
  const plugin = useDevboxPlugin(agentId, agent.status === 'online', manageable, pluginSupported, aiAgents, pluginUninstallSupported);
  const [loadingAiAgents, setLoadingAiAgents] = useState(false);
  const [aiAgentsLoaded, setAiAgentsLoaded] = useState(false);
  const [aiAgentLoadError, setAiAgentLoadError] = useState(false);
  const aiAgentRequestRef = useRef<AbortController | null>(null);
  const [editingAiAgent, setEditingAiAgent] = useState<ConfigurableAiAgentRow | null>(null);
  const [installingAiAgent, setInstallingAiAgent] = useState<ConfigurableAiAgentRow | null>(null);
  const [shellOpen, setShellOpen] = useState(false);

  const loadAiAgents = useCallback(async () => {
    aiAgentRequestRef.current?.abort();
    const controller = new AbortController();
    aiAgentRequestRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    setLoadingAiAgents(true);
    setAiAgentsLoaded(false);
    setAiAgentLoadError(false);
    setPluginSupported(null);
    setPluginUninstallSupported(null);
    try {
      const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'aiagent-capabilities' }),
        cache: 'no-store',
        signal: controller.signal,
      });
      const json = await res.json();
      const body = json.body ?? json;
      if (!res.ok || !body?.ok) throw new Error(body?.error || '能力探测失败');
      const providers = body.result?.providers ?? {};
      if (aiAgentRequestRef.current !== controller) return;
      setPluginSupported(body.result?.pluginManagement === 1);
      setPluginUninstallSupported(body.result?.pluginUninstall === 1);
      setAiAgents(aiAgentRows(providers));
      setAiAgentsLoaded(true);
    } catch {
      if (aiAgentRequestRef.current !== controller) return;
      setPluginSupported(null);
      setAiAgents(aiAgentRows());
      setAiAgentLoadError(true);
    } finally {
      window.clearTimeout(timeout);
      if (aiAgentRequestRef.current === controller) {
        aiAgentRequestRef.current = null;
        setLoadingAiAgents(false);
      }
    }
  }, [agentId]);

  useEffect(() => {
    if (deviceUpdate?.stage === 'done') void loadAiAgents();
  }, [deviceUpdate?.actionId, deviceUpdate?.stage, loadAiAgents]);

  const saveName = useCallback(async () => {
    if (!editingName || savingName) return;
    const name = nameDraft.trim();
    if (!name) {
      message.error('名称不能为空');
      setNameDraft(title);
      setEditingName(false);
      return;
    }
    if (name === title) {
      setEditingName(false);
      return;
    }
    setSavingName(true);
    try {
      const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}`), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || '保存失败');
      onNameSaved(json.name);
      setNameDraft(json.name);
      setEditingName(false);
      message.success('DevBox 名称已保存');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingName(false);
    }
  }, [agentId, editingName, message, nameDraft, onNameSaved, savingName, title]);

  const [repos, setRepos] = useState<RepoRow[]>([]);
  const [busyRepos, setBusyRepos] = useState<string[]>([]);
  const [repoRefreshPending, setRepoRefreshPending] = useState(false);
  const [repoError, setRepoError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<AddRepoMode>('clone');
  const [adding, setAdding] = useState(false);
  const [repositoryTemplates, setRepositoryTemplates] = useState<RepositoryTemplate[]>([]);
  const [loadingRepositoryTemplates, setLoadingRepositoryTemplates] = useState(false);
  const [deletingRepo, setDeletingRepo] = useState<string | null>(null);
  const [renamingRepo, setRenamingRepo] = useState<RepoRow | null>(null);
  const [savingRepoName, setSavingRepoName] = useState(false);
  useEffect(() => {
    setRenamingRepo(null);
    setSavingRepoName(false);
  }, [agentId]);
  const [pendingRun, setPendingRun] = useState<string | null>(null);
  const [form] = Form.useForm<AddRepoForm>();
  const repoRequestRef = useRef<AbortController | null>(null);
  const appliedAddReposRef = useRef<string | null>(null);

  useEffect(() => {
    if (!initialAddRepos?.length) return;
    const signature = JSON.stringify(initialAddRepos);
    if (appliedAddReposRef.current === signature) return;
    appliedAddReposRef.current = signature;
    setAddMode('clone');
    form.setFieldsValue({
      cloneRows: initialAddRepos.map((repo) => ({ url: repo.url ?? '', name: repo.name })),
    });
    setAddOpen(true);
  }, [form, initialAddRepos]);

  useEffect(() => {
    let active = true;
    setRepositoryTemplates([]);
    if (!addOpen || !teamId) return () => { active = false; };
    setLoadingRepositoryTemplates(true);
    void teamApi.listRepositoryTemplates(teamId)
      .then((templates) => {
        if (active) setRepositoryTemplates(templates);
      })
      .catch((error: unknown) => {
        if (active) message.error(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (active) setLoadingRepositoryTemplates(false);
      });
    return () => { active = false; };
  }, [addOpen, message, teamId]);

  const loadRepos = useCallback(async (replace = false) => {
    if (repoRequestRef.current && !replace) return;
    repoRequestRef.current?.abort();
    const controller = new AbortController();
    repoRequestRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    try {
      const r = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'repo-list' }),
        signal: controller.signal,
      });
      const rj = await r.json();
      if (repoRequestRef.current !== controller) return;
      const body = rj.body ?? rj;
      if (!body?.ok) {
        setRepoError(body?.error || `agent unreachable (status ${rj.status ?? '?'})`);
        return;
      }
      setRepoError(null);
      const busyRepoNames: string[] = Array.isArray(body.result?.busyRepos)
        ? body.result.busyRepos.filter((name: unknown): name is string => typeof name === 'string' && name.length > 0)
        : [];
      const busyRepoSet = new Set(busyRepoNames);
      const details = Array.isArray(body.result?.repoDetails) ? body.result.repoDetails : [];
      const listedRepos: RepoRow[] = details.length > 0
        ? details.map((value: unknown) => {
            const item = (value ?? {}) as Record<string, unknown>;
            const name = String(item.name ?? '');
            const healthStatus = item.status === 'missing' || item.status === 'invalid' ? item.status : 'ready';
            return {
              name,
              source: item.source === 'linked' ? 'linked' : 'cloned',
              path: typeof item.path === 'string' ? item.path : undefined,
              remoteUrl: typeof item.remoteUrl === 'string' ? item.remoteUrl : null,
              defaultBranch: typeof item.defaultBranch === 'string' ? item.defaultBranch : null,
              status: busyRepoSet.has(name) && healthStatus === 'ready' ? 'processing' : healthStatus,
              error: typeof item.error === 'string' ? item.error : undefined,
            };
          }).filter((item: RepoRow) => item.name)
        : ((body.result?.repos ?? []) as string[]).map((name) => ({
            name,
            source: 'cloned',
            defaultBranch: null,
            status: 'ready',
          }));
      const listedNames = new Set(listedRepos.map((repo) => repo.name));
      const cloningRepos: RepoRow[] = busyRepoNames
        .filter((name) => !listedNames.has(name))
        .map((name) => ({
          name,
          source: 'cloned',
          defaultBranch: null,
          status: 'cloning',
        }));
      const normalized = [...listedRepos, ...cloningRepos]
        .sort((left, right) => left.name.localeCompare(right.name));
      setRepos(normalized);
      setBusyRepos(busyRepoNames);
      setRepoRefreshPending(false);
    } catch (err) {
      if (repoRequestRef.current === controller && !(err instanceof DOMException && err.name === 'AbortError')) {
        setRepoError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      window.clearTimeout(timeout);
      if (repoRequestRef.current === controller) repoRequestRef.current = null;
    }
  }, [agentId]);

  const submitAdd = useCallback(async () => {
    let values: AddRepoForm;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    if (addMode === 'clone') {
      const rows = values.cloneRows ?? [];
      const names = rows.map((row) => row.name?.trim() || repoNameFromGitUrl(row.url?.trim() ?? ''));
      const duplicateNames = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
      if (duplicateNames.length > 0) {
        message.error(`Repo name 不能重复：${duplicateNames.join('、')}`);
        return;
      }
    }
    if (addMode === 'directory' && !values.directoryRepositories?.length) {
      message.error('请先检测目录并至少选择一个可关联的仓库');
      return;
    }
    setAdding(true);
    try {
      const requests = addMode === 'clone'
        ? (values.cloneRows ?? []).map((row) => ({
            type: 'repo-clone',
            payload: {
              url: row.url?.trim(),
              ...(row.name?.trim() ? { name: row.name.trim() } : {}),
            },
          }))
        : addMode === 'directory'
          ? (values.directoryRepositories ?? []).map((repoPath) => ({
              type: 'repo-link',
              payload: { path: repoPath },
            }))
          : [{
            type: 'repo-link',
            payload: {
              path: values.path?.trim(),
              ...(values.name?.trim() ? { name: values.name.trim() } : {}),
            },
          }];
      // Every dispatch starts an independent async repo-clone on the agent.
      // allSettled keeps batch adds concurrent and lets successful clones continue
      // even when another dispatch fails.
      const results = await Promise.allSettled(requests.map(async (request) => {
        try {
          const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(request),
          });
          const json = await res.json();
          const body = json.body ?? json;
          if (!body?.ok) {
            throw new Error(body?.error || `clone dispatch failed (status ${json.status ?? '?'})`);
          }
          return json;
        } catch (error) {
          const target = 'url' in request.payload ? request.payload.name || request.payload.url : request.payload.path;
          throw new Error(`${target}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }));
      const successes = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
      const failures = results.flatMap((result) => result.status === 'rejected'
        ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
        : []);
      if (addMode === 'clone') {
        const actionId = successes.find((result) => typeof result.actionId === 'string')?.actionId;
        if (typeof actionId === 'string') setPendingRun(actionId);
      }
      if (failures.length > 0) {
        if (addMode === 'clone') {
          const failedRows = (values.cloneRows ?? []).filter((_, index) => results[index]?.status === 'rejected');
          form.setFieldsValue({ cloneRows: failedRows, repositoryTemplateId: undefined });
        } else if (addMode === 'directory') {
          const failedPaths = (values.directoryRepositories ?? []).filter((_, index) => results[index]?.status === 'rejected');
          form.setFieldValue('directoryRepositories', failedPaths);
        }
        message.error({
          content: `${successes.length} 个${addMode === 'clone' ? '已开始' : '已关联'}，${failures.length} 个失败：${failures.join('；')}`,
          duration: 8,
        });
      } else {
        message.success(addMode === 'clone'
          ? `已并发开始 ${requests.length} 个 clone，可刷新执行历史查看进度`
          : addMode === 'directory'
            ? `已关联 ${requests.length} 个仓库`
            : '仓库关联成功');
        setAddOpen(false);
        form.resetFields();
      }
      if (successes.length > 0) setRepoRefreshPending(true);
      void loadRepos(true);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  }, [addMode, form, message, loadRepos, agentId]);

  const deleteRepo = useCallback(
    async (repo: RepoRow) => {
      const { name } = repo;
      setDeletingRepo(name);
      try {
        const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: repo.source === 'linked' ? 'repo-unlink' : 'repo-delete', payload: { name } }),
        });
        const json = await res.json();
        const body = json.body ?? json;
        if (!body?.ok) throw new Error(body?.error || `删除失败（status ${json.status ?? '?'}）`);
        message.success(repo.source === 'linked' ? `已解除关联 ${name}` : `已删除仓库 ${name}`);
        setRepoRefreshPending(true);
        void loadRepos(true);
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setDeletingRepo(null);
      }
    },
    [agentId, loadRepos, message],
  );

  const [runs, setRuns] = useState<ActionRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null); // 当前内联展开的 run
  const [events, setEvents] = useState<ActionEvent[]>([]);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const runsRequestRef = useRef<AbortController | null>(null);
  const timelineRequestRef = useRef<AbortController | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const latestEventId = events[events.length - 1]?.id;
  const groupedRuns = useMemo(() => {
    const groups: Array<{ runs: ActionRun[] }> = [];
    for (const run of runs) {
      const previous = groups[groups.length - 1];
      if (previous?.runs[0].action_type === run.action_type) previous.runs.push(run);
      else groups.push({ runs: [run] });
    }
    return groups;
  }, [runs]);
  const repoOperationRunning = busyRepos.length > 0;

  // 服务端先按共享 ACL 校验，再只返回本机 run，避免全局上限挤掉本机历史。
  const loadRuns = useCallback(async () => {
    if (runsRequestRef.current) return;
    const controller = new AbortController();
    runsRequestRef.current = controller;
    setRunsLoading(true);
    setRunsError(null);
    try {
      const res = await fetch(withBase(`/api/actions?agentId=${encodeURIComponent(agentId)}`), {
        cache: 'no-store', signal: controller.signal,
      });
      const json = await res.json();
      if (controller.signal.aborted) return;
      if (!res.ok || !json.ok) throw new Error(json.error || '加载执行历史失败');
      const nextRuns = (json.runs ?? []) as ActionRun[];
      setRuns(nextRuns);
      setSelected((current) => nextRuns.some((run) => run.action_id === current) ? current : null);
    } catch (error) {
      if (!controller.signal.aborted) setRunsError(error instanceof Error ? error.message : '加载执行历史失败');
    } finally {
      if (runsRequestRef.current === controller) {
        runsRequestRef.current = null;
        setRunsLoading(false);
      }
    }
  }, [agentId]);

  const loadTimeline = useCallback(async (actionId: string) => {
    if (timelineRequestRef.current) return;
    const controller = new AbortController();
    timelineRequestRef.current = controller;
    setTimelineLoading(true);
    setTimelineError(null);
    try {
      const res = await fetch(withBase(`/api/actions/${encodeURIComponent(actionId)}`), {
        cache: 'no-store', signal: controller.signal,
      });
      const json = await res.json();
      if (controller.signal.aborted) return;
      if (!res.ok || !json.ok) throw new Error(json.error || '加载时间线失败');
      setEvents((json.events ?? []) as ActionEvent[]);
    } catch (error) {
      if (!controller.signal.aborted) setTimelineError(error instanceof Error ? error.message : '加载时间线失败');
    } finally {
      if (timelineRequestRef.current === controller) {
        timelineRequestRef.current = null;
        setTimelineLoading(false);
      }
    }
  }, []);

  const refreshHistory = () => {
    void loadRuns();
    if (selected) void loadTimeline(selected);
  };

  useEffect(() => {
    setPendingRun(initialRun ?? null);
    void loadRuns();
    return () => {
      runsRequestRef.current?.abort();
      runsRequestRef.current = null;
    };
  }, [initialRun, loadRuns]);

  // 仓库和 Agent 能力随机器在线状态重新读取。
  useEffect(() => {
    setRepos([]);
    setBusyRepos([]);
    setRepoRefreshPending(false);
    setRepoError(null);
    setAiAgentsLoaded(false);
    setAiAgentLoadError(false);
    setPluginSupported(null);
    if (agent.status === 'online') { void loadAiAgents(); void loadRepos(); }
    else setRepoError('DevBox 已离线；平台其余功能仍可使用');
    return () => {
      aiAgentRequestRef.current?.abort();
      aiAgentRequestRef.current = null;
      repoRequestRef.current?.abort();
      repoRequestRef.current = null;
    };
  }, [agent.status, loadAiAgents, loadRepos]);

  // clone/delete 持锁期间短轮询；仓库恢复空闲后自动停止。
  useEffect(() => {
    if (agent.status !== 'online' || (!repoOperationRunning && !repoRefreshPending)) return;
    const timer = window.setInterval(() => void loadRepos(), 5_000);
    return () => window.clearInterval(timer);
  }, [agent.status, loadRepos, repoOperationRunning, repoRefreshPending]);

  // 深链：runs 里出现目标 run 后自动展开其时间线（只触发一次）。
  useEffect(() => {
    if (!pendingRun) return;
    if (runs.some((r) => r.action_id === pendingRun)) {
      setSelected(pendingRun);
      setPendingRun(null);
    }
  }, [pendingRun, runs]);

  useEffect(() => {
    setEvents([]);
    setTimelineError(null);
    if (!selected) {
      setTimelineLoading(false);
      return;
    }
    void loadTimeline(selected);
    return () => {
      timelineRequestRef.current?.abort();
      timelineRequestRef.current = null;
    };
  }, [selected, loadTimeline]);

  // 展开时默认吸底；后续只有真正新增事件（末条 id 变化）才再次滚到底部，
  // 避免轮询到相同数据时反复抢走用户主动向上查看旧日志的位置。
  useEffect(() => {
    if (!selected || latestEventId == null) return;
    const frame = requestAnimationFrame(() => {
      const el = timelineScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [selected, latestEventId]);

  const cloneRunning = repoOperationRunning || adding || deletingRepo !== null || savingRepoName;

  const aiAgentColumns: ColumnsType<AiAgentRow> = useMemo(
    () => [
      {
        title: '默认',
        key: 'default',
        align: 'center',
        width: 72,
        render: (_, row) => (
          <Switch
            size="small"
            checked={defaultAiAgentProvider === row.provider}
            loading={savingDefaultAiAgent === row.provider}
            disabled={
              !manageable
              || savingDefaultAiAgent !== null
              || (defaultAiAgentProvider !== row.provider && (!aiAgentsLoaded || !row.available || agent.status !== 'online'))
            }
            aria-label={`将 ${row.name} 设为默认 AI Agent`}
            onChange={async (checked) => {
              setSavingDefaultAiAgent(row.provider);
              const provider = checked ? row.provider : null;
              try {
                await patchDefaults({ defaultAiAgentProvider: provider });
                setDefaultAiAgentProvider(provider);
              } catch (error) {
                message.error(error instanceof Error ? error.message : String(error));
              } finally {
                setSavingDefaultAiAgent(null);
              }
            }}
          />
        ),
      },
      {
        title: 'Agent',
        dataIndex: 'name',
        render: (name: string, row) => (
          <Space size={space[2]}>
            <AgentProviderIcon provider={row.provider} size={12} decorative style={{ color: s.textTertiary }} />
            <Text>{name}</Text>
          </Space>
        ),
      },
      {
        title: '支持',
        dataIndex: 'available',
        align: 'center',
        width: 84,
        render: (available: boolean, row) => aiAgentsLoaded
          ? row.needsUpgrade ? <Tooltip title="当前 weacon-agent 尚未声明 Antigravity 能力，请先升级 Agent"><Text type="secondary">需升级 Agent</Text></Tooltip>
            : available ? <span aria-label="支持">✅</span> : <Text type="secondary">-</Text>
          : <Tooltip title="能力探测失败或尚未完成"><Text type="secondary">?</Text></Tooltip>,
      },
      {
        title: 'Weacon Plugin',
        key: 'plugin',
        width: 160,
        render: (_, row) => plugin.renderStatus(row.provider),
      },
      {
        title: '操作',
        key: 'actions',
        align: 'right',
        width: 144,
        render: (_, row) => {
          if (row.provider === 'antigravity') return <Button type="link" size="small" disabled={!manageable}
            onClick={() => modal.info({ title: 'Antigravity 使用指引', content: <Space direction="vertical">
              <Text>请在开发机安装官方 Antigravity CLI，确保 agy 命令在 PATH 中，并运行 agy 完成登录。</Text>
              <Text>模型、认证及原生配置请在开发机管理；完成后点击“重新探测”。</Text>
              <Text>需使用支持 Antigravity 的 weacon-agent。远程配置编辑、一键安装和 Weacon Plugin 管理暂未开放。</Text>
            </Space> })}>使用指引</Button>;
          const configurableRow: ConfigurableAiAgentRow = { ...row, provider: row.provider };
          return (
            <Space size={space[1]}>
              {manageable && aiAgentsLoaded && !row.available ? (
                <Button type="link" size="small" icon={<PlusOutlined />} disabled={agent.status !== 'online'} onClick={() => setInstallingAiAgent(configurableRow)}>
                  Add
                </Button>
              ) : null}
              <Tooltip title={!aiAgentsLoaded ? '能力探测失败，请稍后重试' : !row.available ? '安装后才能编辑配置' : undefined}>
                <span>
                  <Button type="link" size="small" icon={<EditOutlined />} disabled={!manageable || !aiAgentsLoaded || !row.available || agent.status !== 'online'} onClick={() => setEditingAiAgent(configurableRow)}>
                    Edit
                  </Button>
                </span>
              </Tooltip>
            </Space>
          );
        },
      },
    ],
    [agent.status, aiAgentsLoaded, defaultAiAgentProvider, manageable, message, modal, patchDefaults, savingDefaultAiAgent, plugin.renderStatus, s.textTertiary],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: isMobile ? space[4] : space[5], minWidth: 0 }}>
      <DevboxDetailHeader
        mobile={isMobile}
        devboxPickerAction={devboxPickerAction}
        title={title}
        ip={agent.ip}
        port={agent.port}
        status={agent.status}
        version={agent.version}
        editingName={editingName}
        nameDraft={nameDraft}
        savingName={savingName}
        cloneRunning={cloneRunning}
        reconnectVisible={reconnectVisible || restart.restart?.status === 'unknown'}
        pinging={pinging}
        updating={updating}
        restarting={restart.loading}
        restartPending={restart.pending}
        onRestart={restart.start}
        deleting={deleting}
        isDefault={agent.is_default === true}
        savingDefault={savingDefault}
        manageable={manageable}
        onStartEditing={() => setEditingName(true)}
        onNameDraftChange={setNameDraft}
        onSaveName={() => void saveName()}
        onReconnect={onReconnect}
        onPing={onPing}
        onUpdate={onUpdate}
        onShell={() => setShellOpen(true)}
        onDelete={onDelete}
        onToggleDefault={() => {
          const nextIsDefault = agent.is_default !== true;
          setSavingDefault(true);
          void patchDefaults({ isDefault: nextIsDefault })
            .then(() => {
              message.success(nextIsDefault ? '已设为默认 DevBox' : '已取消默认 DevBox');
              onDefaultChanged(nextIsDefault);
            })
            .catch((error: unknown) => message.error(error instanceof Error ? error.message : String(error)))
            .finally(() => setSavingDefault(false));
        }}
      />
      {restart.pending ? <Alert showIcon type={restart.restart?.status === 'unknown' ? 'warning' : 'info'}
        title={restart.restart?.status === 'unknown' ? restart.restart.error : restart.restart?.status === 'reconnecting' ? '新 Agent 已启动，等待平台通道建联…' : restart.restart?.updateCodex && !restart.restart.codexUpdateUnsupported ? '正在检查 Codex 更新并重启 DevBox…' : '正在重启 Weacon CLI 和 Agent，等待重新建联…'} /> : null}

      <DevboxShellModal
        agentId={agentId}
        devboxName={title}
        open={shellOpen}
        onClose={() => setShellOpen(false)}
      />

      {/* AI Agent 支持情况 */}
      <div>
        <Space wrap style={{ width: '100%', justifyContent: 'space-between', marginBottom: space[2] }}>
          <Text strong style={{ fontSize: typography.fontSize.md }}>AI Agent</Text>
          <Space wrap>
            {plugin.controls}
            {plugin.uninstallControl}
            <Button
              type="text"
              size="small"
              icon={<ReloadOutlined />}
              loading={loadingAiAgents}
              disabled={agent.status !== 'online'}
              onClick={() => void loadAiAgents()}
            >
              {aiAgentLoadError ? '探测失败，重试' : '重新探测'}
            </Button>
          </Space>
        </Space>
        <Table<AiAgentRow>
          rowKey="provider"
          columns={aiAgentColumns}
          dataSource={aiAgents}
          pagination={false}
          size="small"
          loading={loadingAiAgents}
          // 窄屏保持列宽可读，横向滚动而不是把 Agent 名逐字折行。
          scroll={isMobile ? { x: 600 } : undefined}
        />
      </div>

      <DevboxRepoSection
        repos={repos}
        error={repoError}
        mobile={isMobile}
        busy={cloneRunning}
        deletingRepo={deletingRepo}
        onAdd={() => setAddOpen(true)}
        onDelete={(repo) => void deleteRepo(repo)}
        canAdd
        canDelete={manageable}
        onRename={setRenamingRepo}
        canRename={manageable && agent.status === 'online'}
      />

      {renamingRepo && <RenameRepoModal key={`${agentId}:${renamingRepo.name}`} agentId={agentId}
        repo={renamingRepo} repos={repos} onClose={() => setRenamingRepo(null)}
        onBusyChange={setSavingRepoName}
        onSaved={() => { setRenamingRepo(null); void loadRepos(); }} />}

      <AiAgentConfigDrawer
        agentId={agentId}
        open={editingAiAgent !== null}
        provider={editingAiAgent?.provider ?? null}
        providerName={editingAiAgent?.name ?? ''}
        onClose={() => setEditingAiAgent(null)}
      />

      <AiAgentInstallModal
        agentId={agentId}
        open={installingAiAgent !== null}
        provider={installingAiAgent?.provider ?? null}
        providerName={installingAiAgent?.name ?? ''}
        onClose={() => setInstallingAiAgent(null)}
        onInstalled={() => void loadAiAgents()}
      />

      <DevboxSharingConfig
        agentId={agentId}
        manageable={manageable}
        sharedTeams={agent.shared_teams ?? []}
      />

      {/* 执行历史（内联展开阶段时间线） */}
      <div>
        <Space wrap style={{ width: '100%', justifyContent: 'space-between', marginBottom: space[2] }}>
          <Space size={space[2]}>
            <Text strong style={{ fontSize: typography.fontSize.md }}>执行历史</Text>
            <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>{runs.length} 条</Text>
          </Space>
          <Button size="small" aria-label="刷新执行历史" icon={<ReloadOutlined />} loading={runsLoading || timelineLoading} onClick={refreshHistory}>
            刷新
          </Button>
        </Space>
        {runsError && <Alert type="error" title="执行历史加载失败" description={runsError} showIcon />}
        <div style={{ border: `1px solid ${s.borderSecondary}`, borderRadius: radius.md }}>
          {runs.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <Text type="secondary">
                  {runsLoading ? '正在加载执行记录…' : runsError ? '请点击刷新重试' : '这台开发机还没有执行记录'}
                </Text>
              }
              style={{ padding: space[6] }}
            />
          ) : (
            <List<{ runs: ActionRun[] }>
              dataSource={groupedRuns}
              rowKey={(group) => group.runs[0].action_id}
              size="small"
              split
              renderItem={(group) => {
                const r = group.runs.find((run) => run.action_id === selected) ?? group.runs[0];
                const active = r.action_id === selected;
                return (
                  <List.Item style={{ display: 'block', paddingInline: space[3] }}>
                    <div
                      onClick={() => setSelected(active ? null : r.action_id)}
                      style={{
                        width: '100%',
                        display: 'flex',
                        flexDirection: isMobile ? 'column' : 'row',
                        alignItems: isMobile ? 'flex-start' : 'center',
                        justifyContent: 'space-between',
                        gap: space[2],
                        cursor: 'pointer',
                      }}
                    >
                      <Space size={space[2]} wrap>
                        {active ? (
                          <DownOutlined style={{ fontSize: 10, color: s.textTertiary }} />
                        ) : (
                          <RightOutlined style={{ fontSize: 10, color: s.textTertiary }} />
                        )}
                        <StageTag stage={r.status} />
                        <Badge
                          count={group.runs.length}
                          size="small"
                          overflowCount={999}
                          offset={[8, 0]}
                          styles={{
                            indicator: {
                              color: s.textSecondary,
                              backgroundColor: s.bgActive,
                              boxShadow: `0 0 0 1px ${s.bgContainer}`,
                            },
                          }}
                        >
                          <Text style={{ fontSize: typography.fontSize.sm }}>{r.action_type ?? 'action'}</Text>
                        </Badge>
                      </Space>
                      <Space size={space[2]}>
                        <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                          {r.events} 事件
                        </Text>
                        <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                          {fmtLocalTime(r.updated_at)}
                        </Text>
                      </Space>
                    </div>

                    {active && (
                      <div
                        ref={timelineScrollRef}
                        style={{ marginTop: space[3], paddingLeft: space[1], maxHeight: 400, overflowY: 'auto' }}
                      >
                        <Text
                          type="secondary"
                          style={{
                            display: 'block',
                            marginBottom: space[3],
                            fontFamily: typography.fontFamilyCode,
                            fontSize: typography.fontSize.xs,
                          }}
                        >
                          {r.action_id}
                        </Text>
                        {timelineError && <Alert type="error" title="时间线加载失败" description={timelineError} showIcon />}
                        {events.length === 0 ? (
                          !timelineError && <Text type="secondary">{timelineLoading ? '正在加载事件…' : '暂无事件'}</Text>
                        ) : (
                          <Timeline
                            items={events.map((e) => ({
                              color: stageColor(e.type),
                              children: <EventItem event={e} />,
                            }))}
                          />
                        )}
                      </div>
                    )}
                  </List.Item>
                );
              }}
            />
          )}
        </div>
      </div>

      <AddRepoModal
        open={addOpen}
        mobile={isMobile}
        adding={adding}
        agentId={agentId}
        devboxName={title}
        form={form}
        repositoryTemplates={repositoryTemplates}
        loadingRepositoryTemplates={loadingRepositoryTemplates}
        mode={addMode}
        onModeChange={(mode) => {
          setAddMode(mode);
          form.resetFields();
        }}
        onSubmit={() => void submitAdd()}
        onClose={() => {
          setAddOpen(false);
          setAddMode('clone');
          form.resetFields();
        }}
      />
    </div>
  );
}
