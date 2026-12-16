'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { App, Button, Checkbox, Dropdown, Tooltip, Typography, type MenuProps } from 'antd';
import { BranchesOutlined, EllipsisOutlined, EyeInvisibleOutlined, FolderOutlined, InboxOutlined, LaptopOutlined, LayoutOutlined, LinkOutlined } from '@ant-design/icons';
import type { LocalBranchSummary, LocalChatTreePath, LocalFolderSummary } from '@/module/local-chats/types';
import type { TaskChatRow, TaskRow } from '@/module/tasks/registry';
import { AgentProviderIcon } from './AgentProviderIcon';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import { TreeExpandButton } from './TreeExpandButton';
import { useLocalTreeLayer } from './useLocalTreeLayer';
import taskTreeRowStyles from './TaskTreeRow.module.css';

interface Props {
  agentId: string;
  selectedChatId: string | null;
  archived?: boolean;
  archivedFolderIds?: ReadonlySet<string>;
  onFolderArchived?: (folder: LocalFolderSummary) => void;
  onActiveFoldersChange?: (agentId: string, availableFolderIds: ReadonlySet<string>) => void;
  batchManagement?: {
    disabled: boolean;
    onStart: (folder: LocalFolderSummary) => void;
    selection?: {
      isSelected: (folder: LocalFolderSummary) => boolean;
      onToggle: (folder: LocalFolderSummary, checked: boolean) => void;
    };
  };
  reveal?: LocalChatTreePath | null;
  onRevealCancelled?: () => void;
  onNewChat?: (task: TaskRow, provider: 'codex' | 'claude-code') => void;
  onSelect: (chat: TaskChatRow, task: TaskRow, path: LocalChatTreePath) => void;
}
interface Actions {
  onHide: (taskId: string, chatId?: string) => Promise<boolean>;
  onCopy: (chat: TaskChatRow) => Promise<void>;
  onArchive: (folder: LocalFolderSummary) => void;
}

export async function requestLocalFolderArchive(folderId: string) {
  const response = await fetch(withBase(`/api/tasks/local-folders/${encodeURIComponent(folderId)}/archive`), { method: 'POST' });
  const body = await response.json();
  if (!response.ok || !body.ok) throw new Error(body.error || '归档失败');
}

function useLocalTreeExpansion({ reveal, onRevealCancelled }: Pick<Props, 'reveal' | 'onRevealCancelled'>, flattened = false) {
  // Keep the chat list open when a poll adds another branch and reveals this branch row.
  const [expanded, setExpanded] = useState(flattened);
  useEffect(() => { if (flattened || reveal) setExpanded(true); }, [flattened, reveal]);
  const toggleExpanded = () => {
    if (expanded && reveal) onRevealCancelled?.();
    setExpanded((value) => !value);
  };
  return { expanded, toggleExpanded };
}

function LocalChatGroup(props: Pick<Props, 'reveal' | 'onRevealCancelled'> & { renderFolders: () => ReactNode }) {
  const { expanded, toggleExpanded } = useLocalTreeExpansion(props);
  const nodeIcon = useNodeIcon();
  return <div>
    <div className={`${taskTreeRowStyles.row} ${taskTreeRowStyles.interactive}`} onClick={toggleExpanded}>
      <TreeExpandButton expanded={expanded} label={`${expanded ? '收起' : '展开'}本地对话`} onToggle={toggleExpanded} />
      <LaptopOutlined style={nodeIcon} />
      <Typography.Text style={{ fontSize: typography.fontSize.sm }}>本地对话</Typography.Text>
    </div>
    {expanded ? <div className={taskTreeRowStyles.children}>{props.renderFolders()}</div> : null}
  </div>;
}

