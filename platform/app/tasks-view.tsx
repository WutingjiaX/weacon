'use client';

import { sortAgents, newestFirst, orderChatsWithSubagents } from './lib/taskTreeOrder';

import { LocalChatTree, requestLocalFolderArchive } from './components/LocalChatTree';
import type { LocalFolderSummary } from '@/module/local-chats/types';
import { TaskArchiveSection } from './components/TaskArchiveSection';
import { AgentChatIcon } from './components/AgentChatIcon';
import { AgentChatCreateMenu } from './components/AgentChatCreateMenu';
import type { AgentChatTarget } from '@/module/tasks/agent-chats';
import { AgentProviderIcon } from './components/AgentProviderIcon';
import { CHAT_LIST_COLLAPSED_LIMIT, renderTaskChatRows, TaskChatList } from './components/TaskChatList';
import { TaskTreeToggle } from './components/TaskTreeToggle';
import { hasOtherChatInitiator, resolveChatInitiators } from './lib/chatInitiators';
import { DesktopTerminalPanel, isDesktopProvider, useDesktopBridge, type DesktopProvider } from './components/DesktopTerminalPanel';
import { pendingDesktopSession } from './lib/desktopTerminalSelection.mjs';
import { TaskWorkspace } from './components/TaskWorkspace';
import { TreeExpandButton } from './components/TreeExpandButton';
import taskTreeRowStyles from './components/TaskTreeRow.module.css';
import type { ChatStatus } from '@/module/tasks/chat-status';
import type { ChatLineageNode } from '@/module/tasks/chat-lineage';
import { CompletionIndicator } from './components/CompletionIndicator';
import { DevboxChatIndicators } from './components/DevboxChatIndicators';
import { groupRunningChats } from './lib/devboxChatGroups';
import type { RunningSidebarChat } from '@/module/tasks/registry';
import { ChatRunStateIndicator } from './components/ChatRunStateIndicator';
import { useNotifications } from './lib/NotificationContext';
import { completionLocations } from './lib/notificationStore';

