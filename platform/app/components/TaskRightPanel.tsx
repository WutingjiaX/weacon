'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type Key, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import dynamic from 'next/dynamic';
import { Alert, App, Breadcrumb, Button, Collapse, Dropdown, Empty, Flex, Form, Input, Modal, Popover, Progress, Select, Spin, Tabs, Tooltip, Tree, Typography } from 'antd';
import type { DataNode } from 'antd/es/tree';
import type { InputRef } from 'antd';
import { CaretDownOutlined, CodeOutlined, DisconnectOutlined, DownloadOutlined, FileImageOutlined, FileMarkdownOutlined, FileOutlined, FileTextOutlined, FileZipOutlined, FolderOutlined, LayoutFilled, LayoutOutlined, LinkOutlined, PlusOutlined, ReloadOutlined, SearchOutlined, StopOutlined, SwapOutlined, VerticalAlignMiddleOutlined } from '@ant-design/icons';
import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import { addPathToCurrentChat } from '../lib/chatComposerEvents';
import { languageExtensionForPath } from '../lib/codeMirrorLanguage';
import { formatJson } from '../lib/formatJson';
import { setAnalyticsSurfaceItem, trackSurfaceItemSelected } from '../lib/analytics';
import { useIsMobile } from '../lib/useIsMobile';
import type { RequirementSummary, TeamSummary } from '@/module/teams/types';
import type { RequirementAssociationField } from '@/module/team-collaboration-config';
import type { ChatLineageNode } from '@/module/tasks/chat-lineage';
import { RequirementDetails } from './RequirementDetails';
import {
  OPEN_RIGHT_PANEL_EVENT,
  persistRightPanelTab,
  readRightPanelTab,
  type RightPanelRequest,
  type RightPanelTab,
} from '../lib/rightPanelPreferences';
import { BusinessTag, type BusinessTagType } from './BusinessTag';
import { ComposerMatchText } from './ComposerMatchText';
import { DevboxPorts } from './DevboxPorts';
import { TaskGit, type GitRepository } from './TaskGit';
import { TaskScripts } from './TaskScripts';
import { ChatSharing } from './ChatSharing';
import { TaskShell } from './TaskShell';
import { TaskTemporaryChatPanel } from './TaskTemporaryChatPanel';
import { ChatReadVisibilityProvider, useChatReadVisibility } from '../lib/NotificationContext';
import { ResizeHandle } from './ResizeHandle';
import { FileNameInput } from './FileNameInput';
import { filePreviewKind } from '../lib/filePreview';
import { FileResourceContent } from './FileResourceContent';
import { TaskFileCodeEditor } from './TaskFileCodeEditor';
import { FileTreeSearchControls } from './FileTreeSearchControls';
import { defaultSearchOptions, useFileTreeSearch } from './useFileTreeSearch';
import { mergeSearchTree, mergeDirectoryChildren, refreshDirectoryNodes, findTreeNode, ancestorPaths } from './fileTreeSearchModel';
import { readWorktreeDirectory, type WorktreeFileEntry as FileEntry } from './worktreeDirectory';

const ChatLineagePanel = dynamic(() => import('./ChatLineagePanel').then((module) => module.ChatLineagePanel), {
  ssr: false,
  loading: () => <Flex align="center" justify="center" style={{ height: '100%' }}><Spin /></Flex>,
});

const { Text } = Typography;
const FILE_PATH_PARAM = 'rightPanelFile';
const FILE_TREE_WIDTH = 220;
const FILE_TREE_MIN_WIDTH = 220;
const FILE_EDITOR_MIN_WIDTH = 260;
const FILE_TREE_HEIGHT = 240;
const FILE_TREE_MIN_HEIGHT = 180;
const FILE_EDITOR_MIN_HEIGHT = 180;
interface WorktreeMemoryState {
  taskId: string;
  expandedPaths: string[];
  selectedPath: string | null;
  selectedAbsolutePath?: string | null;
}
let worktreeMemoryState: WorktreeMemoryState | null = null;
const setTargetLine = StateEffect.define<number | null>();
const targetLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (decorations, transaction) => {
    let next = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setTargetLine)) continue;
      next = effect.value == null
        ? Decoration.none
        : Decoration.set([Decoration.line({ class: 'cm-worktree-target-line' }).range(effect.value)]);
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});
const targetLineTheme = EditorView.baseTheme({
  '.cm-worktree-target-line': { backgroundColor: 'var(--bx-color-accent-soft)' },
});
const targetLineExtensions = [targetLineField, targetLineTheme];

type PanelTab = RightPanelTab;

interface HookStep {
  id: string;
  executionKey: string;
  automationId: string;
  stepId: string;
  name: string;
  blocking: boolean;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';
  cwdRepo?: string;
  cwdPath?: string;
  timeoutSeconds?: number;
  command?: string;
  runId?: string;
  pid?: number;
  pgid?: number;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
  exitCode?: number | null;
  signal?: string | null;
}

interface HooksResponse {
  ok: boolean;
  automationSources?: string[];
  steps?: HookStep[];
  error?: string;
}

interface FileContentResponse {
  ok: boolean;
  path?: string;
  content?: string;
  size?: number;
  truncated?: boolean;
  binary?: boolean;
  readOnly?: boolean;
  editVersion?: string;
  textUpdates?: number;
  error?: string;
}

interface FileTreeNode extends DataNode {
  name: string;
  fileType: FileEntry['type'];
  path: string;
  children?: FileTreeNode[];
  symlinkTarget?: string;
  symlinkTargetType?: FileEntry['symlinkTargetType'];
  symlinkAccessible?: boolean;
  match?: boolean;
  highlightQuery?: string;
}

type GitTone = 'added' | 'modified' | 'deleted' | 'conflict';

interface GitPathTones {
  files: Map<string, GitTone>;
  directories: Map<string, GitTone>;
}

const GIT_TONE_PRIORITY: Record<GitTone, number> = {
  added: 1,
  modified: 2,
  deleted: 3,
  conflict: 4,
};

function gitToneFromStatus(status: string): GitTone {
  if (/^(AA|DD|AU|UA|DU|UD|UU)$/.test(status)) return 'conflict';
  if (status.includes('D')) return 'deleted';
  if (status === '??' || status.includes('A')) return 'added';
  return 'modified';
}

function mergeGitTone(current: GitTone | undefined, next: GitTone): GitTone {
  return !current || GIT_TONE_PRIORITY[next] > GIT_TONE_PRIORITY[current] ? next : current;
}

type GitStatusRepository = Pick<GitRepository, 'name' | 'workspacePath' | 'files'>;

interface GitStatusResponse {
  ok: boolean;
  repositories?: GitStatusRepository[];
  error?: string;
}

