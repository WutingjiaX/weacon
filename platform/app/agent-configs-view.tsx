'use client';

import CodeMirror from '@uiw/react-codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import {
  DeleteOutlined,
  DownloadOutlined,
  DownOutlined,
  EditOutlined,
  FileMarkdownOutlined,
  FileOutlined,
  FolderOutlined,
  FormOutlined,
  ImportOutlined,
  LinkOutlined,
  LockOutlined,
  MenuOutlined,
  MessageOutlined,
  MoreOutlined,
  PlusOutlined,
  SaveOutlined,
  SearchOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { App, Button, Dropdown, Empty, Flex, Form, Input, Modal, Select, Space, Spin, Tag, Tooltip, Tree, Typography, type MenuProps } from 'antd';
import type { DataNode } from 'antd/es/tree';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShellHeader } from './(shell)/ShellContext';
import { withBase } from './lib/basePath';
import { DeleteAgentConfigButton } from './components/DeleteAgentConfigButton';
import { AgentConfigName } from './components/AgentConfigName';
import { AgentProviderIcon } from './components/AgentProviderIcon';
import { AgentConversations } from './components/agent-configs/AgentConversations';
import { AgentSnapshotImport } from './components/agent-configs/AgentSnapshotImport';
import { AgentDispatchFields, workspaceBindingComplete, type AgentDispatchValues } from './components/agent-configs/AgentDispatchFields';
import { useAgentConfigList } from './components/agent-configs/useAgentConfigList';
import { useScopedConfirm } from './components/agent-configs/useScopedConfirm';
import { useAgentConfigTransfers } from './components/agent-configs/useAgentConfigTransfers';
import { buildSkillTree, cloneDraft, displayTime, isFormValidationError, skillKey, skillPathConflict, type Draft, type UserAgentConfig } from './lib/agentConfigEditor';
import type { AgentConfigSummary } from '../module/agent-configs/types';
import { canManageTeamAgent, sameBoundWorkspace } from '../module/agent-configs/types';
import { CHAT_PROVIDERS, DEFAULT_AGENT_PROVIDER, providerLabel, type ChatProvider } from '../module/tasks/providers';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { agentAssetFiles, assetBytes, assetFromBytes, safeAssetPath, validateAssetBundle } from './lib/agentAssets';
import { parseAgentZip } from './lib/agentZip.mjs';
import { readRightPanelTab, requestRightPanel } from './lib/rightPanelPreferences';
import { BEFORE_TEAM_SCOPE_CHANGE_EVENT, type BeforeTeamScopeChangeDetail, BEFORE_SHELL_NAVIGATION_EVENT, type BeforeShellNavigationDetail } from './nav';
import { useTheme } from '@/theme/ThemeProvider';
import { space } from '@/theme/tokens';
import styles from './agent-configs-view.module.css';

const { Text } = Typography;
const AGENTS_PATH = 'AGENTS.md';
const textExtensions = [EditorView.lineWrapping, EditorView.contentAttributes.of({ 'aria-label': '文件内容' })];
const markdownExtensions = [...textExtensions, markdown()];

type AgentScope = 'personal' | 'team';
const personalApi = '/api/user/agent-configs';
const providerOptions = CHAT_PROVIDERS.map((value) => ({ value, label: providerLabel(value) }));
function agentKey(agent: Pick<UserAgentConfig, 'scope' | 'teamId' | 'id'>): string {
  return agent.scope === 'team' ? `team:${agent.teamId}:${agent.id}` : `personal:${agent.id}`;
}

function normalizeAgent(agent: UserAgentConfig, scope: AgentScope, teamId?: number): UserAgentConfig {
  return { ...agent, scope, ...(scope === 'team' ? { teamId } : {}) };
}

function summarizeAgent(agent: UserAgentConfig): AgentConfigSummary {
  const { id, teamId, name, description, updatedAt, updatedBy, revision, readonly, sourceName } = agent;
  return { id, teamId, name, description, updatedAt, updatedBy, revision, readonly, sourceName,
    scope: agent.scope ?? 'personal', defaultProvider: agent.defaultProvider ?? DEFAULT_AGENT_PROVIDER };
}

function highlightAgentName(name: string, term: string) {
  const start = term ? name.toLowerCase().indexOf(term) : -1;
  if (start < 0) return name;
  const end = start + term.length;
  return <>{name.slice(0, start)}<mark className={styles.searchMatch}>{name.slice(start, end)}</mark>{name.slice(end)}</>;
}

function AgentManagementMenu({ items }: { items: MenuProps['items'] }) {
  const [open, setOpen] = useState(false);
  return (
    <Dropdown autoFocus open={open} onOpenChange={setOpen} trigger={['click']} placement="bottomRight" menu={{ items }}>
      <Button icon={<MoreOutlined />} aria-haspopup="menu" aria-expanded={open}>更多操作</Button>
    </Dropdown>
  );
}

export default function AgentConfigsView() {
  return <AgentConfigEditor />;
}