// Weacon Platform — 任务模块页
// ===========================================================================
// 左右分栏：
//   左栏是一个三级列表：DevBox（可收起/展开）→ task → chat。
//     · DevBox 行右侧「add task」→ 弹窗（name/desc/featureId + 多选已 clone 的
//       repo + 每 repo 填 branch）→ POST /api/tasks 下发 task-create。
//     · task 行右侧「new chat」→ 探测 DevBox AI agent → 创建对应 provider chat。
//   右栏按 provider 渲染独立的 Claude Code / Codex 实时对话组件。
//
// 约定同 repos-view / home-view：withBase fetch、App.useApp() 反馈、tokens 内联
// 样式、useShellHeader 投递顶栏、5s 轮询列表（chat 实时走 SSE 不轮询）。
// ===========================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { trackClientEvent } from './lib/analytics';
import type {
  ChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type { MenuProps } from 'antd';
import {
  App,
  Avatar,
  Button,
  Checkbox,
  Empty,
  Dropdown,
  Flex,
  Form,
  Input,
  Modal,
  Popover,
  Select,
  Space,
  Spin,
  Tooltip,
  Typography,
} from 'antd';
import {
  PlusOutlined,
  EllipsisOutlined,
  VerticalAlignMiddleOutlined,
  DeleteOutlined,
  DesktopOutlined,
  CloudOutlined,
  MessageOutlined,
  LoadingOutlined,
  ApartmentOutlined,
  ArrowRightOutlined,
  LinkOutlined,
  EditOutlined,
  InboxOutlined,
  PushpinOutlined,
  ReloadOutlined,
  ForkOutlined,
  LayoutOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { ResizeHandle } from './components/ResizeHandle';
import { withBase } from './lib/basePath';
import { confirmChatTreeDeletion } from './lib/chatTreeDeletion';
import { useKeyedPollingRefresh } from './lib/useKeyedPollingRefresh';
import { useTaskChatSubtrees } from './lib/useTaskChatSubtrees';
import { buildTaskSidebarTree, getTaskSidebarAncestors, mergeTaskSidebarChats } from './lib/taskChatSidebarTree';
import { useIsMobile } from './lib/useIsMobile';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { teamApi } from './lib/teamApi';
import { parseMeegoLinkValue } from '@/module/meego/link';
import type { RequirementSummary, RequirementTaskSummary } from '@/module/teams/types';
import type { RequirementAssociationField } from '@/module/team-collaboration-config';
import type { RepositoryTemplate } from '@/module/repository-templates';
import { useTheme } from '@/theme/ThemeProvider';
import { BusinessTag } from './components/BusinessTag';
import { TaskRightPanel } from './components/TaskRightPanel';
import {
  OPEN_RIGHT_PANEL_EVENT,
  requestWorktreeFile,
  type RightPanelRequest,
} from './lib/rightPanelPreferences';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import ClaudeChatPanel from './tasks-claude-chat-panel';
import AppServerChatPanel from './tasks-app-server-chat-panel';
import { CHAT_PROVIDERS, type ChatProvider } from '@/module/tasks/providers';
import { useTaskNavigation } from './tasks-navigation';
import { requestTaskChatReveal, useTaskChatReveal } from './tasks-chat-reveal';
import { TASK_LIST_LIMIT, taskListWindow, useDevboxTaskLists } from './tasks-list';
import {
  revealUnseenTask,
  collapseTasks,
  setTaskExpanded,
  toggleTaskExpanded,
  useTaskExpansionState,
} from './tasks-expansion-state';
import { ChatRunStateArbiter, nextChatRuntimeObservation, selectChatRuntime } from './tasks-chat-run-state';
import { useChatLinkContext } from './lib/useChatLinkContext';
import { notifyChatSharingChanged } from './lib/chatSharingEvents';
import { readRightPanelTab, requestRightPanel } from './lib/rightPanelPreferences';

const { Text } = Typography;

const TASK_PICKER_POPOVER_CLASS = 'weacon-task-picker-popover';
const TASK_PICKER_DEFAULT_WIDTH = 340;
const TASK_PICKER_MIN_WIDTH = 260;
const TASK_PICKER_MAX_WIDTH = 560;
const TASK_PICKER_WIDTH_STORAGE_KEY = 'weacon:tasks:picker-width';
const MISSING_REPOS_STORAGE_PREFIX = 'weacon:tasks:missing-repos:';
const TASK_PICKER_POPOVER_STYLE = `
.${TASK_PICKER_POPOVER_CLASS}{
  max-width:calc(100vw - 16px)!important;
}
.${TASK_PICKER_POPOVER_CLASS} .ant-popover-container{
  max-width:100%;
  overflow:hidden;
  padding:4px;
}
`;
interface AgentRow {
  agent_id: string;
  ip: string;
  port: number;
  hostname: string | null;
  name: string | null;
  status: string;
  report_age_seconds?: number;
  last_report_at?: string;
  runtime_report_at?: string | null;
  active_chats?: string[] | null;
  runtimeObservedOrder?: number;
  access_role?: 'owner' | 'shared';
  shared_teams?: Array<{ id: number; name: string }>;
}

interface TaskRepoSpec {
  name: string;
  branch: string;
  gitPath?: string;
  targetPath?: string;
}

interface ManagedRepo {
  name: string;
  gitPath: string | null;
  defaultBranch: string | null;
  status: 'ready' | 'missing' | 'invalid';
}

interface MissingTemplateRepo {
  name: string;
  url: string | null;
}

interface TaskRow {
  id?: number;
  task_id: string;
  owner_sso_id: string;
  owner_name: string | null;
  owner_email: string | null;
  owner_avatar: string | null;
  requirement_id: number | null;
  requirement_name?: string | null;
  requirement_team_id: number | null;
  requirement_team_name: string | null;
  requirement_deleted_at?: string | null;
  agent_id: string;
  name: string;
  description: string | null;
  feature_id: string | null;
  branch_name: string | null;
  repos: TaskRepoSpec[];
  status: string; // creating | ready | failed
  worktree_status: 'creating' | 'ready' | 'failed' | 'unmanaged';
  workspace_kind?: 'task' | 'feature' | 'local';
  setup_status: 'pending' | 'running' | 'blocking_succeeded' | 'succeeded' | 'warning' | 'failed' | 'skipped';
  setup_blocking: number | boolean;
  archived_at: string | null;
  pinned_at?: string | null;
  archived_worktree_commits?: Array<{ name: string; targetPath: string; commit: string }> | null;
  created_at: string;
}

type BatchTarget = { id: string; name: string } & (
  | { kind: 'task'; archived: boolean }
  | { kind: 'local-folder' }
);
type TaskBatch = { agentId: string; selected: Map<string, BatchTarget> };

function batchTargetKey(target: BatchTarget) {
  return `${target.kind}:${target.id}`;
}

function localFolderTarget(folder: LocalFolderSummary): BatchTarget {
  return { kind: 'local-folder', id: folder.folderId, name: folder.name };
}

function managedTaskTarget(task: TaskRow): BatchTarget {
  return { kind: 'task', id: task.task_id, name: task.name, archived: Boolean(task.archived_at) };
}

interface ChatRow {
  session_id?: string | null;
  status: ChatStatus | null;
  id?: number;
  chat_id: string;
  task_id: string;
  title: string | null;
  provider: ChatProvider;
  chat_kind: 'task-chat' | 'feature-chat' | 'local-chat' | 'temporary-chat' | 'agent-chat';
  parent_chat_id?: string | null;
  tree_parent_chat_id?: string | null;
  tree_has_children?: boolean;
  running: boolean;
  run_state: 'idle' | 'running' | 'stale';
  runtimeObservedOrder?: number;
  created_at: string;
  pinned_at?: string | null;
  last_user_message_at?: string | null;
  collaboration_role?: 'initiator' | 'recipient' | null;
  collaborator_sso_id?: string | null;
  collaborator_email?: string | null;
  collaborator_avatar?: string | null;
  allow_shared_continue?: boolean;
  owner_sso_id?: string;
  owner_name?: string | null;
  owner_email?: string | null;
  owner_avatar?: string | null;
  inquiry_source_sso_id?: string | null;
  inquiry_source_name?: string | null;
  inquiry_source_email?: string | null;
  inquiry_source_avatar?: string | null;
  inquiry_target_sso_id?: string | null;
  inquiry_target_name?: string | null;
  inquiry_target_email?: string | null;
  inquiry_target_avatar?: string | null;
  session_task_id?: string;
  session_agent_id?: string;
  session_task_name?: string;
  session_repos?: TaskRepoSpec[];
}

type DeepLinkTask = Pick<TaskRow, 'task_id' | 'name' | 'repos' | 'requirement_id' | 'requirement_name' | 'requirement_team_id' | 'requirement_deleted_at'> & { agent_id?: string; workspace_kind?: 'task' | 'feature' | 'local'; archived_at?: string | null };

interface AddTaskForm {
  name: string;
  description?: string;
  featureId?: string;
  repos?: string[]; // 选中的 repo 名；可为空
  requirementId?: number;
  repositoryTemplateId?: number;
}

type MeegoRequirementLookup =
  | { status: 'idle' }
  | { status: 'loading'; url: string }
  | { status: 'missing'; url: string; name: string }
  | { status: 'error'; url: string; message: string };

interface RequirementTreeRequirement extends RequirementSummary {
  tasks: RequirementTaskSummary[];
}

interface RequirementTreeLoadState {
  status: 'loading' | 'ready' | 'error';
  requirements: RequirementTreeRequirement[];
  error?: string;
}

function isSameData(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function agentName(agent: AgentRow) {
  return agent.name ?? agent.hostname ?? agent.agent_id.slice(0, 8);
}

function isSubagentChat(chat: { parent_chat_id?: string | null }): boolean {
  return chat.parent_chat_id != null;
}

// 统计每个 parent chat 拥有多少个直接 subagent 子对话（仅统计其 parent 也在列表内的）。
function subagentChildCounts<T extends { chat_id: string; parent_chat_id?: string | null }>(chats: T[]): Map<string, number> {
  const byId = new Set(chats.map((chat) => chat.chat_id));
  const counts = new Map<string, number>();
  for (const chat of chats) {
    const parentId = chat.parent_chat_id;
    if (parentId && byId.has(parentId)) counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
  }
  return counts;
}

async function readSidebarChats(taskId: string, query: URLSearchParams, signal: AbortSignal): Promise<ChatRow[]> {
  const runtimeObservedOrder = nextChatRuntimeObservation();
  const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/chats?${query}`), { cache: 'no-store', signal });
  const body = await res.json();
  if (!res.ok || !body.ok) throw new Error(body.error || '对话加载失败');
  return newestFirst((body.chats as Array<Omit<ChatRow, 'running'> & { running: boolean | number }>).map((row) => {
    const running = row.running === true || row.running === 1;
    return { ...row, running, run_state: row.run_state === 'stale' ? 'stale' : running ? 'running' : 'idle', runtimeObservedOrder };
  }));
}

function updateTaskChatRows(rowsByTask: Record<string, ChatRow[]>, chatId: string, update: (row: ChatRow) => ChatRow) {
  return Object.fromEntries(Object.entries(rowsByTask).map(([taskId, rows]) => [
    taskId, rows.some((row) => row.chat_id === chatId) ? rows.map((row) => row.chat_id === chatId ? update(row) : row) : rows,
  ]));
}

function clampTaskPickerWidth(width: number) {
  return Math.min(TASK_PICKER_MAX_WIDTH, Math.max(TASK_PICKER_MIN_WIDTH, Math.round(width)));
}

export default function TasksView() {
  const { chatCompletions } = useNotifications();
  const unreadCompletions = useMemo(() => completionLocations(chatCompletions), [chatCompletions]);
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    selection,
    boardTab,
    selectBoardTab,
    selectTask: navigateToTask,
    selectChat: navigateToChat,
    clearSelection: navigateToNoSelection,
  } = useTaskNavigation();
  const selectionVersionRef = useRef(0);
  const selectTaskRoute = useCallback((taskId: string) => {
    selectionVersionRef.current += 1;
    navigateToTask(taskId);
  }, [navigateToTask]);
  const selectChatRoute = useCallback((taskId: string, chatId: string, source?: 'lineage') => {
    selectionVersionRef.current += 1;
    navigateToChat(taskId, chatId, source);
  }, [navigateToChat]);
  const clearSelection = useCallback(() => {
    selectionVersionRef.current += 1;
    navigateToNoSelection();
  }, [navigateToNoSelection]);
  const currentChatNavigation = useRef({ selection, selectTaskRoute });
  currentChatNavigation.current = { selection, selectTaskRoute };
  const { message, modal } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const isMobile = useIsMobile();
  const teamSpace = useTeamSpace();
  const desktop = useDesktopBridge();
  const [desktopDraft, setDesktopDraft] = useState<{ task: Pick<TaskRow, 'task_id' | 'name' | 'repos'>; provider: DesktopProvider; requestId: string } | null>(null);
  const [desktopHistory, setDesktopHistory] = useState<string | null>(null);
  const [desktopResume, setDesktopResume] = useState<Record<string, string>>({});
  const canStartDesktop = useCallback((task: Pick<TaskRow, 'agent_id' | 'owner_sso_id' | 'archived_at' | 'workspace_kind'>) =>
    Boolean(desktop?.agentId && desktop.agentId === task.agent_id && task.owner_sso_id === teamSpace.user?.id
      && !task.archived_at && task.workspace_kind !== 'feature'), [desktop?.agentId, teamSpace.user?.id]);
  const newDesktopDraft = useCallback((task: Pick<TaskRow, 'task_id' | 'name' | 'repos'>, provider: DesktopProvider) => {
    setDesktopDraft({ task, provider, requestId: crypto.randomUUID() });
    selectTaskRoute(task.task_id);
  }, [selectTaskRoute]);
  const teamId = teamSpace.scope.kind === 'team' ? teamSpace.scope.teamId : null;

  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [tasksByAgent, setTasksByAgent] = useState<Record<string, TaskRow[]>>({});
  const [archivedTasksByAgent, setArchivedTasksByAgent] = useState<Record<string, TaskRow[]>>({});
  const [expandedArchivedAgents, setExpandedArchivedAgents] = useState<Record<string, boolean>>({});
  const [batch, setBatch] = useState<TaskBatch | null>(null);
  const [batchOperating, setBatchOperating] = useState(false);
  const [localArchivedFolderIds, setLocalArchivedFolderIds] = useState<Record<string, ReadonlySet<string>>>({});
  const [chatsByTask, setChatsByTask] = useState<Record<string, ChatRow[]>>({});
  const [chatLoadErrorsByTask, setChatLoadErrorsByTask] = useState<Record<string, string | undefined>>({});
  const [sidebarRootsByTask, setSidebarRootsByTask] = useState<Record<string, ChatRow[]>>({});
  const [sidebarErrorsByTask, setSidebarErrorsByTask] = useState<Record<string, string | undefined>>({});
  const [taskLoadErrorsById, setTaskLoadErrorsById] = useState<Record<string, string | undefined>>({});
  const [runningChatLocations, setRunningChatLocations] = useState<RunningSidebarChat[]>([]);
  const [chatRunStateArbiter] = useState(() => new ChatRunStateArbiter());
  const [reposByAgent, setReposByAgent] = useState<Record<string, ManagedRepo[]>>({});
  const [loading, setLoading] = useState(true);
  const [requirements, setRequirements] = useState<RequirementSummary[]>([]);
  const [rightPanelRequirementContext, setRightPanelRequirementContext] = useState<{
    requirement: RequirementSummary;
    fields: RequirementAssociationField[];
  } | null>(null);
  const [rightPanelRequirementError, setRightPanelRequirementError] = useState<string | null>(null);
  const [rightPanelRequirementRevision, setRightPanelRequirementRevision] = useState(0);
  const [repositoryTemplates, setRepositoryTemplates] = useState<RepositoryTemplate[]>([]);
  const [requirementTreesByRequirementId, setRequirementTreesByRequirementId] = useState<Record<number, RequirementTreeLoadState>>({});
  const [deepLinkContext, setDeepLinkContext, recordChatLinkRunState] = useChatLinkContext<ChatRow, DeepLinkTask>(selection);
  const [lineageNodes, setLineageNodes] = useState<readonly ChatLineageNode[] | null>(null);

  // 折叠状态：DevBox 和 task 默认收起；URL 指定的 task 所在 DevBox 会自动展开。
  const [collapsedAgents, setCollapsedAgents] = useState<Record<string, boolean>>({});
  const [expandedRequirementChats, setExpandedRequirementChats] = useState<Record<string, boolean>>({});
  const [expandedRequirementChatLists, setExpandedRequirementChatLists] = useState<Record<string, boolean>>({});
  // Each loaded branch can be collapsed independently.
  const [expandedSubagentParents, setExpandedSubagentParents] = useState<Record<string, boolean>>({});
  const expandedTasks = useTaskExpansionState();
  const chatSidebarScope = JSON.stringify([teamSpace.user?.id, teamId]);
  useEffect(() => setExpandedSubagentParents({}), [chatSidebarScope]);

  const createAgentChatRequest = useRef<{ key: string; id: string } | null>(null);
  const [providerChoice, setProviderChoice] = useState<{ task: TaskRow; available: ChatProvider[]; agentChatSupported: boolean } | null>(null);
  const [probingTaskId, setProbingTaskId] = useState<string | null>(null);
  const [creatingChat, setCreatingChat] = useState(false);
  const [retryingTaskIds, setRetryingTaskIds] = useState<Set<string>>(() => new Set());
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [editingTaskName, setEditingTaskName] = useState('');
  const [editingChatId, setEditingChatId] = useState<string | null>(null);
  const [editingChatName, setEditingChatName] = useState('');
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [taskPickerWidth, setTaskPickerWidth] = useState(TASK_PICKER_DEFAULT_WIDTH);
  const [taskPickerWidthHydrated, setTaskPickerWidthHydrated] = useState(false);
  const [resizingTaskPicker, setResizingTaskPicker] = useState(false);
  const taskPickerResizeStartRef = useRef<{ pointerId: number; x: number; width: number } | null>(null);

  // add-task 弹窗。
  const [addOpen, setAddOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addAgent, setAddAgent] = useState<AgentRow | null>(null);
  const [branchByRepo, setBranchByRepo] = useState<Record<string, string>>({});
  const [targetPathByRepo, setTargetPathByRepo] = useState<Record<string, string>>({});
  const [missingTemplateRepos, setMissingTemplateRepos] = useState<MissingTemplateRepo[]>([]);
  const [form] = Form.useForm<AddTaskForm>();
  const [requirementSearch, setRequirementSearch] = useState('');
  const [meegoRequirementLookup, setMeegoRequirementLookup] = useState<MeegoRequirementLookup>({ status: 'idle' });
  const [creatingMeegoRequirement, setCreatingMeegoRequirement] = useState(false);
  const meegoLookupVersionRef = useRef(0);
  const repoRequestsRef = useRef(new Map<string, AbortController>());

  useEffect(() => {
    setRequirements([]);
    setRequirementTreesByRequirementId({});
    setRepositoryTemplates([]);
    if (!teamId) {
      return;
    }
    let cancelled = false;
    void teamApi.listRequirements(teamId)
      .then((rows) => { if (!cancelled) setRequirements(rows); })
      .catch(() => { if (!cancelled) setRequirements([]); });
    void teamApi.listRepositoryTemplates(teamId)
      .then((templates) => { if (!cancelled) setRepositoryTemplates(templates); })
      .catch(() => { if (!cancelled) setRepositoryTemplates([]); });
    return () => { cancelled = true; };
  }, [teamId]);

  // 归档只释放工作区；对话加载和选中态仍需包含已加载的归档任务。
  const loadedTasks = useMemo(() => [
    ...Object.values(tasksByAgent).flat(),
    ...Object.values(archivedTasksByAgent).flat(),
  ], [tasksByAgent, archivedTasksByAgent]);

  // Chat links resolve their own Task without DevBox access. Only a board or a
  // related Chat displayed under another Task needs a separate Task lookup.
  const missingTaskIds = !loading && selection.taskId
    && (!selection.chatId || (deepLinkContext?.chat.chat_id === selection.chatId && deepLinkContext.task.task_id !== selection.taskId))
    && !loadedTasks.some((task) => task.task_id === selection.taskId) ? [selection.taskId] : [];
  const refreshMissingTask = useKeyedPollingRefresh(missingTaskIds, async (taskId, signal) => {
    try {
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}`), { cache: 'no-store', signal });
      const body = await response.json();
      if (signal.aborted) return;
      if (!response.ok || !body.ok) throw new Error(body.error || '任务加载失败');
      const task = body.task as TaskRow;
      if (task.task_id !== taskId || task.workspace_kind !== 'task') throw new Error('任务看板不可用');
      const updateTasks = task.archived_at ? setArchivedTasksByAgent : setTasksByAgent;
      updateTasks((current) => ({ ...current, [task.agent_id]: [
        ...(current[task.agent_id] ?? []).filter((item) => item.task_id !== taskId), task,
      ] }));
      if (task.archived_at) setExpandedArchivedAgents((current) => ({ ...current, [task.agent_id]: true }));
      setCollapsedAgents((current) => ({ ...current, [task.agent_id]: false }));
      setTaskLoadErrorsById((current) => ({ ...current, [taskId]: undefined }));
    } catch (error) {
      if (!signal.aborted) setTaskLoadErrorsById((current) => ({
        ...current, [taskId]: error instanceof Error ? error.message : '任务加载失败',
      }));
    }
  });

  const requirementKeys = useMemo(() => {
    if (!teamId) return [];
    const knownRequirementIds = new Set(requirements.map((item) => item.id));
    return [...new Set(loadedTasks
      .filter((task) => (expandedTasks[task.task_id] === true || task.task_id === selection.taskId)
        && task.requirement_team_id === teamId && !task.requirement_deleted_at
        && task.requirement_id != null && knownRequirementIds.has(task.requirement_id))
      .map((task) => JSON.stringify([teamId, task.requirement_id])))];
  }, [expandedTasks, requirements, selection.taskId, loadedTasks, teamId]);

  const refreshRequirement = useKeyedPollingRefresh(requirementKeys, async (key, signal) => {
    const [requestTeamId, requirementId] = JSON.parse(key) as [number, number];
    setRequirementTreesByRequirementId((current) => ({ ...current, [requirementId]: {
      status: 'loading', requirements: current[requirementId]?.requirements ?? [],
    } }));
    try {
      const tasks = await teamApi.listRequirementTasks(requestTeamId, requirementId);
      if (signal.aborted) return;
      const requirement = requirements.find((item) => item.id === requirementId);
      setRequirementTreesByRequirementId((current) => ({ ...current, [requirementId]: {
        status: 'ready', requirements: requirement ? [{ ...requirement, tasks }] : [],
      } }));
    } catch (error) {
      if (signal.aborted) return;
      setRequirementTreesByRequirementId((current) => ({ ...current, [requirementId]: {
        status: 'error', requirements: [], error: error instanceof Error ? error.message : String(error),
      } }));
    }
  });
  const loadRequirementTrees = useCallback(async (requirementIds: number[]) => {
    if (!teamId) return;
    await Promise.all(requirementIds.map((id) => refreshRequirement(JSON.stringify([teamId, id]))));
  }, [refreshRequirement, teamId]);

  // 桌面端任务列表宽度按浏览器持久化；非法或越界缓存统一回收到有效范围。
  useEffect(() => {
    try {
      const stored = Number(window.localStorage.getItem(TASK_PICKER_WIDTH_STORAGE_KEY));
      if (Number.isFinite(stored) && stored > 0) {
        setTaskPickerWidth(clampTaskPickerWidth(stored));
      }
    } catch {
      // localStorage 在受限浏览器环境中可能不可用，继续使用默认宽度。
    } finally {
      setTaskPickerWidthHydrated(true);
    }
  }, []);

  useEffect(() => {
    if (!taskPickerWidthHydrated || resizingTaskPicker) return;
    try {
      window.localStorage.setItem(TASK_PICKER_WIDTH_STORAGE_KEY, String(taskPickerWidth));
    } catch {
      // 持久化失败不影响拖拽本身。
    }
  }, [resizingTaskPicker, taskPickerWidth, taskPickerWidthHydrated]);

  const loadRepos = useCallback(async (agentId: string) => {
    if (repoRequestsRef.current.has(agentId)) return;
    const controller = new AbortController();
    repoRequestsRef.current.set(agentId, controller);
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'repo-list' }),
        signal: controller.signal,
      });
      const json = await response.json();
      const body = json.body ?? json;
      const rawDetails = body?.ok && Array.isArray(body.result?.repoDetails)
        ? body.result.repoDetails
        : [];
      const details: ManagedRepo[] = rawDetails
        .map((repo: unknown) => {
          const item = (repo ?? {}) as Record<string, unknown>;
          return {
            name: typeof item.name === 'string' ? item.name : '',
            gitPath: typeof item.remoteUrl === 'string'
              ? item.remoteUrl
              : typeof item.path === 'string' ? item.path : null,
            defaultBranch: typeof item.defaultBranch === 'string' ? item.defaultBranch : null,
            status: item.status === 'missing' || item.status === 'invalid' ? item.status : 'ready',
          };
        })
        .filter((repo: ManagedRepo) => repo.name);
      const fallback: ManagedRepo[] = body?.ok && Array.isArray(body.result?.repos)
        ? body.result.repos
            .filter((name: unknown): name is string => typeof name === 'string')
            .map((name: string) => ({ name, gitPath: null, defaultBranch: null, status: 'ready' as const }))
        : [];
      setReposByAgent((current) => ({
        ...current,
        [agentId]: details.length > 0 ? details : fallback,
      }));
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        message.error(error instanceof Error ? error.message : String(error));
      }
    } finally {
      window.clearTimeout(timeout);
      if (repoRequestsRef.current.get(agentId) === controller) {
        repoRequestsRef.current.delete(agentId);
      }
    }
  }, [message]);

  useEffect(
    () => () => {
      for (const controller of repoRequestsRef.current.values()) controller.abort();
      repoRequestsRef.current.clear();
    },
    [],
  );

  // 列表轮询独立于选中/展开状态；一次批量读取所有可访问开发机的任务。
  const refreshTasks = useKeyedPollingRefresh(['tasks'], async (_key, signal) => {
    const runtimeObservedOrder = nextChatRuntimeObservation();
    try {
      const [res, runningChatsResponse] = await Promise.all([
        fetch(withBase('/api/agents'), { cache: 'no-store', signal }),
        fetch(withBase('/api/tasks/running-chats'), { cache: 'no-store', signal }),
      ]);
      const [json, runningChatsJson] = await Promise.all([res.json(), runningChatsResponse.json()]);
      if (signal.aborted) return;
      if (!res.ok || !json.ok) throw new Error(json.error || 'failed to load agents');
      if (runningChatsResponse.ok && runningChatsJson.ok) {
        const locations = (runningChatsJson.chats ?? []) as RunningSidebarChat[];
        setRunningChatLocations((current) => (isSameData(current, locations) ? current : locations));
      }
      const agentList = sortAgents(((json.agents ?? []) as AgentRow[]).map((agent) => ({ ...agent, runtimeObservedOrder })));
      setAgents((current) => (isSameData(current, agentList) ? current : agentList));
      let tasks: TaskRow[] = [];
      if (agentList.length) {
        const params = new URLSearchParams({ agentIds: agentList.map((agent) => agent.agent_id).join(',') });
        const response = await fetch(withBase(`/api/tasks?${params}`), { cache: 'no-store', signal });
        const body = await response.json();
        if (signal.aborted) return;
        if (!response.ok || !body.ok) throw new Error(body.error || '任务加载失败');
        tasks = body.tasks ?? [];
      }
      const nextTasksByAgent = Object.fromEntries(agentList.map((agent) => [
        agent.agent_id, newestFirst(tasks.filter((task) => task.agent_id === agent.agent_id)),
      ]));
      setTasksByAgent((current) => isSameData(current, nextTasksByAgent) ? current : nextTasksByAgent);
    } catch (err) {
      if (!signal.aborted) message.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  });
  const archivedAgentIds = agents.filter((agent) => expandedArchivedAgents[agent.agent_id])
    .map((agent) => agent.agent_id).sort();
  const refreshArchived = useKeyedPollingRefresh(archivedAgentIds.length ? [JSON.stringify(archivedAgentIds)] : [], async (key, signal) => {
    try {
      const agentIds = JSON.parse(key) as string[];
      const params = new URLSearchParams({ agentIds: agentIds.join(','), archived: 'true' });
      const response = await fetch(withBase(`/api/tasks?${params}`), { cache: 'no-store', signal });
      const body = await response.json();
      if (signal.aborted || !response.ok || !body.ok) return;
      const tasks = (body.tasks ?? []) as TaskRow[];
      setArchivedTasksByAgent((current) => ({ ...current, ...Object.fromEntries(agentIds.map((agentId) => [
        agentId, newestFirst(tasks.filter((task) => task.agent_id === agentId)),
      ])) }));
    } catch {
      // 归档任务加载失败保留已有数据，下一次轮询重试。
    }
  });
  const detailRefreshRef = useRef({ archivedAgentIds, requirementKeys });
  detailRefreshRef.current = { archivedAgentIds, requirementKeys };
  const load = useCallback(async () => {
    await refreshTasks('tasks');
    const current = detailRefreshRef.current;
    // Explicit post-write refreshes retain the old archive/requirement refresh behavior.
    await Promise.all([
      ...(current.archivedAgentIds.length ? [refreshArchived(JSON.stringify(current.archivedAgentIds))] : []),
      ...current.requirementKeys.map((key) => refreshRequirement(key)),
    ]);
  }, [refreshArchived, refreshRequirement, refreshTasks]);

  const runningByAgent = useMemo(() => groupRunningChats(runningChatLocations), [runningChatLocations]);
  const agentChatRuntime = useMemo(() => {
    const snapshots = new Map<string, { active: Set<string>; stale: boolean; runtimeObservedOrder: number }>();
    for (const agent of agents) {
      if (!Array.isArray(agent.active_chats) || !agent.runtimeObservedOrder) continue;
      const heartbeat = Date.parse(agent.last_report_at ?? '');
      const runtimeReport = Date.parse(agent.runtime_report_at ?? '');
      const now = Number.isFinite(heartbeat) && typeof agent.report_age_seconds === 'number'
        ? heartbeat + agent.report_age_seconds * 1000 : Date.now();
      snapshots.set(agent.agent_id, { active: new Set(agent.active_chats),
        stale: !Number.isFinite(runtimeReport) || now - runtimeReport > 30_000, runtimeObservedOrder: agent.runtimeObservedOrder });
    }
    return snapshots;
  }, [agents]);

  const expandedTaskIds = useMemo(() => [...new Set(loadedTasks
    .map((task) => task.task_id)
    .filter((taskId) => expandedTasks[taskId] === true || taskId === selection.taskId))],
  [expandedTasks, selection.taskId, loadedTasks]);

  const boardTaskId = !selection.chatId && selection.taskId && expandedTaskIds.includes(selection.taskId) ? selection.taskId : null;
  const sidebarTaskIds = expandedTaskIds.filter((taskId) => taskId !== boardTaskId);
  const refreshChats = useKeyedPollingRefresh(boardTaskId ? [boardTaskId] : [], async (taskId, signal) => {
    const runtimeObservedOrder = nextChatRuntimeObservation();
    try {
      const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/chats?view=board`), { cache: 'no-store', signal });
      const json = await res.json();
      if (signal.aborted) return;
      if (!res.ok || !json.ok) throw new Error(json.error || '对话加载失败');
      const chats = newestFirst(
        ((json.chats ?? []) as Array<Omit<ChatRow, 'running' | 'run_state'> & { running?: unknown; run_state?: unknown }>).map((chat) => {
          const running = chat.running === true || chat.running === 1;
          const runState: ChatRow['run_state'] = chat.run_state === 'stale' ? 'stale' : running ? 'running' : 'idle';
          return { ...chat, running, run_state: runState, runtimeObservedOrder };
        }),
      );
      const reconciled = chatRunStateArbiter.reconcile(chats);
      const byId = new Map(reconciled.map((chat) => [chat.chat_id, chat]));
      const roots = (json.roots as Array<Pick<ChatRow, 'chat_id' | 'tree_parent_chat_id' | 'tree_has_children'>>).flatMap((root) => {
        const row = byId.get(root.chat_id);
        return row ? [{ ...row, tree_parent_chat_id: root.tree_parent_chat_id, tree_has_children: root.tree_has_children }] : [];
      });
      setChatsByTask((prev) => ({ ...prev, [taskId]: reconciled }));
      setSidebarRootsByTask((current) => ({ ...current, [taskId]: roots }));
      setChatLoadErrorsByTask((current) => current[taskId] ? { ...current, [taskId]: undefined } : current);
      setSidebarErrorsByTask((current) => current[taskId] ? { ...current, [taskId]: undefined } : current);
    } catch (error) {
      if (signal.aborted) return;
      const detail = error instanceof Error ? error.message : '对话加载失败';
      setChatLoadErrorsByTask((current) => current[taskId] === detail ? current : { ...current, [taskId]: detail });
      setSidebarErrorsByTask((current) => current[taskId] === detail ? current : { ...current, [taskId]: detail });
    }
  });
  const refreshSidebarChats = useKeyedPollingRefresh(sidebarTaskIds, async (taskId, signal) => {
    try {
      const roots = await readSidebarChats(taskId, new URLSearchParams({ view: 'roots' }), signal);
      if (signal.aborted) return;
      const chats = chatRunStateArbiter.reconcile(roots);
      setSidebarRootsByTask((current) => ({ ...current, [taskId]: chats }));
      setSidebarErrorsByTask((current) => current[taskId] ? { ...current, [taskId]: undefined } : current);
    } catch (error) {
      if (signal.aborted) return;
      const detail = error instanceof Error ? error.message : '对话加载失败';
      setSidebarErrorsByTask((current) => current[taskId] === detail ? current : { ...current, [taskId]: detail });
    }
  });
  const { branchesByTask, loadSubtree, startSubtreePolling, stopSubtree, updateChat: updateSubtreeChat, discardSubtree } = useTaskChatSubtrees<ChatRow>({
    scopeKey: chatSidebarScope,
    load: async (taskId, rootChatId, signal) => {
      const rows = await readSidebarChats(taskId, new URLSearchParams({ view: 'subtree', rootChatId }), signal);
      return signal.aborted ? rows : chatRunStateArbiter.reconcile(rows);
    },
  });
  const sidebarChatsByTask = useMemo(() => Object.fromEntries(Object.entries(sidebarRootsByTask).map(([taskId, roots]) => [
    taskId, mergeTaskSidebarChats(roots, Object.fromEntries(Object.entries(branchesByTask[taskId] ?? {}).map(([rootId, branch]) => [rootId, branch?.rows]))),
  ])), [sidebarRootsByTask, branchesByTask]);

  const loadChats = useCallback(async (taskId: string) => {
    await (boardTaskId === taskId ? refreshChats(taskId) : refreshSidebarChats(taskId));
  }, [boardTaskId, refreshChats, refreshSidebarChats]);

  const openSidebarBranch = useCallback((taskId: string, rootId: string) => {
    setExpandedSubagentParents((current) => current[rootId] ? current : { ...current, [rootId]: true });
    void loadSubtree(taskId, rootId, { fresh: true }).then((rows) => {
      if (!rows) return;
      setExpandedSubagentParents((current) => {
        const next = { ...current };
        for (const row of rows) {
          if (row.tree_has_children && next[row.chat_id] === undefined) next[row.chat_id] = true;
        }
        return next;
      });
    }).catch(() => { /* The branch shows its own retry. */ });
  }, [loadSubtree]);

  const stopSidebarTaskBranches = useCallback((taskId: string) => {
    for (const rootId of Object.keys(branchesByTask[taskId] ?? {})) stopSubtree(taskId, rootId);
  }, [branchesByTask, stopSubtree]);

  const refreshSidebarAfterMutation = useCallback(async (taskId: string, chatId: string, deleted = false, refreshRemaining = false) => {
    const branch = Object.entries(branchesByTask[taskId] ?? {}).find(([, value]) => value?.rows?.some((row) => row.chat_id === chatId));
    if (deleted && branch?.[0] === chatId) discardSubtree(taskId, chatId);
    await Promise.all([
      loadChats(taskId),
      ...(branch && (branch[0] !== chatId || refreshRemaining && !deleted)
        ? [loadSubtree(taskId, branch[0], { fresh: true }).catch(() => undefined)] : []),
    ]);
  }, [branchesByTask, discardSubtree, loadChats, loadSubtree]);

  const openCreatedChat = useCallback(async (taskId: string, chatId: string) => {
    setTaskExpanded(taskId, true);
    await loadChats(taskId);
    selectChatRoute(taskId, chatId);
  }, [loadChats, selectChatRoute]);

  // Deep links reveal a task only before the user has made an explicit choice.
  // Explicit notification reveals are handled separately from route restoration.
  useEffect(() => {
    const taskId = selection.taskId;
    if (!taskId) return;
    revealUnseenTask(taskId);
  }, [selection.taskId]);

  const updateChatRunning = useCallback((chatId: string, running: boolean) => {
    const runtimeObservedOrder = recordChatLinkRunState(chatId, running);
    chatRunStateArbiter.recordLocal(chatId, running, Date.now(), runtimeObservedOrder);
    const update = (chat: ChatRow): ChatRow => ({ ...chat, running, run_state: running ? 'running' : 'idle', runtimeObservedOrder });
    setChatsByTask((current) => updateTaskChatRows(current, chatId, update));
    setSidebarRootsByTask((current) => updateTaskChatRows(current, chatId, update));
    updateSubtreeChat(chatId, update);
  }, [chatRunStateArbiter, recordChatLinkRunState, updateSubtreeChat]);

  const updateChatTitle = useCallback((chatId: string, title: string) => {
    const update = (chat: ChatRow) => ({ ...chat, title });
    setChatsByTask((current) => updateTaskChatRows(current, chatId, update));
    setSidebarRootsByTask((current) => updateTaskChatRows(current, chatId, update));
    updateSubtreeChat(chatId, update);
  }, [updateSubtreeChat]);

  const updateChatBusinessStatus = useCallback((chatId: string, status: ChatStatus) => {
    const update = (chat: ChatRow) => ({ ...chat, status });
    setChatsByTask((current) => updateTaskChatRows(current, chatId, update));
    setSidebarRootsByTask((current) => updateTaskChatRows(current, chatId, update));
    updateSubtreeChat(chatId, update);
  }, [updateSubtreeChat]);

  const openChat = useCallback(
    (chat: ChatRow, task: TaskRow) => {
      setTaskExpanded(task.task_id, true);
      selectChatRoute(task.task_id, chat.chat_id);
      setTaskPickerOpen(false);
    },
    [selectChatRoute],
  );

  const openPopoverChat = useCallback((taskId: string, chatId: string) => {
    requestTaskChatReveal(taskId, chatId, { expandChatList: true });
    selectChatRoute(taskId, chatId);
    setTaskPickerOpen(false);
  }, [selectChatRoute]);

  const requirementTreeStateForTask = useCallback((task: TaskRow): RequirementTreeLoadState | null => {
    if (!task.requirement_id) return null;
    const requirement = requirements.find((item) => item.id === task.requirement_id);
    return requirement ? requirementTreesByRequirementId[requirement.id] ?? null : null;
  }, [requirements, requirementTreesByRequirementId]);

  const requirementTreeForTask = useCallback(
    (task: TaskRow): RequirementTreeRequirement[] => requirementTreeStateForTask(task)?.requirements ?? [],
    [requirementTreeStateForTask],
  );

  const chatsForRequirement = useCallback((requirement: RequirementTreeRequirement, currentTask?: TaskRow): ChatRow[] => {
    const sharedChats = requirement.tasks.flatMap((requirementTask) =>
      requirementTask.chats.map((chat): ChatRow => ({
        ...chat,
        running: false,
        run_state: 'idle',
        owner_sso_id: requirementTask.owner_sso_id,
        owner_name: requirementTask.owner_name,
        owner_email: requirementTask.owner_email,
        owner_avatar: requirementTask.owner_avatar,
        session_agent_id: requirementTask.agent_id,
        session_task_id: requirementTask.task_id,
        session_task_name: requirementTask.name,
        session_repos: requirementTask.repos,
      })),
    );
    if (!currentTask) return newestFirst(sharedChats);
    const isBoundRequirement = requirement.id === currentTask.requirement_id;
    const nativeChats = sidebarChatsByTask[currentTask.task_id] ?? chatsByTask[currentTask.task_id] ?? [];
    const nativeById = new Map(nativeChats.map((chat) => [chat.chat_id, chat]));
    const seen = new Set<string>();
    const merged = sharedChats.map((chat) => {
      const native = chat.session_task_id === currentTask.task_id ? nativeById.get(chat.chat_id) : undefined;
      seen.add(chat.chat_id);
      return native ? { ...chat, ...native, session_agent_id: chat.session_agent_id, session_task_id: chat.session_task_id,
        session_task_name: chat.session_task_name, session_repos: chat.session_repos } : chat;
    });
    const missingNativeChats = isBoundRequirement ? nativeChats.filter((chat) => !seen.has(chat.chat_id)) : [];
    return newestFirst([...merged, ...missingNativeChats]);
  }, [chatsByTask, sidebarChatsByTask]);

  const chatsForTask = useCallback((task: TaskRow): ChatRow[] => {
    const sidebarChats = sidebarChatsByTask[task.task_id] ?? [];
    const sidebarIds = new Set(sidebarChats.map((chat) => chat.chat_id));
    const nativeChats = [...sidebarChats, ...(chatsByTask[task.task_id] ?? []).filter((chat) => !sidebarIds.has(chat.chat_id))];
    if (!task.requirement_id || task.requirement_deleted_at) return nativeChats;
    const sharedChats = requirementTreeForTask(task).flatMap((requirement) => chatsForRequirement(requirement, task));
    return sharedChats.length ? newestFirst(sharedChats) : nativeChats;
  }, [chatsByTask, chatsForRequirement, requirementTreeForTask, sidebarChatsByTask]);

  const openTaskWorkspace = useCallback((taskId: string) => {
    selectTaskRoute(taskId);
    setTaskExpanded(taskId, true);
    setTaskPickerOpen(false);
  }, [selectTaskRoute]);

  const showOfflineError = useCallback((agentId: string) => {
    message.error({
      duration: 8,
      content: (
        <Space size={space[2]}>
          <span>开发机已离线，请先重新连接</span>
          <Button
            type="link"
            danger
            size="small"
            style={{ padding: 0 }}
            onClick={() => router.push(`/devbox?machine=${encodeURIComponent(agentId)}&reconnect=1`)}
          >
            去重连
          </Button>
        </Space>
      ),
    });
  }, [message, router]);

  const agentIsOffline = useCallback(
    (agentId: string) => agents.some(
      (agent) => agent.agent_id === agentId && agent.status.toLowerCase() === 'offline',
    ),
    [agents],
  );

  // 打开 add-task 弹窗（针对某台 devbox）。
  const openAdd = useCallback(
    (agent: AgentRow) => {
      setAddAgent(agent);
      setBranchByRepo({});
      setTargetPathByRepo({});
      form.resetFields();
      setRequirementSearch('');
      setMeegoRequirementLookup({ status: 'idle' });
      setTaskPickerOpen(false);
      setAddOpen(true);
      void loadRepos(agent.agent_id);
    },
    [form, loadRepos],
  );

  const searchRequirement = useCallback((value: string) => {
    setRequirementSearch(value);
    const url = value.trim();
    const version = ++meegoLookupVersionRef.current;
    if (!teamId || !parseMeegoLinkValue(url)) {
      setMeegoRequirementLookup({ status: 'idle' });
      return;
    }
    setMeegoRequirementLookup({ status: 'loading', url });
    void teamApi.lookupRequirementFromMeego(teamId, url).then((result) => {
      if (meegoLookupVersionRef.current !== version) return;
      if (result.exists) {
        setRequirements((current) => current.some((item) => item.id === result.requirement.id)
          ? current
          : [result.requirement, ...current]);
        form.setFieldValue('requirementId', result.requirement.id);
        setRequirementSearch('');
        setMeegoRequirementLookup({ status: 'idle' });
        message.success(`已关联需求「${result.requirement.name}」`);
      } else {
        setMeegoRequirementLookup({ status: 'missing', url, name: result.preview.name });
      }
    }).catch((error) => {
      if (meegoLookupVersionRef.current !== version) return;
      setMeegoRequirementLookup({ status: 'error', url, message: error instanceof Error ? error.message : String(error) });
    });
  }, [form, message, teamId]);

  const createPastedMeegoRequirement = useCallback(async () => {
    if (!teamId || meegoRequirementLookup.status !== 'missing' || creatingMeegoRequirement) return;
    setCreatingMeegoRequirement(true);
    try {
      const requirement = await teamApi.createRequirementFromMeego(teamId, meegoRequirementLookup.url);
      setRequirements((current) => current.some((item) => item.id === requirement.id)
        ? current
        : [requirement, ...current]);
      form.setFieldValue('requirementId', requirement.id);
      setRequirementSearch('');
      setMeegoRequirementLookup({ status: 'idle' });
      message.success(`需求「${requirement.name}」已创建并关联`);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCreatingMeegoRequirement(false);
    }
  }, [creatingMeegoRequirement, form, meegoRequirementLookup, message, teamId]);

  const submitAdd = useCallback(async () => {
    if (!addAgent) return;
    if (agentIsOffline(addAgent.agent_id)) {
      showOfflineError(addAgent.agent_id);
      return;
    }
    let values: AddTaskForm;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    const managedRepos = reposByAgent[addAgent.agent_id] ?? [];
    const repos: TaskRepoSpec[] = (values.repos ?? []).map((name) => ({
      name,
      gitPath: managedRepos.find((repo) => repo.name === name)?.gitPath ?? undefined,
      branch:
        (branchByRepo[name] ?? managedRepos.find((repo) => repo.name === name)?.defaultBranch ?? '').trim(),
      targetPath: (targetPathByRepo[name] ?? `./${name}`).trim(),
    }));
    const missingBranch = repos.find((repo) => !repo.branch);
    if (missingBranch) {
      message.error(`无法识别仓库 ${missingBranch.name} 的基准分支，请手动填写`);
      return;
    }
    setAdding(true);
    const analyticsId = crypto.randomUUID();
    trackClientEvent('task_create_started', {
      correlationId: analyticsId,
      teamId,
      properties: { repo_count: repos.length, has_requirement: Boolean(values.requirementId) },
    });
    try {
      const res = await fetch(withBase('/api/tasks'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId: addAgent.agent_id,
          name: values.name.trim(),
          description: values.description?.trim(),
          featureId: values.featureId?.trim(),
          requirementId: values.requirementId,
          teamId,
          analyticsId,
          repos,
        }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || (json.body as { error?: string })?.error || '创建失败');
      message.success(repos.length > 0 ? '任务已创建，worktree 正在后台建立' : '任务已创建');
      setAddOpen(false);
      form.resetFields();
      setBranchByRepo({});
      setTargetPathByRepo({});
      setTaskExpanded(json.taskId, true);
      selectTaskRoute(json.taskId);
      const selectionVersion = selectionVersionRef.current;
      await load();
      if (json.hasAutomation === true && selectionVersionRef.current === selectionVersion) {
        requestRightPanel('script');
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  }, [addAgent, agentIsOffline, form, branchByRepo, targetPathByRepo, reposByAgent, message, load, selectTaskRoute, showOfflineError, teamId]);

  const retryTaskCreate = useCallback(async (task: TaskRow) => {
    if (retryingTaskIds.has(task.task_id)) return;
    if (agentIsOffline(task.agent_id)) {
      showOfflineError(task.agent_id);
      return;
    }
    setRetryingTaskIds((current) => new Set(current).add(task.task_id));
    try {
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(task.task_id)}/retry`), {
        method: 'POST',
      });
      const body = await response.json() as { ok?: boolean; error?: string; outcomeUnknown?: boolean };
      if (!response.ok || !body.ok) throw new Error(body.error || '重试失败');
      message.success(body.outcomeUnknown ? '重试请求已发送，正在等待开发机确认' : '已重新开始创建任务');
      await load();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
      await load();
    } finally {
      setRetryingTaskIds((current) => {
        const next = new Set(current);
        next.delete(task.task_id);
        return next;
      });
    }
  }, [agentIsOffline, load, message, retryingTaskIds, showOfflineError]);

  const applyRepositoryTemplate = useCallback(async (templateId?: number) => {
    if (!teamId || !addAgent || !templateId) return;
    setMissingTemplateRepos([]);
    try {
      const availableRepos = (reposByAgent[addAgent.agent_id] ?? [])
        .filter((repo) => repo.status === 'ready')
        .flatMap((repo) => repo.gitPath ? [{ gitUrl: repo.gitPath }] : []);
      const response = await fetch(
        withBase(`/api/teams/${teamId}/repository-templates/${templateId}/resolve-repos`),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agentId: addAgent.agent_id, availableRepos }),
          cache: 'no-store',
        },
      );
      const body = await response.json() as {
        ok?: boolean;
        error?: string;
        repos?: TaskRepoSpec[] | null;
        missingRepos?: MissingTemplateRepo[];
      };
      if (!response.ok || !body.ok) throw new Error(body.error || '读取仓库模板失败');
      if (form.getFieldValue('repositoryTemplateId') !== templateId) return;
      if (body.missingRepos?.length) {
        setMissingTemplateRepos(body.missingRepos);
        return;
      }
      if (body.repos == null) return;
      form.setFieldValue('repos', body.repos.map((repo) => repo.name));
      setBranchByRepo(Object.fromEntries(body.repos.map((repo) => [repo.name, repo.branch])));
      setTargetPathByRepo(Object.fromEntries(
        body.repos.map((repo) => [repo.name, repo.targetPath ?? `./${repo.name}`]),
      ));
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  }, [addAgent, form, message, reposByAgent, teamId]);

  const goToMissingRepoConfig = useCallback(() => {
    if (!addAgent || missingTemplateRepos.length === 0) return;
    const payloadKey = crypto.randomUUID();
    sessionStorage.setItem(`${MISSING_REPOS_STORAGE_PREFIX}${payloadKey}`, JSON.stringify(missingTemplateRepos));
    router.push(`/devbox?machine=${encodeURIComponent(addAgent.agent_id)}&addReposKey=${encodeURIComponent(payloadKey)}`);
  }, [addAgent, missingTemplateRepos, router]);

  const createChatForProvider = useCallback(
    async (task: TaskRow, target: ChatProvider | AgentChatTarget) => {
      // 一旦做出选择就立即销毁 provider Popover，创建请求在后台继续。
      setProviderChoice(null);
      if (typeof target === 'string' && isDesktopProvider(target) && canStartDesktop(task)) {
        newDesktopDraft(task, target);
        return;
      }
      if (agentIsOffline(task.agent_id)) {
        showOfflineError(task.agent_id);
        return;
      }
      setCreatingChat(true);
      try {
        let body: { provider: ChatProvider } | { agentRef: AgentChatTarget; requestId: string };
        if (typeof target === 'string') {
          body = { provider: target };
        } else {
          const key = JSON.stringify([task.task_id, target.scope, target.teamId, target.agentId]);
          const previous = createAgentChatRequest.current;
          const request = previous?.key === key ? previous : { key, id: crypto.randomUUID() };
          createAgentChatRequest.current = request;
          body = { agentRef: target, requestId: request.id };
        }
        const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(task.task_id)}/chats`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const json = await res.json();
        if (!json.ok) throw new Error(json.error || '创建 chat 失败');
        await openCreatedChat(task.task_id, json.chatId);
        if (typeof target !== 'string') createAgentChatRequest.current = null;
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setCreatingChat(false);
      }
    },
    [agentIsOffline, canStartDesktop, message, newDesktopDraft, openCreatedChat, showOfflineError],
  );

  // 始终保留创建 Agent 对话的菜单入口。
  const newChat = useCallback(
    async (task: TaskRow) => {
      if (canStartDesktop(task)) {
        setProviderChoice({ task, available: ['claude-code', 'codex'], agentChatSupported: false });
        return;
      }
      if (agentIsOffline(task.agent_id)) {
        showOfflineError(task.agent_id);
        return;
      }
      setProbingTaskId(task.task_id);
      try {
        const res = await fetch(withBase(`/api/agents/${encodeURIComponent(task.agent_id)}/action`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'aiagent-capabilities' }),
        });
        const json = await res.json();
        const action = json.body ?? json;
        if (!json.ok || !action?.ok) throw new Error(action?.error || json.error || 'AI agent 能力探测失败');
        const providers = action.result?.providers ?? {};
        const available = CHAT_PROVIDERS.filter(
          (provider) => providers[provider]?.available === true,
        );
        if (available.length === 0) throw new Error('当前 DevBox 未安装可用的 AI Agent');
        setProviderChoice({ task, available, agentChatSupported: action.result?.agentChat === 1 });
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setProbingTaskId(null);
      }
    },
    [agentIsOffline, canStartDesktop, message, showOfflineError],
  );

  const deleteTask = useCallback(
    (task: TaskRow) => {
      modal.confirm({
        title: `删除任务「${task.name}」？`,
        content: '将删除平台记录以及 DevBox 上该 Task 目录的全部内容，此操作不可恢复。',
        okText: '删除',
        okButtonProps: { danger: true },
        onOk: async () => {
          try {
            const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(task.task_id)}`), { method: 'DELETE' });
            const json = await res.json();
            if (!json.ok) throw new Error(json.error || '删除失败');
            message.info('删除任务已提交，完成后会通过平台通知告知你');
          } catch (err) {
            message.error(err instanceof Error ? err.message : String(err));
          }
        },
      });
    },
    [message, modal],
  );

  const archiveTask = useCallback(async (task: TaskRow) => {
    try {
      const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(task.task_id)}`), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '操作失败');
      message.info('归档任务已提交；保存 commit 并释放 worktree 后会通过平台通知告知你');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [message]);

  const startBatchManagement = (agentId: string, target?: BatchTarget) => {
    setBatch((current) => {
      const selected = new Map(current?.agentId === agentId ? current.selected : undefined);
      if (target) selected.set(batchTargetKey(target), target);
      return { agentId, selected };
    });
    setCollapsedAgents((current) => ({ ...current, [agentId]: false }));
  };

  const toggleBatchTarget = (agentId: string, target: BatchTarget, checked: boolean) => {
    setBatch((current) => {
      if (current?.agentId !== agentId) return current;
      const selected = new Map(current.selected);
      const key = batchTargetKey(target);
      if (checked) selected.set(key, target);
      else selected.delete(key);
      return { agentId, selected };
    });
  };

  const reconcileBatchFolders = useCallback((agentId: string, availableFolderIds: ReadonlySet<string>) => {
    setBatch((current) => {
      if (current?.agentId !== agentId) return current;
      const selected = new Map(current.selected);
      for (const [key, target] of current.selected) {
        if (target.kind === 'local-folder' && !availableFolderIds.has(target.id)) selected.delete(key);
      }
      return selected.size === current.selected.size ? current : { agentId, selected };
    });
  }, []);

  const markLocalFoldersArchived = (agentId: string, folderIds: string[]) => {
    setLocalArchivedFolderIds((current) => ({
      ...current, [agentId]: new Set([...(current[agentId] ?? []), ...folderIds]),
    }));
  };

  const finishBatchOperation = async (action: 'archive' | 'delete', agentId: string, targets: BatchTarget[]) => {
    const operationLabel = action === 'archive' ? '归档' : '删除';
    const selectionVersion = selectionVersionRef.current;
    setBatchOperating(true);
    try {
      const failures: string[] = [];
      const failedTargets = new Map<string, BatchTarget>();
      let submittedTasks = 0;
      const archivedFolders: string[] = [];
      for (const target of targets) {
        try {
          if (target.kind === 'local-folder') {
            await requestLocalFolderArchive(target.id);
            archivedFolders.push(target.id);
            continue;
          }
          const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(target.id)}`), {
            method: action === 'delete' ? 'DELETE' : 'PATCH',
            ...(action === 'archive' ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ archived: true }),
            } : {}),
          });
          const body = await response.json();
          if (!response.ok || !body.ok) throw new Error(body.error || `${operationLabel}失败`);
          submittedTasks += 1;
          if (selectionVersionRef.current === selectionVersion && selection.taskId === target.id) clearSelection();
        } catch (error) {
          failedTargets.set(batchTargetKey(target), target);
          failures.push(`${target.name}：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (archivedFolders.length) markLocalFoldersArchived(agentId, archivedFolders);
      const successes = [
        ...(submittedTasks > 0 ? [`已提交 ${submittedTasks} 个普通任务的${operationLabel}请求，完成后会收到平台通知`] : []),
        ...(archivedFolders.length ? [`已归档 ${archivedFolders.length} 个本地目录`] : []),
      ];
      if (successes.length) message.success(successes.join('。'));
      if (failures.length) message.error(`${failures.length} 项${operationLabel}失败：${failures.join('；')}`);
      setBatch((current) => {
        if (current?.agentId !== agentId) return current;
        return failedTargets.size ? { agentId, selected: failedTargets } : null;
      });
      if (targets.some((target) => target.kind === 'task')) await load();
    } finally {
      setBatchOperating(false);
    }
  };

  const confirmBatchOperation = (action: 'archive' | 'delete', agentId: string, selected: BatchTarget[]) => {
    const localCount = selected.filter((target) => target.kind === 'local-folder').length;
    const taskCount = selected.length - localCount;
    if (!selected.length || (action === 'delete' && localCount > 0)
      || (action === 'archive' && selected.some((target) => target.kind === 'task' && target.archived))) return;
    const labels = [
      ...(taskCount ? [`${taskCount} 个普通任务`] : []),
      ...(localCount ? [`${localCount} 个本地目录`] : []),
    ];
    void modal.confirm({
      title: `批量${action === 'delete' ? '删除' : '归档'} ${labels.join('和')}？`,
      content: action === 'archive'
        ? <>
            {taskCount > 0 ? <div>普通任务会保存 worktree 的最新 commit，再释放开发机上的 repo worktree。</div> : null}
            {localCount > 0 ? <div>本地目录及其分支会移入归档，保留本地文件和正在运行的终端对话。</div> : null}
            <div>归档后仍可查看对话历史。</div>
          </>
        : '任务及其 Chat 记录会从平台删除，此操作不可撤销。',
      okText: action === 'delete' ? '删除' : '归档',
      okButtonProps: action === 'delete' ? { danger: true } : undefined,
      onOk: () => finishBatchOperation(action, agentId, selected),
    });
  };

  const startEditingTaskName = useCallback((task: TaskRow) => {
    setEditingTaskId(task.task_id);
    setEditingTaskName(task.name);
  }, []);

  const saveTaskName = useCallback(async (task: TaskRow) => {
    if (editingTaskId !== task.task_id) return;
    const name = editingTaskName.trim();
    setEditingTaskId(null);
    if (!name) {
      message.error('任务名称不能为空');
      return;
    }
    if (name === task.name) return;
    try {
      const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(task.task_id)}`), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '修改名称失败');
      setTasksByAgent((current) => ({
        ...current,
        [task.agent_id]: (current[task.agent_id] ?? []).map((row) =>
          row.task_id === task.task_id ? { ...row, name } : row,
        ),
      }));
      message.success('任务名称已更新');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [editingTaskId, editingTaskName, message]);

  const pinChat = useCallback(async (taskId: string, chat: ChatRow) => {
    try {
      const pinned = !chat.pinned_at;
      const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chat.chat_id)}`), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '操作失败');
      await refreshSidebarAfterMutation(taskId, chat.chat_id);
      message.success(pinned ? '已置顶' : '已取消置顶');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [message, refreshSidebarAfterMutation]);

  const pinTask = useCallback(async (task: TaskRow) => {
    try {
      const pinned = !task.pinned_at;
      const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(task.task_id)}`), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '操作失败');
      setTasksByAgent((current) => ({
        ...current,
        [task.agent_id]: newestFirst((current[task.agent_id] ?? []).map((row) =>
          row.task_id === task.task_id ? { ...row, pinned_at: pinned ? new Date().toISOString() : null } : row,
        )),
      }));
      message.success(pinned ? '任务已置顶' : '任务已取消置顶');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [message]);

  const startEditingChatName = useCallback((chat: ChatRow) => {
    setEditingChatId(chat.chat_id);
    setEditingChatName(chat.title ?? '');
  }, []);

  const saveChatName = useCallback(async (chat: ChatRow) => {
    if (editingChatId !== chat.chat_id) return;
    const title = editingChatName.trim();
    setEditingChatId(null);
    if (!title) {
      message.error('对话名称不能为空');
      return;
    }
    if (title === chat.title) return;
    try {
      const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chat.chat_id)}`), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '修改名称失败');
      updateChatTitle(chat.chat_id, title);
      setRequirementTreesByRequirementId((current) => Object.fromEntries(
        Object.entries(current).map(([requirementId, state]) => [
          requirementId,
          {
            ...state,
            requirements: state.requirements.map((requirement) => ({
              ...requirement,
              tasks: requirement.tasks.map((requirementTask) => ({
                ...requirementTask,
                chats: requirementTask.chats.map((requirementChat) =>
                  requirementChat.chat_id === chat.chat_id
                    ? { ...requirementChat, title }
                    : requirementChat,
                ),
              })),
            })),
          },
        ]),
      ));
      message.success('对话名称已更新');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [editingChatId, editingChatName, message, updateChatTitle]);

  const forkRequests = useRef(new Map<string, string>());
  const forkingChats = useRef(new Set<string>());
  const forkChat = useCallback(async (taskId: string, chat: ChatRow) => {
    if (forkingChats.current.has(chat.chat_id)) return;
    forkingChats.current.add(chat.chat_id);
    const requestId = forkRequests.current.get(chat.chat_id) ?? crypto.randomUUID();
    forkRequests.current.set(chat.chat_id, requestId);
    const key = `fork:${chat.chat_id}`;
    message.loading({ key, content: '正在 Fork 对话…', duration: 0 });
    try {
      const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chat.chat_id)}`), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId }),
      });
      const json = await res.json();
      if (!json.ok) {
        if (json.retryable !== true) forkRequests.current.delete(chat.chat_id);
        throw new Error(json.error || 'Fork 失败');
      }
      forkRequests.current.delete(chat.chat_id);
      message.success({ key, content: '已 Fork 对话' });
      await openCreatedChat(taskId, json.chatId);
    } catch (err) {
      message.error({ key, content: err instanceof Error ? err.message : String(err) });
    } finally {
      forkingChats.current.delete(chat.chat_id);
    }
  }, [message, openCreatedChat]);

  const deleteChat = useCallback((taskId: string, chat: ChatRow) => {
    confirmChatTreeDeletion({
      chatId: chat.chat_id, title: chat.title, local: chat.chat_kind === 'local-chat', modal, message,
      onDeleted: async (deleted) => {
        const navigation = currentChatNavigation.current;
        if (navigation.selection.chatId && deleted.has(navigation.selection.chatId)) {
          navigation.selectTaskRoute(navigation.selection.taskId ?? taskId);
        }
        setChatsByTask((current) => current[taskId]
          ? { ...current, [taskId]: current[taskId].filter((row) => !deleted.has(row.chat_id)) } : current);
        setSidebarRootsByTask((current) => current[taskId]
          ? { ...current, [taskId]: current[taskId].filter((row) => !deleted.has(row.chat_id)) } : current);
        await refreshSidebarAfterMutation(taskId, chat.chat_id, deleted.has(chat.chat_id), true);
      },
    });
  }, [message, modal, refreshSidebarAfterMutation]);

  const localRightPanelTask = selection.taskId
    ? loadedTasks.find((task) => task.task_id === selection.taskId) ?? null
    : null;
  // Back/Forward can return to a shared Chat absent from the sidebar. Keep the
  // mounted graph while the canonical Chat link resolves its own permissions.
  const lineageSelection = lineageNodes?.find((node) => node.taskId === selection.taskId && node.chatId === selection.chatId);
  const lineageTask: DeepLinkTask | null = lineageSelection
    ? { task_id: lineageSelection.taskId, name: lineageSelection.taskName, repos: [], requirement_id: null, requirement_team_id: null }
    : null;
  const rightPanelTask = selection.taskId
    ? localRightPanelTask ?? (deepLinkContext && (deepLinkContext.task.task_id === selection.taskId
      || deepLinkContext.chat.chat_id === selection.chatId) ? deepLinkContext.task : lineageTask)
    : null;
  const openLineageChat = useCallback((node: ChatLineageNode) => {
    requestTaskChatReveal(node.taskId, node.chatId, { expandChatList: true, center: true });
    selectChatRoute(node.taskId, node.chatId, 'lineage');
  }, [selectChatRoute]);
  useEffect(() => {
    setRightPanelRequirementContext(null);
    setRightPanelRequirementError(null);
    if (!rightPanelTask) return;
    let cancelled = false;
    void fetch(withBase(`/api/tasks/${encodeURIComponent(rightPanelTask.task_id)}/requirement`), { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok || !body.ok) throw new Error(body.error || '需求详情加载失败');
        if (!cancelled) {
          setRightPanelRequirementContext(body.requirement ? { requirement: body.requirement, fields: body.fields } : null);
          if (body.missing) setRightPanelRequirementError('关联需求已删除');
        }
      }).catch((error) => {
        if (!cancelled) setRightPanelRequirementError(error instanceof Error ? error.message : String(error));
      });
    return () => { cancelled = true; };
  }, [rightPanelRequirementRevision, rightPanelTask?.task_id, rightPanelTask?.requirement_id]);
  useEffect(() => {
    if (!rightPanelTask) return;
    const key = `weacon.analytics.task_opened:${rightPanelTask.task_id}`;
    if (window.sessionStorage.getItem(key)) return;
    window.sessionStorage.setItem(key, '1');
    trackClientEvent('task_opened', {
      pageName: 'tasks', entityType: 'task', entityId: rightPanelTask.task_id,
      properties: { task_id: rightPanelTask.task_id, task_status: 'status' in rightPanelTask ? rightPanelTask.status : 'unknown' },
    });
  }, [rightPanelTask]);
  const activeChatRow = selection.taskId && selection.chatId
    ? (localRightPanelTask ? chatsForTask(localRightPanelTask) : []).find((chat) => chat.chat_id === selection.chatId)
      ?? (deepLinkContext?.chat.chat_id === selection.chatId ? deepLinkContext.chat : null)
    : null;
  const { reveal: chatReveal, taskReveal, localReveal, dismissLocalReveal, containerRef: taskTreeRef, scrollToPendingChat } = useTaskChatReveal({
    selection,
    task: rightPanelTask?.task_id === selection.taskId ? rightPanelTask : null,
    chat: activeChatRow,
    localTreePath: deepLinkContext?.localTreePath,
    setCollapsedAgents,
    setExpandedSubagentParents,
    setExpandedArchivedAgents,
  });
  const taskLists = useDevboxTaskLists({
    selection, taskReveal, tasksByAgent, setCollapsedAgents,
    selectedAgentId: localRightPanelTask?.agent_id,
    batchAgentId: batch?.agentId,
  });
  const sidebarSelectionTaskId = localRightPanelTask?.task_id;
  const sidebarSelectionRoots = sidebarSelectionTaskId ? sidebarRootsByTask[sidebarSelectionTaskId] : undefined;
  const sidebarRootsLoaded = sidebarSelectionRoots !== undefined;
  const isSelectedSidebarRoot = sidebarSelectionRoots?.some((chat) => chat.chat_id === selection.chatId) === true;
  const isLocalSidebarSelection = localRightPanelTask?.workspace_kind === 'local' || activeChatRow?.chat_kind === 'local-chat';
  const selectedSidebarRows = sidebarSelectionTaskId ? sidebarChatsByTask[sidebarSelectionTaskId] : undefined;
  const selectedSidebarBranch = useMemo(() => selectedSidebarRows && selection.chatId
    ? buildTaskSidebarTree(selectedSidebarRows, {}).rootById.get(selection.chatId) : undefined, [selectedSidebarRows, selection.chatId]);
  useEffect(() => {
    const taskId = sidebarSelectionTaskId;
    const chatId = selection.chatId;
    if (!taskId || !chatId || !sidebarRootsLoaded || isSelectedSidebarRoot || isLocalSidebarSelection) return;
    const controller = new AbortController();
    const revealChat = async () => {
      let rootId = selectedSidebarBranch;
      if (!rootId) {
        const query = new URLSearchParams({ view: 'path', chatId });
        const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/chats?${query}`), {
          cache: 'no-store', signal: controller.signal,
        });
        const body = await response.json();
        if (!response.ok || !body.ok || typeof body.rootChatId !== 'string' || controller.signal.aborted) return;
        rootId = body.rootChatId;
      }
      if (!rootId || rootId === chatId) return;
      const root = rootId;
      setExpandedSubagentParents((current) => current[root] ? current : { ...current, [root]: true });
      const rows = await loadSubtree(taskId, rootId, { fresh: !selectedSidebarBranch });
      if (!rows || controller.signal.aborted) return;
      const { parentById } = buildTaskSidebarTree(rows, {});
      const ancestors = getTaskSidebarAncestors(parentById, chatId);
      if (ancestors.length > 0) setExpandedSubagentParents((current) => ({
        ...current, ...Object.fromEntries(ancestors.map((ancestor) => [ancestor, true])),
      }));
    };
    void revealChat().catch(() => { /* The Chat link is independently resolved. */ });
    return () => controller.abort();
  }, [sidebarSelectionTaskId, selection.chatId, sidebarRootsLoaded, isSelectedSidebarRoot, isLocalSidebarSelection,
    selectedSidebarBranch, loadSubtree, chatReveal]);
  const managesActiveTask = localRightPanelTask != null
    && agents.some((agent) => agent.agent_id === localRightPanelTask.agent_id && agent.access_role === 'owner');
  const activeChatInitiatedByViewer = activeChatRow?.collaboration_role === 'initiator'
    || (activeChatRow?.inquiry_source_sso_id != null
      && (activeChatRow.inquiry_source_sso_id === teamSpace.user?.id
        || activeChatRow.inquiry_source_email?.toLowerCase() === teamSpace.user?.email?.toLowerCase()));
  const activeChatLinkAccess = deepLinkContext && deepLinkContext.chat.chat_id === activeChatRow?.chat_id
    ? deepLinkContext
    : null;
  const activeChatOperableFromLink = activeChatLinkAccess?.readOnly === false;
  const activeChatAllowsSharedContinue = activeChatLinkAccess
    ? activeChatLinkAccess.chat.allow_shared_continue === true
    : activeChatRow?.allow_shared_continue === true;
  const activeChatTaskId = activeChatRow?.session_task_id ?? activeChatRow?.task_id ?? rightPanelTask?.task_id;
  const activeChatTask = activeChatLinkAccess?.task
    ?? loadedTasks.find((task) => task.task_id === activeChatTaskId)
    ?? (rightPanelTask?.task_id === activeChatTaskId ? rightPanelTask : null);
  const managesChatTask = activeChatTaskId === rightPanelTask?.task_id ? managesActiveTask
    : agents.some((agent) => agent.agent_id === activeChatTask?.agent_id && agent.access_role === 'owner');
  const activeChatRuntime = activeChatRow ? selectChatRuntime(activeChatLinkAccess?.chat, activeChatRow) : null;
  const activeChat = rightPanelTask && activeChatRow
    ? {
        chatId: activeChatRow.chat_id,
        sessionId: activeChatLinkAccess ? activeChatLinkAccess.chat.session_id : activeChatRow.session_id,
        taskId: activeChatTaskId ?? rightPanelTask.task_id,
        agentId: activeChatRow.session_agent_id ?? activeChatTask?.agent_id ?? localRightPanelTask?.agent_id ?? rightPanelTask.agent_id ?? '',
        taskName: activeChatRow.session_task_name ?? activeChatTask?.name ?? rightPanelTask.name,
        repos: (activeChatRow.session_repos ?? activeChatTask?.repos ?? rightPanelTask.repos).map((repo) => repo.name),
        provider: activeChatRow.provider,
        initialRunning: activeChatRuntime?.run_state !== 'idle',
        initialRunState: activeChatRuntime?.run_state ?? activeChatRow.run_state,
        externalSession: activeChatRow.chat_kind === 'local-chat',
        readOnly: !activeChatTask || Boolean(activeChatTask.archived_at) || activeChatLinkAccess?.readOnly === true
          || activeChatRow.chat_kind === 'local-chat' || !managesChatTask && (activeChatLinkAccess
          ? activeChatLinkAccess.readOnly
          : !activeChatAllowsSharedContinue && (activeChatRow.collaboration_role === 'recipient'
            || (!activeChatInitiatedByViewer && !activeChatOperableFromLink
              && activeChatRow.owner_sso_id != null
              && activeChatRow.owner_sso_id !== teamSpace.user?.id))),
        liveReadOnly: !managesChatTask && !activeChatAllowsSharedContinue && activeChatRow.collaboration_role != null,
        viewerLabel: activeChatRow.owner_name
          || activeChatRow.owner_email
          || activeChatRow.collaborator_email
          || activeChatRow.owner_sso_id,
      }
    : null;

  const draftForSelection = desktopDraft?.task.task_id === selection.taskId && !selection.chatId
    ? desktopDraft : null;
  const [dismissedPending, setDismissedPending] = useState<string | null>(null);
  const [watchedDesktop, setWatchedDesktop] = useState<{ taskId: string; requestId: string; selectionVersion: number } | null>(null);
  const watchedForSelection = watchedDesktop?.taskId === selection.taskId && !selection.chatId
    && watchedDesktop.selectionVersion === selectionVersionRef.current ? watchedDesktop : null;
  const resumedPending = !draftForSelection
    ? pendingDesktopSession(desktop?.sessions ?? [], selection, watchedForSelection?.requestId, dismissedPending) : undefined;
  const pendingDesktop = draftForSelection ?? (resumedPending
    ? { task: { task_id: resumedPending.taskId, name: rightPanelTask?.name ?? '本机 Task', repos: [] },
        provider: resumedPending.provider, requestId: resumedPending.requestId } : null);
  const pendingSession = desktop?.sessions.find(session => session.requestId === pendingDesktop?.requestId);
  useEffect(() => {
    if (!pendingDesktop) return;
    if (pendingDesktop.requestId !== watchedForSelection?.requestId) {
      setWatchedDesktop({ taskId: pendingDesktop.task.task_id, requestId: pendingDesktop.requestId,
        selectionVersion: selectionVersionRef.current });
    }
    if (!pendingSession?.chatId || pendingSession.taskId !== pendingDesktop.task.task_id
      || currentChatNavigation.current.selection.taskId !== pendingSession.taskId
      || currentChatNavigation.current.selection.chatId) return;
    setDesktopDraft(null);
    setWatchedDesktop(null);
    setDesktopHistory(null);
    setTaskExpanded(pendingSession.taskId, true);
    selectChatRoute(pendingSession.taskId, pendingSession.chatId);
    void loadChats(pendingSession.taskId);
  }, [pendingDesktop?.requestId, pendingDesktop?.task.task_id, pendingSession?.chatId, pendingSession?.taskId,
    watchedForSelection?.requestId, loadChats, selectChatRoute, setTaskExpanded]);

  const desktopChat = Boolean(desktop?.agentId && activeChat?.externalSession && activeChat.agentId === desktop.agentId
    && activeChatRow?.owner_sso_id === teamSpace.user?.id && activeChatTask && !activeChatTask.archived_at
    && activeChat.taskId === selection.taskId && isDesktopProvider(activeChat.provider));
  const activeDesktopSession = desktopChat ? desktop?.sessions.find(session => session.chatId === activeChat?.chatId
    && session.taskId === activeChat?.taskId && session.running) : undefined;
  const resumeRequest = activeChat && desktopResume[activeChat.chatId];
  useEffect(() => {
    if (activeChat && desktopChat && !resumeRequest) {
      const { chatId } = activeChat;
      setDesktopResume(current => current[chatId] ? current : { ...current, [chatId]: crypto.randomUUID() });
    }
  }, [desktopChat, activeChat?.chatId, resumeRequest]);

  // A bot landing is effective only after the exact task/chat deep link has
  // resolved into a renderable chat panel. Shell mount or authentication alone
  // must not count as a successful landing.
  useEffect(() => {
    const pushId = searchParams.get('bot_push');
    if (
      !activeChat
      || !selection.taskId
      || !selection.chatId
      || !pushId
      || !/^[0-9a-f-]{36}$/i.test(pushId)
    ) return;
    const storageKey = `weacon.botLanding:${pushId}`;
    try {
      if (window.sessionStorage.getItem(storageKey)) return;
      window.sessionStorage.setItem(storageKey, 'pending');
    } catch {
      // Restricted browsers can still report; CTR queries deduplicate push IDs.
    }
    void fetch(withBase('/api/analytics/bot-landing'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pushId,
        taskId: selection.taskId,
        chatId: selection.chatId,
      }),
    }).then((response) => {
      if (response.ok) {
        try { window.sessionStorage.setItem(storageKey, 'sent'); } catch { /* best effort */ }
      } else {
        try { window.sessionStorage.removeItem(storageKey); } catch { /* best effort */ }
      }
    }).catch(() => {
      try { window.sessionStorage.removeItem(storageKey); } catch { /* best effort */ }
    });
  }, [activeChat, searchParams, selection.chatId, selection.taskId]);

  const rightPanelAgent = localRightPanelTask
    ? agents.find((agent) => agent.agent_id === localRightPanelTask.agent_id) ?? null
    : null;
  const [fileFocusRequest, setFileFocusRequest] = useState<RightPanelRequest | null>(null);
  const [temporaryChatRequest, setTemporaryChatRequest] = useState<{ mainChatId: string; requestId: string } | null>(null);
  const consumeTemporaryChatRequest = useCallback((requestId: string) => {
    setTemporaryChatRequest(current => current?.requestId === requestId ? null : current);
  }, []);
  useEffect(() => {
    setTemporaryChatRequest(current => current?.mainChatId === selection.chatId ? current : null);
  }, [selection.chatId]);

  // The task page stays mounted while the right panel is closed. Consume a
  // matching file request here before the anchor can navigate; AppShell opens
  // the panel from the same event, then TaskRightPanel receives the queued
  // request when it mounts.
  useEffect(() => {
    const queueFileFocus = (event: Event) => {
      const request = (event as CustomEvent<RightPanelRequest>).detail;
      if (request?.tab !== 'file' || (!request.filePath && !request.absoluteFilePath)) return;
      if (!selection.taskId) return;
      if (!request.absoluteFilePath && request.taskId !== selection.taskId) return;
      event.preventDefault();
      const focusCurrentWorktree = Boolean(request.filePath && request.taskId === selection.taskId);
      if (!focusCurrentWorktree && !managesActiveTask && request.absoluteFilePath) {
        request.suppressOpen = true;
        return;
      }
      setFileFocusRequest(focusCurrentWorktree
        ? request
        : { ...request, taskId: selection.taskId, filePath: undefined });
    };
    window.addEventListener(OPEN_RIGHT_PANEL_EVENT, queueFileFocus);
    return () => window.removeEventListener(OPEN_RIGHT_PANEL_EVENT, queueFileFocus);
  }, [managesActiveTask, selection.taskId]);

  useEffect(() => {
    setFileFocusRequest((current) => current?.taskId === selection.taskId ? current : null);
  }, [selection.taskId]);

  const consumeFileFocus = useCallback((requestId: string) => {
    setFileFocusRequest((current) => current?.requestId === requestId ? null : current);
  }, []);

  // A resource deep link is a one-shot command: wait until the matching task
  // panel exists, focus its file, then remove the command from the URL so a
  // later task switch cannot replay it.
  useEffect(() => {
    const resource = searchParams.get('resource');
    if (!resource || !activeChat || !rightPanelAgent || !selection.taskId || !selection.chatId) return;
    const match = resource.match(/^tasks\/([^/]+)\/worktree\/(.+?)(?::(\d+)(?::\d+)?)?$/);
    if (!match || match[1] !== selection.taskId) return;
    let cancelled = false;
    let attempts = 0;
    const focus = () => {
      if (cancelled) return;
      attempts += 1;
      if (!requestWorktreeFile(match[1], match[2], match[3] ? Number(match[3]) : undefined)) {
        if (attempts < 20) window.setTimeout(focus, 50);
        return;
      }
      const params = new URLSearchParams(searchParams.toString());
      params.delete('resource');
      router.replace(`/tasks?${params.toString()}`, { scroll: false });
    };
    const timer = window.setTimeout(focus, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeChat, rightPanelAgent, router, searchParams, selection.chatId, selection.taskId]);

  const addRepoOptions = useMemo(
    () => (addAgent ? (reposByAgent[addAgent.agent_id] ?? []).map((r) => ({
      value: r.name,
      label: r.status === 'ready' ? r.name : `${r.name}（${r.status}）`,
      disabled: r.status !== 'ready',
    })) : []),
    [addAgent, reposByAgent],
  );
  const addRepoDetails = useMemo(
    () => new Map((addAgent ? reposByAgent[addAgent.agent_id] ?? [] : []).map((repo) => [repo.name, repo])),
    [addAgent, reposByAgent],
  );
  const selectedRepos: string[] = Form.useWatch('repos', form) ?? [];
  const activeAgent = activeChat
    ? agents.find((agent) => agent.agent_id === activeChat.agentId) ?? null
    : null;
  const showTaskWorkspace = Boolean(localRightPanelTask && !selection.chatId);
  const mobileTaskPickerFullScreen = isMobile && !activeChat && !lineageTask && !showTaskWorkspace;

  const taskPickerWidthFromPointer = useCallback((clientX: number) => {
    const start = taskPickerResizeStartRef.current;
    if (!start) return TASK_PICKER_DEFAULT_WIDTH;
    return clampTaskPickerWidth(start.width + clientX - start.x);
  }, []);

  const handleTaskPickerResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      taskPickerResizeStartRef.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        width: taskPickerWidth,
      };
      setResizingTaskPicker(true);
    },
    [taskPickerWidth],
  );

  const handleTaskPickerResizeMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (taskPickerResizeStartRef.current?.pointerId !== event.pointerId) return;
      event.preventDefault();
      setTaskPickerWidth(taskPickerWidthFromPointer(event.clientX));
    },
    [taskPickerWidthFromPointer],
  );

  const handleTaskPickerResizeEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (taskPickerResizeStartRef.current?.pointerId !== event.pointerId) return;
      const nextWidth = taskPickerWidthFromPointer(event.clientX);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      taskPickerResizeStartRef.current = null;
      setTaskPickerWidth(nextWidth);
      setResizingTaskPicker(false);
    },
    [taskPickerWidthFromPointer],
  );

  const handleTaskPickerResizeCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (taskPickerResizeStartRef.current?.pointerId !== event.pointerId) return;
    taskPickerResizeStartRef.current = null;
    setResizingTaskPicker(false);
  }, []);

  const handleTaskPickerResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      let nextWidth: number | null = null;
      if (event.key === 'ArrowLeft') nextWidth = taskPickerWidth - space[4];
      if (event.key === 'ArrowRight') nextWidth = taskPickerWidth + space[4];
      if (event.key === 'Home') nextWidth = TASK_PICKER_MIN_WIDTH;
      if (event.key === 'End') nextWidth = TASK_PICKER_MAX_WIDTH;
      if (nextWidth === null) return;
      event.preventDefault();
      setTaskPickerWidth(clampTaskPickerWidth(nextWidth));
    },
    [taskPickerWidth],
  );

  // A shared link does not confer DevBox list access. Render only the path
  // returned by the link, outside the editable DevBox/Task collections.
  const linkedTask = !loading && !localRightPanelTask && activeChatLinkAccess?.task.task_id === selection.taskId
    && activeChatLinkAccess.task.workspace_kind !== 'local' && !activeChat?.externalSession
    && (!activeAgent || activeChatLinkAccess.task.workspace_kind === 'feature')
    ? activeChatLinkAccess.task : null;
  const linkedAgentId = linkedTask?.agent_id;
  const linkedPath = linkedTask && linkedAgentId && activeChatRow ? (
    <div className="weacon-group">
      <div className={taskTreeRowStyles.row}>
        <TreeExpandButton expanded={!collapsedAgents[linkedAgentId]}
          label={collapsedAgents[linkedAgentId] ? '展开链接中的开发机' : '收起链接中的开发机'}
          onToggle={() => setCollapsedAgents((current) => ({ ...current, [linkedAgentId]: !current[linkedAgentId] }))} />
        <DesktopOutlined />
        <Text strong ellipsis>{activeAgent ? agentName(activeAgent) : `DevBox · ${linkedAgentId.slice(0, 8)}`}</Text>
        <BusinessTag compact>来自链接</BusinessTag>
      </div>
      {!collapsedAgents[linkedAgentId] && <div className={taskTreeRowStyles.children}>
        <div className={taskTreeRowStyles.row}>
          <TreeExpandButton expanded={expandedTasks[linkedTask.task_id] === true}
            label={expandedTasks[linkedTask.task_id] ? '收起链接中的任务' : '展开链接中的任务'}
            onToggle={() => toggleTaskExpanded(linkedTask.task_id)} />
          <CloudOutlined />
          <Text ellipsis={{ tooltip: linkedTask.name }}>{linkedTask.name}</Text>
        </div>
        {expandedTasks[linkedTask.task_id] && <div className={taskTreeRowStyles.children}>
          <div className={taskTreeRowStyles.row} data-active="true" aria-current="page"
            data-task-id={linkedTask.task_id} data-task-chat-id={activeChatRow.chat_id}>
            <AgentProviderIcon provider={activeChatRow.provider} size={12} />
            <Text ellipsis={{ tooltip: activeChatRow.title }}>{activeChatRow.title || '未命名对话'}</Text>
            <ChatRunStateIndicator state={activeChatRow.run_state} />
          </div>
        </div>}
      </div>}
    </div>
  ) : null;
  const taskPicker = (
    <div
        style={{
          position: 'relative',
          width: mobileTaskPickerFullScreen
            ? '100%'
            : isMobile ? 'min(340px, calc(100vw - 40px))' : taskPickerWidth,
          flex: mobileTaskPickerFullScreen
            ? '1 1 auto'
            : isMobile ? undefined : `0 0 ${taskPickerWidth}px`,
          height: mobileTaskPickerFullScreen || !isMobile ? '100%' : 'auto',
          maxHeight: isMobile && !mobileTaskPickerFullScreen
            ? 'min(560px, calc(100dvh - 64px))'
            : undefined,
          overflow: 'visible',
          background: isMobile ? undefined : s.bgSider,
          borderInlineEnd: isMobile ? undefined : `1px solid ${s.borderSecondary}`,
        }}
      >
        {!isMobile ? (
          <ResizeHandle
            label="调整任务列表宽度"
            orientation="vertical"
            min={TASK_PICKER_MIN_WIDTH}
            max={TASK_PICKER_MAX_WIDTH}
            value={taskPickerWidth}
            active={resizingTaskPicker}
            onPointerDown={handleTaskPickerResizeStart}
            onPointerMove={handleTaskPickerResizeMove}
            onPointerUp={handleTaskPickerResizeEnd}
            onPointerCancel={handleTaskPickerResizeCancel}
            onKeyDown={handleTaskPickerResizeKeyDown}
          />
        ) : null}
        <div
          ref={taskTreeRef}
          style={{
            height: mobileTaskPickerFullScreen || !isMobile ? '100%' : 'auto',
            maxHeight: isMobile && !mobileTaskPickerFullScreen
              ? 'min(560px, calc(100dvh - 64px))'
              : undefined,
            overflowY: 'auto',
            padding: space[3],
          }}
        >
        {loading && agents.length === 0 ? (
          <div style={{ textAlign: 'center', padding: space[6] }}>
            <Spin />
          </div>
        ) : agents.length === 0 && !linkedPath ? (
          <Empty
            description={<Text type="secondary">还没有绑定的 DevBox。先到「开发机」页新增。</Text>}
            style={{ padding: space[6], height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}
          />
        ) : (
          <div className={taskTreeRowStyles.tree}>
            {linkedPath}
            {agents.map((agent) => {
              const tasks = tasksByAgent[agent.agent_id] ?? [];
              const runningTasks = runningByAgent.get(agent.agent_id);
              const archivedExpanded = expandedArchivedAgents[agent.agent_id] === true;
              const archivedTasks = archivedTasksByAgent[agent.agent_id] ?? [];
              const visibleTasks = archivedExpanded ? [...tasks, ...archivedTasks] : tasks;
              const containsSelectedTask = visibleTasks.some((task) => task.task_id === selection.taskId);
              const collapsed = collapsedAgents[agent.agent_id] ?? !containsSelectedTask;
              const agentBatch = batch?.agentId === agent.agent_id ? batch : null;
              const listExpanded = taskLists.expanded[agent.agent_id] === true;
              const taskList = taskListWindow(tasks, listExpanded, Boolean(agentBatch));
              const batchTasks = agentBatch ? new Map([...tasks, ...archivedTasks].map((task) => [task.task_id, task])) : null;
              const batchTargets = agentBatch && batchTasks ? [
                ...[...batchTasks.values()].map(managedTaskTarget).filter((target) => agentBatch.selected.has(batchTargetKey(target))),
                ...[...agentBatch.selected.values()].filter((target) => target.kind === 'local-folder'),
              ] : [];
              const hasArchivedBatchTask = batchTargets.some((target) => target.kind === 'task' && target.archived);
              const hasLocalBatchFolder = batchTargets.some((target) => target.kind === 'local-folder');
              const toggleAgent = () => {
                if (!collapsed) {
                  for (const task of visibleTasks) stopSidebarTaskBranches(task.task_id);
                  if (localReveal?.agentId === agent.agent_id) dismissLocalReveal();
                }
                setCollapsedAgents((prev) => ({ ...prev, [agent.agent_id]: !collapsed }));
              };
              const renderLocalChats = (archived = false) => agent.access_role === 'owner' ? (
                <LocalChatTree archived={archived} agentId={agent.agent_id} selectedChatId={selection.chatId}
                  archivedFolderIds={localArchivedFolderIds[agent.agent_id]}
                  onFolderArchived={(folder) => {
                    markLocalFoldersArchived(agent.agent_id, [folder.folderId]);
                    toggleBatchTarget(agent.agent_id, localFolderTarget(folder), false);
                  }}
                  onNewChat={!archived && desktop?.agentId === agent.agent_id ? newDesktopDraft : undefined}
                  onActiveFoldersChange={archived ? undefined : reconcileBatchFolders}
                  batchManagement={archived ? undefined : {
                    disabled: batchOperating,
                    onStart: (folder) => startBatchManagement(agent.agent_id,
                      folder.archiveSupported === false ? undefined : localFolderTarget(folder)),
                    selection: agentBatch ? {
                      isSelected: (folder) => agentBatch.selected.has(batchTargetKey(localFolderTarget(folder))),
                      onToggle: (folder, checked) => toggleBatchTarget(agent.agent_id, localFolderTarget(folder), checked),
                    } : undefined,
                  }}
                  reveal={localReveal?.agentId === agent.agent_id && Boolean(localReveal.archived) === archived ? localReveal : null}
                  onRevealCancelled={dismissLocalReveal} onSelect={(chat, task, localTreePath) => {
                    setDeepLinkContext({ task, chat: { ...chat, allow_shared_continue: false, running: Boolean(chat.running), run_state: chat.run_state ?? 'stale' }, readOnly: true, localTreePath });
                    selectChatRoute(task.task_id, chat.chat_id);
                    setTaskPickerOpen(false);
                  }} />
              ) : null;
              const agentRow = (
                <Dropdown
                  trigger={['contextMenu']}
                  menu={{
                    items: [{ key: 'batch-manage', icon: <LayoutOutlined />, disabled: batchOperating,
                      label: agentBatch ? '退出批量管理' : '批量管理' }],
                    onClick: ({ domEvent }) => {
                      domEvent.stopPropagation();
                      if (agentBatch) setBatch(null);
                      else startBatchManagement(agent.agent_id);
                    },
                  }}
                >
                  <div
                    className={`${taskTreeRowStyles.row} ${taskTreeRowStyles.interactive}`}
                    onClick={toggleAgent}
                  >
                    <TreeExpandButton expanded={!collapsed} label={`${collapsed ? '展开' : '收起'}开发机「${agentName(agent)}」`}
                      onToggle={toggleAgent} />
                    <DesktopOutlined style={{ color: s.textTertiary, fontSize: typography.fontSize.base, width: typography.fontSize.base, flexShrink: 0 }} />
                    <Text strong style={{ flex: 1 }} ellipsis>
                      {agentName(agent)}
                    </Text>
                    {agent.access_role === 'shared' ? <BusinessTag compact>共享</BusinessTag> : null}
                    <DevboxChatIndicators
                      running={runningTasks}
                      unread={unreadCompletions.byAgent.get(agent.agent_id)}
                      taskCount={tasks.length}
                      agentName={agentName(agent)}
                      mobile={isMobile}
                      onSelect={openPopoverChat}
                    />
                    {agentBatch ? <>
                      <Button
                        size="small"
                        type="text"
                        icon={<InboxOutlined />}
                        loading={batchOperating}
                        disabled={batchTargets.length === 0 || hasArchivedBatchTask}
                        aria-label="批量归档"
                        title={hasArchivedBatchTask ? '取消勾选已归档的任务后可批量归档' : '批量归档'}
                        onClick={(event) => { event.stopPropagation(); confirmBatchOperation('archive', agent.agent_id, batchTargets); }}
                      />
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        loading={batchOperating}
                        disabled={batchTargets.length === 0 || hasLocalBatchFolder}
                        aria-label="批量删除"
                        title={hasLocalBatchFolder ? '批量删除仅支持普通任务' : '批量删除'}
                        onClick={(event) => { event.stopPropagation(); confirmBatchOperation('delete', agent.agent_id, batchTargets); }}
                      />
                    </> : null}
                    <Button
                      size="small"
                      type="text"
                      icon={<VerticalAlignMiddleOutlined />}
                      title="全部收起"
                      aria-label="全部收起任务"
                      disabled={tasks.length === 0 && archivedTasks.length === 0}
                      style={{ borderRadius: radius.sm }}
                      onClick={(event) => {
                        event.stopPropagation();
                        const taskIds = [...tasks, ...archivedTasks].map((task) => task.task_id);
                        taskIds.forEach(stopSidebarTaskBranches);
                        collapseTasks(taskIds);
                      }}
                    />
                    <Button
                      size="small"
                      type="text"
                      icon={<PlusOutlined />}
                      onClick={(e: MouseEvent<HTMLElement>) => {
                        e.stopPropagation();
                        openAdd(agent);
                      }}
                      title="新增任务"
                    />
                  </div>
                </Dropdown>
              );
              const renderTask = (task: TaskRow) => {
                const batchTarget = managedTaskTarget(task);
                const expanded = expandedTasks[task.task_id] === true;
                const requirementIsInAnotherTeam = task.requirement_team_id != null
                  && task.requirement_team_id !== teamId;
                const requirementHasDisappeared = Boolean(task.requirement_deleted_at);
                const requirementTeam = requirementIsInAnotherTeam
                  ? teamSpace.teams.find((team) => (
                      team.id === task.requirement_team_id && !team.archived_at
                    )) ?? null
                  : null;
                const chats = sidebarChatsByTask[task.task_id] ?? [];
                const sidebarError = sidebarErrorsByTask[task.task_id];
                const chatInitiators = resolveChatInitiators(chats, teamSpace.user);
                const showInitiatorAvatars = hasOtherChatInitiator(chatInitiators, teamSpace.user);
                const requirementTreeState = requirementTreeStateForTask(task);
                const requirementChatsExpanded = expandedRequirementChats[task.task_id] === true;
                const requirementChatListExpanded = expandedRequirementChatLists[task.task_id] === true;
                const sidebarTree = buildTaskSidebarTree(expanded ? chats : [], expandedSubagentParents);
                const requirementChatsById = new Map<string, ChatRow>();
                requirementTreeForTask(task).forEach((requirement) => {
                  chatsForRequirement(requirement, task)
                    .filter((chat) => (
                      (chat.chat_kind === 'task-chat' || chat.chat_kind === 'agent-chat')
                      && (chat.session_task_id ?? chat.task_id) !== task.task_id
                    ))
                    .forEach((chat) => requirementChatsById.set(chat.chat_id, chat));
                });
                const allRequirementChats = newestFirst([...requirementChatsById.values()]);
                const requirementChatById = new Map(allRequirementChats.map((chat) => [chat.chat_id, chat]));
                const initiatorForChat = (chat: ChatRow) => {
                  const parent = chat.parent_chat_id ? requirementChatById.get(chat.parent_chat_id) : undefined;
                  const source = parent ?? chat;
                  const fallbackToCollaborator = source.collaboration_role === 'recipient';
                  const ssoId = source.inquiry_source_sso_id
                    || (fallbackToCollaborator ? source.collaborator_sso_id : source.owner_sso_id)
                    || 'unknown';
                  return {
                    key: ssoId,
                    name: source.inquiry_source_name
                      || source.inquiry_source_email
                      || (fallbackToCollaborator ? source.collaborator_email : source.owner_name || source.owner_email)
                      || ssoId,
                    avatar: source.inquiry_source_avatar
                      || (fallbackToCollaborator ? source.collaborator_avatar : source.owner_avatar),
                  };
                };
                const chatsByInitiator = new Map<string, { name: string; avatar?: string | null; chats: ChatRow[] }>();
                allRequirementChats.forEach((chat) => {
                  const initiator = initiatorForChat(chat);
                  const group = chatsByInitiator.get(initiator.key);
                  if (group) group.chats.push(chat);
                  else chatsByInitiator.set(initiator.key, { name: initiator.name, avatar: initiator.avatar, chats: [chat] });
                });
                let remainingVisibleChats = requirementChatListExpanded ? Number.POSITIVE_INFINITY : CHAT_LIST_COLLAPSED_LIMIT;
                const requirementChatGroups = [...chatsByInitiator.entries()].map(([initiatorId, group]) => {
                  const orderedRequirementChats = orderChatsWithSubagents(group.chats);
                  const groupChildCounts = subagentChildCounts(orderedRequirementChats);
                  const requirementChats = orderedRequirementChats.filter(
                    (chat) => !isSubagentChat(chat) || expandedSubagentParents[chat.parent_chat_id!] === true,
                  );
                  const visibleChats = requirementChats.slice(0, remainingVisibleChats);
                  remainingVisibleChats -= visibleChats.length;
                  return { initiatorId, ...group, requirementChats, visibleChats, groupChildCounts };
                });
                const requirementChatCount = allRequirementChats.length;
                const hiddenRequirementChatCount = requirementChatGroups.reduce((count, group) => count + group.requirementChats.length, 0)
                  - CHAT_LIST_COLLAPSED_LIMIT;
                const renderChatRow = (chat: ChatRow, idx: number, hasChildren: boolean, fromRequirement = false) => {
                  const canManage = chat.owner_sso_id == null || chat.owner_sso_id === teamSpace.user?.id;
                  const chatTaskId = fromRequirement ? chat.session_task_id ?? task.task_id : task.task_id;
                  const initiator = fromRequirement ? undefined : chatInitiators.get(chat.chat_id);
                  const title = chat.title || (fromRequirement ? '未命名对话' : `对话 ${idx + 1}`);
                  const active = selection.taskId === task.task_id && selection.chatId === chat.chat_id;
                  const parentId = fromRequirement ? chat.parent_chat_id : sidebarTree.parentById.get(chat.chat_id);
                  const canExpand = hasChildren && (!fromRequirement || !parentId);
                  const branch = fromRequirement || parentId ? undefined : branchesByTask[task.task_id]?.[chat.chat_id];
                  const hasSnapshot = branch?.loading || branch?.error || (branch?.rows?.length ?? 0) > 1;
                  const subagentsExpanded = expandedSubagentParents[chat.chat_id] === true && Boolean(fromRequirement || parentId || hasSnapshot);
                  const agentRuntime = !fromRequirement && parentId && !active ? agentChatRuntime.get(chat.session_agent_id ?? task.agent_id) : undefined;
                  let runState = active && deepLinkContext?.chat.chat_id === chat.chat_id
                    ? selectChatRuntime(deepLinkContext.chat, chat).run_state : chat.run_state;
                  if (agentRuntime && agentRuntime.runtimeObservedOrder > (chat.runtimeObservedOrder ?? 0)) {
                    runState = agentRuntime.active.has(chat.chat_id) ? (agentRuntime.stale ? 'stale' : 'running') : 'idle';
                  }
                  const chatMenu: MenuProps = {
                    items: [
                      { key: 'edit-name', icon: <EditOutlined />, label: '编辑名称' },
                      { key: 'pin', icon: <PushpinOutlined />, label: chat.pinned_at ? '取消置顶' : '置顶' },
                      { key: 'fork', icon: <ForkOutlined />, label: 'Fork', disabled: chat.provider === 'dsh' || chat.provider === 'antigravity' },
                      { type: 'divider' },
                      { key: 'delete', icon: <DeleteOutlined />, label: '删除', danger: true, disabled: runState === 'running' },
                    ],
                    onClick: ({ key, domEvent }) => {
                      domEvent.stopPropagation();
                      if (key === 'edit-name') startEditingChatName(chat);
                      if (key === 'pin') void pinChat(chatTaskId, chat);
                      if (key === 'fork') void forkChat(chatTaskId, chat);
                      if (key === 'delete') deleteChat(chatTaskId, chat);
                    },
                  };
                  const chatRow = (
                    <div
                      className={`${taskTreeRowStyles.row} ${taskTreeRowStyles.interactive}`}
                      key={chat.chat_id}
                      data-active={active}
                      data-task-id={task.task_id}
                      data-task-chat-id={fromRequirement ? undefined : chat.chat_id}
                      onClick={() => openChat(chat, task)}
                    >
                      {canExpand ? (
                        <TreeExpandButton expanded={subagentsExpanded}
                          label={subagentsExpanded ? '收起子对话' : '展开子对话'}
                          onToggle={() => {
                            if (!fromRequirement && !parentId) {
                              if (!subagentsExpanded) {
                                openSidebarBranch(task.task_id, chat.chat_id);
                                return;
                              }
                              stopSubtree(task.task_id, chat.chat_id);
                            }
                            setExpandedSubagentParents((current) => ({ ...current, [chat.chat_id]: !current[chat.chat_id] }));
                          }} />
                      ) : (
                        <span className={taskTreeRowStyles.leafInset}>
                          {parentId ? <Tooltip title="子对话">
                            <ArrowRightOutlined style={{ fontSize: 10, transform: 'rotate(45deg)' }} />
                          </Tooltip> : null}
                        </span>
                      )}
                      {chat.chat_kind === 'agent-chat'
                        ? <AgentChatIcon provider={chat.provider} surface={selection.chatId === chat.chat_id ? s.bgActive : s.bgContainer} style={{ color: s.textSecondary }} />
                        : <AgentProviderIcon provider={chat.provider} size={12} style={{ color: s.textTertiary }} />}
                      {showInitiatorAvatars && initiator ? (
                        <Tooltip title={`发起人：${initiator.name || initiator.email || initiator.id}`}>
                          <Avatar size={20} src={initiator.avatar || undefined} icon={<UserOutlined />}
                            style={{ flex: '0 0 auto' }} />
                        </Tooltip>
                      ) : null}
                      {editingChatId === chat.chat_id ? (
                        <Input
                          autoFocus
                          size="small"
                          value={editingChatName}
                          maxLength={255}
                          style={{ flex: 1, minWidth: 0 }}
                          onChange={(event) => setEditingChatName(event.target.value)}
                          onClick={(event) => event.stopPropagation()}
                          onBlur={() => void saveChatName(chat)}
                          onKeyDown={(event) => {
                            event.stopPropagation();
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === 'Enter') event.currentTarget.blur();
                          }}
                        />
                      ) : (
                        <Text
                          style={{ flex: 1, minWidth: 0, fontSize: fromRequirement ? typography.fontSize.xs : typography.fontSize.sm }}
                          ellipsis={{ tooltip: { title, placement: 'right' } }}
                        >
                          {title}
                        </Text>
                      )}
                      <ChatRunStateIndicator state={runState} />
                      {unreadCompletions.chatIds.has(chat.chat_id) ? <CompletionIndicator unread>{null}</CompletionIndicator> : null}
                      {chat.pinned_at ? <PushpinOutlined title="已置顶" style={{ color: s.colorPrimary }} /> : null}
                      {canManage ? <Dropdown trigger={['click']} menu={chatMenu}>
                        <Button
                          size="small"
                          type="text"
                          icon={<EllipsisOutlined />}
                          aria-label="更多对话操作"
                          title="更多对话操作"
                          onClick={(event) => event.stopPropagation()}
                        />
                      </Dropdown> : null}
                    </div>
                  );
                  const row = canManage ? (
                    <Dropdown
                      key={chat.chat_id}
                      trigger={['contextMenu']}
                      menu={chatMenu}
                    >
                      {chatRow}
                    </Dropdown>
                  ) : chatRow;
                  return <>{row}{subagentsExpanded && branch && (branch.loading || branch.error) ? (
                    <div className={taskTreeRowStyles.children}>
                      {branch.loading ? <Spin size="small" aria-label="正在加载子对话" /> : (
                        <Button type="link" size="small" title={branch.error ?? undefined}
                          onClick={() => openSidebarBranch(task.task_id, chat.chat_id)}>重试加载子对话</Button>
                      )}
                    </div>
                  ) : null}</>;
                };
                const renderLocalChat = (chat: ChatRow, idx: number) => renderChatRow(chat, idx, sidebarTree.hasChildren.has(chat.chat_id));
                const taskMenu: MenuProps = {
                  items: [
                    { key: 'pin', icon: <PushpinOutlined />, label: task.pinned_at ? '取消置顶' : '置顶' },
                    { key: 'edit-name', icon: <EditOutlined />, label: '编辑名称' },
                    ...(task.status === 'failed' ? [{
                      key: 'retry-create',
                      icon: <ReloadOutlined />,
                      label: '重试创建',
                      disabled: retryingTaskIds.has(task.task_id),
                    }] : []),
                    {
                      key: 'create-chat',
                      icon: <MessageOutlined />,
                      label: '创建对话',
                      disabled: task.worktree_status !== 'ready' || Boolean(task.archived_at),
                    },
                    { type: 'divider' },
                    { key: 'batch-manage', icon: <LayoutOutlined />, label: '批量管理', disabled: batchOperating },
                    {
                      key: 'archive',
                      icon: <InboxOutlined />,
                      label: task.archived_at ? '已归档' : '归档',
                      disabled: Boolean(task.archived_at),
                    },
                    { key: 'delete', icon: <DeleteOutlined />, label: '删除', danger: true },
                  ],
                  onClick: ({ key, domEvent }) => {
                    domEvent.stopPropagation();
                    if (key === 'pin') void pinTask(task);
                    if (key === 'edit-name') startEditingTaskName(task);
                    if (key === 'retry-create') void retryTaskCreate(task);
                    if (key === 'create-chat') void newChat(task);
                    if (key === 'batch-manage') startBatchManagement(agent.agent_id, batchTarget);
                    if (key === 'archive') {
                      modal.confirm({
                        title: `归档任务「${task.name}」？`,
                        content: '将保存每个 worktree 的最新 commit 并删除 repo worktree；Chat 记录仍可查看。',
                        okText: '归档',
                        onOk: () => archiveTask(task),
                      });
                    }
                    if (key === 'delete') deleteTask(task);
                  },
                };
                return (
                  <div key={task.task_id} data-first-extra-task={task === tasks[TASK_LIST_LIMIT] ? '' : undefined}>
                    <Dropdown
                      trigger={['contextMenu']}
                      menu={taskMenu}
                    >
                      <div
                        ref={selection.taskId === task.task_id ? taskLists.selectedRow : undefined}
                        className={`${taskTreeRowStyles.row} ${taskTreeRowStyles.interactive}`}
                        data-active={selection.taskId === task.task_id && !selection.chatId}
                        onClick={() => openTaskWorkspace(task.task_id)}
                      >
                        {agentBatch ? (
                          <Checkbox
                            aria-label={`选择任务「${task.name}」`}
                            checked={agentBatch.selected.has(batchTargetKey(batchTarget))}
                            disabled={batchOperating}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) => toggleBatchTarget(agent.agent_id, batchTarget, event.target.checked)}
                          />
                        ) : null}
                        <TreeExpandButton expanded={expanded} label={`${expanded ? '收起' : '展开'}任务「${task.name}」的对话列表`}
                          onToggle={() => {
                            if (expanded) stopSidebarTaskBranches(task.task_id);
                            toggleTaskExpanded(task.task_id);
                          }} />
                        <CloudOutlined style={{ color: s.textTertiary, fontSize: typography.fontSize.base, width: typography.fontSize.base, flexShrink: 0 }} />
                        {task.pinned_at ? <PushpinOutlined title="已置顶" style={{ color: s.colorPrimary }} /> : null}
                        {task.owner_sso_id !== teamSpace.user?.id && task.owner_sso_id !== teamSpace.user?.email ? (
                          <Tooltip title={task.owner_name || task.owner_email || task.owner_sso_id}>
                            <Avatar
                              size={20}
                              src={task.owner_avatar || undefined}
                              icon={<UserOutlined />}
                              style={{ flex: '0 0 auto' }}
                            />
                          </Tooltip>
                        ) : null}
                        {editingTaskId === task.task_id ? (
                          <Input
                            autoFocus
                            size="small"
                            value={editingTaskName}
                            maxLength={255}
                            style={{ flex: 1, minWidth: 0 }}
                            onChange={(event) => setEditingTaskName(event.target.value)}
                            onClick={(event) => event.stopPropagation()}
                            onBlur={() => void saveTaskName(task)}
                            onKeyDown={(event) => {
                              event.stopPropagation();
                              if (event.nativeEvent.isComposing) return;
                              if (event.key === 'Enter') event.currentTarget.blur();
                              if (event.key === 'Escape') setEditingTaskId(null);
                            }}
                          />
                        ) : (
                          <Text style={{ flex: 1, minWidth: 0, fontSize: typography.fontSize.sm }} ellipsis title={task.name}>
                            {task.name}
                          </Text>
                        )}
                        {runningTasks?.has(task.task_id) ? (
                          <LoadingOutlined spin title="有对话正在运行" style={{ color: s.colorRunning }} />
                        ) : null}
                        {task.status !== 'ready' || unreadCompletions.taskIds.has(task.task_id) ? <CompletionIndicator unread={unreadCompletions.taskIds.has(task.task_id)}>
                          <TaskStatusTag status={task.status} />
                        </CompletionIndicator> : null}
                        {task.status === 'failed' ? (
                          <Tooltip title="重试创建 worktree">
                            <Button
                              size="small"
                              type="text"
                              aria-label="重试创建任务"
                              icon={<ReloadOutlined />}
                              loading={retryingTaskIds.has(task.task_id)}
                              onClick={(event) => {
                                event.stopPropagation();
                                void retryTaskCreate(task);
                              }}
                            />
                          </Tooltip>
                        ) : null}
                        {task.requirement_id ? (
                          <Tooltip title="查看关联需求">
                            <Button
                              size="small"
                              type="text"
                              aria-label="查看关联需求"
                              icon={<LinkOutlined />}
                              style={{ color: s.colorRequirementLink, flex: '0 0 auto' }}
                              onClick={(event: MouseEvent<HTMLElement>) => {
                                event.stopPropagation();
                                window.location.assign(withBase(`/requirements?requirement=${task.requirement_id}`));
                              }}
                            />
                          </Tooltip>
                        ) : null}
                        <Popover
                          placement="rightTop"
                          trigger="click"
                          destroyOnHidden
                          open={providerChoice?.task.task_id === task.task_id}
                          onOpenChange={(open) => {
                            if (!open) setProviderChoice(null);
                          }}
                          content={
                            <Space direction="vertical" size={space[1]}>
                              <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                                选择 AI agent
                              </Text>
                              {providerChoice?.available.includes('claude-code') ? <Button
                                block
                                icon={<AgentProviderIcon provider="claude-code" decorative />}
                                loading={creatingChat}
                                onClick={() => void createChatForProvider(task, 'claude-code')}
                              >
                                Claude Code
                              </Button> : null}
                              {providerChoice?.available.includes('codex') ? <Button
                                block
                                icon={<AgentProviderIcon provider="codex" decorative />}
                                loading={creatingChat}
                                onClick={() => void createChatForProvider(task, 'codex')}
                              >
                                Codex
                              </Button> : null}
                              {providerChoice?.available.includes('traex') ? <Button
                                block
                                icon={<AgentProviderIcon provider="traex" decorative />}
                                loading={creatingChat}
                                onClick={() => void createChatForProvider(task, 'traex')}
                              >
                                TraeX
                              </Button> : null}
                              {providerChoice?.available.includes('pi') ? <Button
                                block
                                icon={<AgentProviderIcon provider="pi" decorative />}
                                loading={creatingChat}
                                onClick={() => void createChatForProvider(task, 'pi')}
                              >
                                Pi
                              </Button> : null}
                              {providerChoice?.available.includes('antigravity') ? <Button block
                                icon={<AgentProviderIcon provider="antigravity" decorative />} loading={creatingChat}
                                onClick={() => void createChatForProvider(task, 'antigravity')}>Antigravity</Button> : null}
                              {providerChoice?.available.includes('dsh') ? <Button
                                block
                                icon={<AgentProviderIcon provider="dsh" decorative />}
                                loading={creatingChat}
                                onClick={() => void createChatForProvider(task, 'dsh')}
                              >
                                DeepSeek Harness
                              </Button> : null}
                              {providerChoice ? <AgentChatCreateMenu key={teamId ?? 'personal'}
                                teamId={teamId ?? null} available={providerChoice.available}
                                supported={providerChoice.agentChatSupported}
                                onSelect={(target) => void createChatForProvider(task, target)} /> : null}
                            </Space>
                          }
                        >
                          <Button
                            size="small"
                            type="text"
                            icon={<MessageOutlined />}
                            disabled={task.worktree_status !== 'ready' || Boolean(task.archived_at)}
                            loading={probingTaskId === task.task_id}
                            title={task.archived_at
                              ? '归档任务不可创建对话'
                              : task.worktree_status === 'ready' ? '新建对话' : 'worktree 就绪后可对话'}
                            onClick={(e: MouseEvent<HTMLElement>) => {
                              e.stopPropagation();
                              void newChat(task);
                            }}
                          />
                        </Popover>
                        <Dropdown trigger={['click']} menu={taskMenu}>
                          <Button
                            size="small"
                            type="text"
                            icon={<EllipsisOutlined />}
                            aria-label="更多任务操作"
                            title="更多任务操作"
                            onClick={(event) => event.stopPropagation()}
                          />
                        </Dropdown>
                      </div>
                    </Dropdown>

                    {expanded && task.requirement_id && !requirementHasDisappeared ? (
                      <div className={taskTreeRowStyles.children}>
                        <TaskChatList key={task.task_id} chats={chats} visibleChats={sidebarTree.visibleChats} rootById={sidebarTree.rootById}
                          expandedRoots={!isMobile || mobileTaskPickerFullScreen || taskPickerOpen ? expandedSubagentParents : undefined}
                          onStartSubtreePolling={(rootId) => startSubtreePolling(task.task_id, rootId)}
                          onStopSubtreePolling={(rootId) => stopSubtree(task.task_id, rootId)}
                          loading={!sidebarRootsByTask[task.task_id] && !sidebarError} error={sidebarError}
                          onRetry={() => void loadChats(task.task_id)}
                          reveal={chatReveal?.taskId === task.task_id ? chatReveal : null}
                          shared={agent.access_role === 'shared' || Boolean(agent.shared_teams?.length)}
                          fallbackOwner={task.owner_sso_id} renderChat={renderLocalChat} />
                        {!requirementIsInAnotherTeam
                          && requirementTreeState?.status !== 'error'
                          && requirementChatCount > 0 ? (
                            <TaskTreeToggle
                              expanded={requirementChatsExpanded}
                              label={`需求内其他对话 (${requirementChatCount})`}
                              onToggle={() => setExpandedRequirementChats((current) => ({
                                ...current,
                                [task.task_id]: !current[task.task_id],
                              }))}
                            />
                          ) : null}
                        {!requirementIsInAnotherTeam
                          && requirementTreeState?.status === 'loading'
                          && requirementTreeState.requirements.length === 0 ? (
                            <Button
                              block
                              type="text"
                              size="small"
                              loading
                              disabled
                              className={taskTreeRowStyles.branchButton}
                            >
                              加载需求内其他对话
                            </Button>
                          ) : null}
                        {!requirementIsInAnotherTeam && requirementTreeState?.status === 'error' ? (
                          <div className={taskTreeRowStyles.row}>
                            <Text type="danger" ellipsis style={{ flex: 1, fontSize: typography.fontSize.xs }}>
                              需求内其他对话加载失败：{requirementTreeState.error}
                            </Text>
                            <Button size="small" type="link" onClick={() => void loadRequirementTrees([task.requirement_id!])}>重试</Button>
                          </div>
                        ) : null}
                        {requirementIsInAnotherTeam ? (
                          <div
                            className={taskTreeRowStyles.row}
                            style={{
                              flexWrap: 'wrap',
                            }}
                          >
                            {requirementTeam ? <>
                              <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                                该任务需要切换到空间
                              </Text>
                              <Button
                                size="small"
                                type="link"
                                style={{ height: 'auto', padding: 0, fontSize: typography.fontSize.xs }}
                                onClick={() => teamSpace.selectScope({
                                  kind: 'team',
                                  teamId: requirementTeam.id,
                                })}
                              >
                                {`「${task.requirement_team_name ?? requirementTeam.name}」`}
                              </Button>
                              <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                                查看
                              </Text>
                            </> : <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                              {`该任务关联的空间「${task.requirement_team_name ?? '未知空间'}」当前不可访问`}
                            </Text>}
                          </div>
                        ) : null}
                        {requirementChatsExpanded ? (
                          <div className={taskTreeRowStyles.children}>
                            {!requirementIsInAnotherTeam
                              && requirementTreeState?.status === 'ready'
                              && requirementChatGroups.length === 0 ? (
                                <Text type="secondary" className={taskTreeRowStyles.hint} style={{ fontSize: typography.fontSize.xs }}>
                                  暂无对话
                                </Text>
                              ) : null}
                            {!requirementIsInAnotherTeam ? requirementChatGroups.filter((group) => group.visibleChats.length > 0)
                              .map(({ initiatorId, name, avatar, chats: initiatorChats, visibleChats, groupChildCounts }) => (
                                <div key={initiatorId}>
                                  <div className={taskTreeRowStyles.row}>
                                    <span className={taskTreeRowStyles.leafInset} aria-hidden="true" />
                                    <Avatar size={20} src={avatar || undefined} icon={<UserOutlined />} />
                                    <Text ellipsis strong style={{ flex: 1, minWidth: 0, fontSize: typography.fontSize.xs }}>
                                      {name}
                                    </Text>
                                    <Text type="secondary" className="weacon-tabular" style={{ fontSize: typography.fontSize.xs }}>
                                      {initiatorChats.length}
                                    </Text>
                                  </div>
                                  <div className={taskTreeRowStyles.children}>
                                    {renderTaskChatRows(visibleChats, (chat, index) => renderChatRow(chat, index, groupChildCounts.has(chat.chat_id), true))}
                                  </div>
                                </div>
                              )) : null}
                            {hiddenRequirementChatCount > 0 ? (
                              <TaskTreeToggle
                                expanded={requirementChatListExpanded}
                                vertical
                                label={requirementChatListExpanded ? '收起列表' : `查看其余 ${hiddenRequirementChatCount} 条对话`}
                                onToggle={() => setExpandedRequirementChatLists((current) => ({
                                  ...current,
                                  [task.task_id]: !current[task.task_id],
                                }))}
                              />
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : expanded ? (
                      <div className={taskTreeRowStyles.children}>
                        <TaskChatList key={task.task_id} chats={chats} visibleChats={sidebarTree.visibleChats} rootById={sidebarTree.rootById}
                          expandedRoots={!isMobile || mobileTaskPickerFullScreen || taskPickerOpen ? expandedSubagentParents : undefined}
                          onStartSubtreePolling={(rootId) => startSubtreePolling(task.task_id, rootId)}
                          onStopSubtreePolling={(rootId) => stopSubtree(task.task_id, rootId)}
                          loading={!sidebarRootsByTask[task.task_id] && !sidebarError} error={sidebarError}
                          onRetry={() => void loadChats(task.task_id)}
                          reveal={chatReveal?.taskId === task.task_id ? chatReveal : null}
                          shared={agent.access_role === 'shared' || Boolean(agent.shared_teams?.length)}
                          fallbackOwner={task.owner_sso_id} renderChat={renderLocalChat} />
                      </div>
                    ) : null}
                  </div>
                );
              };
              return (
                <div key={agent.agent_id} className="weacon-group">
                  {agentRow}
                  {!collapsed ? (
                    <div className={taskTreeRowStyles.children}>
                      {renderLocalChats()}
                      {visibleTasks.length === 0 ? (
                        <div className={taskTreeRowStyles.hint}>
                          <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
                            {archivedExpanded ? '暂无任务' : '暂无任务，点右上 + 新增'}
                          </Text>
                        </div>
                      ) : taskList.rows.map(renderTask)}
                      {taskList.toggleLabel ? (
                        <TaskTreeToggle
                          expanded={listExpanded}
                          label={taskList.toggleLabel}
                          ariaLabel={`${agentName(agent)}，${taskList.toggleLabel}`}
                          onToggle={(event) => taskLists.toggle(agent.agent_id, event.currentTarget)}
                        />
                      ) : null}
                      <TaskArchiveSection expanded={archivedExpanded} archivedTaskCount={archivedTasks.length}
                        onToggle={() => {
                          if (archivedExpanded) {
                            for (const task of archivedTasks) stopSidebarTaskBranches(task.task_id);
                            if (localReveal?.agentId === agent.agent_id && localReveal.archived) dismissLocalReveal();
                          }
                          setExpandedArchivedAgents((current) => ({ ...current, [agent.agent_id]: !archivedExpanded }));
                        }}>
                        {archivedExpanded ? archivedTasks.map(renderTask) : null}
                        {renderLocalChats(true)}
                      </TaskArchiveSection>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        </div>
    </div>
  );

  const taskPickerAction = isMobile && (activeChat || showTaskWorkspace) ? (
    <Popover
      placement="bottom"
      trigger="click"
      autoAdjustOverflow
      open={taskPickerOpen}
      onOpenChange={setTaskPickerOpen}
      afterOpenChange={(open) => {
        if (!open) return;
        taskLists.scrollToPendingTask();
        scrollToPendingChat();
      }}
      classNames={{ root: TASK_PICKER_POPOVER_CLASS }}
      content={
        <>
          {taskPicker}
          <style>{TASK_PICKER_POPOVER_STYLE}</style>
        </>
      }
    >
      <Button
        type="text"
        aria-label="选择开发机、任务和对话"
        aria-pressed={taskPickerOpen}
        icon={<ApartmentOutlined />}
        style={{
          background: taskPickerOpen ? s.bgActive : undefined,
          color: taskPickerOpen ? s.textPrimary : s.textSecondary,
          flexShrink: 0,
        }}
      />
    </Popover>
  ) : null;

  const mobileRightPanelAction = isMobile && rightPanelTask && !activeChat?.externalSession ? (
    <Tooltip title="打开任务详情">
      <Button
        type="text"
        aria-label="打开任务详情"
        icon={<LayoutOutlined />}
        onClick={() => requestRightPanel(readRightPanelTab())}
        style={{ color: s.textSecondary, flexShrink: 0 }}
      />
    </Tooltip>
  ) : null;

  const sideChatAction = activeChat && !activeChat.readOnly && managesChatTask
    && activeChatTask?.workspace_kind === 'task' && ['task-chat', 'feature-chat'].includes(activeChatRow?.chat_kind ?? '') ? (
    <Tooltip title="打开侧边对话">
      <Button type="text" size="small" aria-label="侧边对话" icon={<MessageOutlined />}
        style={{ flexShrink: 0 }} onClick={() => {
          setTemporaryChatRequest({ mainChatId: activeChat.chatId, requestId: crypto.randomUUID() });
          requestRightPanel('temporary-chat');
        }} />
    </Tooltip>
  ) : null;

  const lineageChatId = activeChat?.externalSession ? undefined : activeChat?.chatId ?? (lineageTask ? selection.chatId ?? undefined : undefined);
  useShellHeader(
    {
      title: '任务',
      fullBleed: true,
      rightPanel: rightPanelTask && (!activeChat?.externalSession || activeChatTask?.workspace_kind === 'task') ? (
        <TaskRightPanel
          key={chatSidebarScope}
          taskId={rightPanelTask.task_id}
          chatId={activeChat?.chatId}
          chatTaskId={activeChat?.taskId}
          lineageChatId={lineageChatId}
          lineageRunState={activeChat?.initialRunState}
          onLineageNodesChange={setLineageNodes}
          onOpenLineageChat={openLineageChat}
          temporaryChatRequest={temporaryChatRequest}
          onTemporaryChatConsumed={consumeTemporaryChatRequest}
          onSharingChanged={(chatId, enabled) => {
            notifyChatSharingChanged(chatId);
            const update = (chat: ChatRow) => ({ ...chat, allow_shared_continue: enabled });
            setChatsByTask((current) => updateTaskChatRows(current, chatId, update));
            setSidebarRootsByTask((current) => updateTaskChatRows(current, chatId, update));
            updateSubtreeChat(chatId, update);
            setDeepLinkContext((current) => current?.chat.chat_id === chatId
              ? { ...current, chat: { ...current.chat, allow_shared_continue: enabled } }
              : current);
          }}
          readOnly={!managesActiveTask}
          agentId={rightPanelAgent?.agent_id ?? ''}
          agentIp={rightPanelAgent?.ip ?? ''}
          requirementId={rightPanelTask.requirement_id}
          requirement={rightPanelRequirementContext?.requirement}
          requirementName={rightPanelTask.requirement_name}
          requirementMissing={Boolean(rightPanelTask.requirement_deleted_at)}
          requirementFields={rightPanelRequirementContext?.fields}
          requirementError={rightPanelRequirementError}
          currentTeamId={teamId}
          currentTeamRequirements={requirements}
          teams={teamSpace.teams}
          onSwitchTeam={(nextTeamId) => teamSpace.selectScope({ kind: 'team', teamId: nextTeamId })}
          requirementReadOnly={!managesActiveTask || !['admin', 'member'].includes(
            teamSpace.teams.find((team) => team.id === rightPanelRequirementContext?.requirement.team_id)?.my_role ?? '',
          )}
          onRequirementSaved={(next) => {
            setRightPanelRequirementContext((current) => current ? { ...current, requirement: next } : current);
            setRequirements((current) => current.map((item) => item.id === next.id ? next : item));
          }}
          onRequirementRebound={(nextRequirementId) => {
            const nextRequirement = nextRequirementId == null
              ? null
              : requirements.find((item) => item.id === nextRequirementId) ?? null;
            if (nextRequirementId == null) setRightPanelRequirementContext(null);
            setTasksByAgent((current) => Object.fromEntries(Object.entries(current).map(([agentId, tasks]) => [
              agentId,
              tasks.map((task) => task.task_id === rightPanelTask.task_id ? {
                ...task,
                requirement_id: nextRequirementId,
                requirement_name: nextRequirement?.name ?? null,
                requirement_team_id: nextRequirement?.team_id ?? null,
                requirement_team_name: teamSpace.teams.find((team) => team.id === nextRequirement?.team_id)?.name ?? null,
                requirement_deleted_at: null,
              } : task),
            ])));
            setRightPanelRequirementRevision((current) => current + 1);
            void load();
          }}
          onRequirementRetry={() => setRightPanelRequirementRevision((current) => current + 1)}
          fileFocusRequest={fileFocusRequest}
          onFileFocusConsumed={consumeFileFocus}
        />
      ) : null,
    },
    [chatSidebarScope, managesActiveTask, rightPanelTask?.task_id, rightPanelAgent?.agent_id, rightPanelAgent?.ip, rightPanelRequirementContext, rightPanelRequirementError, teamId, requirements, teamSpace.teams, teamSpace.selectScope, activeChat?.chatId, activeChat?.taskId, activeChat?.readOnly, activeChat?.initialRunState, activeChatTask?.workspace_kind, consumeFileFocus, fileFocusRequest, lineageChatId, load, openLineageChat, temporaryChatRequest, consumeTemporaryChatRequest, updateSubtreeChat],
  );

  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      {/* 桌面端固定左栏；移动端无对话时全屏展示，有对话后复用到 header Popover。 */}
      {!isMobile || mobileTaskPickerFullScreen ? taskPicker : null}

      {/* 右栏：对话 */}
      {!mobileTaskPickerFullScreen ? <div
        style={{
          flex: 1,
          minWidth: 0,
          height: '100%',
          background: s.bgContainer,
          overflow: 'hidden',
        }}
      >
        {desktop && pendingDesktop ? (
          <DesktopTerminalPanel key={pendingDesktop.requestId} taskId={pendingDesktop.task.task_id}
            taskName={pendingDesktop.task.name} provider={pendingDesktop.provider} requestId={pendingDesktop.requestId}
            repos={pendingDesktop.task.repos.map(repo => repo.name)}
            session={pendingSession}
            onClose={() => { setDesktopDraft(null); setWatchedDesktop(null); setDismissedPending(pendingDesktop.requestId); }}
            onNewRequest={() => newDesktopDraft(pendingDesktop.task, pendingDesktop.provider)} />
        ) : activeChat && desktopChat && desktopHistory !== activeChat.chatId
          && isDesktopProvider(activeChat.provider) && (activeDesktopSession || resumeRequest) ? (
          <DesktopTerminalPanel key={activeDesktopSession?.requestId || resumeRequest} taskId={activeChat.taskId}
            taskName={activeChat.taskName} chatId={activeChat.chatId} provider={activeChat.provider}
            requestId={activeDesktopSession?.requestId || resumeRequest || ''}
            session={activeDesktopSession ?? desktop?.sessions.find(session => session.requestId === resumeRequest)}
            onClose={() => setDesktopHistory(activeChat.chatId)}
            onNewRequest={() => setDesktopResume(current => ({ ...current, [activeChat.chatId]: crypto.randomUUID() }))} />
        ) : activeChat ? (
          <Flex vertical style={{ height: '100%', minHeight: 0 }}>
            {desktopChat && desktopHistory === activeChat.chatId ? <Button size="small" style={{ alignSelf: 'flex-start', margin: space[2] }}
              onClick={() => setDesktopHistory(null)}>打开原生终端</Button> : null}
            <div style={{ minHeight: 0, flex: 1, height: 0 }}>
          {activeChat.provider !== 'claude-code' ? (
            <AppServerChatPanel
              key={activeChat.chatId}
              chatId={activeChat.chatId}
              sessionId={activeChat.sessionId}
              taskId={activeChat.taskId}
              chatListTaskId={selection.taskId ?? activeChat.taskId}
              taskPickerAction={taskPickerAction}
              headerRightAction={mobileRightPanelAction}
              sideChatAction={sideChatAction}
              devboxName={activeChat.readOnly && activeChat.viewerLabel
                ? activeChat.viewerLabel
                : activeAgent ? agentName(activeAgent) : activeChat.agentId.slice(0, 8)}
              taskName={activeChat.taskName}
              repos={activeChat.repos}
              initialRunning={activeChat.initialRunning}
              initialRunState={activeChat.initialRunState}
              readOnly={activeChat.readOnly}
              liveReadOnly={activeChat.liveReadOnly}
              externalSession={activeChat.externalSession}
              desktopOnly={activeChatTask?.workspace_kind === 'task' && activeChat.externalSession}
              onChatCreated={(chatId) => selection.taskId && void openCreatedChat(selection.taskId, chatId)}
              onChatSelect={(chatId, targetTaskId) => { const taskId = targetTaskId ?? selection.taskId; if (taskId) void openCreatedChat(taskId, chatId); }}
              onRunningChange={updateChatRunning}
              onTitleChange={updateChatTitle}
              providerName={activeChat.provider === 'antigravity' ? 'Antigravity' : activeChat.provider === 'dsh' ? 'DeepSeek Harness' : activeChat.provider === 'traex' ? 'TraeX' : activeChat.provider === 'pi' ? 'Pi' : 'Codex'}
            />
          ) : (
            <ClaudeChatPanel
              key={activeChat.chatId}
              chatId={activeChat.chatId}
              sessionId={activeChat.sessionId}
              taskId={activeChat.taskId}
              chatListTaskId={selection.taskId ?? activeChat.taskId}
              taskPickerAction={taskPickerAction}
              headerRightAction={mobileRightPanelAction}
              sideChatAction={sideChatAction}
              devboxName={activeChat.readOnly && activeChat.viewerLabel
                ? activeChat.viewerLabel
                : activeAgent ? agentName(activeAgent) : activeChat.agentId.slice(0, 8)}
              taskName={activeChat.taskName}
              repos={activeChat.repos}
              initialRunning={activeChat.initialRunning}
              initialRunState={activeChat.initialRunState}
              readOnly={activeChat.readOnly}
              liveReadOnly={activeChat.liveReadOnly}
              externalSession={activeChat.externalSession}
              onChatCreated={(chatId) => selection.taskId && void openCreatedChat(selection.taskId, chatId)}
              onChatSelect={(chatId, targetTaskId) => { const taskId = targetTaskId ?? selection.taskId; if (taskId) void openCreatedChat(taskId, chatId); }}
              onRunningChange={updateChatRunning}
              onTitleChange={updateChatTitle}
            />
          )}
            </div>
          </Flex>
        ) : showTaskWorkspace && localRightPanelTask ? (
          <TaskWorkspace
            key={localRightPanelTask.task_id}
            activeTab={boardTab}
            onTabChange={selectBoardTab}
            task={localRightPanelTask}
            chats={chatsByTask[localRightPanelTask.task_id] ?? []}
            loading={chatsByTask[localRightPanelTask.task_id] === undefined && !chatLoadErrorsByTask[localRightPanelTask.task_id]}
            error={chatLoadErrorsByTask[localRightPanelTask.task_id]}
            onRetry={() => void loadChats(localRightPanelTask.task_id)}
            onStatusChanged={updateChatBusinessStatus}
            onSelectChat={(chatId) => {
              const chat = chatsByTask[localRightPanelTask.task_id]?.find((item) => item.chat_id === chatId);
              if (chat) openChat(chat, localRightPanelTask);
            }}
            leadingAction={taskPickerAction}
            headerActions={mobileRightPanelAction}
            onCreateDesktop={canStartDesktop(localRightPanelTask) && localRightPanelTask.worktree_status === 'ready'
              ? provider => newDesktopDraft(localRightPanelTask, provider) : undefined}
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
            {taskPickerAction ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: space[2],
                  padding: `${space[3]}px ${space[4]}px`,
                  borderBottom: `1px solid ${s.borderSecondary}`,
                }}
              >
                {taskPickerAction}
                <Text type="secondary">选择开发机和任务</Text>
              </div>
            ) : null}
            <div style={{ display: 'flex', flex: 1, alignItems: 'center', justifyContent: 'center' }}>
              {selection.taskId && !selection.chatId ? (
                taskLoadErrorsById[selection.taskId] ? <Empty description={taskLoadErrorsById[selection.taskId]}>
                  <Button onClick={() => void refreshMissingTask(selection.taskId!)}>重试</Button>
                </Empty> : <Spin aria-label="正在加载任务" />
              ) : <Empty description={<Text type="secondary">选择或新建一个对话开始</Text>} />}
            </div>
          </div>
        )}
      </div> : null}

      {/* add-task 弹窗 */}
      <Modal
        open={addOpen}
        title={`新增任务${addAgent ? ` · ${agentName(addAgent)}` : ''}`}
        width={760}
        okText="创建"
        confirmLoading={adding}
        onOk={() => void submitAdd()}
        onCancel={() => {
          setAddOpen(false);
          form.resetFields();
          setBranchByRepo({});
          setTargetPathByRepo({});
          setRequirementSearch('');
          setMeegoRequirementLookup({ status: 'idle' });
        }}
        destroyOnClose
      >
        <Form
          form={form}
          layout="vertical"
          style={{ marginTop: space[3], maxHeight: 'calc(100vh - 260px)', overflowY: 'auto', paddingRight: space[2] }}
          requiredMark="optional"
        >
          <Form.Item name="name" label="任务名称" rules={[{ required: true, message: '请输入任务名称' }]}>
            <Input placeholder="如：接入实时对话" />
          </Form.Item>
          <Form.Item name="description" label="描述（可选）">
            <Input.TextArea placeholder="任务目标 / 背景" autoSize={{ minRows: 2, maxRows: 4 }} />
          </Form.Item>
          <Form.Item name="featureId" label="Feature ID 缩写（可选）" tooltip="用作 worktree 新分支名；不填则随机 weacon/xxxx">
            <Input placeholder="如：realtime-chat" />
          </Form.Item>
          {teamId ? (
            <Form.Item
              name="requirementId"
              label="关联需求（可选）"
              tooltip="关联后，同需求空间的成员可以只读查看该任务下的对话历史"
            >
              <Select
                allowClear
                showSearch
                optionFilterProp="label"
                searchValue={requirementSearch}
                onSearch={searchRequirement}
                onChange={() => { setRequirementSearch(''); setMeegoRequirementLookup({ status: 'idle' }); }}
                placeholder="选择需求，或粘贴 Meego 需求链接"
                options={requirements.map((requirement) => ({ value: requirement.id, label: requirement.name }))}
                notFoundContent={meegoRequirementLookup.status === 'loading'
                  ? <Space><Spin size="small" /><Text type="secondary">正在查询 Meego 需求</Text></Space>
                  : meegoRequirementLookup.status === 'missing'
                    ? <Space direction="vertical" size={0}>
                      <Text type="secondary">当前需求不存在：{meegoRequirementLookup.name}</Text>
                      <Button type="link" size="small" loading={creatingMeegoRequirement} style={{ paddingInline: 0 }} onMouseDown={(event) => event.preventDefault()} onClick={(event) => { event.stopPropagation(); void createPastedMeegoRequirement(); }}>创建并关联</Button>
                    </Space>
                    : meegoRequirementLookup.status === 'error'
                      ? <Text type="danger">{meegoRequirementLookup.message}</Text>
                      : <Text type="secondary">暂无匹配需求</Text>}
                disabled={
                  Boolean(addAgent && !Object.hasOwn(reposByAgent, addAgent.agent_id))
                }
              />
            </Form.Item>
          ) : null}
          {teamId ? (
            <Form.Item name="repositoryTemplateId" label="仓库模板（可选）" tooltip="选择后会用模板中的全部 Repo、base 分支和目标路径覆盖当前仓库配置">
              <Select
                allowClear
                showSearch
                optionFilterProp="label"
                placeholder={repositoryTemplates.length ? '选择仓库模板，一键平铺 Repo 配置' : '当前团队暂无仓库模板'}
                options={repositoryTemplates.map((template) => ({ value: template.id, label: template.name }))}
                disabled={repositoryTemplates.length === 0 || Boolean(addAgent && !Object.hasOwn(reposByAgent, addAgent.agent_id))}
                onChange={(value) => void applyRepositoryTemplate(value)}
              />
            </Form.Item>
          ) : null}
          <Form.Item
            name="repos"
            label="仓库（可选，多选）"
            tooltip="不选择仓库时仅创建任务目录，不创建 Git worktree"
          >
            <Select
              mode="multiple"
              placement="topLeft"
              placeholder={addRepoOptions.length ? '可选择该开发机上已 clone 的仓库' : '该开发机暂无仓库，也可直接创建任务'}
              options={addRepoOptions}
            />
          </Form.Item>
          {selectedRepos.length > 0 && (
            <Form.Item label="每个仓库的 base 分支与目标路径" tooltip="worktree 基于此分支创建到目标路径；路径相对于任务 worktree 根目录">
              <Space direction="vertical" size={space[2]} style={{ width: '100%' }}>
                {selectedRepos.map((repo) => (
                  <Space key={repo} style={{ width: '100%' }} align="start">
                    <Text style={{ width: 110, fontFamily: typography.fontFamilyCode }} ellipsis title={repo}>
                      {repo}
                    </Text>
                    <Input
                      placeholder={addRepoDetails.get(repo)?.defaultBranch ?? '无法识别，请手动填写'}
                      value={branchByRepo[repo] ?? addRepoDetails.get(repo)?.defaultBranch ?? ''}
                      onChange={(e: ChangeEvent<HTMLInputElement>) => setBranchByRepo((prev) => ({ ...prev, [repo]: e.target.value }))}
                      style={{ width: 180 }}
                    />
                    <Input
                      aria-label={`${repo} target path`}
                      placeholder={`./${repo}`}
                      value={targetPathByRepo[repo] ?? `./${repo}`}
                      onChange={(e: ChangeEvent<HTMLInputElement>) => setTargetPathByRepo((prev) => ({ ...prev, [repo]: e.target.value }))}
                      style={{ width: 260 }}
                    />
                  </Space>
                ))}
              </Space>
            </Form.Item>
          )}
        </Form>
      </Modal>
      <Modal
        open={missingTemplateRepos.length > 0}
        title="当前开发机缺少模板仓库"
        okText="前往开发机配置"
        cancelText="取消"
        onOk={goToMissingRepoConfig}
        onCancel={() => setMissingTemplateRepos([])}
        destroyOnClose
      >
        <Text type="secondary">仓库模板中的以下仓库尚未添加到当前开发机：</Text>
        <div
          style={{
            marginTop: space[3],
            padding: `${space[2]}px ${space[3]}px`,
            border: `1px solid ${s.borderSecondary}`,
            borderRadius: radius.md,
            background: s.bgBase,
          }}
        >
          <Space direction="vertical" size={space[1]} style={{ width: '100%' }}>
            {missingTemplateRepos.map((repo) => (
              <Text key={`${repo.name}:${repo.url ?? ''}`} style={{ fontFamily: typography.fontFamilyCode }}>
                {repo.name}
              </Text>
            ))}
          </Space>
        </div>
      </Modal>
    </div>
  );
}

// 成功状态静默，警告与错误用状态点提示；进行中保留文字反馈。
function TaskStatusTag({ status }: { status: string }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  if (status === 'ready') return null;
  const error = status === 'delete_failed' ? '删除失败'
    : status === 'setup_failed' ? '初始化失败'
    : status === 'failed' ? '失败' : null;
  const label = status === 'ready_with_warnings' ? '初始化警告' : error;
  if (label) {
    return <Tooltip title={label}>
      <span role="img" aria-label={label} style={{
        display: 'inline-block', width: 6, height: 6, borderRadius: '50%', flexShrink: 0,
        background: error ? s.colorError : s.colorWarningFill,
      }} />
    </Tooltip>;
  }
  if (status === 'deleting') return <BusinessTag type="neutral">删除中</BusinessTag>;
  if (status === 'preparing') return <BusinessTag type="neutral">初始化中</BusinessTag>;
  return <BusinessTag type="neutral">创建中</BusinessTag>;
}