// The DevBox owns folder polling. The group only mounts descendants while open.
export function LocalChatTree({ agentId, selectedChatId, reveal, onRevealCancelled, onSelect, archived = false,
  archivedFolderIds, onFolderArchived, onActiveFoldersChange, batchManagement, onNewChat }: Props) {
  const layer = useLocalTreeLayer<LocalFolderSummary>({ agentId, level: 'folders', archived: String(archived) });
  const { items, loading, error, refresh } = layer;
  const lastArchivedFolderIds = useRef(archivedFolderIds);
  useEffect(() => {
    if (lastArchivedFolderIds.current === archivedFolderIds) return;
    lastArchivedFolderIds.current = archivedFolderIds;
    void refresh();
  }, [archivedFolderIds, refresh]);
  const batchOperating = batchManagement?.disabled;
  useEffect(() => {
    if (archived || loading || error || batchOperating || !onActiveFoldersChange) return;
    const available = items.filter((folder) => folder.archiveSupported !== false && !archivedFolderIds?.has(folder.folderId));
    onActiveFoldersChange(agentId, new Set(available.map((folder) => folder.folderId)));
  }, [agentId, archived, archivedFolderIds, batchOperating, error, items, loading, onActiveFoldersChange]);
  const { message, modal } = App.useApp();
  const [locallyArchivedFolderIds, setLocallyArchivedFolderIds] = useState<Set<string>>(() => new Set());
  const archive: Actions['onArchive'] = (folder) => {
    // Consume the hook result so a rejected onOk stays open without an unhandled rejection.
    void modal.confirm({
      title: `归档目录「${folder.name}」？`,
      content: '该目录下所有分支和对话将移入已归档目录，历史仍可查看。不会删除本地文件，也不会停止终端中的对话。',
      okText: '归档', cancelText: '取消',
      onOk: async () => {
        try {
          await requestLocalFolderArchive(folder.folderId);
          if (onFolderArchived) onFolderArchived(folder);
          else {
            setLocallyArchivedFolderIds((current) => new Set([...current, folder.folderId]));
            await refresh();
          }
          message.success('目录已归档，可展开底部“归档任务”查看');
        } catch (failure) {
          message.error(failure instanceof Error ? failure.message : '归档失败');
          throw failure;
        }
      },
    }).then(() => undefined, () => undefined);
  };
  const hide: Actions['onHide'] = async (taskId, chatId) => {
    try {
      const response = await fetch(withBase(chatId ? `/api/tasks/chat/${encodeURIComponent(chatId)}` : `/api/tasks/${encodeURIComponent(taskId)}`), { method: 'DELETE' });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error || '隐藏失败');
      await layer.refresh();
      return true;
    } catch (failure) { message.error(failure instanceof Error ? failure.message : '隐藏失败'); return false; }
  };
  const copyLink = async (chat: TaskChatRow) => {
    try {
      const query = new URLSearchParams({ task: chat.task_id, chat: chat.chat_id });
      await navigator.clipboard.writeText(new URL(withBase(`/tasks?${query}`), window.location.origin).href);
      message.success('已复制对话链接，可在其他对话中引用');
    } catch { message.error('复制失败，请从浏览器地址栏复制对话链接'); }
  };
  const folders = archived ? [...items] : items.filter((folder) =>
    !archivedFolderIds?.has(folder.folderId) && !locallyArchivedFolderIds.has(folder.folderId));
  if (archived) folders.sort((a, b) => String(b.archivedAt ?? '').localeCompare(String(a.archivedAt ?? ''))
    || b.folderId.localeCompare(a.folderId));
  if (!archived && !folders.length) return reveal && error ? <LayerStatus {...layer} /> : null;
  const renderFolders = () => <div data-local-chat-tree={agentId} data-archived-local-folders={archived ? agentId : undefined} aria-busy={loading}>
    {folders.map((folder) => <LocalFolder key={folder.folderId} folder={folder} selectedChatId={selectedChatId}
      batchManagement={batchManagement}
      reveal={reveal?.agentId === agentId && reveal.folderId === folder.folderId ? reveal : null} onRevealCancelled={onRevealCancelled}
      onSelect={onSelect} onNewChat={onNewChat} onHide={hide} onCopy={copyLink} onArchive={archive} />)}
    <LayerStatus {...layer} />
  </div>;
  return archived ? renderFolders() : <LocalChatGroup reveal={reveal} onRevealCancelled={onRevealCancelled} renderFolders={renderFolders} />;
}

function LayerStatus({ error, refresh }: {
  error: string | null; refresh: () => Promise<unknown>;
}) {
  if (!error) return null;
  return <div role="status" className={taskTreeRowStyles.row}>
    <span className={taskTreeRowStyles.leafInset} aria-hidden="true" />
    <Typography.Text type="secondary">{error}</Typography.Text>
    <Button type="link" size="small" onClick={() => void refresh()}>重试</Button>
  </div>;
}

function useNodeIcon() {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  return { color: s.textTertiary, fontSize: typography.fontSize.base, width: typography.fontSize.base, flexShrink: 0 };
}

function LocalTreeMenuButton({ menu, label }: { menu: MenuProps; label: string }) {
  return <Dropdown trigger={['click']} menu={menu}>
    <Button size="small" type="text" icon={<EllipsisOutlined />} aria-label={label} title={label}
      style={{ flexShrink: 0 }} onClick={(event) => event.stopPropagation()} />
  </Dropdown>;
}

type FolderProps = Pick<Props, 'selectedChatId' | 'reveal' | 'onRevealCancelled' | 'onSelect' | 'batchManagement' | 'onNewChat'>
  & Actions & { folder: LocalFolderSummary };
