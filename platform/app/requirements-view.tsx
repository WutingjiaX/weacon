'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  CaretUpOutlined, CodeOutlined, DeleteOutlined, EllipsisOutlined, FileTextOutlined, LoadingOutlined, MessageOutlined,
  LayoutOutlined, LinkOutlined, PlusOutlined, PushpinFilled, PushpinOutlined, RobotOutlined, UserOutlined,
} from '@ant-design/icons';
import { App, Avatar, Button, Dropdown, Empty, Form, Input, Modal, Skeleton, Space, Spin, Tooltip, Typography, type MenuProps } from 'antd';
import type { RequirementViewChat, RequirementSummary, RequirementViewTask } from '@/module/teams/types';
import type { RequirementAssociationField } from '@/module/team-collaboration-config';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import ClaudeChatPanel from './tasks-claude-chat-panel';
import AppServerChatPanel from './tasks-app-server-chat-panel';
import { teamApi } from './lib/teamApi';
import { useIsMobile } from './lib/useIsMobile';
import { readRightPanelTab, requestRightPanel } from './lib/rightPanelPreferences';
import { withBase } from './lib/basePath';
import { confirmChatTreeDeletion } from './lib/chatTreeDeletion';
import { BusinessTag } from './components/BusinessTag';
import { RequirementDetails } from './components/RequirementDetails';
import { RequirementListPane, useRequirementListLayout } from './components/RequirementListPane';
import { FeishuChatIdField } from './components/FeishuChatIdField';
import { isRequirementResourceChat, RequirementConversations, RequirementRightPanel, type RequirementPanelTab } from './components/RequirementSidePanel';
import { OrcaConversation } from './components/OrcaConversation';
import ConversationHistoryPreview from './components/ConversationHistoryPreview';
import { RequirementWorkspace, type RequirementWorkspaceTab } from './components/RequirementWorkspace';
import { ChatRunStateArbiter } from './tasks-chat-run-state';
import { useNotifications } from './lib/NotificationContext';
import { completionLocations } from './lib/notificationStore';
import { CompletionIndicator } from './components/CompletionIndicator';
import { useRequirementActivity } from './lib/useRequirementActivity';
import { useRequirementPins } from './lib/useRequirementPins';
import styles from './requirements-view.module.css';

const { Text } = Typography;
interface RequirementForm { name: string; description?: string; feishuChatId?: string; associationValues?: Record<string, string> }
interface MeegoForm { url: string }
interface SelectedChat { task: RequirementViewTask; chatId: string }
type RequirementMenuTrigger = 'contextMenu' | 'click';
type RequirementTasksState =
  | { status: 'loading'; tasks: RequirementViewTask[]; retainRunning: boolean }
  | { status: 'ready'; tasks: RequirementViewTask[] }
  | { status: 'error'; tasks: RequirementViewTask[]; error: string };
function userLabel(task: RequirementViewTask): string {
  return task.owner_name || task.owner_username || task.owner_email || task.owner_sso_id;
}

function renderChatPanel(chat: RequirementViewChat, common: ComponentProps<typeof ClaudeChatPanel>) {
  return chat.provider === 'claude-code'
    ? <ClaudeChatPanel key={chat.chat_id} {...common} />
    : <AppServerChatPanel key={chat.chat_id} {...common} providerName={chat.provider === 'antigravity' ? 'Antigravity' : chat.provider === 'dsh' ? 'DeepSeek Harness' : chat.provider === 'traex' ? 'TraeX' : chat.provider === 'pi' ? 'Pi' : 'Codex'} />;
}

function removeDeletedTaskChats(task: RequirementViewTask, deleted: ReadonlySet<string>): RequirementViewTask {
  const chats = task.chats.filter((chat) => !deleted.has(chat.chat_id));
  return chats.length === task.chats.length ? task : { ...task, chats };
}

