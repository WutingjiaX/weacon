import 'server-only';

import type { AgentBoundWorkspace } from '../agent-configs/types';
import { publicBotRequirementUrl } from '../analytics/bot-links';
import { approvalDisplay } from './approval-display';
import type { AgentApprovalInput } from './orchestrator-approvals';

/** Presentation snapshot only. Authorization and delivery always use the original grant and text. */
export interface AgentCardContext {
  agentName: string;
  agentScope?: 'personal' | 'team';
  account: string;
  ownerName: string;
  requirementName?: string;
  boundWorkspace?: AgentBoundWorkspace | null;
  taskName?: string;
  deviceName?: string;
}

const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});
const plain = (content: string) => ({ tag: 'plain_text', content });
const section = (content: string) => ({ tag: 'div', text: plain(content) });
const note = (content: string) => ({ tag: 'div', text: { ...plain(content), text_size: 'notation', text_color: 'grey' } });
const rule = { tag: 'hr' };
const title = '数字员工 Agent 派单审批';
const oneLine = (s: string) => s.replace(/\s+/gu, ' ').trim();

function disclosure(label: string, content: string) {
  return {
    tag: 'collapsible_panel', expanded: false,
    header: { title: plain(label), icon_position: 'right',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' } },
    elements: [section(content)],
  };
}

function instruction(text: string) {
  const chars = Array.from(text);
  if (chars.length <= 100 && text.split(/\r?\n/).length <= 3) return [section(text)];
  // The preview is a literal prefix. Only the verbatim, plain-text original is approved.
  const prefix = chars.slice(0, 96).join('').trim();
  const sentence = prefix.match(/^[^。！？\n]{10,}[。！？]/u)?.[0];
  return [section(sentence || oneLine(prefix) + '…'), disclosure(`查看完整任务指令（${chars.length} 字）`, text)];
}

function workspace({ grant, cardContext }: AgentApprovalInput, rejected: boolean) {
  const current = grant.workspace ?? cardContext?.boundWorkspace;
  const deviceId = grant.approvalDevice?.devboxId ?? current?.devboxId ?? grant.device?.devboxId;
  const device = cardContext?.deviceName ? oneLine(cardContext.deviceName) : deviceId;
  if (current) {
    const label = grant.workspace ? '复用 Task' : '使用已绑定的 Task';
    const task = cardContext?.taskName ? oneLine(cardContext.taskName) : current.taskId;
    const ids = [cardContext?.taskName && 'Task ID  ' + current.taskId,
      cardContext?.deviceName && 'DevBox ID  ' + deviceId].filter(Boolean).join('\n');
    return [
      section(`${label}  ·  ${task}\nDevBox  ·  ${device}`),
      ...(!rejected ? [note('新建独立对话，使用当前文件和未提交的改动。不续聊旧对话，不另建 Task。')] : []),
      ...(ids ? [disclosure('查看工作区 ID', ids)] : []),
    ];
  }
  if (!cardContext) return [section('使用 Agent 配置的工作区')];
  return [
    section(device ? `新建 Task  ·  ${grant.device ? '指定 DevBox' : '自动选机已锁定'} ${device}` : '新建 Task  ·  平台自动选机'),
    ...(deviceId && device !== deviceId ? [disclosure('查看 DevBox ID', deviceId)] : []),
    ...(!rejected ? [note('按 Agent 的仓库模板初始化工作区，就绪后启动独立对话。')] : []),
  ];
}

function buttons(id: string) {
  return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
    columns: (['approve', 'reject'] as const).map(decision => ({
      tag: 'column', width: 'weighted', weight: 1,
      elements: [{
        tag: 'button', width: 'fill', type: decision === 'approve' ? 'primary' : 'danger',
        text: plain(decision === 'approve' ? '同意' : '拒绝'),
        behaviors: [{ type: 'callback', value: { orchestratorApprovalId: id, decision } }],
      }],
    })) };
}

export function buildAgentApprovalCard(id: string, input: AgentApprovalInput, decision?: 'approve' | 'reject',
  expiresAtMs?: number) {
  const { grant, cardContext: info } = input;
  const state = !decision ? '待审批' : decision === 'approve' ? '已同意' : '已拒绝';
  const color = !decision ? 'orange' : decision === 'approve' ? 'green' : 'grey';
  const agent = info ? oneLine(info.agentName) : 'Agent';
  const agentLabel = `${agent} #${grant.configId}`;
  const account = oneLine(info?.account || grant.source.actorSsoId);
  const owner = oneLine(info?.ownerName || grant.approvalDevice?.ownerName || grant.ownerSsoId);
  const elements: Record<string, unknown>[] = [];
  if (decision) {
    elements.push(section(decision === 'approve' ? '已授权平台派发，执行进度以任务回执为准。' : '已拒绝本次派单，不会启动任务。'),
      note(`审批人  ${owner}  ·  ${clock.format(Date.now())} 北京时间`), rule);
  }
  // Legacy in-flight approvals only carry a composed label. Never parse its free text as instructions.
  if (!info) elements.push(section(input.targetLabel));
  const display = approvalDisplay(input);
  if (display.requirementId && (info || input.taskRequirement)) {
    elements.push(section(`关联需求  #${display.requirementId} ${oneLine(display.requirementName ?? '')}`.trimEnd()));
  }
  elements.push(note('派单账号  ' + account + (grant.approvalDevice ? '  ·  审批机主  ' + owner : '')));
  if (display.otherTeamVisible) elements.push(note('该 Task 已关联其他团队的需求，对应团队成员可只读查看对话历史。'));
  if (display.requirementId && (info || input.taskRequirement)) {
    const url = publicBotRequirementUrl(display.requirementId);
    elements.push({ tag: 'markdown', text_size: 'notation',
      content: (url ? `[查看需求](${url})  ·  ` : '') + '团队成员可只读查看该 Task 的对话历史。' });
  }
  elements.push(rule, { tag: 'markdown', content: '**任务内容**' }, ...instruction(input.text),
    rule, { tag: 'markdown', content: decision === 'reject' ? '**原工作区安排**' : '**工作区**' },
    ...workspace(input, decision === 'reject'));
  if (!decision) {
    const deadline = expiresAtMs && Number.isFinite(expiresAtMs) ? `审批截止  ${clock.format(expiresAtMs)} 北京时间`
      : '请在派单提交后 24 小时内审批';
    elements.push(rule, note('同意后，Agent 将执行完整任务指令。\n' + deadline), buttons(id));
  }
  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false, summary: { content: `${title} · ${agentLabel} · ${state}` } },
    header: { template: color, title: plain(title), subtitle: plain(`${agentLabel}  ·  团队 ${grant.source.teamId}`),
      text_tag_list: [{ tag: 'text_tag', text: plain(state), color: color === 'grey' ? 'neutral' : color }] },
    body: { direction: 'vertical', elements },
  };
}