function LocalFolder(props: FolderProps) {
  const { folder, reveal, onHide, batchManagement } = props;
  const { expanded, toggleExpanded } = useLocalTreeExpansion(props);
  const archived = Boolean(folder.archivedAt);
  const FolderIcon = archived ? LaptopOutlined : FolderOutlined;
  const layer = useLocalTreeLayer<LocalBranchSummary>(expanded
    ? { agentId: folder.agentId, folderId: folder.folderId, level: 'branches', archived: String(archived) }
    : null);
  const branches = [...layer.items].sort((a, b) => Date.parse(b.task.created_at) - Date.parse(a.task.created_at)
    || Number(b.task.id) - Number(a.task.id));
  const singleBranch = expanded && branches.length === 1 ? branches[0] : null;
  const hide: Actions['onHide'] = async (...args) => {
    const hidden = await onHide(...args);
    if (hidden) await layer.refresh();
    return hidden;
  };
  const nodeIcon = useNodeIcon();
  const menuItems: NonNullable<MenuProps['items']> = archived ? [] : [
    ...(batchManagement ? [{ key: 'batch-manage', icon: <LayoutOutlined />, label: '批量管理', disabled: batchManagement.disabled }] : []),
    { key: 'archive', icon: <InboxOutlined />, label: '归档目录', disabled: folder.archiveSupported === false },
  ];
  if (singleBranch) {
    if (!archived) menuItems.push({ type: 'divider' });
    menuItems.push({ key: 'hide', icon: <EyeInvisibleOutlined />,
      label: `隐藏本地分支（${singleBranch.branchName}）`, danger: true });
  }
  const menu: MenuProps = {
    items: menuItems,
    onClick: ({ key, domEvent }) => {
      domEvent.stopPropagation();
      if (key === 'batch-manage') batchManagement?.onStart(folder);
      if (key === 'archive') props.onArchive(folder);
      if (key === 'hide' && singleBranch) void hide(singleBranch.task.task_id);
    },
  };
  const folderRow = <div className={`${taskTreeRowStyles.row} ${taskTreeRowStyles.interactive}`} onClick={toggleExpanded}>
      {!archived && batchManagement?.selection ? <Checkbox
        aria-label={`选择本地目录「${folder.name}」`}
        checked={batchManagement.selection.isSelected(folder)}
        disabled={batchManagement.disabled || folder.archiveSupported === false}
        title={folder.archiveSupported === false ? '当前环境尚未启用本地目录归档' : undefined}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => batchManagement.selection?.onToggle(folder, event.target.checked)} /> : null}
      <TreeExpandButton expanded={expanded} label={`${expanded ? '收起' : '展开'}目录 ${folder.name}`} onToggle={toggleExpanded} />
      <FolderIcon style={nodeIcon} />
      <Tooltip title={folder.cwdAbsolute} placement="right">
        <Typography.Text ellipsis style={{ flex: 1, minWidth: 0, fontSize: typography.fontSize.sm }}>{folder.name}</Typography.Text>
      </Tooltip>
      {archived ? <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.xs, flexShrink: 0 }}>本地</Typography.Text> : null}
      {singleBranch ? <Typography.Text type="secondary" className="weacon-tabular" title={`${singleBranch.chatCount} 条对话`}
        style={{ fontSize: typography.fontSize.xs, flexShrink: 0 }}>{singleBranch.chatCount}</Typography.Text> : null}
      {folder.archivedAt ? <Tooltip title={`归档于 ${new Date(folder.archivedAt).toLocaleString('zh-CN')}`}>
        <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.xs, flexShrink: 0 }}>
          {new Date(folder.archivedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })} 归档
        </Typography.Text>
      </Tooltip> : null}
      {menuItems.length > 0 ? <LocalTreeMenuButton menu={menu} label="更多目录操作" /> : null}
    </div>;
  return <div data-local-folder-id={folder.folderId}>
    <Dropdown trigger={['contextMenu']} menu={menu} disabled={menuItems.length === 0}>{folderRow}</Dropdown>
    {expanded ? <div className={taskTreeRowStyles.children} aria-busy={layer.loading}>
      {branches.map((branch) => <LocalBranch key={branch.task.task_id} {...props} branch={branch} onHide={hide}
        flattened={branch === singleBranch} reveal={reveal?.taskId === branch.task.task_id ? reveal : null} />)}
      <LayerStatus {...layer} />
    </div> : null}
  </div>;
}