export default function RequirementsView({ initialRequirementId, initialRequirementTeamId, initialLinkError }: {
  initialRequirementId?: number; initialRequirementTeamId?: number; initialLinkError?: string;
} = {}) {
  const { message, modal } = App.useApp();
  const { chatCompletions } = useNotifications();
  const unreadCompletions = useMemo(() => completionLocations(chatCompletions), [chatCompletions]);
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const isMobile = useIsMobile();
  const { containerRef, maxWidth, singlePane } = useRequirementListLayout(isMobile);
  const teamSpace = useTeamSpace();
  const router = useRouter();
  const searchParams = useSearchParams();
  const routeQuery = searchParams.toString();
  const teamId = teamSpace.scope.kind === 'team' ? teamSpace.scope.teamId : null;
  const chatRunStateArbiter = useMemo(() => new ChatRunStateArbiter(), [teamId]);
  const readOnly = teamSpace.selectedTeam?.my_role === 'observer';
  const [summaries, setSummaries] = useState<RequirementSummary[]>([]);
  const { requirements, pinned, setPinned } = useRequirementPins(teamSpace.user?.id, teamId, summaries);
  const [tasksByRequirement, setTasksByRequirement] = useState<Record<number, RequirementTasksState>>({});
  const [selectedRequirementId, setSelectedRequirementId] = useState<number | null>(null);
  const [collapsedRequirements, setCollapsedRequirements] = useState<Partial<Record<number, boolean>>>({});
  const [openMenu, setOpenMenu] = useState<{ id: number; trigger: RequirementMenuTrigger } | null>(null);
  const [selectedFeatureChat, setSelectedFeatureChat] = useState<SelectedChat | null>(null);
  const [selectedResourceChat, setSelectedResourceChat] = useState<SelectedChat | null>(null);
  const [fields, setFields] = useState<RequirementAssociationField[]>([]);
  const [loading, setLoading] = useState(true);
  const [showMobileList, setShowMobileList] = useState(false);
  const workspaceTab: RequirementWorkspaceTab = searchParams.get('view') === 'work' ? 'work' : 'overview';
  const [addOpen, setAddOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [creatingChatRequirementId, setCreatingChatRequirementId] = useState<number | null>(null);
  const [rightPanelTab, setRightPanelTab] = useState<RequirementPanelTab>('conversations');
  const [form] = Form.useForm<RequirementForm>();
  const [meegoForm] = Form.useForm<MeegoForm>();
  const [meegoOpen, setMeegoOpen] = useState(false);
  const [importingMeego, setImportingMeego] = useState(false);
  const loadId = useRef(0);
  const tasksByRequirementRef = useRef<Record<number, RequirementTasksState>>({});
  const pendingRequirementIdRef = useRef<number | null>(null);
  const taskLoadVersions = useRef<Record<number, number>>({});
  const currentTeamRef = useRef(teamId);
  currentTeamRef.current = teamId;
  const requirementsToRefresh = useRef<number[]>([]);
  requirementsToRefresh.current = requirements
    .filter((item) => item.team_id === teamId && (item.id === selectedRequirementId || collapsedRequirements[item.id] === false))
    .map((item) => item.id);
  const resolvedLinkRef = useRef<number | undefined>(undefined);
  const resolvingLink = Boolean(initialRequirementId && initialRequirementTeamId && resolvedLinkRef.current !== initialRequirementId);
  const waitingForLinkedTeam = resolvingLink && teamId !== initialRequirementTeamId;
  useEffect(() => {
    if (!resolvingLink || !initialRequirementTeamId || teamSpace.scopeReady !== true) return;
    if (teamId !== initialRequirementTeamId) teamSpace.selectScope({ kind: 'team', teamId: initialRequirementTeamId });
    else resolvedLinkRef.current = initialRequirementId;
  }, [resolvingLink, initialRequirementId, initialRequirementTeamId, teamId, teamSpace.scopeReady, teamSpace.selectScope]);

  useEffect(() => {
    setSummaries([]);
    setTasksByRequirement({});
    tasksByRequirementRef.current = {};
    setCollapsedRequirements({});
    setOpenMenu(null);
    setFields([]);
    setSelectedRequirementId(null);
    setSelectedFeatureChat(null);
    setSelectedResourceChat(null);
    setCreatingChatRequirementId(null);
    pendingRequirementIdRef.current = null;
  }, [teamId]);

  const load = useCallback(async () => {
    if (!teamId || waitingForLinkedTeam || initialLinkError) return;
    const id = ++loadId.current;
    setLoading(true);
    try {
      const [nextRequirements, config] = await Promise.all([
        teamApi.listRequirements(teamId), teamApi.getCollaborationConfig(teamId),
      ]);
      if (loadId.current !== id || currentTeamRef.current !== teamId) return;
      setSummaries(nextRequirements);
      setFields(config.requirement_association_fields);
    } catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
    finally { if (loadId.current === id) setLoading(false); }
  }, [message, teamId, waitingForLinkedTeam, initialLinkError]);
  useEffect(() => {
    void load();
    return () => { loadId.current++; };
  }, [load]);
  const updateRequirementChatCount = useRequirementActivity(teamId, !loading && !waitingForLinkedTeam && !initialLinkError, setSummaries);

  const loadRequirementTasks = useCallback(async (requirementId: number, force = false) => {
    if (!teamId) return;
    const currentState = tasksByRequirementRef.current[requirementId];
    if (!force && (currentState?.status === 'loading' || currentState?.status === 'ready')) return;
    const taskRequestId = (taskLoadVersions.current[requirementId] ?? 0) + 1;
    taskLoadVersions.current[requirementId] = taskRequestId;
    const requestVersion = loadId.current;
    const loadingState: RequirementTasksState = { status: 'loading', tasks: currentState?.tasks ?? [],
      retainRunning: currentState?.status === 'ready' || (currentState?.status === 'loading' && currentState.retainRunning) };
    tasksByRequirementRef.current = { ...tasksByRequirementRef.current, [requirementId]: loadingState };
    setTasksByRequirement(tasksByRequirementRef.current);
    try {
      const nextTasks = await teamApi.listRequirementTasks(teamId, requirementId, true);
      if (loadId.current !== requestVersion || currentTeamRef.current !== teamId || taskLoadVersions.current[requirementId] !== taskRequestId) return;
      const tasks = nextTasks.map((task) => ({ ...task, chats: chatRunStateArbiter.reconcile(task.chats.map((chat) => ({
        ...chat, running: chat.running === true || chat.running === 1,
      }))) }));
      tasksByRequirementRef.current = { ...tasksByRequirementRef.current, [requirementId]: { status: 'ready', tasks } };
      setTasksByRequirement(tasksByRequirementRef.current);
      const chatCount = tasks.reduce((count, task) => count + task.chats.length, 0);
      updateRequirementChatCount(requirementId, chatCount);
    } catch (error) {
      if (loadId.current !== requestVersion || currentTeamRef.current !== teamId || taskLoadVersions.current[requirementId] !== taskRequestId) return;
      tasksByRequirementRef.current = { ...tasksByRequirementRef.current, [requirementId]: {
        status: 'error', tasks: tasksByRequirementRef.current[requirementId]?.tasks ?? [], error: error instanceof Error ? error.message : String(error),
      } };
      setTasksByRequirement(tasksByRequirementRef.current);
    }
  }, [teamId, chatRunStateArbiter, updateRequirementChatCount]);

  useEffect(() => {
    if (loading || initialLinkError || waitingForLinkedTeam) return;
    const params = new URLSearchParams(routeQuery);
    const requestedRequirementId = Number(params.get('requirement'));
    const pendingRequirementId = pendingRequirementIdRef.current;
    // A local selection is applied before Next updates useSearchParams. Task loading can
    // re-run this effect during that gap; do not let the stale URL restore the old item.
    if (pendingRequirementId != null && requestedRequirementId !== pendingRequirementId) return;
    pendingRequirementIdRef.current = null;
    // Before the first detail request resolves the URL has no id. Pinning must not switch workspaces.
    const requirement = requirements.find((item) => item.id === (requestedRequirementId || selectedRequirementId))
      ?? requirements[0]
      ?? null;
    setSelectedRequirementId(requirement?.id ?? null);
    if (!requirement) {
      setSelectedFeatureChat(null);
      setSelectedResourceChat(null);
      return;
    }
    const requestedChatId = params.get('chat');
    const requestedResourceChatId = params.get('resourceChat');
    const taskState = tasksByRequirement[requirement.id];
    if (taskState?.status !== 'ready') return;
    const featureTask = requestedChatId && taskState?.status === 'ready'
      ? taskState.tasks.find((item) => item.chats.some((chat) => chat.chat_id === requestedChatId && chat.chat_kind === 'feature-chat'))
      : null;
    const legacyResourceTask = requestedChatId && !featureTask && taskState?.status === 'ready'
      ? taskState.tasks.find((item) => item.chats.some((chat) => chat.chat_id === requestedChatId && isRequirementResourceChat(chat)))
      : null;
    const resourceChatId = requestedResourceChatId ?? (legacyResourceTask ? requestedChatId : null);
    const resourceTask = resourceChatId && taskState?.status === 'ready'
      ? taskState.tasks.find((item) => item.chats.some((chat) => chat.chat_id === resourceChatId && isRequirementResourceChat(chat)))
      : null;
    setSelectedFeatureChat(featureTask && requestedChatId ? { task: featureTask, chatId: requestedChatId } : null);
    setSelectedResourceChat(resourceTask && resourceChatId ? { task: resourceTask, chatId: resourceChatId } : null);
    const canonical = new URLSearchParams(params);
    canonical.set('requirement', String(requirement.id));
    if (legacyResourceTask && requestedChatId) {
      canonical.delete('chat');
      canonical.set('resourceChat', requestedChatId);
    } else if (requestedChatId && taskState?.status === 'ready' && !featureTask) canonical.delete('chat');
    if (requestedResourceChatId && taskState?.status === 'ready' && !resourceTask) canonical.delete('resourceChat');
    const canonicalQuery = canonical.toString();
    if (canonicalQuery !== routeQuery) router.replace(`/requirements?${canonicalQuery}`, { scroll: false });
  }, [loading, requirements, selectedRequirementId, routeQuery, router, tasksByRequirement, initialLinkError, waitingForLinkedTeam]);

  const openResourcePanel = useCallback(() => {
    setRightPanelTab('conversations');
    requestRightPanel(readRightPanelTab());
  }, []);
  const selectedResourceChatId = selectedResourceChat?.chatId;
  const activeResourceIdRef = useRef(selectedResourceChatId);
  activeResourceIdRef.current = selectedResourceChatId;
  useEffect(() => {
    if (selectedResourceChatId) openResourcePanel();
  }, [openResourcePanel, selectedResourceChatId]);

  const selectedRequirement = requirements.find((item) => item.team_id === teamId && item.id === selectedRequirementId) ?? null;
  const activeRequirementId = selectedRequirement?.id;
  useEffect(() => {
    if (activeRequirementId == null) return;
    setCollapsedRequirements((current) => current[activeRequirementId] === undefined
      ? { ...current, [activeRequirementId]: false }
      : current);
    void loadRequirementTasks(activeRequirementId);
  }, [activeRequirementId, loadRequirementTasks]);

  const hasInitializingChats = Boolean(activeRequirementId && tasksByRequirement[activeRequirementId]?.tasks.some((task) =>
    task.chats.some((chat) => chat.chat_kind === 'feature-chat' && chat.settings_json?.featureInitialization?.status === 'initializing')));
  useEffect(() => {
    if (activeRequirementId == null) return;
    const refreshRequirement = (requirementId: number) => {
      if (document.visibilityState === 'visible' && tasksByRequirementRef.current[requirementId]?.status !== 'loading') {
        void loadRequirementTasks(requirementId, true);
      }
    };
    const refresh = () => requirementsToRefresh.current.forEach(refreshRequirement);
    const refreshSelected = () => refreshRequirement(activeRequirementId);
    refreshSelected();
    const timer = window.setInterval(refresh, 10_000);
    const initializingTimer = hasInitializingChats ? window.setInterval(refreshSelected, 1_000) : undefined;
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      if (initializingTimer !== undefined) window.clearInterval(initializingTimer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [loadRequirementTasks, activeRequirementId, hasInitializingChats]);

  const selectRequirement = (requirementId: number) => {
    setShowMobileList(false);
    pendingRequirementIdRef.current = requirementId;
    setSelectedRequirementId(requirementId);
    setSelectedFeatureChat(null);
    setSelectedResourceChat(null);
    const params = new URLSearchParams(routeQuery);
    params.set('requirement', String(requirementId));
    params.delete('chat');
    params.delete('resourceChat');
    router.replace(`/requirements?${params.toString()}`, { scroll: false });
  };
  const toggleRequirement = (requirementId: number, collapsed: boolean) => {
    setShowMobileList(false);
    setCollapsedRequirements((current) => ({ ...current, [requirementId]: !collapsed }));
    if (selectedRequirementId === requirementId) return;
    selectRequirement(requirementId);
  };

  const confirmDeleteRequirement = useCallback((requirement: RequirementSummary) => {
    if (!teamId || teamId !== requirement.team_id || readOnly) return;
    const requestVersion = loadId.current;
    const id = requirement.id;
    modal.confirm({
      title: '删除需求',
      content: `确定从团队中删除「${requirement.name}」吗？关联任务和对话会保留，飞书群和 Meego 关联会解除。`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      async onOk() {
        if (loadId.current !== requestVersion || currentTeamRef.current !== teamId) return;
        try {
          await teamApi.deleteRequirement(teamId, id);
        } catch (error) {
          message.error(error instanceof Error ? error.message : '删除需求失败');
          return;
        }
        if (loadId.current !== requestVersion || currentTeamRef.current !== teamId) return;
        setSummaries((current) => current.filter((item) => item.id !== id));
        setPinned(id, false);
        delete taskLoadVersions.current[id];
        const nextTasks = { ...tasksByRequirementRef.current };
        delete nextTasks[id];
        tasksByRequirementRef.current = nextTasks;
        setTasksByRequirement(nextTasks);
        message.success('需求已删除');

        // A row menu can target a different requirement from the open workspace.
        if (selectedRequirementId !== id) return;
        const nextId = requirements.find((item) => item.id !== id)?.id ?? null;
        pendingRequirementIdRef.current = nextId;
        setSelectedRequirementId(nextId);
        setSelectedFeatureChat(null);
        setSelectedResourceChat(null);
        const params = new URLSearchParams(routeQuery);
        if (nextId) params.set('requirement', String(nextId));
        else params.delete('requirement');
        params.delete('chat');
        params.delete('resourceChat');
        const query = params.toString();
        router.replace(`/requirements${query ? `?${query}` : ''}`, { scroll: false });
      },
    });
  }, [message, modal, readOnly, requirements, routeQuery, router, selectedRequirementId, setPinned, teamId]);

  const copyRequirementLink = async (id: number) => {
    const link = new URL(withBase(`/requirements?requirement=${id}`), window.location.origin).href;
    try {
      await navigator.clipboard.writeText(link);
      message.success('需求链接已复制');
    } catch {
      modal.info({ title: '请手动复制需求链接', content: <Input readOnly value={link} onFocus={(event) => event.target.select()} /> });
    }
  };
  const patchChat = useCallback((chatId: string, patch: Partial<Pick<RequirementViewChat, 'running' | 'run_state' | 'status' | 'title'>>) => {
    const updateTask = (task: RequirementViewTask): RequirementViewTask => {
      if (!task.chats.some((chat) => chat.chat_id === chatId)) return task;
      return { ...task, chats: task.chats.map((chat) => chat.chat_id === chatId ? { ...chat, ...patch } : chat) };
    };
    tasksByRequirementRef.current = Object.fromEntries(Object.entries(tasksByRequirementRef.current).map(([requirementId, state]) => [
      requirementId, { ...state, tasks: state.tasks.map(updateTask) },
    ]));
    setTasksByRequirement(tasksByRequirementRef.current);
    const updateSelection = (current: SelectedChat | null) => current?.chatId === chatId
      ? { ...current, task: updateTask(current.task) } : current;
    setSelectedFeatureChat(updateSelection);
    setSelectedResourceChat(updateSelection);
  }, []);
  const updateChatRunning = useCallback((chatId: string, running: boolean) => {
    chatRunStateArbiter.recordLocal(chatId, running);
    patchChat(chatId, { running, run_state: running ? 'running' : 'idle' });
  }, [chatRunStateArbiter, patchChat]);
  const updateChatBusinessStatus = useCallback((chatId: string, status: import('@/module/tasks/chat-status').ChatStatus) => {
    patchChat(chatId, { status });
  }, [patchChat]);
  const selectFeatureChat = (requirementId: number, task: RequirementViewTask, chatId: string) => {
    setShowMobileList(false);
    pendingRequirementIdRef.current = requirementId;
    setSelectedRequirementId(requirementId);
    setSelectedFeatureChat({ task, chatId });
    const params = new URLSearchParams(routeQuery);
    params.set('requirement', String(requirementId));
    params.set('chat', chatId);
    router.replace(`/requirements?${params.toString()}`, { scroll: false });
  };
  const selectResourceChat = (requirementId: number, task: RequirementViewTask, chatId: string) => {
    pendingRequirementIdRef.current = requirementId;
    setSelectedRequirementId(requirementId);
    setSelectedResourceChat({ task, chatId });
    const params = new URLSearchParams(routeQuery);
    params.set('requirement', String(requirementId));
    params.set('resourceChat', chatId);
    router.replace(`/requirements?${params.toString()}`, { scroll: false });
  };
  const clearResourceChat = () => {
    setSelectedResourceChat(null);
    const params = new URLSearchParams(routeQuery);
    params.delete('resourceChat');
    router.replace(`/requirements?${params.toString()}`, { scroll: false });
  };
  const clearFeatureChat = () => {
    setSelectedFeatureChat(null);
    const params = new URLSearchParams(routeQuery);
    params.delete('chat');
    const query = params.toString();
    router.replace(`/requirements${query ? `?${query}` : ''}`, { scroll: false });
  };
  const createFeatureChat = async (requirement: RequirementSummary) => {
    if (!teamId || creatingChatRequirementId != null) return;
    const requestVersion = loadId.current;
    setCreatingChatRequirementId(requirement.id);
    try {
      const response = await fetch(withBase(`/api/teams/${teamId}/requirements/${requirement.id}/chats`), { method: 'POST' });
      const body = await response.json() as { ok?: boolean; error?: string; chatId?: string };
      if (!response.ok || !body.ok || !body.chatId) throw new Error(body.error || '创建需求对话失败');
      if (loadId.current !== requestVersion || currentTeamRef.current !== teamId) return;
      await loadRequirementTasks(requirement.id, true);
      if (loadId.current !== requestVersion || currentTeamRef.current !== teamId) return;
      const state = tasksByRequirementRef.current[requirement.id];
      const task = state?.tasks.find((item) => item.chats.some((chat) => chat.chat_id === body.chatId));
      if (!task) throw new Error('对话已创建，但列表刷新失败');
      selectFeatureChat(requirement.id, task, body.chatId);
      message.success('需求对话已创建');
    } catch (error) {
      if (loadId.current === requestVersion) message.error(error instanceof Error ? error.message : String(error));
    } finally {
      if (loadId.current === requestVersion) setCreatingChatRequirementId(null);
    }
  };
  const deleteFeatureChat = useCallback((requirementId: number, chatId: string, title: string | null) => {
    confirmChatTreeDeletion({
      chatId, title, modal, message,
      onDeleted: async (deleted) => {
        if (currentTeamRef.current !== teamId || window.location.pathname.replace(/\/$/, '') !== withBase('/requirements')) return;
        const currentStates = tasksByRequirementRef.current;
        const nextStates = { ...currentStates };
        const refreshIds = new Set([requirementId]);
        for (const [id, state] of Object.entries(currentStates)) {
          const tasks = state.tasks.map((task) => removeDeletedTaskChats(task, deleted));
          if (tasks.some((task, index) => task !== state.tasks[index])) {
            nextStates[Number(id)] = { ...state, tasks };
            refreshIds.add(Number(id));
          }
        }
        tasksByRequirementRef.current = nextStates;
        setTasksByRequirement(nextStates);
        const removeDeletedSelection = (current: SelectedChat | null) => {
          if (!current || deleted.has(current.chatId)) return null;
          const task = removeDeletedTaskChats(current.task, deleted);
          return task === current.task ? current : { ...current, task };
        };
        setSelectedFeatureChat(removeDeletedSelection);
        setSelectedResourceChat(removeDeletedSelection);

        const params = new URLSearchParams(window.location.search);
        const before = params.toString();
        for (const key of ['chat', 'resourceChat']) {
          const value = params.get(key);
          if (value && deleted.has(value)) params.delete(key);
        }
        const query = params.toString();
        if (query !== before) router.replace(`/requirements${query ? `?${query}` : ''}`, { scroll: false });
        await Promise.all([...refreshIds].map((id) => loadRequirementTasks(id, true)));
      },
    });
  }, [loadRequirementTasks, message, modal, router, teamId]);
  const submitAdd = async () => {
    if (!teamId) return;
    try {
      const values = await form.validateFields();
      setAdding(true);
      const requirement = await teamApi.createRequirement(teamId, values);
      pendingRequirementIdRef.current = requirement.id;
      setSummaries((current) => [requirement, ...current]);
      tasksByRequirementRef.current = { ...tasksByRequirementRef.current, [requirement.id]: { status: 'ready', tasks: [] } };
      setTasksByRequirement(tasksByRequirementRef.current);
      setSelectedRequirementId(requirement.id);
      setAddOpen(false); form.resetFields();
      const params = new URLSearchParams(routeQuery);
      params.set('requirement', String(requirement.id));
      params.delete('chat');
      router.replace(`/requirements?${params.toString()}`, { scroll: false });
    } catch (error) { if (error instanceof Error) message.error(error.message); }
    finally { setAdding(false); }
  };

  const submitMeego = async () => {
    if (!teamId) return;
    try {
      const { url } = await meegoForm.validateFields();
      setImportingMeego(true);
      const requirement = await teamApi.createRequirementFromMeego(teamId, url);
      pendingRequirementIdRef.current = requirement.id;
      setSummaries((current) => [requirement, ...current]);
      tasksByRequirementRef.current = { ...tasksByRequirementRef.current, [requirement.id]: { status: 'ready', tasks: [] } };
      setTasksByRequirement(tasksByRequirementRef.current);
      setSelectedRequirementId(requirement.id);
      setMeegoOpen(false);
      meegoForm.resetFields();
      const params = new URLSearchParams(routeQuery);
      params.set('requirement', String(requirement.id));
      params.delete('chat');
      params.delete('resourceChat');
      router.replace(`/requirements?${params.toString()}`, { scroll: false });
      message.success('Meego 需求已导入');
    } catch (error) {
      if (error instanceof Error) message.error(error.message);
    } finally {
      setImportingMeego(false);
    }
  };

  const featureChatView = useMemo(() => {
    if (!selectedFeatureChat) return null;
    const chat = selectedFeatureChat.task.chats.find((item) => item.chat_id === selectedFeatureChat.chatId);
    if (!chat) return null;
    const initialization = chat.settings_json?.featureInitialization;
    if (initialization?.status === 'initializing') return <div style={{ height: '100%', display: 'grid', placeItems: 'center' }}>
      <Space direction="vertical" align="center"><Spin /><Text type="secondary">正在初始化历史会话（{initialization.completed}/{initialization.total}）</Text></Space>
    </div>;
    if (initialization?.status === 'failed') return <Empty description={`初始化失败：${initialization.error || '未知错误'}`} style={{ height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center' }} />;
    const common = {
      chatId: chat.chat_id,
      sessionId: chat.session_id,
      taskId: selectedFeatureChat.task.task_id,
      devboxName: userLabel(selectedFeatureChat.task), taskName: selectedFeatureChat.task.name,
      repos: selectedFeatureChat.task.repos.map((repo) => repo.name),
      fixedWorkingDirectory: true,
      readOnly: selectedFeatureChat.task.owner_sso_id !== teamSpace.user?.id,
      initialRunning: chat.run_state !== 'idle',
      initialRunState: chat.run_state,
      onRunningChange: updateChatRunning,
      taskPickerAction: <Space size={space[1]}>
        <Button type="text" icon={<FileTextOutlined />} onClick={clearFeatureChat}>返回看板</Button>
        {isMobile ? <Tooltip title="打开需求详情">
          <Button type="text" aria-label="打开需求详情" icon={<LayoutOutlined />} onClick={() => { setRightPanelTab('details'); requestRightPanel(readRightPanelTab()); }} />
        </Tooltip> : null}
      </Space>,
    };
    return renderChatPanel(chat, common);
  }, [isMobile, routeQuery, selectedFeatureChat, teamSpace.user?.id, updateChatRunning]);

  const resourceChatPreview = useMemo(() => {
    if (!selectedResourceChat || selectedResourceChat.task.requirement_id !== activeRequirementId) return null;
    const { task, chatId } = selectedResourceChat;
    const chat = task.chats.find((item) => item.chat_id === chatId && isRequirementResourceChat(item));
    if (!chat) return null;
    const common = {
      chatId, sessionId: chat.session_id, taskId: task.task_id,
      devboxName: userLabel(task), taskName: task.name, repos: task.repos.map((repo) => repo.name),
      initialRunning: chat.run_state === 'running' || chat.run_state === 'stale',
      initialRunState: chat.run_state,
    };
    if (chat.provider === 'orca') {
      return teamId && chat.orca ? <OrcaConversation key={chatId} teamId={teamId} requirementId={task.requirement_id}
        chatId={chatId} title={task.name} revision={chat.orca.revision} /> : null;
    }
    if (readOnly || chat.can_continue !== true) {
      return <ConversationHistoryPreview key={chatId} {...common} provider={chat.provider} />;
    }
    const openChat = (id: string, targetTaskId = task.task_id) => {
      const target = tasksByRequirementRef.current[task.requirement_id]?.tasks
        .find((item) => item.chats.some((row) => row.chat_id === id && isRequirementResourceChat(row)));
      if (target) selectResourceChat(task.requirement_id, target, id);
      else router.push(`/tasks?${new URLSearchParams({ task: targetTaskId, chat: id })}`);
    };
    return renderChatPanel(chat, {
      ...common, onRunningChange: updateChatRunning, onChatSelect: openChat,
      onTitleChange: (id, title) => patchChat(id, { title }),
      onChatCreated: async (id) => {
        if (activeResourceIdRef.current !== chatId) return;
        const version = loadId.current;
        await loadRequirementTasks(task.requirement_id, true);
        if (loadId.current === version && activeResourceIdRef.current === chatId) openChat(id);
      },
    });
  }, [teamId, activeRequirementId, selectedResourceChat, readOnly, updateChatRunning, patchChat, loadRequirementTasks, routeQuery, router]);

  const selectedTasksState = selectedRequirement ? tasksByRequirement[selectedRequirement.id] : undefined;
  useShellHeader({
    title: '需求', fullBleed: true,
    rightPanel: selectedRequirement && teamId ? <RequirementRightPanel
      activeTab={rightPanelTab}
      onTabChange={setRightPanelTab}
      conversations={<RequirementConversations
        tasks={selectedTasksState?.tasks ?? []}
        loading={!selectedTasksState || selectedTasksState.status === 'loading'}
        error={selectedTasksState?.status === 'error' ? selectedTasksState.error : undefined}
        onRetry={() => void loadRequirementTasks(selectedRequirement.id, true)}
        selectedChatId={selectedResourceChat?.chatId ?? null}
        onSelectChat={(task, chatId) => selectResourceChat(selectedRequirement.id, task, chatId)}
        onBack={clearResourceChat}
        preview={resourceChatPreview}
      />}
      details={<RequirementDetails
        teamId={teamId}
        requirement={selectedRequirement}
        fields={fields}
        readOnly={readOnly}
        onSaved={(next) => setSummaries((current) => current.map((item) => item.id === next.id ? { ...item, ...next } : item))}
        onDelete={creatingChatRequirementId === selectedRequirement.id ? undefined : confirmDeleteRequirement}
      />}
    /> : null,
  }, [selectedRequirement, teamId, fields, readOnly, selectedTasksState, selectedResourceChat?.chatId, resourceChatPreview, routeQuery, rightPanelTab, loadRequirementTasks, confirmDeleteRequirement, creatingChatRequirementId]);

  if (initialLinkError) return <Empty description={initialLinkError} />;
  if (waitingForLinkedTeam) return <Skeleton active paragraph={{ rows: 6 }} />;
  if (!teamId || !teamSpace.selectedTeam) return null;
  return <div ref={containerRef} style={{ display: 'flex', height: '100%', minHeight: 0 }}>
    <RequirementListPane maxWidth={maxWidth} singlePane={singlePane}
      hidden={singlePane && Boolean(selectedFeatureChat || (selectedRequirementId && !showMobileList))}>
      <aside className={styles.list} aria-label="需求列表">
        <div className={styles.header}>
          <Text strong ellipsis title={teamSpace.selectedTeam.name} style={{ flex: 1 }}>{teamSpace.selectedTeam.name}</Text>
          <Button size="small" type="text" disabled={readOnly} onClick={() => setMeegoOpen(true)} title="通过 Meego 创建需求">+ Meego 创建</Button>
          <Button size="small" type="text" icon={<PlusOutlined />} disabled={readOnly} onClick={() => setAddOpen(true)} title="新增需求">创建需求</Button>
        </div>
        <div className={styles.rows}>
          {loading ? <Skeleton active paragraph={{ rows: 8 }} /> : requirements.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无需求" /> :
            requirements.map((requirement) => {
              const taskState = tasksByRequirement[requirement.id];
              const hasRunningChat = requirement.id === selectedRequirementId && taskState && (taskState.status === 'ready' || (taskState.status === 'loading' && taskState.retainRunning))
                ? taskState.tasks.some((task) => task.chats.some((chat) => chat.running || chat.settings_json?.featureInitialization?.status === 'initializing'))
                : requirement.has_running_chat === true || requirement.has_running_chat === 1;
              const featureChats = (tasksByRequirement[requirement.id]?.tasks ?? []).flatMap((task) =>
                task.chats.filter((chat) => chat.chat_kind === 'feature-chat').map((chat) => ({ task, chat })),
              );
              const collapsed = collapsedRequirements[requirement.id] ?? selectedRequirementId !== requirement.id;
              const isPinned = pinned.has(requirement.id);
              const activeTrigger = openMenu?.id === requirement.id ? openMenu.trigger : null;
              // The button is inside the context-menu target. Switching triggers must close the old popup.
              const changeMenu = (trigger: RequirementMenuTrigger, open: boolean) => {
                setOpenMenu((current) => open ? { id: requirement.id, trigger }
                  : current?.id === requirement.id && current.trigger === trigger ? null : current);
              };
              const menu: MenuProps = {
                items: [
                  { key: 'pin', icon: <PushpinOutlined />, label: isPinned ? '取消置顶' : '置顶', disabled: !teamSpace.user },
                  { key: 'copy', icon: <LinkOutlined />, label: '复制需求链接' },
                  { type: 'divider' },
                  { key: 'delete', icon: <DeleteOutlined />, label: '删除需求', danger: true, disabled: readOnly || creatingChatRequirementId === requirement.id },
                ],
                onClick: ({ key, domEvent }) => {
                  domEvent.stopPropagation();
                  if (key === 'pin') {
                    setPinned(requirement.id, !isPinned);
                    message.success(isPinned ? '已取消置顶' : '已为你置顶该需求');
                  }
                  if (key === 'copy') void copyRequirementLink(requirement.id);
                  if (key === 'delete') confirmDeleteRequirement(requirement);
                },
              };
              return <div key={requirement.id} className="weacon-group">
                <Dropdown trigger={['contextMenu']} menu={menu} classNames={{ root: styles.menu }}
                  open={activeTrigger === 'contextMenu'} onOpenChange={(open) => changeMenu('contextMenu', open)}>
                  <div className={styles.row} data-active={selectedRequirementId === requirement.id}
                    onClick={() => toggleRequirement(requirement.id, collapsed)}>
                    <CaretUpOutlined style={{ fontSize: 9, transform: collapsed ? 'rotate(90deg)' : 'rotate(180deg)' }} />
                    {isPinned ? <PushpinFilled title="已置顶" aria-label="已置顶" style={{ color: s.textSecondary }} />
                      : <FileTextOutlined style={{ color: s.textTertiary }} />}
                    {requirement.meego_source ? <Tooltip title="打开 Meego 需求">
                      <Button
                        size="small"
                        type="text"
                        aria-label="打开 Meego 需求"
                        icon={<LinkOutlined />}
                        style={{ color: s.colorRequirementLink, flex: '0 0 auto' }}
                        onClick={(event) => { event.stopPropagation(); window.open(requirement.meego_source?.url, '_blank', 'noopener,noreferrer'); }}
                      />
                    </Tooltip> : null}
                    <button type="button" className={styles.name} aria-expanded={!collapsed} aria-current={selectedRequirementId === requirement.id}>
                      <Text strong ellipsis title={requirement.name}>{requirement.name}</Text>
                    </button>
                    {hasRunningChat ? <LoadingOutlined spin title="有对话正在运行" aria-label="有对话正在运行" style={{ color: s.colorRunning }} /> : null}
                    <CompletionIndicator unread={unreadCompletions.requirementIds.has(requirement.id)}>
                      <Text className="weacon-tabular" type="secondary" title="需求下的对话数量" aria-label={`${requirement.name}的对话数量`} style={{ fontSize: typography.fontSize.xs, flexShrink: 0 }}>
                        {requirement.chat_count ?? 0}
                      </Text>
                    </CompletionIndicator>
                    <Tooltip title="在需求空间新建对话">
                      <Button
                        size="small"
                        type="text"
                        icon={<MessageOutlined />}
                        disabled={readOnly}
                        loading={creatingChatRequirementId === requirement.id}
                        aria-label="在需求空间新建对话"
                        onClick={(event) => { event.stopPropagation(); void createFeatureChat(requirement); }}
                      />
                    </Tooltip>
                    <Tooltip title={activeTrigger ? null : '更多需求操作'}>
                      <span className={styles.more}>
                        <Dropdown trigger={['click']} menu={menu} placement="bottomRight" autoFocus classNames={{ root: styles.menu }}
                          open={activeTrigger === 'click'} onOpenChange={(open) => changeMenu('click', open)}>
                          <Button type="text" size="small" icon={<EllipsisOutlined />}
                            aria-label={`更多需求操作：${requirement.name}`} aria-haspopup="menu" aria-expanded={activeTrigger === 'click'}
                            onClick={(event) => event.stopPropagation()} />
                        </Dropdown>
                      </span>
                    </Tooltip>
                  </div>
                </Dropdown>
                {!collapsed && featureChats.map(({ task, chat }) => {
                  const chatRow = <div
                    key={chat.chat_id}
                    onClick={() => selectFeatureChat(requirement.id, task, chat.chat_id)}
                    style={{ display: 'flex', alignItems: 'center', gap: space[2], margin: `0 ${space[2]}px ${space[1]}px ${space[6]}px`, padding: `${space[1]}px ${space[2]}px`, borderRadius: radius.sm, cursor: 'pointer', background: selectedFeatureChat?.chatId === chat.chat_id ? s.bgActive : undefined }}
                  >
                    <Avatar size={20} src={task.owner_avatar || undefined} icon={<UserOutlined />} />
                    {chat.settings_json?.featureInitialization?.status === 'initializing' ? <Spin size="small" /> : chat.provider === 'claude-code' ? <RobotOutlined /> : <CodeOutlined />}
                    <MessageOutlined style={{ color: s.textTertiary }} />
                    <Text ellipsis style={{ flex: 1, fontSize: typography.fontSize.sm }}>{chat.title || '未命名对话'}</Text>
                    {unreadCompletions.chatIds.has(chat.chat_id) ? <CompletionIndicator unread>{null}</CompletionIndicator> : null}
                    {chat.running ? <BusinessTag type="running" compact icon={<LoadingOutlined spin />}>运行中</BusinessTag> : null}
                    {chat.run_state === 'stale' ? <BusinessTag type="warning" compact>状态失联</BusinessTag> : null}
                  </div>;
                  const canManage = !readOnly && task.owner_sso_id === teamSpace.user?.id;
                  return canManage ? <Dropdown
                    key={chat.chat_id}
                    trigger={['contextMenu']}
                    menu={{
                      items: [{ key: 'delete', icon: <DeleteOutlined />, label: '删除', danger: true, disabled: Boolean(chat.running) }],
                      onClick: ({ key }) => {
                        if (key === 'delete') deleteFeatureChat(requirement.id, chat.chat_id, chat.title);
                      },
                    }}
                  >
                    {chatRow}
                  </Dropdown> : chatRow;
                })}
              </div>;
            })}
        </div>
      </aside>
    </RequirementListPane>
    <main style={{ display: singlePane && (showMobileList || !selectedRequirementId) && !selectedFeatureChat ? 'none' : 'flex', flexDirection: 'column', flex: 1, minWidth: 0, height: '100%', background: s.bgContainer }}>
      {selectedRequirement ? <div style={{ display: selectedFeatureChat ? 'none' : 'block', height: '100%', minHeight: 0 }}>
        <RequirementWorkspace
          key={`${teamId}:${selectedRequirement.id}`}
          requirement={selectedRequirement}
          tasks={selectedTasksState?.tasks ?? []}
          currentUserId={teamSpace.user?.id ?? null}
          readOnly={readOnly}
          loading={!selectedTasksState || selectedTasksState.status === 'loading'}
          error={selectedTasksState?.status === 'error' ? selectedTasksState.error : undefined}
          activeTab={workspaceTab}
          onTabChange={(tab) => {
            const params = new URLSearchParams(routeQuery);
            params.set('view', tab);
            router.replace(`/requirements?${params.toString()}`, { scroll: false });
          }}
          onRetry={() => void loadRequirementTasks(selectedRequirement.id, true)}
          onStatusChanged={updateChatBusinessStatus}
          onSelect={({ task, chat }) => {
            if (chat.chat_kind === 'feature-chat') selectFeatureChat(selectedRequirement.id, task, chat.chat_id);
            else {
              selectResourceChat(selectedRequirement.id, task, chat.chat_id);
              if (chat.chat_id === selectedResourceChatId) openResourcePanel();
            }
          }}
          onShowList={singlePane ? () => setShowMobileList(true) : undefined}
        />
      </div> : <Empty description="选择一个需求查看看板" style={{ margin: 'auto' }} />}
      {featureChatView}
    </main>
    <Modal open={addOpen} title="添加需求" okText="创建" cancelText="取消" confirmLoading={adding} onOk={() => void submitAdd()} onCancel={() => setAddOpen(false)} destroyOnHidden>
      <Form form={form} layout="vertical" style={{ marginTop: space[3] }}>
        <Form.Item name="name" label="需求名称" rules={[{ required: true, whitespace: true }, { max: 128 }]}><Input autoFocus /></Form.Item>
        <Form.Item name="description" label="共享上下文" rules={[{ max: 2000 }]}><Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} /></Form.Item>
        <FeishuChatIdField extra="绑定后，用户 Bot 进群和群内 @ 对话会关联到此需求" />
        {fields.map((field) => <Form.Item key={field.name} name={['associationValues', field.name]} label={field.name} rules={[{ required: field.required, whitespace: true }, { max: 500 }]}><Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} /></Form.Item>)}
      </Form>
    </Modal>
    <Modal open={meegoOpen} title="通过 Meego 创建需求" okText="导入并创建" cancelText="取消" confirmLoading={importingMeego} onOk={() => void submitMeego()} onCancel={() => setMeegoOpen(false)} destroyOnHidden>
      <Form form={meegoForm} layout="vertical" style={{ marginTop: space[3] }}>
        <Form.Item name="url" label="Meego 需求链接" extra="将读取 Meego 标题和描述，并与新建需求保持来源绑定" rules={[{ required: true, whitespace: true, message: '请输入 Meego 需求链接' }, { type: 'url', message: '请输入有效链接' }, { max: 1000 }]}>
          <Input autoFocus placeholder="https://meego.feishu.cn/空间/类型/detail/工作项ID" />
        </Form.Item>
      </Form>
    </Modal>
  </div>;
}