function gitPathTones(repositories: GitStatusRepository[]): GitPathTones {
  const files = new Map<string, GitTone>();
  const directories = new Map<string, GitTone>();
  for (const repo of repositories) {
    const root = (repo.workspacePath ?? repo.name).replace(/^\.\//, '').replace(/\/$/, '');
    for (const file of repo.files) {
      const path = [root, file.path].filter(Boolean).join('/');
      const tone = gitToneFromStatus(file.status);
      files.set(path, mergeGitTone(files.get(path), tone));
      const parts = path.split('/').slice(0, -1);
      for (let index = 0; index < parts.length; index += 1) {
        const directory = parts.slice(0, index + 1).join('/');
        directories.set(directory, mergeGitTone(directories.get(directory), tone));
      }
    }
  }
  return { files, directories };
}

function gitToneClassName(tone: GitTone | undefined): string | undefined {
  return tone ? `task-file-tone-${tone}` : undefined;
}

function fileTreeNodeTitle(node: Pick<FileTreeNode, 'name' | 'path' | 'fileType' | 'symlinkTarget' | 'symlinkAccessible' | 'match' | 'highlightQuery'>, tones: GitPathTones) {
  const tone = node.fileType === 'directory' ? tones.directories.get(node.path) : tones.files.get(node.path);
  const title = (
    <span className={node.fileType === 'directory' ? undefined : gitToneClassName(tone)}>
      {node.match && node.highlightQuery ? <ComposerMatchText value={node.name} query={node.highlightQuery} /> : node.name}
      {node.symlinkTarget ? <Text type="secondary"> → {node.symlinkTarget}</Text> : null}
    </span>
  );
  return node.fileType === 'symlink' ? (
    <Tooltip title={node.symlinkAccessible ? `链接到 ${node.symlinkTarget}` : '链接已断开或目标位于工作区外'}>{title}</Tooltip>
  ) : title;
}

const IMAGE_EXTENSIONS = new Set(['avif', 'bmp', 'gif', 'ico', 'jpeg', 'jpg', 'png', 'svg', 'webp']);
const CODE_EXTENSIONS = new Set(['c', 'cc', 'cpp', 'cs', 'css', 'go', 'h', 'hpp', 'html', 'java', 'js', 'jsx', 'kt', 'kts', 'less', 'php', 'py', 'rb', 'rs', 'scss', 'sh', 'sql', 'svelte', 'ts', 'tsx', 'vue', 'xml']);
const TEXT_EXTENSIONS = new Set(['csv', 'env', 'ini', 'json', 'jsonl', 'log', 'properties', 'toml', 'txt', 'yaml', 'yml']);
const ARCHIVE_EXTENSIONS = new Set(['7z', 'bz2', 'gz', 'rar', 'tar', 'tgz', 'xz', 'zip']);

function fileTreeIcon(node: Pick<FileTreeNode, 'name' | 'path' | 'fileType'>, tones: GitPathTones) {
  if (node.fileType === 'symlink') return <LinkOutlined className="task-file-icon-tertiary" />;
  if (node.fileType === 'directory') {
    const tone = tones.directories.get(node.path);
    return (
      <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
        {tone ? (
          <span
            aria-label={`目录包含 Git ${tone} 变更`}
            title={`目录包含 Git ${tone} 变更`}
            className={gitToneClassName(tone)}
            style={{ position: 'absolute', insetInlineStart: -8, top: '50%', width: 6, height: 6, borderRadius: '50%', background: 'currentColor', transform: 'translateY(-50%)' }}
          />
        ) : null}
        <FolderOutlined className="task-file-icon-secondary" />
      </span>
    );
  }
  const extension = node.name.toLowerCase().split('.').pop() ?? '';
  const toneClassName = gitToneClassName(tones.files.get(node.path));
  if (IMAGE_EXTENSIONS.has(extension)) return <FileImageOutlined className={toneClassName ?? 'task-file-icon-secondary'} />;
  if (extension === 'md' || extension === 'markdown') return <FileMarkdownOutlined className={toneClassName ?? 'task-file-icon-secondary'} />;
  if (CODE_EXTENSIONS.has(extension)) return <CodeOutlined className={toneClassName ?? 'task-file-icon-secondary'} />;
  if (TEXT_EXTENSIONS.has(extension)) return <FileTextOutlined className={toneClassName} />;
  if (ARCHIVE_EXTENSIONS.has(extension)) return <FileZipOutlined className={toneClassName ?? 'task-file-icon-secondary'} />;
  return <FileOutlined className={toneClassName} />;
}

function isFileTreeDirectory(node: Pick<FileTreeNode, 'fileType' | 'symlinkTargetType'>): boolean {
  return node.fileType === 'directory'
    || (node.fileType === 'symlink' && node.symlinkTargetType === 'directory');
}

function sortFileTreeNodes(nodes: FileTreeNode[]): FileTreeNode[] {
  for (const node of nodes) {
    if (node.children) sortFileTreeNodes(node.children);
  }
  return nodes.sort((left, right) => {
    const directoryOrder = Number(isFileTreeDirectory(right)) - Number(isFileTreeDirectory(left));
    return directoryOrder || left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function hookStatusTone(status?: string): BusinessTagType {
  if (status === 'failed') return 'error';
  if (status === 'cancelled' || status === 'timed_out' || status === 'interrupted') return 'warning';
  if (status === 'warning') return 'warning';
  if (status === 'succeeded') return 'success';
  if (status === 'running' || status === 'pending') return 'running';
  return 'neutral';
}

function stepDuration(step: HookStep): number | undefined {
  if (step.durationMs != null) return step.durationMs;
  if (!step.startedAt) return undefined;
  return Math.max(0, Date.now() - new Date(step.startedAt).getTime());
}

function TaskHooks({
  taskId,
  refreshKey = 0,
  disabled = false,
  onRunningChange,
}: {
  taskId: string;
  refreshKey?: number;
  disabled?: boolean;
  onRunningChange?: (running: boolean) => void;
}) {
  const { message } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [data, setData] = useState<HooksResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [revision, setRevision] = useState(0);
  const loadedTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/hooks`), { cache: 'no-store' });
        const json = await response.json() as HooksResponse;
        if (!response.ok || !json.ok) throw new Error(json.error || 'Hook 信息加载失败');
        if (cancelled) return;
        setData(json);
        setError(null);
        timer = setTimeout(() => void load(), 1500);
      } catch (loadError) {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
          timer = setTimeout(() => void load(), 1500);
        }
      }
    };
    if (loadedTaskIdRef.current !== taskId) {
      loadedTaskIdRef.current = taskId;
      setData(null);
    }
    void load();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [refreshKey, revision, taskId]);

  const retry = useCallback(async (executionKey: string) => {
    setRetrying(executionKey);
    try {
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/hooks`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'retry', executionKey }),
      });
      const json = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !json.ok) throw new Error(json.error || 'Hook 重试失败');
      message.success('Hook 已开始重新执行');
      setRevision((value) => value + 1);
    } catch (retryError) {
      message.error(retryError instanceof Error ? retryError.message : String(retryError));
    } finally {
      setRetrying(null);
    }
  }, [message, taskId]);

  const retryAutomation = useCallback(async (groupKey: string, executionKeys: string[]) => {
    setRetrying(groupKey);
    try {
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/hooks`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'retry', executionKeys }),
      });
      const json = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !json.ok) throw new Error(json.error || 'Automation 重试失败');
      message.success('Automation 已开始重新执行');
      setRevision((value) => value + 1);
    } catch (retryError) {
      message.error(retryError instanceof Error ? retryError.message : String(retryError));
    } finally {
      setRetrying(null);
    }
  }, [message, taskId]);

  const cancel = useCallback(async () => {
    setCancelling(true);
    try {
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/hooks`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'cancel' }),
      });
      const json = await response.json() as { ok?: boolean; cancelled?: boolean; error?: string };
      if (!response.ok || !json.ok) throw new Error(json.error || '取消 Automation 失败');
      json.cancelled ? message.success('已发送取消信号') : message.info('当前没有运行中的 Automation');
      setRevision((value) => value + 1);
    } catch (cancelError) {
      message.error(cancelError instanceof Error ? cancelError.message : String(cancelError));
    } finally {
      setCancelling(false);
    }
  }, [message, taskId]);

  const steps = data?.steps ?? [];
  const sources = data?.automationSources ?? [];
  const running = steps.some((step) => step.status === 'running');
  useEffect(() => onRunningChange?.(running), [onRunningChange, running]);
  if (!data && !error) return <Flex justify="center" style={{ padding: space[6] }}><Spin /></Flex>;
  if (error) return <Empty description={error} image={Empty.PRESENTED_IMAGE_SIMPLE} />;
  const finishedSteps = steps.filter((step) => step.status !== 'pending' && step.status !== 'running').length;
  const displayedStatus = steps.some((step) => step.status === 'running')
    ? 'running'
    : steps.some((step) => step.status === 'pending')
      ? 'pending'
      : steps.some((step) => step.status === 'failed')
        ? 'failed'
        : steps.some((step) => step.status === 'timed_out')
          ? 'timed_out'
          : steps.some((step) => step.status === 'interrupted')
            ? 'interrupted'
            : steps.some((step) => step.status === 'cancelled')
              ? 'cancelled'
              : steps.length > 0
                ? 'succeeded'
                : undefined;
  const groups = [...steps.reduce((result, step) => {
    const key = `${step.cwdRepo ?? ''}:${step.automationId}`;
    const group = result.get(key) ?? { key, name: step.automationId, cwdRepo: step.cwdRepo, steps: [] as HookStep[] };
    group.steps.push(step);
    result.set(key, group);
    return result;
  }, new Map<string, { key: string; name: string; cwdRepo?: string; steps: HookStep[] }>()).values()];

  return (
    <Flex vertical gap={space[3]} style={{ padding: `0 ${space[3]}px ${space[4]}px` }}>
      <Flex align="center" justify="space-between" wrap gap={space[2]}>
        <Text strong>task.after_worktree_created</Text>
        <Flex align="center" gap={space[1]}>
          {running ? (
            <Button danger size="small" icon={<StopOutlined />} loading={cancelling} disabled={disabled} onClick={() => void cancel()}>
              取消
            </Button>
          ) : null}
          <BusinessTag type={hookStatusTone(displayedStatus)}>
            {displayedStatus ?? 'pending'}
          </BusinessTag>
        </Flex>
      </Flex>
      <Text type="secondary">Worktree 创建后执行；blocking 步骤完成前会阻止首次对话发送。</Text>
      {steps.length > 0 ? (
        <Flex vertical gap={space[1]}>
          <Flex justify="space-between">
            <Text strong>执行进度</Text>
            <Text type="secondary">{finishedSteps} / {steps.length} steps</Text>
          </Flex>
          <Progress
            percent={Math.round((finishedSteps / steps.length) * 100)}
            showInfo={false}
            status={steps.some((step) => step.status === 'failed')
              ? 'exception'
              : finishedSteps === steps.length
                ? 'success'
                : 'active'}
            size="small"
          />
        </Flex>
      ) : null}
      {sources.length > 0 ? (
        <Flex vertical gap={space[1]}>
          <Text strong>配置来源</Text>
          {sources.map((source) => <Text code key={source}>{source}</Text>)}
        </Flex>
      ) : null}
      {groups.length > 0 ? groups.map((group) => {
        const groupFinished = group.steps.filter((step) => step.status !== 'pending' && step.status !== 'running').length;
        return (
          <Collapse
            key={group.key}
            size="small"
            defaultActiveKey={['steps']}
            expandIconPosition="end"
            style={{ border: `1px solid ${s.borderSecondary}`, borderRadius: radius.md, background: s.bgContainer }}
            items={[{
              key: 'steps',
              label: (
                <Flex align="center" justify="space-between" gap={space[2]} style={{ minWidth: 0 }}>
                  <Flex vertical gap={0} style={{ minWidth: 0 }}>
                    <Text strong ellipsis>{group.name}</Text>
                    {group.cwdRepo ? <Text type="secondary" code ellipsis>{group.cwdRepo}</Text> : null}
                  </Flex>
                  <Flex align="center" gap={space[1]} style={{ flexShrink: 0 }}>
                    <Text type="secondary">{groupFinished} / {group.steps.length}</Text>
                    <Button
                      size="small"
                      icon={<ReloadOutlined />}
                      loading={retrying === group.key}
                      disabled={disabled || running}
                      onClick={(event) => {
                        event.stopPropagation();
                        void retryAutomation(group.key, group.steps.map((step) => step.executionKey));
                      }}
                    >
                      Retry
                    </Button>
                  </Flex>
                </Flex>
              ),
              children: <Flex vertical gap={space[2]}>{group.steps.map((step) => {
              const duration = stepDuration(step);
              const details = [step.cwdRepo, step.cwdPath, step.pid ? `PID ${step.pid}` : null, step.timeoutSeconds ? `timeout ${step.timeoutSeconds}s` : null].filter(Boolean).join(' · ');
              const result = step.exitCode != null ? `exit ${step.exitCode}` : step.signal ? `signal ${step.signal}` : null;
              return (
                <Collapse
                  key={step.executionKey}
                  size="small"
                  expandIconPosition="end"
                  style={{ border: `1px solid ${s.borderSecondary}`, borderRadius: radius.md, background: s.bgContainer }}
                  items={[{
                    key: 'details',
                    label: (
                      <Flex
                        align="center"
                        gap={space[2]}
                        style={{ minWidth: 0, width: '100%', maxWidth: '100%', overflow: 'hidden' }}
                      >
                        <Tooltip title={step.name}>
                          <Text
                            strong
                            ellipsis
                            style={{ minWidth: 0, flex: '1 1 0', display: 'block' }}
                          >
                            {step.name}
                          </Text>
                        </Tooltip>
                        <Flex align="center" gap={space[1]} style={{ flexShrink: 0 }}>
                          <BusinessTag type={hookStatusTone(step.status)}>{step.status}</BusinessTag>
                          <Button
                            size="small"
                            icon={<ReloadOutlined />}
                            loading={retrying === step.executionKey}
                            disabled={disabled || running}
                            onClick={(event) => {
                              event.stopPropagation();
                              void retry(step.executionKey);
                            }}
                          >
                            Retry
                          </Button>
                        </Flex>
                      </Flex>
                    ),
                    children: (
                      <Flex vertical gap={space[2]}>
                        <Flex align="center" gap={space[1]} wrap>
                          <BusinessTag>{step.blocking ? 'blocking' : 'non-blocking'}</BusinessTag>
                          <Text type="secondary" code>
                            {step.stepId}
                            {duration != null ? ` · ${(duration / 1000).toFixed(1)}s` : ''}
                            {result ? ` · ${result}` : ''}
                          </Text>
                        </Flex>
                        {details ? <Text type="secondary">{details}</Text> : null}
                        {step.command ? <Text code copyable>{step.command}</Text> : null}
                        {step.error ? <Alert type="error" showIcon message={step.error} /> : null}
                        {step.stdout || step.stderr ? (
                          <Collapse
                            ghost
                            size="small"
                            defaultActiveKey={step.status === 'running' || step.status === 'failed' ? ['output'] : []}
                            items={[{
                              key: 'output',
                              label: step.status === 'running' ? '实时输出' : '执行输出',
                              children: (
                                <Flex vertical gap={space[2]}>
                                  {step.stdout ? <pre style={{ maxHeight: 320, overflow: 'auto', margin: 0, padding: space[2], border: `1px solid ${s.borderSecondary}`, borderRadius: 'var(--bx-radius-sm)', fontSize: typography.fontSize.xs, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{step.stdout}</pre> : null}
                                  {step.stderr ? <pre style={{ maxHeight: 320, overflow: 'auto', margin: 0, padding: space[2], border: `1px solid ${s.borderSecondary}`, borderRadius: 'var(--bx-radius-sm)', color: s.colorError, fontSize: typography.fontSize.xs, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{step.stderr}</pre> : null}
                                </Flex>
                              ),
                            }]}
                          />
                        ) : null}
                      </Flex>
                    ),
                  }]}
                />
              );
              })}</Flex>,
            }]}
          />
        );
      }) : (
        <Empty description="当前工程未声明任务 Hook" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      )}
    </Flex>
  );
}

function TaskAutomations({ taskId, readOnly = false }: { taskId: string; readOnly?: boolean }) {
  const { message } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [scanning, setScanning] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [hookRunning, setHookRunning] = useState(false);

  const scan = useCallback(async () => {
    setScanning(true);
    try {
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/hooks`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'scan' }),
      });
      const json = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !json.ok) throw new Error(json.error || '重新扫描失败');
      setRefreshKey((value) => value + 1);
      message.success('已重新扫描所有 repo 的 Hook 和 Script，Hook 状态已重置');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setScanning(false);
    }
  }, [message, taskId]);

  return (
    <Flex vertical gap={space[3]}>
      <Collapse
        className="task-automations-collapse"
        defaultActiveKey={['scripts', 'hooks']}
        style={{ margin: `0 ${space[3]}px`, background: s.bgContainer }}
        items={[
          {
            key: 'scripts',
            label: <Text strong>脚本</Text>,
            children: <TaskScripts taskId={taskId} refreshKey={refreshKey} readOnly={readOnly} />,
          },
          {
            key: 'hooks',
            label: <Text strong>Hooks</Text>,
            children: (
              <TaskHooks
                taskId={taskId}
                refreshKey={refreshKey}
                disabled={readOnly || scanning}
                onRunningChange={setHookRunning}
              />
            ),
          },
        ]}
      />
      <Flex justify="end" style={{ padding: `0 ${space[3]}px 20px` }}>
        <Button type="primary" icon={<ReloadOutlined />} loading={scanning} disabled={readOnly || hookRunning} onClick={() => void scan()}>
          重新扫描
        </Button>
      </Flex>
      <style jsx>{`
        .task-automations-collapse :global(.ant-collapse-title) {
          overflow: hidden;
        }
      `}</style>
    </Flex>
  );
}

function nodesFromEntries(entries: FileEntry[], tones: GitPathTones, highlightQuery?: string): FileTreeNode[] {
  const roots: FileTreeNode[] = [];
  const directories = new Map<string, FileTreeNode>();

  for (const entry of [...entries].sort((left, right) => left.path.localeCompare(right.path))) {
    const parts = entry.path.split('/');
    const parentPath = parts.slice(0, -1).join('/');
    const node: FileTreeNode = {
      key: entry.path,
      name: entry.name,
      path: entry.path,
      title: '',
      fileType: entry.type,
      symlinkTarget: entry.symlinkTarget,
      symlinkTargetType: entry.symlinkTargetType,
      symlinkAccessible: entry.symlinkAccessible,
      match: entry.match,
      highlightQuery,
      isLeaf: entry.type !== 'directory'
        && !(entry.type === 'symlink' && entry.symlinkAccessible && entry.symlinkTargetType === 'directory'),
      icon: fileTreeIcon({ name: entry.name, path: entry.path, fileType: entry.type }, tones),
    };
    node.title = fileTreeNodeTitle(node, tones);
    const parent = directories.get(parentPath);
    if (parent) {
      parent.children = [...(parent.children ?? []), node];
    } else {
      roots.push(node);
    }
    if (entry.type === 'directory' || (entry.type === 'symlink' && entry.symlinkTargetType === 'directory')) {
      directories.set(entry.path, node);
    }
  }
  return sortFileTreeNodes(roots);
}

function decorateFileTreeNodes(nodes: FileTreeNode[], tones: GitPathTones): FileTreeNode[] {
  return nodes.map((node) => ({
    ...node,
    title: fileTreeNodeTitle(node, tones),
    icon: fileTreeIcon(node, tones),
    children: node.children ? decorateFileTreeNodes(node.children, tones) : undefined,
  }));
}

function replaceNodeChildren(nodes: FileTreeNode[], path: string, children: FileTreeNode[]): FileTreeNode[] {
  return nodes.map((node) => {
    if (node.path === path) return { ...node, children };
    if (!node.children) return node;
    return { ...node, children: replaceNodeChildren(node.children, path, children) };
  });
}

function cacheDirectoryNodes(cache: Map<string, FileTreeNode[]>, path: string, nodes: FileTreeNode[]): void {
  cache.set(path, nodes);
  for (const node of nodes) {
    if (node.children) cacheDirectoryNodes(cache, node.path, node.children);
  }
}

function FilePathBreadcrumb({
  selectedPath,
  getDirectoryNodes,
  pathTones,
  textColor,
  onOpenFile,
}: {
  selectedPath: string;
  getDirectoryNodes: (path: string) => Promise<FileTreeNode[]>;
  pathTones: GitPathTones;
  textColor: string;
  onOpenFile: (path: string) => Promise<void>;
}) {
  const { message } = App.useApp();
  const [openItemPath, setOpenItemPath] = useState<string | null>(null);
  const [treeNodes, setTreeNodes] = useState<FileTreeNode[]>([]);
  const [expandedPaths, setExpandedPaths] = useState<Key[]>([]);
  const [loading, setLoading] = useState(false);
  const requestRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedToEndRef = useRef(true);
  const root = selectedPath.startsWith('/') ? '/' : '';
  const parts = selectedPath.split('/').filter(Boolean);
  const pathItems = parts.map((name, index) => ({
    name: index === 0 ? `${root}${name}` : name,
    path: `${root}${parts.slice(0, index + 1).join('/')}`,
  }));

  useEffect(() => {
    pinnedToEndRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      const element = scrollRef.current;
      if (element) element.scrollLeft = element.scrollWidth;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedPath]);

  useEffect(() => {
    setTreeNodes((current) => decorateFileTreeNodes(current, pathTones));
  }, [pathTones]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      if (!pinnedToEndRef.current) return;
      window.requestAnimationFrame(() => { element.scrollLeft = element.scrollWidth; });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const showDirectory = useCallback(async (path: string, itemPath: string) => {
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    setOpenItemPath(itemPath);
    setTreeNodes([]);
    setExpandedPaths([]);
    setLoading(true);
    try {
      const children = await getDirectoryNodes(path);
      if (requestRef.current === requestId) setTreeNodes(children);
    } catch (error) {
      if (requestRef.current === requestId) {
        setOpenItemPath(null);
        message.error(error instanceof Error ? error.message : '目录加载失败');
      }
    } finally {
      if (requestRef.current === requestId) setLoading(false);
    }
  }, [getDirectoryNodes, message]);

  const loadChildren = useCallback(async (node: FileTreeNode) => {
    if (node.children) return;
    const children = await getDirectoryNodes(node.path);
    setTreeNodes((current) => replaceNodeChildren(current, node.path, children));
  }, [getDirectoryNodes]);

  const toggleDirectory = useCallback(async (node: FileTreeNode) => {
    if (expandedPaths.includes(node.key)) {
      setExpandedPaths((current) => current.filter((key) => key !== node.key));
      return;
    }
    setExpandedPaths((current) => [...current, String(node.key)]);
    try {
      if (!node.children) await loadChildren(node);
    } catch (error) {
      setExpandedPaths((current) => current.filter((key) => key !== node.key));
      message.error(error instanceof Error ? error.message : '目录加载失败');
    }
  }, [expandedPaths, loadChildren, message]);

  const content = (
    <div className="task-file-breadcrumb-tree" style={{ width: 420, maxWidth: 'calc(100vw - 32px)', maxHeight: 480, overflow: 'auto' }}>
      {loading ? <Flex justify="center" style={{ padding: space[6] }}><Spin size="small" /></Flex> : treeNodes.length > 0 ? (
        <Tree<FileTreeNode>
          showIcon
          blockNode
          switcherIcon={<CaretDownOutlined style={{ fontSize: 10 }} />}
          treeData={treeNodes}
          loadData={(node) => loadChildren(node as FileTreeNode)}
          expandedKeys={expandedPaths}
          selectedKeys={openItemPath ? [openItemPath] : []}
          onExpand={setExpandedPaths}
          onSelect={(_, info) => {
            const node = info.node as FileTreeNode;
            const isDirectory = isFileTreeDirectory(node) && (node.fileType !== 'symlink' || node.symlinkAccessible);
            if (isDirectory) {
              void toggleDirectory(node);
              return;
            }
            if (node.fileType === 'file' || (node.fileType === 'symlink' && node.symlinkAccessible && node.symlinkTargetType === 'file')) {
              setOpenItemPath(null);
              void onOpenFile(node.path).catch((error) => {
                message.error(error instanceof Error ? error.message : '文件打开失败');
              });
            }
          }}
        />
      ) : <Empty description="目录为空" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
    </div>
  );

  return (
    <>
      <div
        ref={scrollRef}
        className="task-file-breadcrumb-scroll"
        onScroll={(event) => {
          const element = event.currentTarget;
          pinnedToEndRef.current = element.scrollWidth - element.clientWidth - element.scrollLeft <= 2;
        }}
      >
        <Breadcrumb
          className="task-file-breadcrumb"
          separator={<span style={{ display: 'inline-flex', alignItems: 'center', height: 20, color: textColor, fontSize: typography.fontSize.xs, lineHeight: 1 }}>›</span>}
          style={{ display: 'inline-flex', alignItems: 'center', alignSelf: 'center', width: 'max-content', minWidth: 'max-content', height: 28, whiteSpace: 'nowrap', color: textColor, fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.xs, lineHeight: 1 }}
          items={pathItems.map((item, index) => {
          const directoryPath = `${root}${parts.slice(0, index).join('/')}`;
          return {
            title: (
            <Popover
              arrow={false}
              content={content}
              destroyOnHidden
              open={openItemPath === item.path}
              placement="bottomLeft"
              trigger="click"
              onOpenChange={(open) => {
                if (open) void showDirectory(directoryPath, item.path);
                else if (openItemPath === item.path) setOpenItemPath(null);
              }}
            >
              <Button
                type="link"
                size="small"
                title={item.path}
                style={{ display: 'inline-flex', alignItems: 'center', height: 20, maxWidth: index === pathItems.length - 1 ? 260 : 180, paddingInline: 2, color: textColor, fontFamily: 'inherit', fontSize: typography.fontSize.xs, fontWeight: typography.fontWeight.regular, lineHeight: 1 }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', height: 20, overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</span>
              </Button>
            </Popover>
            ),
          };
          })}
        />
      </div>
      <style jsx>{`
        .task-file-breadcrumb-scroll {
          display: flex;
          align-items: center;
          width: 100%;
          min-width: 0;
          height: 28px;
          overflow-x: auto;
          overflow-y: hidden;
          scrollbar-width: none;
          white-space: nowrap;
        }
        .task-file-breadcrumb-scroll::-webkit-scrollbar {
          display: none;
        }
        .task-file-breadcrumb :global(ol) {
          width: max-content;
          min-width: max-content;
          height: 100%;
          align-items: center;
          flex-wrap: nowrap;
          line-height: 1;
        }
        .task-file-breadcrumb :global(.ant-breadcrumb-link),
        .task-file-breadcrumb :global(.ant-breadcrumb-separator) {
          display: inline-flex;
          align-items: center;
          align-self: center;
          line-height: 1;
        }
        .task-file-breadcrumb :global(.ant-breadcrumb-separator) {
          margin-inline: 2px;
        }
        .task-file-breadcrumb :global(.ant-btn-link:not(:disabled):hover) {
          color: ${textColor};
          background: transparent;
        }
        .task-file-breadcrumb-tree :global(.ant-tree-treenode) {
          align-items: center;
          min-height: 28px;
          padding-block: 0;
        }
        .task-file-breadcrumb-tree :global(.ant-tree-switcher),
        .task-file-breadcrumb-tree :global(.ant-tree-iconEle),
        .task-file-breadcrumb-tree :global(.ant-tree-node-content-wrapper),
        .task-file-breadcrumb-tree :global(.ant-tree-title) {
          display: inline-flex;
          align-items: center;
          line-height: 1;
        }
        .task-file-breadcrumb-tree :global(.ant-tree-switcher),
        .task-file-breadcrumb-tree :global(.ant-tree-iconEle) {
          justify-content: center;
          height: 28px;
        }
        .task-file-breadcrumb-tree :global(.ant-tree-node-content-wrapper) {
          min-height: 28px;
        }
        .task-file-breadcrumb-tree :global(.anticon) {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          line-height: 1;
          vertical-align: 0;
        }
      `}</style>
    </>
  );
}

function TaskFiles({ taskId, readOnly = false, repositories, refreshKey = 0, onAddRepo, onFileSaved, onRefresh, focusRequest, onFocusConsumed }: {
  taskId: string;
  readOnly?: boolean;
  repositories: GitStatusRepository[];
  refreshKey?: number;
  onAddRepo: () => void;
  onFileSaved: () => void;
  onRefresh: () => void;
  focusRequest?: { path?: string; absolutePath?: string; line?: number; requestId: string } | null;
  onFocusConsumed?: (requestId: string) => void;
}) {
  const { message, modal } = App.useApp();
  const [nameEdit, setNameEdit] = useState<{ operation: 'create' | 'rename'; path: string; name: string } | null>(null);
  const [mutationRefresh, setMutationRefresh] = useState(0);
  const [treeMutationRefresh, setTreeMutationRefresh] = useState(0);
  const [fileMutating, setFileMutating] = useState(false);
  const mutationBusy = useRef(false);
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const isMobile = useIsMobile();
  const [nodes, setNodes] = useState<FileTreeNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [loadingDirectories, setLoadingDirectories] = useState<Set<string>>(new Set());
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedAbsolutePath, setSelectedAbsolutePath] = useState<string | null>(null);
  const [expandedPaths, setExpandedPaths] = useState<Key[]>([]);
  const [file, setFile] = useState<FileContentResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const currentFileRef = useRef({ path: selectedPath, loading: fileLoading });
  currentFileRef.current = { path: selectedAbsolutePath ? null : selectedPath, loading: fileLoading };
  const [editorContent, setEditorContent] = useState('');
  const [wordWrap, setWordWrap] = useState(false);
  const [savedContent, setSavedContent] = useState('');
  const [fileSaving, setFileSaving] = useState(false);
  const fileSaveBusy = useRef(false);
  const [languageExtension, setLanguageExtension] = useState<Extension>([]);
  const [fileFilter, setFileFilter] = useState('');
  const [searchOptions, setSearchOptions] = useState(defaultSearchOptions);
  const searchInputRef = useRef<InputRef>(null);
  const [focusedMatch, setFocusedMatch] = useState<string | null>(null);
  const [revealedPath, setRevealedPath] = useState<string | null>(null);
  const searchRevision = useMemo(() => `${taskId}:${refreshKey}:${mutationRefresh}:${Date.now()}`, [taskId, refreshKey, mutationRefresh]);
  const fileSearch = useFileTreeSearch(taskId, fileFilter, searchOptions, searchRevision);
  const [searchNodes, setSearchNodes] = useState<FileTreeNode[]>([]);
  const searchNodesRef = useRef<FileTreeNode[]>([]);
  const [searchExpandedPaths, setSearchExpandedPaths] = useState<Key[]>([]);
  const searchLoading = fileSearch.loading;
  const searchError = fileSearch.error;
  const [fileTreeWidth, setFileTreeWidth] = useState(FILE_TREE_WIDTH);
  const [fileTreeHeight, setFileTreeHeight] = useState(FILE_TREE_HEIGHT);
  const [fileTreeCollapsed, setFileTreeCollapsed] = useState(false);
  const [resizingFileTree, setResizingFileTree] = useState(false);
  const [fileContextMenu, setFileContextMenu] = useState<{ node: FileTreeNode; x: number; y: number } | null>(null);
  const fileRequestRef = useRef(0);
  const fileWorkspaceRef = useRef<HTMLDivElement>(null);
  const fileTreePanelRef = useRef<HTMLDivElement>(null);
  const fileTreeResizeStartRef = useRef<{ pointerId: number; coordinate: number; size: number } | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const targetLineRef = useRef<number | null>(null);
  const targetLineTimerRef = useRef<number | null>(null);
  const directoryCacheRef = useRef(new Map<string, FileTreeNode[]>());
  const directoryRequestsRef = useRef(new Map<string, Promise<FileTreeNode[]>>());
  const expandedPathsRef = useRef<Key[]>([]);
  const searchResultKeyRef = useRef(fileSearch.resultKey);
  searchResultKeyRef.current = fileSearch.resultKey;
  const activeTaskRef = useRef(taskId);
  const [restoreComplete, setRestoreComplete] = useState(false);
  const initialMemoryRef = useRef(worktreeMemoryState?.taskId === taskId ? worktreeMemoryState : null);
  const { path: focusFilePath, absolutePath: focusAbsolutePath, line: focusLine, requestId: focusRequestId } = focusRequest ?? {};
  const focusRequestIdRef = useRef(focusRequestId);
  focusRequestIdRef.current = focusRequestId;
  const editorChromeTheme = useMemo(() => EditorView.theme({
    '&': { backgroundColor: s.bgBase },
    '.cm-scroller': { backgroundColor: s.bgBase },
    '.cm-gutters': {
      backgroundColor: 'transparent !important',
      border: 'none !important',
    },
  }), [s.bgBase]);
  const editorExtensions = useMemo(
    () => [...targetLineExtensions, editorChromeTheme, languageExtension],
    [editorChromeTheme, languageExtension],
  );
  const pathTones = useMemo(() => gitPathTones(repositories), [repositories]);
  const pathTonesRef = useRef(pathTones);
  pathTonesRef.current = pathTones;
  const searching = fileFilter.trim().length > 0;
  const absoluteFileNode: FileTreeNode | null = selectedAbsolutePath ? {
    key: selectedAbsolutePath,
    path: selectedAbsolutePath,
    name: selectedAbsolutePath.split('/').at(-1) || selectedAbsolutePath,
    fileType: 'file',
    isLeaf: true,
  } : null;
  const baseNodes = searching && fileSearch.result ? searchNodes : absoluteFileNode ? [absoluteFileNode, ...nodes] : nodes;
  const visibleNodes = nameEdit?.operation === 'create' ? baseNodes.map(function addDraft(node): FileTreeNode {
    if (node.path === nameEdit.path) return { ...node, children: [{ key: `${node.path}/`, path: `${node.path}/`, name: '', fileType: 'file', isLeaf: true }, ...(node.children ?? [])] };
    return node.children ? { ...node, children: node.children.map(addDraft) } : node;
  }) : baseNodes;
  expandedPathsRef.current = expandedPaths;

  const copyPath = useCallback(async (path: string, label: string) => {
    try {
      await navigator.clipboard.writeText(path);
      message.success(`${label}已复制`);
    } catch {
      message.error('复制失败');
    }
  }, [message]);

  const downloadFile = useCallback(async (node: FileTreeNode) => {
    try {
      const params = new URLSearchParams(node.path.startsWith('/')
        ? { operation: 'download-absolute', absolutePath: node.path }
        : { operation: 'download', path: node.path });
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/files?${params}`));
      if (!response.ok) {
        const result = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(result?.error || '文件下载失败');
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = node.name;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '文件下载失败');
    }
  }, [message, taskId]);

  async function mutateFile(operation: 'create' | 'rename' | 'delete', path: string, name?: string) {
    if (readOnly || mutationBusy.current) return;
    if (name && (name === '.' || name === '..' || /[/\\\0]/.test(name))) {
      message.error('文件名不能包含路径分隔符，也不能为 . 或 ..');
      return;
    }
    mutationBusy.current = true;
    setFileMutating(true);
    try {
      const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/files`), {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation, path: operation === 'create' ? `${path}/${name}` : path, name }),
      });
      const result = await res.json() as { ok?: boolean; error?: string };
      if (!res.ok || !result.ok) throw new Error(result.error || '文件操作失败');
      const currentFile = currentFileRef.current;
      if (operation !== 'create' && currentFile.path && (currentFile.path === path || currentFile.path.startsWith(`${path}/`))) {
        fileRequestRef.current += 1;
        setFileLoading(false);
        if (operation === 'rename') {
          const nextPath = `${path.slice(0, path.lastIndexOf('/') + 1)}${name}`;
          if (currentFile.loading) {
            // The old read may now fail; reload under the new name.
            await openFile(nextPath);
          } else {
            currentFileRef.current = { path: nextPath, loading: false };
            setSelectedPath(nextPath);
            setFile((current) => current ? { ...current, path: nextPath } : current);
          }
        } else if (operation === 'delete') {
          currentFileRef.current = { path: null, loading: false };
          setSelectedPath(null);
          setFile(null);
          setEditorContent('');
          setSavedContent('');
        }
      }
      setMutationRefresh((value) => value + 1);
      onFileSaved();
      if (operation === 'delete') {
        const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')));
        const remaining = (keys: Key[]) => keys.filter((key) => key !== path && !String(key).startsWith(`${path}/`));
        setExpandedPaths(remaining);
        setSearchExpandedPaths(remaining);
        await refreshDeletedDirectory(parent, path);
      } else setTreeMutationRefresh((value) => value + 1);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      mutationBusy.current = false;
      setFileMutating(false);
    }
  }

  const fileContextMenuItems = (node: FileTreeNode) => {
    const directory = isFileTreeDirectory(node);
    const absolute = node.path.startsWith('/');
    const readActions = absolute ? ['copy-path', 'download'] : ['reveal', 'copy-path', 'download'];
    return [
      ...(directory ? [{ key: 'create', label: '创建文件', disabled: mutationBusy.current || (node.fileType === 'symlink' && !node.symlinkAccessible), onClick: () => {
        setNameEdit({ operation: 'create', path: node.path, name: '' });
        if (searching) setSearchExpandedPaths((keys) => [...new Set([...keys, String(node.key)])]);
        else void expandDirectory(node);
      } }] : [{ key: 'rename', label: '改名', disabled: mutationBusy.current || fileSaving || fileLoading, onClick: () => setNameEdit({ operation: 'rename', path: node.path, name: node.name }) }]),
      { key: 'reveal', label: '在完整文件树中显示', onClick: () => void revealInTree(node.path) },
      { key: 'delete', label: '删除', danger: true, disabled: mutationBusy.current || fileSaving, onClick: () => modal.confirm({
        title: `删除「${node.name}」？`,
        content: node.fileType === 'directory' ? '目录及其全部内容将被删除，此操作无法撤销。' : '此操作无法撤销。软链接只删除链接本身。',
        okText: '删除', cancelText: '取消', okButtonProps: { danger: true },
        onOk: () => mutateFile('delete', node.path),
      }) },
      { key: 'copy-path', label: '复制路径', onClick: () => void copyPath(node.path, '路径') },
      ...(!directory ? [{
        key: 'download',
        label: '下载到本地',
        onClick: () => void downloadFile(node),
      }] : []),
      { key: 'add-to-chat', label: '添加到对话', onClick: () => {
        addPathToCurrentChat(taskId, node.path);
        message.success('已添加到当前对话');
      } },
    ].filter((item) => (!readOnly && !absolute) || readActions.includes(item.key));
  };

  const fileTreeTitle = (node: FileTreeNode) => nameEdit && node.path === (nameEdit.operation === 'create' ? `${nameEdit.path}/` : nameEdit.path)
    ? <FileNameInput key={`${nameEdit.operation}:${nameEdit.path}`} name={nameEdit.name} onCancel={() => setNameEdit(null)} onSave={(name) => {
      const edit = nameEdit;
      setNameEdit(null);
      if (edit.operation === 'rename' && name === edit.name) return;
      void mutateFile(edit.operation, edit.path, name);
    }} />
    : <Tooltip title={node.path} placement="left"><span data-file-path={node.path} style={{ outline: focusedMatch === node.path && searching ? `1px solid ${s.borderSecondary}` : undefined }}>
      {loadingDirectories.has(node.path) ? <Spin size="small" aria-label="正在加载目录" style={{ marginInlineEnd: space[2] }} /> : null}
      {fileTreeNodeTitle(node, pathTones)}
      {searching && node.match && fileSearch.resultOptions.matchPath ? <Text type="secondary" style={{ display: 'block', fontSize: 11 }}>
        <ComposerMatchText value={node.path.slice(fileSearch.resultOptions.scope ? fileSearch.resultOptions.scope.length + 1 : 0)} query={fileSearch.resultQuery} />
      </Text> : null}
    </span></Tooltip>;

  useEffect(() => {
    if (!fileContextMenu) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.ant-dropdown')) return;
      setFileContextMenu(null);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer, true);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer, true);
  }, [fileContextMenu]);

  useEffect(() => {
    setNodes((current) => decorateFileTreeNodes(current, pathTones));
    setSearchNodes((current) => decorateFileTreeNodes(current, pathTones));
    for (const [path, cachedNodes] of directoryCacheRef.current) {
      directoryCacheRef.current.set(path, decorateFileTreeNodes(cachedNodes, pathTones));
    }
  }, [pathTones]);

  useEffect(() => {
    if (!fileSearch.active) {
      setSearchNodes([]);
      searchNodesRef.current = [];
      setSearchExpandedPaths([]);
      setFocusedMatch(null);
      return;
    }
    if (!fileSearch.result) return;
    const nextNodes = nodesFromEntries(fileSearch.result.entries, pathTonesRef.current, fileSearch.resultQuery);
    const available = nextNodes.flatMap(function collect(node): string[] {
      return node.children?.length ? [node.path, ...node.children.flatMap(collect)] : [];
    });
    setSearchNodes(nextNodes);
    const oldPaths = new Set<string>();
    const collect = (list: FileTreeNode[]) => list.forEach((node) => { oldPaths.add(node.path); if (node.children) collect(node.children); });
    collect(searchNodesRef.current);
    setSearchExpandedPaths((current) => {
      return [...new Set([...current.filter((key) => available.includes(String(key))), ...available.filter((key) => !oldPaths.has(key))])];
    });
    searchNodesRef.current = nextNodes;
    setFocusedMatch(null);
  }, [fileSearch.result, fileSearch.active, fileSearch.resultQuery]);

  useEffect(() => {
    let active = true;
    setLanguageExtension([]);
    const previewPath = selectedAbsolutePath ?? selectedPath;
    if (previewPath) {
      void languageExtensionForPath(previewPath).then((extension) => {
        if (active) setLanguageExtension(extension);
      });
    }
    return () => { active = false; };
  }, [selectedAbsolutePath, selectedPath]);

  const revealTargetLine = useCallback((line: number | undefined) => {
    const view = editorViewRef.current;
    if (!view || !line || line < 1) return;
    const safeLine = Math.min(Math.trunc(line), view.state.doc.lines);
    const position = view.state.doc.line(safeLine).from;
    if (targetLineTimerRef.current != null) window.clearTimeout(targetLineTimerRef.current);
    view.dispatch({
      selection: { anchor: position },
      effects: [setTargetLine.of(position), EditorView.scrollIntoView(position, { y: 'center' })],
    });
    targetLineTimerRef.current = window.setTimeout(() => {
      if (editorViewRef.current === view) view.dispatch({ effects: setTargetLine.of(null) });
      targetLineTimerRef.current = null;
    }, 2000);
  }, []);

  useEffect(() => () => {
    if (targetLineTimerRef.current != null) window.clearTimeout(targetLineTimerRef.current);
  }, []);

  const clampFileTreeWidth = useCallback((width: number) => {
    const workspaceWidth = fileWorkspaceRef.current?.getBoundingClientRect().width ?? FILE_TREE_WIDTH + FILE_EDITOR_MIN_WIDTH;
    return Math.min(Math.max(FILE_TREE_MIN_WIDTH, workspaceWidth - FILE_EDITOR_MIN_WIDTH), Math.max(FILE_TREE_MIN_WIDTH, width));
  }, []);

  const clampFileTreeHeight = useCallback((height: number) => {
    const workspaceHeight = fileWorkspaceRef.current?.getBoundingClientRect().height ?? FILE_TREE_HEIGHT + FILE_EDITOR_MIN_HEIGHT;
    return Math.min(Math.max(FILE_TREE_MIN_HEIGHT, workspaceHeight - FILE_EDITOR_MIN_HEIGHT), Math.max(FILE_TREE_MIN_HEIGHT, height));
  }, []);

  const fileTreeSizeFromPointer = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const start = fileTreeResizeStartRef.current;
    if (!start) return isMobile ? FILE_TREE_HEIGHT : FILE_TREE_WIDTH;
    const coordinate = isMobile ? event.clientY : event.clientX;
    const size = start.size + start.coordinate - coordinate;
    return isMobile ? clampFileTreeHeight(size) : clampFileTreeWidth(size);
  }, [clampFileTreeHeight, clampFileTreeWidth, isMobile]);

  const handleFileTreeResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const panelBounds = fileTreePanelRef.current?.getBoundingClientRect();
    fileTreeResizeStartRef.current = {
      pointerId: event.pointerId,
      coordinate: isMobile ? event.clientY : event.clientX,
      size: isMobile ? panelBounds?.height ?? FILE_TREE_HEIGHT : panelBounds?.width ?? FILE_TREE_WIDTH,
    };
    setResizingFileTree(true);
  }, [isMobile]);

  const handleFileTreeResizeMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (fileTreeResizeStartRef.current?.pointerId !== event.pointerId) return;
    event.preventDefault();
    const nextSize = fileTreeSizeFromPointer(event);
    if (isMobile) setFileTreeHeight(nextSize);
    else setFileTreeWidth(nextSize);
  }, [fileTreeSizeFromPointer, isMobile]);

  const handleFileTreeResizeEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (fileTreeResizeStartRef.current?.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const nextSize = fileTreeSizeFromPointer(event);
    if (isMobile) setFileTreeHeight(nextSize);
    else setFileTreeWidth(nextSize);
    fileTreeResizeStartRef.current = null;
    setResizingFileTree(false);
  }, [fileTreeSizeFromPointer, isMobile]);

  const handleFileTreeResizeCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (fileTreeResizeStartRef.current?.pointerId !== event.pointerId) return;
    fileTreeResizeStartRef.current = null;
    setResizingFileTree(false);
  }, []);

  const handleFileTreeResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    let nextSize: number | null = null;
    if (event.key === (isMobile ? 'ArrowUp' : 'ArrowLeft')) nextSize = (isMobile ? fileTreeHeight : fileTreeWidth) + space[4];
    if (event.key === (isMobile ? 'ArrowDown' : 'ArrowRight')) nextSize = (isMobile ? fileTreeHeight : fileTreeWidth) - space[4];
    if (event.key === 'Home') nextSize = isMobile ? FILE_TREE_MIN_HEIGHT : FILE_TREE_MIN_WIDTH;
    if (event.key === 'End') nextSize = Number.POSITIVE_INFINITY;
    if (nextSize === null) return;
    event.preventDefault();
    if (isMobile) setFileTreeHeight(clampFileTreeHeight(nextSize));
    else setFileTreeWidth(clampFileTreeWidth(nextSize));
  }, [clampFileTreeHeight, clampFileTreeWidth, fileTreeHeight, fileTreeWidth, isMobile]);

  const requestEntries = useCallback((path?: string) => readWorktreeDirectory(taskId, path), [taskId]);

  const getDirectoryNodes = useCallback(async (path: string, refresh = false) => {
    const cached = directoryCacheRef.current.get(path);
    if (cached && !refresh) return cached;
    const requests = directoryRequestsRef.current;
    const pending = requests.get(path);
    if (pending) return pending;
    setLoadingDirectories((current) => new Set(current).add(path));
    const request = requestEntries(path).then((result) => {
      const children = nodesFromEntries(result.entries, pathTonesRef.current);
      if (requests === directoryRequestsRef.current) cacheDirectoryNodes(directoryCacheRef.current, path, children);
      return children;
    }).finally(() => {
      requests.delete(path);
      if (requests === directoryRequestsRef.current) setLoadingDirectories((current) => {
        const next = new Set(current);
        next.delete(path);
        return next;
      });
    });
    requests.set(path, request);
    return request;
  }, [requestEntries]);

  async function refreshDeletedDirectory(path: string, deletedPath: string) {
    const requests = directoryRequestsRef.current;
    // Settle reads of this layer and the removed subtree before invalidating their cache.
    await Promise.allSettled([...requests].filter(([key]) => key === path || key === deletedPath || key.startsWith(`${deletedPath}/`)).map(([, request]) => request));
    if (requests !== directoryRequestsRef.current) return;
    directoryCacheRef.current.clear();
    const children = await getDirectoryNodes(path);
    if (requests !== directoryRequestsRef.current) return;
    setNodes((current) => refreshDirectoryNodes(current, path, children));
  }

  useEffect(() => {
    let cancelled = false;
    const taskChanged = activeTaskRef.current !== taskId;
    activeTaskRef.current = taskId;
    const directoriesToRestore = taskChanged ? [] : expandedPathsRef.current.map(String);
    directoryCacheRef.current.clear();
    directoryRequestsRef.current = new Map();
    setLoadingDirectories(new Set());
    setLoading(true);
    setTreeError(null);
    if (taskChanged) {
      setSelectedPath(null);
      setSelectedAbsolutePath(null);
      setFile(null);
      setEditorContent('');
      setSavedContent('');
      setExpandedPaths([]);
      fileRequestRef.current += 1;
    }
    void requestEntries()
      .then(async (result) => {
        if (cancelled) return;
        let nextNodes = nodesFromEntries(result.entries ?? [], pathTonesRef.current);
        const restoredDirectories: string[] = [];
        for (const directory of [...directoriesToRestore].sort((left, right) => left.split('/').length - right.split('/').length)) {
          if (cancelled) return;
          try {
            const directoryResult = await requestEntries(directory);
            if (cancelled) return;
            nextNodes = replaceNodeChildren(nextNodes, directory, nodesFromEntries(directoryResult.entries ?? [], pathTonesRef.current));
            restoredDirectories.push(directory);
          } catch {
            // The worktree may have removed or renamed an expanded directory.
          }
        }
        cacheDirectoryNodes(directoryCacheRef.current, '', nextNodes);
        setNodes(nextNodes);
        if (!taskChanged) setExpandedPaths(restoredDirectories);
      })
      .catch((error) => {
        if (!cancelled) setTreeError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; directoryRequestsRef.current = new Map(); };
  }, [refreshKey, treeMutationRefresh, requestEntries]);

  const loadChildren = useCallback(async (node: FileTreeNode) => {
    if (node.children && !(searching && node.match)) return;
    const resultKey = searchResultKeyRef.current;
    const requests = directoryRequestsRef.current;
    const children = await getDirectoryNodes(node.path);
    if (requests !== directoryRequestsRef.current) return;
    setNodes((current) => mergeDirectoryChildren(current, node.path, children));
    if (searching && resultKey === searchResultKeyRef.current) setSearchNodes((current) => mergeDirectoryChildren(current, node.path, children));
  }, [getDirectoryNodes, searching]);

  const expandDirectory = useCallback(async (node: FileTreeNode) => {
    setExpandedPaths((current) => current.includes(node.key) ? current : [...current, String(node.key)]);
    if (node.children) return;
    try {
      await loadChildren(node);
    } catch (error) {
      setExpandedPaths((current) => current.filter((key) => key !== node.key));
      message.error(error instanceof Error ? error.message : '目录加载失败');
    }
  }, [loadChildren, message]);

  const openFile = useCallback(async (path: string, line?: number, absolute = false) => {
    setRevealedPath(null);
    const requestId = fileRequestRef.current + 1;
    fileRequestRef.current = requestId;
    currentFileRef.current = { path: absolute ? null : path, loading: true };
    targetLineRef.current = line ?? null;
    if (!absolute) setSelectedPath(path);
    setSelectedAbsolutePath(absolute ? path : null);
    setFile(null);
    setEditorContent('');
    setSavedContent('');
    setFileLoading(true);
    try {
      if (filePreviewKind(path)) {
        if (fileRequestRef.current === requestId) setFile({ ok: true, path, truncated: false });
        return;
      }
      const params = new URLSearchParams(absolute
        ? { operation: 'read-absolute', absolutePath: path }
        : { operation: 'read', path });
      const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/files?${params}`), { cache: 'no-store' });
      const json = await res.json() as FileContentResponse;
      if (!res.ok || !json.ok) throw new Error(json.error || '文件读取失败');
      if (fileRequestRef.current === requestId) {
        const content = json.content ?? '';
        setFile(json);
        setEditorContent(content);
        setSavedContent(content);
      }
    } catch (error) {
      if (fileRequestRef.current === requestId) {
        targetLineRef.current = null;
        setFile({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (fileRequestRef.current === requestId) setFileLoading(false);
    }
  }, [taskId]);

  const openAbsoluteFile = useCallback((path: string, line?: number) => openFile(path, line, true), [openFile]);

  useEffect(() => {
    if (loading || restoreComplete) return;
    let cancelled = false;
    const restore = async () => {
      const memory = initialMemoryRef.current;
      if (memory) {
        const directories = [...memory.expandedPaths].sort((left, right) => left.split('/').length - right.split('/').length);
        try {
          for (const directory of directories) {
            if (cancelled) return;
            const result = await requestEntries(directory);
            if (cancelled) return;
            setNodes((current) => replaceNodeChildren(current, directory, nodesFromEntries(result.entries ?? [], pathTonesRef.current)));
          }
          if (cancelled) return;
          setExpandedPaths(memory.expandedPaths);
          if (!focusRequestIdRef.current) {
            if (!readOnly && memory.selectedAbsolutePath) void openAbsoluteFile(memory.selectedAbsolutePath);
            else if (memory.selectedPath) void openFile(memory.selectedPath);
          }
        } catch {
          // The worktree may have changed while the panel was closed; keep the loaded root usable.
        }
      }
      if (!cancelled) {
        worktreeMemoryState = memory ?? { taskId, expandedPaths: [], selectedPath: null };
        setRestoreComplete(true);
      }
    };
    void restore();
    return () => { cancelled = true; };
  }, [loading, openAbsoluteFile, openFile, readOnly, requestEntries, restoreComplete, taskId]);

  useEffect(() => {
    if (loading || !restoreComplete) return;
    worktreeMemoryState = {
      taskId,
      expandedPaths: expandedPaths.map(String),
      selectedPath,
      selectedAbsolutePath,
    };
  }, [expandedPaths, loading, restoreComplete, selectedAbsolutePath, selectedPath, taskId]);

  const scrollToFileTreeRow = useCallback((path: string) => {
    const tree = fileTreePanelRef.current?.querySelector<HTMLElement>('.task-file-resource-tree');
    const row = tree?.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(path)}"]`);
    if (!tree || !row) return false;
    row.scrollIntoView({ block: 'nearest' });
    const viewport = tree.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    return bounds.top >= viewport.top - 1 && bounds.bottom <= viewport.bottom + 1;
  }, []);

  useEffect(() => {
    if (loading || !restoreComplete || !focusRequestId || (!focusFilePath && !focusAbsolutePath)) return;
    let cancelled = false;
    let scrollFrame: number | undefined;
    const isCurrent = () => !cancelled && focusRequestIdRef.current === focusRequestId;
    const focusFile = async () => {
      const filePath = focusFilePath ?? focusAbsolutePath;
      if (!filePath) return;
      try {
        if (focusFilePath) {
          const directories = ancestorPaths(focusFilePath);
          const rootPath = directories[0] ?? focusFilePath;
          const rootLoaded = directoryCacheRef.current.get('')?.some((node) => node.path === rootPath);
          for (const directory of rootLoaded ? directories : ['', ...directories]) {
            if (!isCurrent()) return;
            const children = await getDirectoryNodes(directory, true);
            if (!isCurrent()) return;
            setNodes((current) => refreshDirectoryNodes(current, directory, children));
          }
          if (!isCurrent()) return;
          setExpandedPaths((current) => [...new Set([...current, ...directories])]);
          void openFile(filePath, focusLine);
        } else {
          void openAbsoluteFile(filePath, focusLine);
        }
        setFileFilter('');
        setFileTreeCollapsed(false);
        const fileRequestId = fileRequestRef.current;
        // The tree may commit its expanded rows after the preview starts rendering.
        const scrollDeadline = window.performance.now() + 500;
        const scrollToSelection = (time: number) => {
          if (!isCurrent()) return;
          if (fileRequestId === fileRequestRef.current && !scrollToFileTreeRow(filePath) && time < scrollDeadline) {
            scrollFrame = window.requestAnimationFrame(scrollToSelection);
            return;
          }
          onFocusConsumed?.(focusRequestId);
        };
        scrollFrame = window.requestAnimationFrame(scrollToSelection);
      } catch (error) {
        if (isCurrent()) {
          message.error(error instanceof Error ? error.message : String(error));
          onFocusConsumed?.(focusRequestId);
        }
      }
    };
    void focusFile();
    return () => {
      cancelled = true;
      if (scrollFrame !== undefined) window.cancelAnimationFrame(scrollFrame);
    };
  }, [focusAbsolutePath, focusFilePath, focusLine, focusRequestId, getDirectoryNodes, loading, message, onFocusConsumed, openAbsoluteFile, openFile, restoreComplete, scrollToFileTreeRow]);

  const displayedPath = selectedAbsolutePath ?? selectedPath;
  const previewKind = displayedPath ? filePreviewKind(displayedPath) : null;
  const canEditFile = !readOnly && file?.ok === true && !file.readOnly && !file.binary && !file.truncated && !previewKind
    && (!selectedAbsolutePath || Boolean(file.editVersion));
  const saveFile = useCallback(async (contentToSave = editorContent) => {
    if (!canEditFile || !displayedPath || fileLoading
      || contentToSave === savedContent || mutationBusy.current || fileSaveBusy.current) return;
    const requestId = fileRequestRef.current;
    fileSaveBusy.current = true;
    setFileSaving(true);
    try {
      const res = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/files`), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(selectedAbsolutePath
          ? { absolutePath: selectedAbsolutePath, editVersion: file?.editVersion, content: contentToSave }
          : { path: displayedPath, content: contentToSave }),
      });
      const json = await res.json() as { ok?: boolean; editVersion?: string; error?: string };
      if (!res.ok || !json.ok) throw new Error(json.error || '文件保存失败');
      if (fileRequestRef.current === requestId) {
        setSavedContent(contentToSave);
        setFile((current) => current ? {
          ...current, content: contentToSave, size: new Blob([contentToSave]).size, editVersion: json.editVersion,
        } : current);
      }
      message.success('文件已保存');
      onFileSaved();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      fileSaveBusy.current = false;
      setFileSaving(false);
    }
  }, [canEditFile, displayedPath, editorContent, file?.editVersion, fileLoading, message, onFileSaved, savedContent, selectedAbsolutePath, taskId]);

  const formatJsonFile = () => {
    if (!canEditFile || fileLoading || mutationBusy.current || fileSaveBusy.current) return;
    try {
      const formatted = formatJson(editorContent);
      // A single editor transaction keeps formatting undoable.
      const view = editorViewRef.current;
      if (view) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: formatted } });
      setEditorContent(formatted);
      void saveFile(formatted);
    } catch (error) {
      message.error(`JSON 格式化失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  useEffect(() => {
    const initialPath = new URLSearchParams(window.location.search).get(FILE_PATH_PARAM);
    if (initialPath) void openFile(initialPath);
  }, [openFile]);

  const treeSelection = searching ? focusedMatch ?? displayedPath : revealedPath ?? displayedPath;
  const scrollToPath = (path: string) => {
    window.requestAnimationFrame(() => scrollToFileTreeRow(path));
  };
  async function revealInTree(path: string) {
    const task = activeTaskRef.current;
    try {
      const parents = ancestorPaths(path);
      for (const parent of ['', ...parents]) {
        const children = await getDirectoryNodes(parent);
        if (activeTaskRef.current !== task) return;
        setNodes((current) => parent ? replaceNodeChildren(current, parent, children) : mergeSearchTree(current, children));
      }
      setFileFilter('');
      setFileTreeCollapsed(false);
      setExpandedPaths((current) => [...new Set([...current, ...parents])]);
      setRevealedPath(path);
      scrollToPath(path);
    } catch (error) { message.error(error instanceof Error ? error.message : '文件定位失败'); }
  }
  const handleSearchKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    // Inline create/rename fields own Enter, Escape and arrow keys.
    if (nameEdit && event.target instanceof HTMLInputElement && event.target !== searchInputRef.current?.input) return;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); setFileFilter(''); searchInputRef.current?.focus(); return;
    }
    if (!searching || fileSearch.stale || searchLoading) return;
    const matches = fileSearch.result?.entries.filter((entry) => entry.match) ?? [];
    if (!matches.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); event.stopPropagation();
      const current = matches.findIndex((entry) => entry.path === focusedMatch);
      const next = matches[(current + (event.key === 'ArrowDown' ? 1 : current < 0 ? 0 : -1) + matches.length) % matches.length];
      setFocusedMatch(next.path);
      setSearchExpandedPaths((current) => [...new Set([...current, ...ancestorPaths(next.path)])]);
      fileTreePanelRef.current?.querySelector<HTMLElement>('.task-file-resource-tree')?.focus();
      scrollToPath(next.path);
    } else if (event.key === 'Enter') {
      event.preventDefault(); event.stopPropagation();
      const node = findTreeNode(visibleNodes, focusedMatch ?? matches[0].path);
      if (!node) return;
      if (isFileTreeDirectory(node)) {
        if (node.fileType === 'symlink' && !node.symlinkAccessible) return;
        setSearchExpandedPaths((current) => [...new Set([...current, ...ancestorPaths(node.path), node.path])]);
        void loadChildren(node).catch((error) => message.error(String(error)));
      } else if (node.fileType === 'file' || (node.fileType === 'symlink' && node.symlinkAccessible)) void openFile(node.path);
    }
  };
  const previewUrl = displayedPath && previewKind
    ? withBase(`/api/tasks/${encodeURIComponent(taskId)}/files?${new URLSearchParams(selectedAbsolutePath
      ? { operation: 'preview-absolute', absolutePath: selectedAbsolutePath }
      : { operation: 'preview', path: selectedPath ?? '' })}`)
    : null;
  const downloadUrl = selectedAbsolutePath
    ? withBase(`/api/tasks/${encodeURIComponent(taskId)}/files?${new URLSearchParams({ operation: 'download-absolute', absolutePath: selectedAbsolutePath })}`)
    : selectedPath
      ? withBase(`/api/tasks/${encodeURIComponent(taskId)}/files?${new URLSearchParams({ operation: 'download', path: selectedPath })}`)
      : null;

  if (loading) return <Flex justify="center" style={{ padding: space[6] }}><Spin /></Flex>;
  if (treeError && !selectedAbsolutePath) return <Empty description={treeError} image={Empty.PRESENTED_IMAGE_SIMPLE} />;

  return (
    <Flex ref={fileWorkspaceRef} vertical={isMobile} onKeyDownCapture={(event) => {
      // Option+Z produces “Ω” on macOS, so also match its physical key.
      if (!fileLoading && file?.ok && !file.binary && !previewKind && event.altKey && !event.ctrlKey && !event.metaKey
        && !event.shiftKey && !event.nativeEvent.isComposing && (event.code === 'KeyZ' || event.key.toLowerCase() === 'z')) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) setWordWrap((current) => !current);
      }
    }} style={{ height: '100%', minHeight: 0, overflow: 'hidden', borderTop: `1px solid ${s.borderSecondary}` }}>
      <Flex vertical style={{ flex: 1, minWidth: 0, minHeight: 0, background: s.bgBase }}>
        <Flex align="center" justify="space-between" gap={space[2]} style={{ minHeight: 42, padding: `${space[2]}px ${space[3]}px`, borderBottom: `1px solid ${s.borderSecondary}`, flexShrink: 0 }}>
          <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
            {displayedPath ? (
              <FilePathBreadcrumb
                key={selectedAbsolutePath ? 'absolute' : 'worktree'}
                selectedPath={displayedPath}
                getDirectoryNodes={getDirectoryNodes}
                pathTones={pathTones}
                textColor={s.textSecondary}
                onOpenFile={selectedAbsolutePath ? openAbsoluteFile : openFile}
              />
            ) : <Text type="secondary">{readOnly ? '选择右侧文件查看' : '选择右侧文件开始编辑'}</Text>}
          </div>
          <Flex align="center" gap={space[1]}>
            {downloadUrl && file?.ok && (!file.binary || previewKind) ? (
              <Tooltip title="下载文件">
                <Button size="small" type="text" icon={<DownloadOutlined />} aria-label="下载文件" href={downloadUrl} />
              </Tooltip>
            ) : null}
            {canEditFile ? (
              <Button size="small" type="primary" disabled={fileLoading || fileSaving || fileMutating || editorContent === savedContent} loading={fileSaving} onClick={() => void saveFile()}>Save</Button>
            ) : selectedAbsolutePath && file?.ok && !file.binary && !file.truncated && !previewKind ? (
              <Tooltip title={!readOnly && file.textUpdates !== 1 ? '更新开发机 Agent 后可编辑支持的文本文件' : '当前文件或其所在目录不允许通过面板保存'}>
                <Text type="secondary">只读</Text>
              </Tooltip>
            ) : null}
            <Tooltip title={fileTreeCollapsed ? '展开文件资源' : '收起文件资源'}>
              <Button
                size="small"
                type="text"
                aria-label={fileTreeCollapsed ? '展开文件资源' : '收起文件资源'}
                aria-pressed={!fileTreeCollapsed}
                icon={fileTreeCollapsed ? <LayoutOutlined /> : <LayoutFilled />}
                onClick={() => setFileTreeCollapsed((collapsed) => !collapsed)}
              />
            </Tooltip>
          </Flex>
        </Flex>
        <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', position: 'relative' }}>
          {!displayedPath ? (
            <Flex align="center" justify="center" style={{ height: '100%' }}><Empty description="从右侧资源树选择文件" image={Empty.PRESENTED_IMAGE_SIMPLE} /></Flex>
          ) : <FileResourceContent path={displayedPath} file={file} loading={fileLoading} previewUrl={previewUrl} downloadUrl={downloadUrl}
            onError={(error) => setFile({ ok: false, error })}>
            <>
              <TaskFileCodeEditor
                value={editorContent}
                wrap={wordWrap}
                onToggleWrap={() => setWordWrap((current) => !current)}
                editable={canEditFile}
                extensions={editorExtensions}
                json={displayedPath.toLowerCase().endsWith('.json')}
                formatDisabled={!canEditFile || fileSaving || fileMutating}
                saving={fileSaving}
                onFormat={formatJsonFile}
                onCreateEditor={(view) => {
                  editorViewRef.current = view;
                  revealTargetLine(targetLineRef.current ?? undefined);
                  targetLineRef.current = null;
                }}
                onChange={setEditorContent}
              />
              {file?.truncated ? <Text type="secondary" style={{ position: 'absolute', insetInlineEnd: space[3], bottom: space[2] }}>文件较大，仅展示前 1 MiB。</Text> : null}
            </>
          </FileResourceContent>}
        </div>
      </Flex>

      {!fileTreeCollapsed ? <Flex ref={fileTreePanelRef} vertical onKeyDownCapture={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.altKey && event.key.toLowerCase() === 'f') {
          event.preventDefault(); event.stopPropagation(); searchInputRef.current?.focus({ cursor: 'all' });
        }
      }} style={{ position: 'relative', width: isMobile ? '100%' : fileTreeWidth, height: isMobile ? fileTreeHeight : undefined, flexShrink: 0, minHeight: 0, borderInlineStart: isMobile ? undefined : `1px solid ${s.borderSecondary}`, borderTop: isMobile ? `1px solid ${s.borderSecondary}` : undefined, background: s.bgContainer }}>
        <ResizeHandle
          label={isMobile ? '调整文件资源树高度' : '调整文件资源树宽度'}
          orientation={isMobile ? 'horizontal' : 'vertical'}
          edge="start"
          min={isMobile ? FILE_TREE_MIN_HEIGHT : FILE_TREE_MIN_WIDTH}
          max={isMobile
            ? Math.max(FILE_TREE_MIN_HEIGHT, (fileWorkspaceRef.current?.getBoundingClientRect().height ?? FILE_TREE_HEIGHT + FILE_EDITOR_MIN_HEIGHT) - FILE_EDITOR_MIN_HEIGHT)
            : Math.max(FILE_TREE_MIN_WIDTH, (fileWorkspaceRef.current?.getBoundingClientRect().width ?? FILE_TREE_WIDTH + FILE_EDITOR_MIN_WIDTH) - FILE_EDITOR_MIN_WIDTH)}
          value={Math.round(isMobile ? fileTreeHeight : fileTreeWidth)}
          active={resizingFileTree}
          onPointerDown={handleFileTreeResizeStart}
          onPointerMove={handleFileTreeResizeMove}
          onPointerUp={handleFileTreeResizeEnd}
          onPointerCancel={handleFileTreeResizeCancel}
          onKeyDown={handleFileTreeResizeKeyDown}
        />
        <Flex align="center" justify="space-between" style={{ minHeight: 42, padding: `${space[2]}px ${space[3]}px`, borderBottom: `1px solid ${s.borderSecondary}`, flexShrink: 0 }}>
          <Text strong>文件资源</Text>
          {!readOnly ? <Button size="small" type="text" icon={<PlusOutlined />} onClick={onAddRepo}>添加仓库</Button> : null}
        </Flex>
        {readOnly ? <Button size="small" type="text" icon={<ReloadOutlined />} onClick={onRefresh}>刷新文件树</Button> : <FileTreeSearchControls query={fileFilter} onQuery={setFileFilter} options={searchOptions} onOptions={setSearchOptions}
          inputRef={searchInputRef} onKeyDown={handleSearchKey} actions={<>
          <Tooltip title="全部收起">
            <Button
              aria-label="全部收起文件夹"
              disabled={(searching ? searchExpandedPaths : expandedPaths).length === 0}
              size="small"
              type="text"
              icon={<VerticalAlignMiddleOutlined />}
              onClick={() => {
                if (searching) setSearchExpandedPaths([]);
                else setExpandedPaths([]);
              }}
            />
          </Tooltip>
          <Tooltip title="重新从 DevBox 获取文件树和 Git 变更">
            <Button
              aria-label="刷新文件树和 Git 变更"
              size="small"
              type="text"
              icon={<ReloadOutlined />}
              onClick={onRefresh}
            />
          </Tooltip>
        </>} />}
        {searching ? <Flex vertical gap={4} role="status" aria-live="polite" style={{ padding: '0 12px 8px' }}>
          {searchLoading ? <Text type="secondary"><Spin size="small" /> 正在搜索{fileSearch.stale && searchNodes.length ? '，暂时显示上次结果' : ''}…</Text> : null}
          {searchError ? <Text type="danger">{searchError} <Button size="small" onClick={fileSearch.retry}>重试</Button></Text> : null}
          {!searchLoading && !searchError && fileSearch.result ? <Text type="secondary">
            已显示 {fileSearch.result.entries.filter((entry) => entry.match).length} 个匹配{fileSearch.result.total != null ? ` / ${fileSearch.result.total}` : ''}
          </Text> : null}
          {fileSearch.result && fileSearch.result.searchVersion !== 2 ? <Text type="warning">当前 DevBox 版本较旧，需更新 weacon-agent 才能使用匹配方式、路径与排除设置。</Text> : null}
        </Flex> : null}
        <div className="task-file-resource-tree" tabIndex={0} aria-label="文件资源树" aria-busy={searchLoading} onKeyDownCapture={handleSearchKey} style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: `0 4px ${space[2]}px` }}>
          {visibleNodes.length > 0 ? (
          <Tree<FileTreeNode>
            showIcon
            blockNode
            styles={{ item: { paddingInline: 4 } }}
            switcherIcon={<CaretDownOutlined style={{ fontSize: 10 }} />}
            treeData={visibleNodes}
            titleRender={fileTreeTitle}
            loadData={(node) => loadChildren(node as FileTreeNode)}
            expandedKeys={searching ? searchExpandedPaths : expandedPaths}
            selectedKeys={treeSelection ? [treeSelection] : []}
            onRightClick={({ event, node }) => {
              event.preventDefault();
              if (String(node.key).endsWith('/')) return;
              setFileContextMenu({ node: node as FileTreeNode, x: event.clientX, y: event.clientY });
            }}
            onExpand={(keys, info) => {
              if (searching) setSearchExpandedPaths(keys);
              else setExpandedPaths(keys);
              if (searching && info.expanded && info.node.match) void loadChildren(info.node as FileTreeNode).catch((error) => message.error(String(error)));
            }}
            onSelect={(_, info) => {
              setRevealedPath(null);
              const node = info.node as FileTreeNode;
              if (node.path.endsWith('/')) return;
              if (searching) setFocusedMatch(node.path);
              const isDirectory = isFileTreeDirectory(node) && (node.fileType !== 'symlink' || node.symlinkAccessible);
              if (isDirectory) {
                const current = searching ? searchExpandedPaths : expandedPaths;
                const next = current.includes(node.key)
                  ? current.filter((key) => key !== node.key)
                  : [...current, String(node.key)];
                if (searching) {
                  setSearchExpandedPaths(next);
                  if (!current.includes(node.key)) void loadChildren(node).catch((error) => message.error(String(error)));
                }
                else {
                  if (current.includes(node.key)) setExpandedPaths(next);
                  else void expandDirectory(node);
                }
                return;
              }
              if (node.fileType === 'file'
                || (node.fileType === 'symlink' && node.symlinkAccessible && node.symlinkTargetType === 'file')) {
                if (node.path.startsWith('/')) void openAbsoluteFile(node.path);
                else void openFile(node.path);
              }
            }}
          />
          ) : !searchLoading && !searchError ? <Empty description={searching ? '没有匹配的文件或文件夹' : '工作区暂无文件'} image={Empty.PRESENTED_IMAGE_SIMPLE} /> : null}
          {fileContextMenu ? (
            <Dropdown
              open
              trigger={[]}
              menu={{
                items: fileContextMenuItems(fileContextMenu.node),
                onClick: () => setFileContextMenu(null),
              }}
              onOpenChange={(open) => { if (!open) setFileContextMenu(null); }}
            >
              <span style={{ position: 'fixed', left: fileContextMenu.x, top: fileContextMenu.y, width: 1, height: 1 }} />
            </Dropdown>
          ) : null}
        </div>
      </Flex> : null}
      <style jsx>{`
        .task-file-resource-tree :global(.ant-tree) {
          background: transparent;
          width: max-content;
          min-width: 100%;
        }
        .task-file-resource-tree :global(.ant-tree-treenode) {
          width: max-content;
          min-width: 100%;
          padding-block: 0;
          white-space: nowrap;
        }
        .task-file-resource-tree :global(.ant-tree-indent-unit::before) {
          inset-block: 0;
          height: 100%;
        }
        .task-file-resource-tree :global(.ant-tree-indent-unit) {
          width: 16px;
        }
        .task-file-resource-tree :global(.ant-tree-node-content-wrapper) {
          display: flex;
          align-items: center;
          flex: 1;
          min-width: 0;
          border-radius: var(--bx-radius-sm);
        }
        .task-file-resource-tree :global(.ant-tree-iconEle) {
          flex: 0 0 24px;
          width: 24px;
          margin-inline-end: 4px;
          text-align: center;
        }
        .task-file-resource-tree :global(.ant-tree-title) {
          display: block;
          flex: none;
          white-space: nowrap;
        }
        :global(.task-file-tone-added) {
          color: ${s.colorSuccess};
        }
        :global(.task-file-tone-modified) {
          color: ${s.colorWarning};
        }
        :global(.task-file-tone-deleted),
        :global(.task-file-tone-conflict) {
          color: ${s.colorError};
        }
        :global(.task-file-icon-secondary) {
          color: ${s.textSecondary};
        }
        :global(.task-file-icon-tertiary) {
          color: ${s.textTertiary};
        }
      `}</style>
    </Flex>
  );
}

