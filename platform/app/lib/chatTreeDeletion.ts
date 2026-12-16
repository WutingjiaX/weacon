import type { App } from 'antd';
import { withBase } from './basePath';

type DialogControls = ReturnType<typeof App.useApp>;

/** Preview the branch after the first prompt, then require an explicit confirmation for multiple Chats. */
export function confirmChatTreeDeletion({ chatId, title, local = false, modal, message, onDeleted }: {
  chatId: string;
  title: string | null;
  local?: boolean;
  modal: Pick<DialogControls['modal'], 'confirm'>;
  message: Pick<DialogControls['message'], 'success' | 'error'>;
  onDeleted: (ids: ReadonlySet<string>) => void | Promise<void>;
}) {
  const url = withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}`);
  const label = title || '未命名对话';
  const reportError = (error: unknown) => { message.error(error instanceof Error ? error.message : '删除失败'); };
  const executeDeletion = async (confirmation: string, count: number) => {
    const response = await fetch(url, {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmation }),
    });
    const body = await response.json() as { ok?: boolean; error?: string; deletedChatIds?: unknown };
    const reportedIds = Array.isArray(body.deletedChatIds) ? body.deletedChatIds : [];
    const deleted = new Set(reportedIds.filter((id: unknown): id is string => typeof id === 'string'));
    if (deleted.size > 0) await onDeleted(deleted);
    if (!response.ok || !body.ok) throw new Error(body.error || '删除失败');
    if (deleted.size !== count || !deleted.has(chatId)) throw new Error('删除结果未确认，请刷新后核对对话');
    message.success(local ? '已隐藏对话' : `已删除 ${count} 条对话`);
  };
  modal.confirm({
    title: `${local ? '隐藏' : '删除'}对话「${label}」？`,
    content: local ? '将在平台列表中隐藏这条对话。' : '平台记录和 DevBox 上的原生会话会一起删除，且不可恢复。',
    okText: local ? '隐藏' : '继续',
    okButtonProps: { danger: true },
    onOk: async () => {
      try {
        const response = await fetch(`${url}/deletion`, { cache: 'no-store' });
        const { ok, error, count, confirmation } = await response.json() as {
          ok?: boolean; error?: string; count?: number; confirmation?: string;
        };
        if (!response.ok || !ok || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1
          || typeof confirmation !== 'string') throw new Error(error || '无法确认删除范围');
        if (count === 1) {
          await executeDeletion(confirmation, count);
          return;
        }
        modal.confirm({
          title: `确认删除整条分支的 ${count} 条对话？`,
          content: `将删除「${label}」及其全部 ${count - 1} 条后代对话。平台记录与 DevBox 原生会话一并删除，此操作不可恢复。`,
          okText: '删除整条分支',
          okButtonProps: { danger: true },
          onOk: () => executeDeletion(confirmation, count).catch(reportError),
        });
      } catch (error) {
        reportError(error);
      }
    },
  });
}