function LocalBranch(props: FolderProps & { branch: LocalBranchSummary; flattened: boolean }) {
  const { branch: { task, branchName, chatCount }, flattened, onHide } = props;
  const { expanded, toggleExpanded } = useLocalTreeExpansion(props, flattened);
  const nodeIcon = useNodeIcon();
  const branchMenu: MenuProps = {
    items: [{ key: 'hide', icon: <EyeInvisibleOutlined />, label: '隐藏本地分支', danger: true }],
    onClick: ({ domEvent }) => { domEvent.stopPropagation(); void onHide(task.task_id); },
  };
  return <div>
    {!flattened ? <Dropdown trigger={['contextMenu']} menu={branchMenu}>
      <div className={`${taskTreeRowStyles.row} ${taskTreeRowStyles.interactive}`} onClick={toggleExpanded}>
        <TreeExpandButton expanded={expanded} label={`${expanded ? '收起' : '展开'}分支 ${branchName}`} onToggle={toggleExpanded} />
        <BranchesOutlined style={nodeIcon} />
        <Typography.Text ellipsis style={{ flex: 1, minWidth: 0, fontSize: typography.fontSize.xs }}>{branchName}</Typography.Text>
        <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.xs, flexShrink: 0 }}>{chatCount}</Typography.Text>
        <LocalTreeMenuButton menu={branchMenu} label="更多分支操作" />
      </div>
    </Dropdown> : null}
    {props.onNewChat && !props.folder.archivedAt ? <Dropdown trigger={['click']} menu={{
      items: [{ key: 'claude-code', label: 'Claude Code' }, { key: 'codex', label: 'Codex' }],
      onClick: ({ key }) => props.onNewChat?.(task, key === 'codex' ? 'codex' : 'claude-code'),
    }}><Button size="small" type="text" style={{ marginInlineStart: space[5] }}>新建对话</Button></Dropdown> : null}
    {flattened || expanded ? <LocalChats {...props} indent={!flattened} /> : null}
  </div>;
}

function LocalChats({ folder, branch: { task }, indent, selectedChatId, onSelect, onHide, onCopy }: FolderProps & {
  branch: LocalBranchSummary;
  indent: boolean;
}) {
  const layer = useLocalTreeLayer<TaskChatRow>({ agentId: folder.agentId, folderId: folder.folderId, taskId: task.task_id, level: 'chats', archived: String(Boolean(folder.archivedAt)) });
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const hide = async (chatId: string) => { if (await onHide(task.task_id, chatId)) await layer.refresh(); };
  const chats = [...layer.items].sort((a, b) => Number(Boolean(b.pinned_at)) - Number(Boolean(a.pinned_at))
    || Date.parse(b.pinned_at || '') - Date.parse(a.pinned_at || '')
    || Date.parse(b.last_user_message_at || b.created_at) - Date.parse(a.last_user_message_at || a.created_at)
    || Number(b.id) - Number(a.id));
  return <div className={indent ? taskTreeRowStyles.children : undefined} aria-busy={layer.loading}>
    {chats.map((chat) => {
      const chatMenu: MenuProps = {
        items: [
          { key: 'copy', icon: <LinkOutlined />, label: '复制引用链接' },
          { type: 'divider' },
          { key: 'hide', icon: <EyeInvisibleOutlined />, label: '隐藏本地对话', danger: true },
        ],
        onClick: ({ key, domEvent }) => {
          domEvent.stopPropagation();
          if (key === 'copy') void onCopy(chat);
          if (key === 'hide') void hide(chat.chat_id);
        },
      };
      return <Dropdown key={chat.chat_id} trigger={['contextMenu']} menu={chatMenu}>
        <div className={`${taskTreeRowStyles.row} ${taskTreeRowStyles.interactive}`}
          data-task-id={task.task_id} data-task-chat-id={chat.chat_id} data-active={chat.chat_id === selectedChatId}>
          <button type="button"
            aria-current={chat.chat_id === selectedChatId ? 'page' : undefined}
            aria-label={`${chat.title || '新本地对话'} · 由终端管理`}
            title={`${chat.title || '新本地对话'} · 由终端管理`} onClick={() => onSelect(chat, task, {
              agentId: folder.agentId, folderId: folder.folderId, taskId: task.task_id, chatId: chat.chat_id, archived: Boolean(folder.archivedAt),
            })}
            style={{ display: 'flex', alignItems: 'center', alignSelf: 'stretch', gap: 'inherit', flex: 1, minWidth: 0, padding: 0, textAlign: 'start', cursor: 'pointer',
              border: 0, color: s.textPrimary, background: 'transparent', font: 'inherit' }}>
            <span className={taskTreeRowStyles.leafInset} aria-hidden="true" />
            <AgentProviderIcon provider={chat.provider} size={typography.fontSize.base} style={{ color: s.textTertiary }} />
            <Typography.Text ellipsis style={{ flex: 1, minWidth: 0, fontSize: typography.fontSize.xs }}>{chat.title || '新本地对话'}</Typography.Text>
          </button>
          <LocalTreeMenuButton menu={chatMenu} label="更多对话操作" />
        </div>
      </Dropdown>;
    })}
    <LayerStatus {...layer} />
  </div>;
}