interface TaskRightPanelProps {
  taskId: string;
  chatId?: string;
  chatTaskId?: string;
  lineageChatId?: string;
  lineageRunState?: ChatLineageNode['runState'];
  onLineageNodesChange: (nodes: readonly ChatLineageNode[] | null) => void;
  onOpenLineageChat: (node: ChatLineageNode) => void;
  temporaryChatRequest?: { mainChatId: string; requestId: string } | null;
  onTemporaryChatConsumed?: (requestId: string) => void;
  onSharingChanged?: (chatId: string, enabled: boolean) => void;
  readOnly?: boolean;
  agentId: string;
  agentIp: string;
  requirementId?: number | null;
  requirement?: RequirementSummary | null;
  requirementName?: string | null;
  requirementMissing?: boolean;
  requirementFields?: RequirementAssociationField[];
  requirementReadOnly?: boolean;
  requirementError?: string | null;
  currentTeamId?: number | null;
  currentTeamRequirements?: RequirementSummary[];
  teams?: TeamSummary[];
  onSwitchTeam?: (teamId: number) => void;
  onRequirementSaved?: (requirement: RequirementSummary) => void;
  onRequirementRebound?: (requirementId: number | null) => void;
  onRequirementRetry?: () => void;
  fileFocusRequest?: RightPanelRequest | null;
  onFileFocusConsumed?: (requestId: string) => void;
}

