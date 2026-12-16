import { buildPlatformActionFooter, buildPlatformLink } from './card-elements.ts';
import { CHAT_STATUSES, CHAT_STATUS_LABELS, type ChatStatus } from '../tasks/chat-status';
import { sanitizeUserBotCardMarkdown } from './card-content';

export const GROUP_TASKS_PAGE_SIZE = 10;
export const TASKS_RESUME_HELP = '如何续聊：发送 @UserBot /tasks #编号 你的指令，例如 @UserBot /tasks #12 继续任务！';

export function groupTasksBoardUrl(requirementId: number): string {
  return `${(process.env.WEACON_PUBLIC_URL || 'http://127.0.0.1:4600/weacon').replace(/\/+$/, '')}/requirements?requirement=${requirementId}&view=work`;
}

export interface GroupTaskListRow {
  number: string;
  title: string;
  status: ChatStatus;
  taskName: string;
  ownerName: string;
  availability: string;
}

export interface GroupTasksCard {
  requirementId: number;
  requirementName: string;
  generatedAt: string;
  page: number;
  total: number;
  counts: Partial<Record<ChatStatus, number>>;
  rows: GroupTaskListRow[];
}

const plain = (text: string, limit = 160) => Array.from(sanitizeUserBotCardMarkdown(text)).slice(0, limit).join('');

export function buildGroupTasksCard(content: GroupTasksCard): Record<string, unknown> {
  const pages = Math.max(1, Math.ceil(content.total / GROUP_TASKS_PAGE_SIZE));
  const summary = CHAT_STATUSES.map((status) => `${CHAT_STATUS_LABELS[status]} ${content.counts[status] ?? 0}`).join(' · ');
  const paging = [
    `共 ${content.total} 个有状态的对话 · 第 ${content.page}/${pages} 页`,
    ...(content.page > 1 ? [`上一页：@UserBot /tasks page ${content.page - 1}`] : []),
    ...(content.page < pages ? [`下一页：@UserBot /tasks page ${content.page + 1}`] : []),
  ].join('\n');
  const columns = [
    ['status', '状态'], ['number', '编号'], ['title', '对话'], ['task', '所属任务'], ['owner', '负责人'], ['availability', '续聊条件'],
  ].map(([name, display_name]) => ({ name, display_name, data_type: 'text', width: 'auto' }));
  return {
    schema: '2.0',
    config: { width_mode: 'fill' },
    header: { title: { tag: 'plain_text', content: `需求任务清单：${plain(content.requirementName, 80)}` }, template: 'blue' },
    body: { elements: [
      { tag: 'markdown', content: `${summary}\n生成时间：${content.generatedAt}` },
      ...(content.rows.length ? [{ tag: 'table', page_size: GROUP_TASKS_PAGE_SIZE,
        columns, rows: content.rows.map((row) => ({
          status: CHAT_STATUS_LABELS[row.status], number: `#${row.number}`, title: plain(row.title),
          task: plain(row.taskName, 80), owner: plain(row.ownerName, 60), availability: row.availability,
        })),
      }] : [{ tag: 'markdown', content: '当前需求暂无有状态标记的对话。' }]),
      { tag: 'markdown', content: paging },
      { tag: 'markdown', content: TASKS_RESUME_HELP },
      ...buildPlatformActionFooter([buildPlatformLink(groupTasksBoardUrl(content.requirementId), '查看需求工作看板')]),
    ] },
  };
}