function AgentConfigEditor() {
  const { selectedTeam, scope: teamSpaceScope, scopeReady, loading: teamsLoading } = useTeamSpace();
  const teamId = selectedTeam?.id;
  const teamIdRef = useRef(teamId);
  teamIdRef.current = teamId;
  const teamApi = teamId ? `/api/teams/${teamId}/agent-configs` : null;
  const teamContextLoading = scopeReady === false || (!selectedTeam && teamsLoading);
  const teamContextUnavailable = !selectedTeam && teamSpaceScope?.kind === 'team';
  const canWriteTeam = canManageTeamAgent(selectedTeam?.my_role) && !selectedTeam?.archived_at;
  const personalList = useAgentConfigList(personalApi);
  const teamList = useAgentConfigList(teamApi);
  const { message } = App.useApp();
  const confirm = useScopedConfirm();
  const router = useRouter();
  const { mode } = useTheme();
  const [createForm] = Form.useForm<{ name: string; description?: string; defaultProvider: ChatProvider; dispatchSettings?: AgentDispatchValues }>();
  const [fileForm] = Form.useForm<{ path: string }>();
  const assetUploadInput = useRef<HTMLInputElement>(null);
  const assetUploadGeneration = useRef(0);
  const [assetUploading, setAssetUploading] = useState(false);
  const overwriteZipInput = useRef<HTMLInputElement>(null);
  const [agentSearch, setAgentSearch] = useState('');
  const searchTerm = agentSearch.trim().toLowerCase();
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerButton = useRef<HTMLButtonElement>(null);
  const activeListRow = useRef<HTMLButtonElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef(selectedId);
  const [detail, setDetail] = useState<UserAgentConfig | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailRetry, setDetailRetry] = useState(0);
  const detailRequest = useRef<AbortController | null>(null);
  const [selectedPath, setSelectedPath] = useState(AGENTS_PATH);
  const [filesOpen, setFilesOpen] = useState(false);
  const filesButton = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { activeListRow.current?.scrollIntoView({ block: 'nearest' }); }, [selectedId, pickerOpen]);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const createRequestId = useRef('');
  const [createScope, setCreateScope] = useState<AgentScope | null>(null);
  const [fileOpen, setFileOpen] = useState(false);
  const [fileMode, setFileMode] = useState<'create' | 'move'>('create');
  const [editing, setEditing] = useState(false);

  const updateSelectedId = useCallback((id: string | null) => {
    const url = new URL(window.location.href);
    const parts = id?.split(':') ?? [];
    if (!parts.length) url.searchParams.delete('agentId');
    else url.searchParams.set('agentId', parts.at(-1)!);
    if (parts[0] === 'team') {
      url.searchParams.set('scope', 'team');
      url.searchParams.set('teamId', parts[1]);
    } else {
      url.searchParams.delete('scope');
      url.searchParams.delete('teamId');
    }
    if (url.href !== window.location.href) {
      window.history.replaceState(window.history.state, '', url.href);
    }
    if (selectedIdRef.current === id) return;
    assetUploadGeneration.current++;
    detailRequest.current?.abort();
    selectedIdRef.current = id;
    setSelectedId(id);
    setDetail(null);
    setDetailError(null);
    setDraft(null);
    setSelectedPath(AGENTS_PATH);
    setFilesOpen(false);
    setFileOpen(false);
    setEditing(false);
  }, []);

  const selectedSummary = (selectedId?.startsWith('team:') ? teamList.entries : personalList.entries)
    .find((entry) => agentKey(entry) === selectedId);
  const detailKey = detail ? agentKey(detail) : null;
  const selectedAgent = selectedSummary && detailKey === selectedId ? detail : null;
  const scope = selectedSummary?.scope ?? 'personal';
  const apiBase = scope === 'team' ? teamApi : personalApi;
  const detailApi = selectedSummary && apiBase ? `${apiBase}/${selectedSummary.id}` : null;
  useShellHeader({
    title: 'Agent 管理',
    fullBleed: true,
    rightPanel: detailApi ? <AgentConversations key={detailApi} detailApi={detailApi} /> : null,
  }, [detailApi]);
  const detailTeamId = scope === 'team' ? teamId : undefined;
  const canWrite = scope === 'personal' || (canWriteTeam && !selectedSummary?.readonly && !selectedAgent?.readonly);
  const dirty = useMemo(() => Boolean(selectedAgent && draft && (
    draft.description !== selectedAgent.description || draft.defaultProvider !== (selectedAgent.defaultProvider ?? DEFAULT_AGENT_PROVIDER) || draft.agentsMd !== selectedAgent.agentsMd || JSON.stringify(draft.files) !== JSON.stringify(agentAssetFiles(selectedAgent))
    || draft.repositoryTemplate?.id !== selectedAgent.repositoryTemplate?.id
    || JSON.stringify(draft.devboxIds ?? []) !== JSON.stringify(selectedAgent.devboxIds ?? [])
    || !sameBoundWorkspace(draft.boundWorkspace, selectedAgent.boundWorkspace)
  )), [selectedAgent, draft]);

  useEffect(() => {
    if (selectedIdRef.current !== selectedId || selectedSummary) return;
    const query = new URL(window.location.href).searchParams;
    const requestedId = query.get('agentId');
    const requestedTeamId = query.get('teamId');
    const wantsTeam = query.get('scope') === 'team';
    if (wantsTeam && (teamContextLoading || teamContextUnavailable)) return;
    const useTeam = wantsTeam && teamId !== undefined && (!requestedTeamId || requestedTeamId === String(teamId));
    const preferred = useTeam ? teamList : personalList;
    if (preferred.loading || (requestedId && preferred.error && (!wantsTeam || useTeam))) return;

    const itemId = !wantsTeam || useTeam ? requestedId : null;
    const entry = preferred.entries.find((candidate) => String(candidate.id) === itemId)
      ?? preferred.entries[0] ?? (useTeam ? personalList.entries[0] : teamList.entries[0]);
    if (entry) {
      updateSelectedId(agentKey(entry));
    } else if (!personalList.loading && !teamList.loading && !teamContextLoading && !personalList.error && !teamList.error) {
      updateSelectedId(null);
    }
  }, [selectedId, selectedSummary, personalList.entries, personalList.loading, personalList.error,
    teamList.entries, teamList.loading, teamList.error, teamId, teamContextLoading, teamContextUnavailable, updateSelectedId]);

  useEffect(() => {
    if (!detailApi) {
      if (detailKey) {
        assetUploadGeneration.current++;
        setDetail(null);
        setDraft(null);
        setSelectedPath(AGENTS_PATH);
        setFileOpen(false);
        setEditing(false);
      }
      if (selectedIdRef.current === selectedId) setDetailError(null);
      return;
    }
    if (detailKey === selectedId || selectedIdRef.current !== selectedId) return;
    const controller = new AbortController();
    detailRequest.current = controller;
    const isCurrent = () => !controller.signal.aborted && selectedIdRef.current === selectedId
      && (scope === 'personal' || teamIdRef.current === detailTeamId);
    void (async () => {
      try {
        const response = await fetch(withBase(detailApi), { cache: 'no-store', signal: controller.signal });
        const body = await response.json() as { ok?: boolean; agent?: UserAgentConfig; error?: string };
        if (!response.ok || !body.ok || !body.agent) throw new Error(body.error || '加载 Agent 详情失败');
        if (!isCurrent()) return;
        const agent = normalizeAgent(body.agent, scope, detailTeamId);
        if (agentKey(agent) !== selectedId) throw new Error('加载 Agent 详情失败');
        const loadedDraft = cloneDraft(agent);
        setDetail(agent);
        setDraft(loadedDraft);
      } catch (error) {
        if (isCurrent()) setDetailError(error instanceof Error ? error.message : String(error));
      } finally {
        if (detailRequest.current === controller) detailRequest.current = null;
      }
    })();
    return () => controller.abort();
  }, [detailApi, detailKey, detailRetry, selectedId, scope, detailTeamId]);

  const { update: updatePersonalList } = personalList;
  const { update: updateTeamList } = teamList;
  const syncDetail = useCallback((agent: UserAgentConfig) => {
    const updateList = agent.scope === 'team' ? updateTeamList : updatePersonalList;
    updateList(agent.id, summarizeAgent(agent));
    detailRequest.current?.abort();
    setDetail(agent);
    setDetailError(null);
  }, [updatePersonalList, updateTeamList]);

  const selectSavedAgent = useCallback((raw: UserAgentConfig, target: AgentScope, targetTeamId?: number) => {
    if (target === 'team' && (!targetTeamId || teamIdRef.current !== targetTeamId)) return;
    const agent = normalizeAgent(raw, target, targetTeamId);
    setAgentSearch('');
    setPickerOpen(false);
    updateSelectedId(agentKey(agent));
    syncDetail(agent);
    setDraft(cloneDraft(agent));
    setSelectedPath(AGENTS_PATH);
    setEditing(false);
  }, [updateSelectedId, syncDetail]);

  const isCurrentAgent = useCallback((agent: UserAgentConfig) => alive.current && selectedIdRef.current === agentKey(agent)
    && (agent.scope !== 'team' || agent.teamId === teamIdRef.current), []);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!dirty) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  useEffect(() => {
    const guardNavigation = (rawEvent: Event) => {
      if (!dirty) return;
      const event = rawEvent as CustomEvent<BeforeShellNavigationDetail>;
      event.preventDefault();
      confirm({
        title: '放弃未保存的修改？',
        content: '离开 Agent 管理后，当前修改将丢失。',
        okText: '放弃并离开',
        cancelText: '取消',
        onOk: () => router.push(event.detail.path),
      });
    };
    window.addEventListener(BEFORE_SHELL_NAVIGATION_EVENT, guardNavigation);
    return () => window.removeEventListener(BEFORE_SHELL_NAVIGATION_EVENT, guardNavigation);
  }, [dirty, confirm, router]);

  useEffect(() => {
    const guard = (raw: Event) => {
      if (creating || saving) { raw.preventDefault(); return; }
      if (!dirty || scope !== 'team') return;
      const event = raw as CustomEvent<BeforeTeamScopeChangeDetail>;
      event.preventDefault();
      confirm({ title: '放弃未保存的修改？', content: '切换团队空间后，当前修改将丢失。', okText: '放弃并切换', cancelText: '取消', onOk: event.detail.proceed });
    };
    window.addEventListener(BEFORE_TEAM_SCOPE_CHANGE_EVENT, guard);
    return () => window.removeEventListener(BEFORE_TEAM_SCOPE_CHANGE_EVENT, guard);
  }, [scope, dirty, confirm, creating, saving]);

  const selectAgent = useCallback((id: string) => {
    if (saving) return;
    const switchTo = () => {
      if (id !== selectedId) updateSelectedId(id);
      setPickerOpen(false);
      if (pickerOpen) pickerButton.current?.focus();
    };
    if (id === selectedId || !dirty) { switchTo(); return; }
    confirm({ title: '放弃未保存的修改？', content: '切换 Agent 后，当前修改将丢失。', okText: '放弃并切换', cancelText: '取消', onOk: switchTo });
  }, [dirty, confirm, selectedId, saving, pickerOpen, updateSelectedId]);

  const onAgentDeleted = useCallback((id: number) => {
    if (!selectedAgent || selectedAgent.id !== id || !isCurrentAgent(selectedAgent)) return;
    const list = scope === 'team' ? teamList : personalList;
    const otherList = scope === 'team' ? personalList : teamList;
    list.update(id, null);
    const fallback = list.entries.find((agent) => agent.id !== id) ?? otherList.entries[0];
    updateSelectedId(fallback ? agentKey(fallback) : null);
  }, [personalList, teamList, scope, selectedAgent, isCurrentAgent, updateSelectedId]);

  const createAgent = useCallback(async () => {
    try {
      const { dispatchSettings, ...values } = await createForm.validateFields();
      const targetApi = createScope === 'team' ? teamApi : personalApi;
      if (!alive.current || !createScope || !targetApi || (createScope === 'team' && !canWriteTeam)) return;
      // A hidden pool from switching modes must not grant access to another private DevBox.
      const settings = createScope === 'team' && dispatchSettings?.boundWorkspace
        ? { boundWorkspace: dispatchSettings.boundWorkspace } : dispatchSettings;
      setCreating(true);
      const response = await fetch(withBase(targetApi), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...values, ...settings, requestId: createRequestId.current }),
      });
      const body = await response.json() as { ok?: boolean; agent?: UserAgentConfig; error?: string };
      if (!response.ok || !body.ok || !body.agent) throw new Error(body.error || '创建 Agent 失败');
      if (!alive.current) return;
      selectSavedAgent(body.agent, createScope, teamId);
      setCreateScope(null);
      createForm.resetFields();
      message.success('Agent 已创建');
    } catch (error) {
      if (!isFormValidationError(error)) message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCreating(false);
    }
  }, [teamApi, teamId, canWriteTeam, createScope, createForm, message, selectSavedAgent]);

  const beginCreate = useCallback((target: AgentScope) => {
    createRequestId.current = crypto.randomUUID();
    if (!dirty) { setCreateScope(target); return; }
    confirm({
      title: '放弃未保存的修改？',
      content: '创建成功后将自动切换到新 Agent，当前修改会丢失。',
      okText: '放弃并新增',
      cancelText: '取消',
      onOk: () => setCreateScope(target),
    });
  }, [dirty, confirm]);

  const overwriteFromZip = useCallback(async (file: File) => {
    if (!canWrite || !selectedAgent || !draft || selectedAgent.readonly) return;
    try {
      const files = await parseAgentZip(file);
      if (!isCurrentAgent(selectedAgent)) return;
      confirm({
        title: '用 ZIP 覆盖当前 Agent？',
        content: `将用 ${file.name} 中的 AGENTS.md 和全部文件资产覆盖当前配置。`,
        okText: '覆盖并保存', cancelText: '取消', okButtonProps: { danger: true },
        onOk: async () => {
          if (!isCurrentAgent(selectedAgent)) return;
          setSaving(true);
          try {
            const response = await fetch(withBase(`${apiBase}/${selectedAgent.id}`), {
              method: 'PUT', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ agentsMd: files.agentsMd, files: files.files, expectedUpdatedAt: selectedAgent.updatedAt, expectedVersion: selectedAgent.version }),
            });
            const body = await response.json() as { ok?: boolean; agent?: UserAgentConfig; error?: string };
            if (!response.ok || !body.ok || !body.agent) throw new Error(body.error || '覆盖导入失败');
            if (!isCurrentAgent(selectedAgent)) return;
            syncDetail(normalizeAgent(body.agent, scope, detailTeamId));
            setDraft(cloneDraft(body.agent));
            setSelectedPath(AGENTS_PATH);
            setEditing(false);
            message.success('已从 ZIP 覆盖并保存，后续新会话将使用新配置');
          } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
            throw error;
          } finally {
            setSaving(false);
          }
        },
      });
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      if (overwriteZipInput.current) overwriteZipInput.current.value = '';
    }
  }, [apiBase, canWrite, draft, message, confirm, scope, detailTeamId, selectedAgent, isCurrentAgent, syncDetail]);

  const personalReady = !personalList.loading && !personalList.error;
  const teamReady = Boolean(teamApi) && !teamList.loading && !teamList.error;
  const personalTransfers = useAgentConfigTransfers({ scope: 'personal', apiBase: personalApi, canWrite: personalReady, selectedAgent: scope === 'personal' ? selectedAgent : null, dirty, saving, onImported: (agent) => selectSavedAgent(agent, 'personal') });
  const teamTransfers = useAgentConfigTransfers({ scope: 'team', apiBase: teamApi, canWrite: canWriteTeam && teamReady, selectedAgent: scope === 'team' ? selectedAgent : null, dirty, saving, onImported: (agent) => selectSavedAgent(agent, 'team', teamId) });
  const transfers = scope === 'team' ? teamTransfers : personalTransfers;

  const saveName = async (name: string) => {
    if (!canWrite || !selectedAgent || selectedAgent.readonly || saving) return false;
    setSaving(true);
    try {
      const response = await fetch(withBase(`${apiBase}/${selectedAgent.id}`), {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, expectedUpdatedAt: selectedAgent.updatedAt, expectedVersion: selectedAgent.version }),
      });
      const body = await response.json() as { ok?: boolean; agent?: UserAgentConfig; error?: string };
      if (!response.ok || !body.ok || !body.agent) throw new Error(body.error || '保存 Agent 名称失败');
      if (!isCurrentAgent(selectedAgent)) return false;
      syncDetail(normalizeAgent(body.agent, scope, detailTeamId));
      message.success('Agent 名称已更新');
      return true;
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const save = useCallback(async () => {
    if (!canWrite || !selectedAgent || !draft || selectedAgent.readonly) return;
    setSaving(true);
    try {
      const { description, defaultProvider, repositoryTemplate, devboxIds, boundWorkspace, ...files } = draft;
      const response = await fetch(withBase(`${apiBase}/${selectedAgent.id}`), {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...files,
          ...(description !== selectedAgent.description ? { description } : {}),
          ...(defaultProvider !== (selectedAgent.defaultProvider ?? DEFAULT_AGENT_PROVIDER) ? { defaultProvider } : {}),
          ...(repositoryTemplate?.id !== selectedAgent.repositoryTemplate?.id ? { repositoryTemplate } : {}),
          ...(!(scope === 'team' && boundWorkspace) && JSON.stringify(devboxIds ?? []) !== JSON.stringify(selectedAgent.devboxIds ?? []) ? { devboxIds } : {}),
          ...(!sameBoundWorkspace(boundWorkspace, selectedAgent.boundWorkspace) ? { boundWorkspace } : {}),
          expectedUpdatedAt: selectedAgent.updatedAt, expectedVersion: selectedAgent.version }),
      });
      const body = await response.json() as { ok?: boolean; agent?: UserAgentConfig; error?: string };
      if (!response.ok || !body.ok || !body.agent) throw new Error(body.error || '保存 Agent 失败');
      if (!isCurrentAgent(selectedAgent)) return;
      syncDetail(normalizeAgent(body.agent, scope, detailTeamId));
      setDraft(cloneDraft(body.agent));
      setEditing(false);
      message.success('Agent 配置已保存');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }, [apiBase, canWrite, draft, message, scope, detailTeamId, selectedAgent, isCurrentAgent, syncDetail]);

  const addSkillFile = useCallback(async () => {
    if (saving || assetUploading || !canWrite || !draft || selectedAgent?.readonly) return;
    try {
      const { path: rawPath } = await fileForm.validateFields();
      const path = safeAssetPath(rawPath.trim());
      if (path === AGENTS_PATH) throw new Error('根 AGENTS.md 为入口，请直接编辑，不能覆盖或移动其他文件到此处');
      if (!path || path.length > 1024 || path.startsWith('/') || path.includes('\\') || path.includes('\0')
        || path.split('/').some((part) => !part || part === '.' || part === '..')) {
        message.error('请输入有效的相对文件路径');
        return;
      }
      const oldPath = fileMode === 'move' ? selectedPath : null;
      const otherFiles = draft.files.filter((file) => file.path !== oldPath);
      if (otherFiles.some((file) => file.path === path)) {
        message.error('该文件已存在');
        return;
      }
      const conflict = skillPathConflict([AGENTS_PATH, ...otherFiles.map((file) => file.path)], path);
      if (conflict) {
        message.error(`文件路径与 ${conflict} 的文件/目录层级冲突`);
        return;
      }
      setDraft({ ...draft, files: oldPath ? draft.files.map((file) => file.path === oldPath ? { ...file, path } : file) : [...draft.files, { path, content: '' }] });
      setSelectedPath(skillKey(path));
      setFileOpen(false);
      fileForm.resetFields();
    } catch (error) {
      if (!isFormValidationError(error)) message.error(error instanceof Error ? error.message : String(error));
    }
  }, [canWrite, draft, fileForm, fileMode, message, saving, assetUploading, selectedAgent?.readonly, selectedPath]);

  const deleteSelectedFile = useCallback(() => {
    if (saving || assetUploading || !canWrite || !draft || selectedAgent?.readonly || selectedPath === AGENTS_PATH) return;
    const path = selectedPath;
    if (!draft.files.some((file) => file.path === path)) return;
    confirm({
      title: '删除文件？', content: path, okText: '删除', okButtonProps: { danger: true }, cancelText: '取消',
      onOk: () => { setDraft({ ...draft, files: draft.files.filter((file) => file.path !== path) }); setSelectedPath(AGENTS_PATH); },
    });
  }, [canWrite, draft, confirm, saving, assetUploading, selectedAgent?.readonly, selectedPath]);

  const selectedSkillPath = selectedPath !== AGENTS_PATH ? selectedPath : null;
  const selectedFile = selectedSkillPath ? draft?.files.find((file) => file.path === selectedSkillPath) ?? null : null;
  const editorValue = selectedPath === AGENTS_PATH ? draft?.agentsMd ?? '' : selectedFile?.content ?? '';
  const treeData = useMemo<DataNode[]>(() => [
    { key: AGENTS_PATH, title: AGENTS_PATH, icon: <FileMarkdownOutlined />, isLeaf: true },
    ...buildSkillTree(draft?.files ?? []),
  ], [draft?.files]);

  const updateEditor = useCallback((content: string) => {
    if (!editing || !draft || saving || assetUploading || !canWrite || selectedAgent?.readonly) return;
    if (selectedPath === AGENTS_PATH) { setDraft({ ...draft, agentsMd: content }); return; }
    if (!selectedSkillPath) return;
    setDraft({ ...draft, files: draft.files.map((file) => file.path === selectedSkillPath ? { ...file, content } : file) });
  }, [editing, canWrite, draft, saving, assetUploading, selectedAgent?.readonly, selectedPath, selectedSkillPath]);

  const uploadAssets = async (uploads: File[]) => {
    if (!draft || !selectedAgent || !editing || !canWrite || selectedAgent.readonly || saving || assetUploading) return;
    const configId = agentKey(selectedAgent);
    const generation = assetUploadGeneration.current;
    const prefix = selectedSkillPath?.includes('/') ? selectedSkillPath.slice(0, selectedSkillPath.lastIndexOf('/') + 1) : '';
    setAssetUploading(true);
    try {
      let agentsMd = draft.agentsMd;
      const files = new Map(draft.files.map((file) => [file.path, file]));
      let totalBytes = draft.files.reduce((total, file) => total + assetBytes(file).length, 0);
      for (const upload of uploads) {
        if (upload.size > 10 * 1024 * 1024) throw new Error(`文件不能超过 10 MiB：${upload.name}`);
        const filePath = safeAssetPath(`${prefix}${upload.name}`);
        if (filePath !== AGENTS_PATH) {
          const previous = files.get(filePath);
          totalBytes += upload.size - (previous ? assetBytes(previous).length : 0);
          if (totalBytes > 50 * 1024 * 1024 || (!previous && files.size >= 2000)) throw new Error('资产最多 2000 个文件，合计不能超过 50 MiB');
        }
        const bytes = new Uint8Array(await upload.arrayBuffer());
        if (filePath === AGENTS_PATH) agentsMd = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        else files.set(filePath, assetFromBytes(filePath, bytes));
      }
      const valid = validateAssetBundle(agentsMd, [...files.values()]);
      if (!alive.current || selectedIdRef.current !== configId || generation !== assetUploadGeneration.current) return;
      setDraft({ ...draft, agentsMd: valid.agentsMd, files: valid.files });
    } catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
    finally { if (alive.current) setAssetUploading(false); }
  };
  const downloadSelected = () => {
    if (!draft) return;
    const bytes = selectedPath === AGENTS_PATH ? new TextEncoder().encode(draft.agentsMd) : selectedFile ? assetBytes(selectedFile) : null;
    if (!bytes) return;
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' }));
    const link = document.createElement('a'); link.href = url; link.download = selectedPath.split('/').pop()!; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const cancelEditing = () => {
    if (!selectedAgent || saving || assetUploading) return;
    const discard = () => {
      const savedDraft = cloneDraft(selectedAgent);
      setDraft(savedDraft);
      if (selectedPath !== AGENTS_PATH && !savedDraft.files.some((file) => file.path === selectedPath)) {
        setSelectedPath(AGENTS_PATH);
      }
      setEditing(false);
    };
    if (dirty) {
      confirm({ title: '放弃未保存的修改？', okText: '放弃修改', cancelText: '继续编辑', onOk: discard });
    } else {
      discard();
    }
  };

  const renderManagementMenu = (deleteItem?: NonNullable<MenuProps['items']>[number]) => {
    if (!selectedAgent || !apiBase) return null;
    const items = [...transfers.selectedItems];
    if (canWrite && !selectedAgent.readonly) {
      items.push({ key: 'overwrite', label: '导入覆盖 ZIP', icon: <UploadOutlined />,
        disabled: saving || assetUploading || transfers.busy, onClick: () => overwriteZipInput.current?.click() });
    }
    const renderMenu = (snapshotItem?: NonNullable<MenuProps['items']>[number]) => (
      <AgentManagementMenu items={[
        ...items,
        ...(snapshotItem ? [snapshotItem] : []),
        ...(deleteItem ? [{ type: 'divider' as const }, deleteItem] : []),
      ]} />
    );
    return scope === 'personal' ? <AgentSnapshotImport source={selectedAgent}
      disabled={dirty || saving || transfers.busy} onImported={() => undefined}
      renderTrigger={(onClick, disabled) => renderMenu({
        key: 'snapshot', label: '导入到团队', icon: <ImportOutlined />, disabled, onClick,
      })} /> : renderMenu();
  };

  const currentProvider = draft?.defaultProvider ?? selectedSummary?.defaultProvider ?? DEFAULT_AGENT_PROVIDER;
  const canEdit = selectedAgent && canWrite && !selectedAgent.readonly;
  const fileControlsDisabled = saving || assetUploading || !canEdit;
  const detailReadonly = !canWrite || selectedSummary?.readonly || selectedAgent?.readonly;
  const selectedFilename = selectedPath.split('/').at(-1);
  const selectedDirectory = selectedPath.slice(0, selectedPath.lastIndexOf('/') + 1);

  return (
    <div className={styles.page}>
      <div className={styles.workspace}>
        <div className={styles.compactBar}>
          <Button ref={pickerButton} icon={<MenuOutlined />} type="text" aria-controls="agent-config-list"
            aria-expanded={pickerOpen} onClick={() => setPickerOpen((open) => !open)}>Agent 列表</Button>
        </div>
        <aside id="agent-config-list" aria-label="Agent 列表" className={styles.sidebar} data-open={pickerOpen}>
          <div className={styles.search}>
            <Input aria-label="搜索 Agent" placeholder="搜索 Agent" type="search" autoComplete="off" allowClear
              prefix={<SearchOutlined aria-hidden="true" className={styles.muted} />}
              value={agentSearch} onChange={(event) => setAgentSearch(event.target.value)} />
          </div>
          <div className={styles.groups}>
            {(['personal', 'team'] as const).map((group) => {
              const teamGroup = group === 'team';
              const list = teamGroup ? teamList : personalList;
              const loadingGroup = list.loading || (teamGroup && teamContextLoading);
              const groupTransfers = teamGroup ? teamTransfers : personalTransfers;
              const groupReady = teamGroup ? teamReady : personalReady;
              const groupTitle = teamGroup ? '团队 Agent' : '个人 Agent';
              const title = teamGroup && selectedTeam ? `${groupTitle} · ${selectedTeam.name}` : groupTitle;
              const entries = searchTerm ? list.entries.filter((agent) => agent.name.toLowerCase().includes(searchTerm)) : list.entries;
              return <section key={group} aria-label={title} className={styles.group}>
                <Flex align="center" justify="space-between" gap={space[2]} className={styles.groupHeader}>
                  <div className={styles.groupLabel}>
                    <h2 className={styles.groupTitle}>{groupTitle}</h2>
                    {teamGroup && selectedTeam ? <span className={styles.teamName} title={selectedTeam.name}>{selectedTeam.name}</span> : null}
                  </div>
                  {!teamGroup || canWriteTeam ? <Space size={space[1]} className={styles.groupActions}>
                    {groupTransfers.importButton}
                    <Button size="small" icon={<PlusOutlined />} disabled={!groupReady || saving || personalTransfers.busy || teamTransfers.busy} onClick={() => beginCreate(group)}>新增</Button>
                  </Space> : null}
                </Flex>
                {entries.length ? <ul className={styles.rows}>
                  {entries.map((agent) => {
                    const key = agentKey(agent);
                    const active = key === selectedId;
                    const provider = agent.defaultProvider ?? DEFAULT_AGENT_PROVIDER;
                    return <li key={key}>
                      <button type="button" className={`${styles.row} weacon-select-card`} ref={active ? activeListRow : undefined}
                        aria-current={active ? true : undefined} disabled={saving && !active} onClick={() => selectAgent(key)}>
                        <span className={styles.providerIcon}><AgentProviderIcon provider={provider} decorative size={16} /></span>
                        <span className={styles.rowContent}>
                          <span className={styles.rowTitle}>
                            <span className={styles.agentName} title={agent.name}>{highlightAgentName(agent.name, searchTerm)}</span>
                            {agent.readonly ? <span className={styles.readonly}><LockOutlined aria-hidden="true" />只读</span> : null}
                          </span>
                          <span className={styles.rowMetadata}>
                            <span>{providerLabel(provider)}</span>
                            <time dateTime={agent.updatedAt} title="更新时间">{displayTime(agent.updatedAt)}</time>
                          </span>
                        </span>
                      </button>
                    </li>;
                  })}
                </ul> : null}
                {loadingGroup ? <Flex justify="center" style={{ padding: space[3] }}><Spin size="small" /></Flex> : null}
                {list.error ? <Flex gap={space[2]} align="center" wrap role="alert" className={styles.listStatus}>
                  <Text type="danger">{list.error}</Text><Button size="small" onClick={list.retry}>重试</Button>
                </Flex> : null}
                {!entries.length && !loadingGroup && !list.error ? <div className={styles.listStatus} role="status">
                  <Text type="secondary">{teamGroup && !selectedTeam ? '请先选择团队空间' : list.entries.length ? '没有匹配的 Agent' : '暂无 Agent'}</Text>
                </div> : null}
              </section>;
            })}
          </div>
        </aside>

        <section aria-label="Agent 配置" className={styles.detail}>
          {selectedSummary ? <header className={styles.detailHeader}>
            <div className={styles.detailHeading}>
              <span className={styles.detailIcon}><AgentProviderIcon provider={currentProvider} size={24} decorative /></span>
              <div className={styles.identity}>
                <div className={styles.scopeLabel}>
                  <span>{scope === 'team' ? selectedTeam?.name ?? '团队 Agent' : '个人 Agent'}</span>
                  {detailReadonly ? <Tag icon={<LockOutlined />}>只读</Tag> : null}
                </div>
                <div className={styles.nameRow}>
                  {selectedAgent ? <AgentConfigName key={agentKey(selectedAgent)} name={selectedAgent.name}
                    className={styles.detailTitle} readonly={Boolean(detailReadonly)} saving={saving} onSave={saveName} />
                    : <h2 className={styles.detailTitle}>{selectedSummary.name}</h2>}
                </div>
              </div>
            </div>
            <div className={styles.detailActions}>
              <Button icon={<MessageOutlined />} onClick={() => requestRightPanel(readRightPanelTab())}>查看 Agent 对话</Button>
              {selectedAgent && draft ? <>
                <input ref={overwriteZipInput} type="file" accept=".zip,application/zip" hidden onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void overwriteFromZip(file);
                }} />
                {canWrite ? <DeleteAgentConfigButton key={agentKey(selectedAgent)} agent={selectedAgent}
                  apiBase={apiBase!} scope={scope} dirty={dirty} disabled={saving || assetUploading || transfers.busy}
                  onDeleted={onAgentDeleted} renderTrigger={(verb, disabled, onClick) => renderManagementMenu({
                    key: 'delete', label: `${verb} Agent`, icon: <DeleteOutlined />, danger: true, disabled, onClick,
                  })} /> : renderManagementMenu()}
                {editing ? <>
                  <Button type="text" disabled={saving || assetUploading} onClick={cancelEditing}>取消编辑</Button>
                  <Button type="primary" icon={<SaveOutlined />} loading={saving}
                    disabled={!dirty || fileControlsDisabled || !workspaceBindingComplete(draft ?? undefined)} onClick={() => void save()}>保存</Button>
                </> : canEdit ? <Button type="primary" icon={<EditOutlined />} onClick={() => setEditing(true)}>编辑</Button> : null}
              </> : null}
            </div>
            <div className={styles.detailMetadata}>
              <div className={styles.providerField}>
                <span className={styles.muted}>默认 AI Agent</span>
                {editing && draft ? <Select aria-label="默认 AI Agent" options={providerOptions} value={currentProvider}
                  disabled={fileControlsDisabled}
                  onChange={(defaultProvider: ChatProvider) => setDraft((current) => current && { ...current, defaultProvider })} />
                  : <strong>{providerLabel(currentProvider)}</strong>}
              </div>
              <span className={styles.detailUpdate}>
                更新于 <time dateTime={selectedSummary.updatedAt} className="weacon-tabular">{displayTime(selectedSummary.updatedAt)}</time>
              </span>
              {scope === 'team' && selectedSummary.updatedBy ? <span>修改人 {selectedSummary.updatedBy}</span> : null}
              {scope === 'team' && selectedSummary.revision != null ? <span>版本 {selectedSummary.revision}</span> : null}
              {scope === 'personal' && selectedSummary.readonly ? <span><LinkOutlined /> {`来自 ${selectedSummary.sourceName ?? '其他用户'}`}</span> : null}
              {dirty ? <span role="status" className={styles.unsaved}>未保存</span> : null}
            </div>
            {draft?.description !== undefined && <div className={styles.descriptionField}>
              <label htmlFor="agent-description" className={styles.muted}>描述</label>
              {editing ? <Input.TextArea id="agent-description" value={draft.description} autoSize={{ minRows: 2, maxRows: 4 }}
                maxLength={1000} disabled={fileControlsDisabled}
                onChange={(event) => setDraft((current) => current && { ...current, description: event.target.value })} />
                : <span className={styles.descriptionText}>{draft.description || '暂无描述'}</span>}
            </div>}
            {selectedAgent && draft && (selectedAgent.devboxIds !== undefined || editing) ? <AgentDispatchFields
              agentOnlyDevboxes={selectedAgent.agentOnlyDevboxes}
              teamId={detailTeamId} value={{ repositoryTemplate: draft.repositoryTemplate, devboxIds: draft.devboxIds, boundWorkspace: draft.boundWorkspace }}
              disabled={fileControlsDisabled} onChange={editing ? (settings) => setDraft((current) => current && { ...current, ...settings }) : undefined} /> : null}
          </header> : null}

          {selectedAgent && draft ? (
            <div className={styles.fileWorkspace}>
              <section aria-label="文件资源" className={styles.fileExplorer} data-open={filesOpen}>
                <div className={styles.fileToolbar}>
                  <h3 className={styles.fileHeading}>文件资源 <span className="weacon-tabular">{draft.files.length + 1}</span></h3>
                  <Button ref={filesButton} className={styles.fileToggle} type="text" icon={<FolderOutlined />}
                    aria-controls="agent-config-files" aria-expanded={filesOpen}
                    onClick={() => setFilesOpen((open) => !open)}>文件资源 <DownOutlined /></Button>
                  {editing ? <Flex gap={space[1]} className={styles.fileActions}>
                    <input ref={assetUploadInput} type="file" multiple hidden onChange={(event) => {
                      const uploads = Array.from(event.target.files ?? []);
                      event.target.value = '';
                      if (uploads.length) void uploadAssets(uploads);
                    }} />
                    <Tooltip title="上传文件"><Button aria-label="上传文件" size="small" type="text" icon={<UploadOutlined />}
                      loading={assetUploading} disabled={fileControlsDisabled} onClick={() => assetUploadInput.current?.click()} /></Tooltip>
                    <Tooltip title="新增文件"><Button aria-label="新增文件" size="small" type="text" icon={<PlusOutlined />}
                      disabled={fileControlsDisabled} onClick={() => { setFileMode('create'); fileForm.resetFields(); setFileOpen(true); }} /></Tooltip>
                    <Tooltip title="移动或重命名文件"><Button aria-label="移动或重命名文件" size="small" type="text" icon={<FormOutlined />}
                      disabled={fileControlsDisabled || !selectedFile}
                      onClick={() => { setFileMode('move'); fileForm.setFieldsValue({ path: selectedSkillPath ?? '' }); setFileOpen(true); }} /></Tooltip>
                    <Tooltip title="删除文件"><Button aria-label="删除文件" size="small" type="text" danger icon={<DeleteOutlined />}
                      disabled={fileControlsDisabled || !selectedFile} onClick={deleteSelectedFile} /></Tooltip>
                  </Flex> : null}
                </div>
                <div id="agent-config-files" className={styles.fileTree}>
                  <Tree key={selectedId} showIcon blockNode defaultExpandAll treeData={treeData} selectedKeys={[selectedPath]}
                    onSelect={(_, { node }) => {
                      if (!node.isLeaf) return;
                      setSelectedPath(String(node.key));
                      setFilesOpen(false);
                      if (filesOpen) filesButton.current?.focus();
                    }} />
                </div>
              </section>

              <section aria-label="文件内容" className={styles.fileContent}>
                <div className={styles.fileToolbar}>
                  <div className={styles.filePath} title={selectedPath}>
                    {selectedPath.endsWith('.md') ? <FileMarkdownOutlined /> : <FileOutlined />}
                    {selectedDirectory ? <span className={styles.fileDirectory}>{selectedDirectory}</span> : null}
                    <span className={styles.filename}>{selectedFilename}</span>
                  </div>
                  <Tooltip title="下载当前文件"><Button type="text" size="small" icon={<DownloadOutlined />}
                    aria-label="下载当前文件" disabled={selectedPath !== AGENTS_PATH && !selectedFile} onClick={downloadSelected} /></Tooltip>
                </div>
                <div className={styles.editor}>
                  {selectedFile?.encoding === 'base64' ? (
                    <div className={styles.center}>
                      <FileOutlined className={styles.emptyIcon} />
                      <Text type="secondary">此文件为二进制资源。</Text>
                      <Button icon={<DownloadOutlined />} onClick={downloadSelected}>下载文件</Button>
                    </div>
                  ) : selectedPath === AGENTS_PATH || selectedFile ? (
                    <CodeMirror key={selectedPath} className={styles.code} value={editorValue} height="100%" theme={mode}
                      editable={editing && canWrite && !selectedAgent.readonly && !saving && !assetUploading}
                      readOnly={!editing || fileControlsDisabled}
                      extensions={selectedPath.endsWith('.md') ? markdownExtensions : textExtensions}
                      onChange={updateEditor} basicSetup={{ foldGutter: true, highlightActiveLine: editing, highlightActiveLineGutter: editing, lineNumbers: true }} />
                  ) : <div className={styles.center}><Empty description="请选择文件" image={Empty.PRESENTED_IMAGE_SIMPLE} /></div>}
                </div>
              </section>
            </div>
          ) : (
            <div className={styles.center}>
              {detailApi && detailError ? <>
                <Text role="alert" type="danger">{detailError}</Text>
                <Button onClick={() => { setDetailError(null); setDetailRetry((current) => current + 1); }}>重试</Button>
              </> : detailApi || (!selectedId && (personalList.loading || teamList.loading || teamContextLoading)) ? (
                <Spin aria-label="加载 Agent" />
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={personalList.entries.length || teamList.entries.length ? '请选择 Agent' : '暂无 Agent'}>
                  {personalReady && !personalList.entries.length && !teamList.entries.length ? (
                    <Button type="primary" icon={<PlusOutlined />} disabled={personalTransfers.busy || teamTransfers.busy}
                      onClick={() => beginCreate('personal')}>新增个人 Agent</Button>
                  ) : null}
                </Empty>
              )}
            </div>
          )}
        </section>
      </div>

      <Modal title={createScope === 'team' ? '新增团队 Agent' : '新增个人 Agent'} open={Boolean(createScope)} okText="确定" cancelText="取消" confirmLoading={creating} onOk={() => void createAgent()} onCancel={() => { if (!creating) { setCreateScope(null); createForm.resetFields(); } }} destroyOnClose>
        <Form form={createForm} layout="vertical" style={{ marginTop: space[4] }}>
          <Form.Item name="name" label="名称" rules={[{ required: true, whitespace: true, message: '请输入 Agent 名称' }, { max: 64, message: '最多 64 个字符' }]}><Input autoFocus placeholder="例如：Code Reviewer" /></Form.Item>
          <Form.Item name="defaultProvider" label="默认 AI Agent" rules={[{ required: true, message: '请选择默认 AI Agent' }]}><Select options={providerOptions} /></Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} maxLength={1000} placeholder="说明这个 Agent 适合处理哪些任务" />
          </Form.Item>
          {createScope ? <Form.Item name="dispatchSettings" rules={[{ validator: (_rule, value: AgentDispatchValues | undefined) => workspaceBindingComplete(value)
            ? Promise.resolve() : Promise.reject(new Error('请选择绑定工作区的 DevBox 和 Task')) }]}>
            <AgentDispatchFields teamId={createScope === 'team' ? teamId : undefined} disabled={creating} />
          </Form.Item> : null}
        </Form>
      </Modal>
      <Modal title={fileMode === 'move' ? '移动或重命名文件' : '新增文件'} open={fileOpen} okText={fileMode === 'move' ? '移动' : '创建'} cancelText="取消" onOk={() => void addSkillFile()} onCancel={() => { setFileOpen(false); fileForm.resetFields(); }} destroyOnClose>
        <Form form={fileForm} layout="vertical" style={{ marginTop: space[4] }}><Form.Item name="path" label="相对于 Agent 根目录的路径" rules={[{ required: true, whitespace: true, message: '请输入文件路径' }, { max: 1024, message: '最多 1024 个字符' }]}><Input autoFocus placeholder="wiki/overview.md 或 skills/my-skill/SKILL.md" onPressEnter={() => void addSkillFile()} /></Form.Item></Form>
      </Modal>
      {personalTransfers.modals}
      {teamTransfers.modals}
    </div>
  );
}