// Keep the graph and its viewport alive across Task boundaries. All workspace
// controls, pending forms and terminal sessions still belong to a single Task.
export function TaskRightPanel(props: TaskRightPanelProps) {
  const { taskId, chatId, lineageChatId, lineageRunState, onOpenLineageChat, readOnly = false,
    temporaryChatRequest, fileFocusRequest } = props;
  const panelVisible = useChatReadVisibility();
  const [requestedTab, setActiveTab] = useState<PanelTab>(readRightPanelTab);
  const unavailable = (requestedTab === 'lineage' && !lineageChatId)
    || (readOnly && (requestedTab === 'shell' || requestedTab === 'port' || requestedTab === 'temporary-chat'));
  const activeTab = unavailable ? 'file' : requestedTab;

  useEffect(() => {
    const selectRequestedTab = (event: Event) => {
      const detail = (event as CustomEvent<RightPanelRequest | RightPanelTab>).detail;
      const request = typeof detail === 'string' ? { tab: detail } : detail;
      if (!request?.tab || (readOnly && (request.tab === 'shell' || request.tab === 'port' || request.tab === 'temporary-chat'))) return;
      if (request.tab === 'file' && (request.filePath || request.absoluteFilePath)) {
        return;
      }
      setActiveTab(request.tab);
    };
    window.addEventListener(OPEN_RIGHT_PANEL_EVENT, selectRequestedTab);
    return () => window.removeEventListener(OPEN_RIGHT_PANEL_EVENT, selectRequestedTab);
  }, [readOnly]);

  useEffect(() => {
    if (!chatId && activeTab === 'sharing') setActiveTab('file');
  }, [activeTab, chatId]);

  useEffect(() => {
    if (readOnly || !temporaryChatRequest || temporaryChatRequest.mainChatId !== chatId) return;
    setActiveTab('temporary-chat');
  }, [chatId, readOnly, temporaryChatRequest]);

  useEffect(() => {
    if (fileFocusRequest?.taskId === taskId && (fileFocusRequest.filePath || fileFocusRequest.absoluteFilePath)) setActiveTab('file');
  }, [fileFocusRequest, taskId]);

  const selectTab = useCallback((key: string) => {
    const tab = key as PanelTab;
    if (tab !== activeTab) trackSurfaceItemSelected('tasks', 'task_right_panel', tab, activeTab);
    setActiveTab(tab);
    persistRightPanelTab(tab);
  }, [activeTab]);

  useEffect(() => {
    setAnalyticsSurfaceItem('task_right_panel', activeTab, { entityType: 'task', entityId: taskId });
  }, [activeTab, taskId]);

  return (
    <Flex vertical style={{ height: '100%', minHeight: 0 }}>
      <Tabs
        activeKey={activeTab}
        onChange={selectTab}
        tabBarStyle={activeTab === 'temporary-chat' ? { marginBottom: 0 } : undefined}
        items={[
          { key: 'file', label: 'Worktree' },
          { key: 'script', label: 'Script' },
          ...(!readOnly ? [{ key: 'port', label: 'Port' }] : []),
          { key: 'git', label: 'Git' },
          ...(!readOnly ? [{ key: 'shell', label: 'Shell' }] : []),
          ...(!readOnly ? [{ key: 'temporary-chat', label: '临时对话' }] : []),
          { key: 'requirement', label: '需求详情' },
          ...(chatId ? [{ key: 'sharing', label: '分享' }] : []),
          ...(lineageChatId ? [{ key: 'lineage', label: '调用链' }] : []),
        ]}
        style={{ padding: `0 ${space[3]}px`, flexShrink: 0 }}
      />
      {activeTab === 'lineage' && panelVisible && lineageChatId ? (
        <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
          <ChatLineagePanel chatId={lineageChatId} currentRunState={lineageRunState}
            onNodesChange={props.onLineageNodesChange} onOpenChat={onOpenLineageChat} />
        </div>
      ) : null}
      <TaskPanelContent key={taskId} {...props} activeTab={activeTab} />
    </Flex>
  );
}

function TaskPanelContent({
  taskId, chatId, chatTaskId, lineageChatId, activeTab, temporaryChatRequest, onTemporaryChatConsumed,
  onSharingChanged, readOnly = false, agentId, agentIp, requirementId, requirement, requirementName,
  requirementMissing = false, requirementFields = [], requirementReadOnly = true, requirementError,
  currentTeamId, currentTeamRequirements = [], teams = [], onSwitchTeam, onRequirementSaved,
  onRequirementRebound, onRequirementRetry, fileFocusRequest, onFileFocusConsumed,
}: TaskRightPanelProps & { activeTab: PanelTab }) {
  const { message, modal } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [shellLoaded, setShellLoaded] = useState(false);
  const [temporaryChatLoaded, setTemporaryChatLoaded] = useState(false);
  const [repoOpen, setRepoOpen] = useState(false);
  const [repoLoading, setRepoLoading] = useState(false);
  const [repoSubmitting, setRepoSubmitting] = useState(false);
  const [rebindOpen, setRebindOpen] = useState(false);
  const [rebindSubmitting, setRebindSubmitting] = useState(false);
  const [nextRequirementId, setNextRequirementId] = useState<number>();
  const [repoOptions, setRepoOptions] = useState<Array<{ value: string; label: string; defaultBranch: string }>>([]);
  const [fileRevision, setFileRevision] = useState(0);
  const [gitRevision, setGitRevision] = useState(0);
  const [gitRepositories, setGitRepositories] = useState<GitStatusRepository[]>([]);
  const [repoForm] = Form.useForm<{ repo: string; branch: string }>();
  const repoPollRef = useRef(0);
  const panelScrollRef = useRef<HTMLDivElement>(null);
  const requirementTeam = requirement
    ? teams.find((team) => team.id === requirement.team_id && !team.archived_at) ?? null
    : null;
  const requirementIsInAnotherTeam = Boolean(requirement && requirement.team_id !== currentTeamId);

  const submitRebind = useCallback(async () => {
    if (!nextRequirementId) return;
    setRebindSubmitting(true);
    try {
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}`), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requirementId: nextRequirementId, teamId: currentTeamId }),
      });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error || '换绑需求失败');
      setRebindOpen(false);
      setNextRequirementId(undefined);
      onRequirementRebound?.(nextRequirementId);
      message.success('需求已换绑');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setRebindSubmitting(false);
    }
  }, [currentTeamId, message, nextRequirementId, onRequirementRebound, taskId]);

  const confirmUnbind = useCallback(() => {
    if (!requirementId) return;
    modal.confirm({
      title: '解绑需求',
      content: `确定解除与需求「${requirement?.name ?? requirementName ?? requirementId}」的绑定吗？`,
      okText: '解绑',
      okButtonProps: { danger: true },
      cancelText: '取消',
      async onOk() {
        const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}`), {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requirementId: null }),
        });
        const body = await response.json();
        if (!response.ok || !body.ok) throw new Error(body.error || '解绑需求失败');
        onRequirementRebound?.(null);
        message.success('需求已解绑');
      },
    });
  }, [message, modal, onRequirementRebound, requirement?.name, requirementId, requirementName, taskId]);

  const refreshGit = useCallback(() => setGitRevision((value) => value + 1), []);
  const refreshWorkspace = useCallback(() => {
    setFileRevision((value) => value + 1);
    refreshGit();
  }, [refreshGit]);

  const showTaskContent = activeTab !== 'lineage';
  useEffect(() => {
    if (!showTaskContent) return;
    let cancelled = false;
    void fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/git?operation=status`), { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json() as GitStatusResponse;
        if (!response.ok || !body.ok) throw new Error(body.error || 'Git 状态加载失败');
        if (!cancelled) setGitRepositories(body.repositories ?? []);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [gitRevision, taskId, showTaskContent]);

  useEffect(() => () => {
    repoPollRef.current += 1;
  }, []);

  const refreshWhenRepoReady = useCallback((repoName: string) => {
    const pollId = repoPollRef.current + 1;
    repoPollRef.current = pollId;
    let attempts = 0;
    const poll = async () => {
      if (repoPollRef.current !== pollId) return;
      attempts += 1;
      try {
        const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}`), { cache: 'no-store' });
        const json = await response.json();
        const ready = response.ok && json.ok
          && Array.isArray(json.task?.repos)
          && json.task.repos.some((repo: { name?: string }) => repo.name === repoName);
        if (ready) {
          setFileRevision((value) => value + 1);
          refreshGit();
          return;
        }
      } catch {
        // The regular task refresh and the next poll will retry transient errors.
      }
      if (attempts < 80 && repoPollRef.current === pollId) window.setTimeout(() => void poll(), 1500);
    };
    window.setTimeout(() => void poll(), 1000);
  }, [refreshGit, taskId]);

  const openAddRepo = useCallback(async () => {
    setRepoOpen(true);
    setRepoLoading(true);
    repoForm.resetFields();
    try {
      const [taskResponse, reposResponse] = await Promise.all([
        fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}`), { cache: 'no-store' }),
        fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'repo-list' }),
        }),
      ]);
      const taskJson = await taskResponse.json();
      const reposJson = await reposResponse.json();
      if (!taskResponse.ok || !taskJson.ok) throw new Error(taskJson.error || '任务加载失败');
      const body = reposJson.body ?? reposJson;
      if (!reposResponse.ok || !body.ok) throw new Error(body.error || '仓库加载失败');
      const existing = new Set<string>((taskJson.task.repos ?? []).map((repo: { name: string }) => repo.name));
      const details = Array.isArray(body.result?.repoDetails) && body.result.repoDetails.length > 0
        ? body.result.repoDetails
        : Array.isArray(body.result?.repos)
          ? body.result.repos.map((name: unknown) => ({ name, status: 'ready', defaultBranch: '' }))
          : [];
      setRepoOptions(details
        .filter((repo: { name?: string; status?: string }) => repo.name && repo.status !== 'missing' && repo.status !== 'invalid' && !existing.has(repo.name))
        .map((repo: { name: string; defaultBranch?: string }) => ({
          value: repo.name,
          label: repo.name,
          defaultBranch: repo.defaultBranch ?? '',
        })));
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
      setRepoOpen(false);
    } finally {
      setRepoLoading(false);
    }
  }, [agentId, message, repoForm, taskId]);

  const submitAddRepo = useCallback(async () => {
    let values: { repo: string; branch: string };
    try {
      values = await repoForm.validateFields();
    } catch {
      return;
    }
    setRepoSubmitting(true);
    try {
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/repos`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: values.repo, branch: values.branch.trim() }),
      });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || json.body?.error || '关联仓库失败');
      message.success('仓库 worktree 正在创建，完成后会自动出现在任务中');
      setRepoOpen(false);
      refreshWhenRepoReady(values.repo);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setRepoSubmitting(false);
    }
  }, [message, refreshWhenRepoReady, repoForm, taskId]);

  useEffect(() => {
    if (!readOnly && activeTab === 'shell') setShellLoaded(true);
    if (!readOnly && activeTab === 'temporary-chat') setTemporaryChatLoaded(true);
  }, [activeTab, readOnly]);

  const content = useMemo(() => {
    if (activeTab === 'lineage') return null;
    if (activeTab === 'sharing') return chatId
      ? <ChatSharing key={chatId} taskId={chatTaskId ?? taskId} chatId={chatId} hasLineage={Boolean(lineageChatId)} onChanged={onSharingChanged} />
      : <Empty description="请选择一个对话" style={{ marginTop: space[5] }} />;
    if (activeTab === 'requirement') {
      if (requirementId && !requirement && !requirementMissing) return requirementError
        ? <Alert
            type="error"
            showIcon
            message="需求详情加载失败"
            description={requirementError}
            action={onRequirementRetry ? <Button size="small" onClick={onRequirementRetry}>重试</Button> : undefined}
            style={{ margin: space[3] }}
          />
        : <Flex align="center" justify="center" style={{ height: '100%' }}><Spin /></Flex>;
      return <Flex vertical style={{ height: '100%', minHeight: 0 }}>
        <Flex align="center" gap={space[2]} style={{ padding: `${space[3]}px ${space[4]}px`, borderBottom: `1px solid ${s.borderSecondary}` }}>
          <Text type="secondary" style={{ flexShrink: 0 }}>当前需求</Text>
          <Text ellipsis title={requirement?.name ?? requirementName ?? undefined} type={requirement ? undefined : 'secondary'} style={{ flex: 1, minWidth: 0 }}>
            {requirement?.name ?? requirementName ?? '未绑定需求'}
          </Text>
          {requirementMissing ? <BusinessTag type="warning" compact>需求已消失</BusinessTag> : null}
          {requirementIsInAnotherTeam ? requirementTeam ? (
            <Button type="link" size="small" style={{ height: 'auto', padding: 0 }} onClick={() => onSwitchTeam?.(requirementTeam.id)}>
              {`切换到「${requirementTeam.name}」`}
            </Button>
          ) : <Text type="secondary">所属空间不可访问</Text> : null}
          <Tooltip title="换绑需求">
            <Button type="text" size="small" aria-label="换绑需求" icon={<SwapOutlined />} disabled={readOnly || !currentTeamId || currentTeamRequirements.length === 0} onClick={() => {
              setNextRequirementId(requirement && requirement.team_id === currentTeamId ? requirement.id : undefined);
              setRebindOpen(true);
            }} />
          </Tooltip>
          {requirementId ? <Tooltip title="解绑需求">
            <Button type="text" size="small" danger disabled={readOnly} aria-label="解绑需求" icon={<DisconnectOutlined />} onClick={confirmUnbind} />
          </Tooltip> : null}
        </Flex>
        {requirement ? <RequirementDetails
          teamId={requirement.team_id}
          requirement={requirement}
          fields={requirementFields}
          readOnly={readOnly || requirementReadOnly}
          onSaved={onRequirementSaved ?? (() => undefined)}
        /> : null}
      </Flex>;
    }
    if (activeTab === 'file') return <TaskFiles readOnly={readOnly} key={taskId} taskId={taskId} repositories={gitRepositories} refreshKey={fileRevision} onAddRepo={() => void openAddRepo()} onFileSaved={refreshGit} onRefresh={refreshWorkspace} focusRequest={fileFocusRequest?.taskId === taskId && (fileFocusRequest.filePath || fileFocusRequest.absoluteFilePath) ? { path: fileFocusRequest.filePath, absolutePath: fileFocusRequest.absoluteFilePath, line: fileFocusRequest.fileLine, requestId: fileFocusRequest.requestId ?? String(Date.now()) } : null} onFocusConsumed={onFileFocusConsumed} />;
    if (activeTab === 'script') return <TaskAutomations taskId={taskId} readOnly={readOnly} />;
    if (!readOnly && activeTab === 'port') return <div style={{ padding: `0 ${space[3]}px ${space[3]}px` }}><DevboxPorts agentId={agentId} agentIp={agentIp} compact /></div>;
    return <TaskGit key={taskId} taskId={taskId} scrollRef={panelScrollRef} />;
  }, [chatId, chatTaskId, lineageChatId, onSharingChanged, readOnly, activeTab, agentId, agentIp, confirmUnbind, currentTeamId, currentTeamRequirements.length, fileFocusRequest, fileRevision, gitRepositories, onFileFocusConsumed, onRequirementRetry, onRequirementSaved, onSwitchTeam, openAddRepo, refreshGit, refreshWorkspace, requirement, requirementError, requirementFields, requirementId, requirementIsInAnotherTeam, requirementMissing, requirementName, requirementReadOnly, requirementTeam, s.borderSecondary, taskId]);

  return (
    <>
      <div ref={panelScrollRef} hidden={activeTab === 'lineage'} style={{ flex: 1, minHeight: 0, overflow: activeTab === 'file' || activeTab === 'shell' || activeTab === 'requirement' || activeTab === 'temporary-chat' ? 'hidden' : 'auto' }}>
        <div style={{ display: activeTab === 'shell' ? 'block' : 'none', height: '100%' }}>
          {!readOnly && shellLoaded ? <TaskShell taskId={taskId} active /> : null}
        </div>
        <div style={{ display: activeTab === 'temporary-chat' ? 'block' : 'none', height: '100%' }}>
          <ChatReadVisibilityProvider visible={activeTab === 'temporary-chat'}>
            {!readOnly && temporaryChatLoaded && chatId ? <TaskTemporaryChatPanel key={chatId} mainChatId={chatId}
              ensureChatRequestId={temporaryChatRequest?.mainChatId === chatId && activeTab === 'temporary-chat' ? temporaryChatRequest.requestId : undefined}
              onEnsureChatConsumed={onTemporaryChatConsumed} /> : !readOnly && temporaryChatLoaded ? <Flex align="center" justify="center" style={{ height: '100%', padding: space[5], textAlign: 'center' }}><Typography.Text type="secondary">请先在左侧选择一个主对话，再创建临时对话。</Typography.Text></Flex> : null}
          </ChatReadVisibilityProvider>
        </div>
        {activeTab === 'shell' || activeTab === 'temporary-chat' ? null : content}
      </div>
      <Modal
        open={rebindOpen}
        title="换绑需求"
        okText="确定换绑"
        confirmLoading={rebindSubmitting}
        okButtonProps={{ disabled: !nextRequirementId || nextRequirementId === requirementId }}
        onOk={() => void submitRebind()}
        onCancel={() => setRebindOpen(false)}
        destroyOnClose
      >
        <Select
          showSearch
          autoFocus
          optionFilterProp="label"
          placeholder="输入需求名称搜索"
          value={nextRequirementId}
          onChange={setNextRequirementId}
          options={currentTeamRequirements.map((item) => ({ value: item.id, label: item.name }))}
          style={{ width: '100%' }}
        />
      </Modal>
      <Modal
        open={repoOpen}
        title="Add repo"
        okText="关联"
        confirmLoading={repoSubmitting}
        onOk={() => void submitAddRepo()}
        onCancel={() => setRepoOpen(false)}
        destroyOnClose
      >
        <Spin spinning={repoLoading}>
          <Form form={repoForm} layout="vertical" preserve={false}>
            <Form.Item name="repo" label="仓库" rules={[{ required: true, message: '请选择仓库' }]}>
              <Select
                placeholder={repoOptions.length ? '选择该开发机上已 clone 的仓库' : '暂无可关联仓库'}
                options={repoOptions}
                onChange={(name) => {
                  const selected = repoOptions.find((option) => option.value === name);
                  repoForm.setFieldValue('branch', selected?.defaultBranch ?? '');
                }}
              />
            </Form.Item>
            <Form.Item name="branch" label="Base 分支" rules={[{ required: true, message: '请输入 base 分支' }]}>
              <Input placeholder="如 main" />
            </Form.Item>
          </Form>
        </Spin>
      </Modal>
    </>
  );
}
