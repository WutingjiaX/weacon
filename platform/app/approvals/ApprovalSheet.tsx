'use client';

import {
  ArrowRightOutlined, ClockCircleOutlined, CommentOutlined, CopyOutlined, DesktopOutlined,
  ExclamationCircleOutlined, ExportOutlined, EyeOutlined, FileAddOutlined, FolderOpenOutlined,
  InfoCircleOutlined, LockOutlined, MessageOutlined, TeamOutlined, ThunderboltOutlined, UserOutlined,
} from '@ant-design/icons';
import { Alert, App, Button, Flex, Tag, Timeline, Tooltip, Typography } from 'antd';
import Link from 'next/link';
import type { ApprovalDetail, ApprovalItem } from '@/module/team-digital-employees/approval-types';
import { space } from '@/theme/tokens';
import { BusinessTag } from '../components/BusinessTag';
import styles from './approvals.module.css';

const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export const time = (ms: number) => date.format(ms);
export function left(ms: number) {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 0) return '已到期';
  const hours = Math.floor(minutes / 60);
  return `剩 ${hours ? hours + ' 小时' : ''}${minutes % 60 ? ' ' + minutes % 60 + ' 分钟' : ''}`;
}
export const title = (row: ApprovalItem) => row.display.requirementName || row.display.chatTitle ||
  row.display.taskName || row.display.agentName || `${row.agentId ? 'Agent 派单' : '跨机发送'} · ${row.id.slice(0, 8)}`;
export const mode = (row: ApprovalItem) => ({
  orca: row.display.orcaContinuation ? '续接 Orca 对话' : '新建 Orca 对话', reuse: '复用 Task', bound: '已绑定 Task', new: '新建 Task', chat: '发送至原对话', unknown: '按原配置执行',
})[row.display.workspace];
export const approver = (row: ApprovalItem) => row.display.workspace === 'orca' ? 'Orca Bot 注册人' : !row.agentId || row.display.approvedByDevboxOwner ? '目标 DevBox 所有者'
  : row.display.agentScope === 'team' ? '团队 Agent 创建者'
  : row.display.agentScope === 'personal' ? '个人 Agent 所有者' : 'Agent 负责人';
const source = (row: ApprovalItem) => row.channel === 'web' ? 'Weacon' : row.channel === 'lark' ? '飞书' : null;

function statusLabel(row: ApprovalItem) {
  if (row.decision) return row.decision === 'approve' ? '已同意' : '已拒绝';
  if (row.status === 'failed') return row.failure === 'notification_failed' ? '通知失败' : '授权失效';
  return row.status === 'expired' ? '已过期' : row.status === 'notifying' ? '正在发送通知' : '待我审批';
}

export function StatusTag({ row }: { row: ApprovalItem }) {
  const type = row.decision === 'approve' ? 'success' : row.status === 'pending' ? 'warning'
    : row.status === 'failed' ? 'error' : 'neutral';
  return <BusinessTag type={type} icon={row.status === 'pending' ? <ClockCircleOutlined /> : undefined}>{statusLabel(row)}</BusinessTag>;
}

export function impact(row: ApprovalDetail) {
  const device = row.display.deviceName || row.devboxId;
  switch (row.display.workspace) {
    case 'orca': return `将使用你的 Orca Bot 权限，在 ${device} 上${mode(row)}并执行指令。`;
    case 'chat': return '完整指令将发送至原对话，沿用已有上下文。目标正忙时将排队等待。';
    case 'bound':
    case 'reuse': return `将在${device ? ' ' + device + ' 上' : '原工作区内'}使用当前文件和未提交的改动。新对话不继承旧对话的上下文。`;
    case 'new': return `${device ? '已锁定开发机 ' + device + '，不可用时停止派发' : '平台从 Agent 配置中自动选择可用的开发机'}。工作区就绪后才提交首条指令。`;
    case 'unknown': return '按申请时的 Agent 配置执行。此单未记录详细的工作区安排。';
  }
}

function ExecutionScope({ row }: { row: ApprovalDetail }) {
  const d = row.display;
  const reuse = d.workspace === 'bound' || d.workspace === 'reuse';
  const steps = d.workspace === 'orca' ? [
    { icon: <ThunderboltOutlined />, label: 'Orca Bot', value: d.agentName },
    { icon: <DesktopOutlined />, label: 'Orca 环境', value: d.deviceName },
    { icon: <CommentOutlined />, label: '对话方式', value: mode(row) },
  ] : row.agentId ? [
    { icon: <ThunderboltOutlined />, label: '目标 Agent', value: `${d.agentName || 'Agent'} #${row.agentId}` },
    { icon: reuse ? <FolderOpenOutlined /> : <FileAddOutlined />, label: mode(row),
      value: reuse ? d.taskName || row.taskId : d.workspace === 'new' ? '按模板初始化' : '原工作区配置' },
    { icon: <CommentOutlined />, label: '对话方式', value: '新建独立对话' },
  ] : [
    { icon: <DesktopOutlined />, label: '目标 DevBox', value: d.deviceName || row.devboxId },
    { icon: <FolderOpenOutlined />, label: '已有 Task', value: d.taskName || row.taskId },
    { icon: <MessageOutlined />, label: '发送至原对话', value: d.chatTitle || row.chatId },
  ];
  return <section>
    <Flex align="center" justify="space-between" gap={space[2]}>
      <h3>{row.status === 'pending' ? '同意后的执行范围' : '申请时的执行范围'}</h3>
      {row.taskId && row.chatId && <Link href={{ pathname: '/tasks', query: { task: row.taskId, chat: row.chatId } }}>查看对话 <ExportOutlined /></Link>}
    </Flex>
    <div className={styles.path}>
      <div className={styles.steps}>
        {steps.map((step, i) => <div key={step.label} className={styles.step}>
          {i > 0 && <ArrowRightOutlined className={styles.arrow} />}
          <span className={styles.symbol}>{step.icon}</span>
          <div><small>{step.label}</small><strong>{step.value || '未记录'}</strong></div>
        </div>)}
      </div>
      <div className={styles.notes}>
        {row.legacyTarget && <p className={styles.pre}>{row.legacyTarget}</p>}
        <p>{reuse ? <ExclamationCircleOutlined /> : <InfoCircleOutlined />} {impact(row)}</p>
        {d.requirementId && <p><EyeOutlined /> 「{row.team}」成员可只读查看{d.workspace === 'orca' ? '本次派单指令和匹配回信' : '此 Task 的对话历史'}。</p>}
        {d.otherTeamVisible && <p><EyeOutlined /> 此 Task 已关联其他团队的需求，对应团队成员可只读查看对话历史。</p>}
      </div>
    </div>
  </section>;
}

function result(row: ApprovalDetail) {
  if (row.status === 'notifying') return '正在发送审批通知，送达后即可处理。';
  if (row.status === 'expired') return '已超过 24 小时审批期限。如仍需执行，请联系派单账号重新提交。';
  if (row.status === 'rejected') return '本次派单已拒绝，不会发送这条指令。';
  if (row.failure === 'notification_failed') return '平台 Bot 未能送达审批卡片，本单已关闭。';
  if (row.failure === 'authorization_changed') return (row.decision ? '派发失败。' : '') + '目标或授权已变更，请联系派单账号核对后重新提交。';
  if (row.status === 'failed' || row.dispatch === 'failed') return '派发失败，请联系派单账号核对原回执，避免重复提交。';
  if (row.dispatch === 'cancelled') return '队列中的指令已取消。';
  if (row.orcaStatus === 'replied') return 'Orca Bot 已回复，请核对任务结果。';
  if (row.orcaStatus === 'no_reply') return 'Orca 已接收，暂未收到匹配回信。';
  if (row.orcaStatus === 'accepted') return 'Orca 已接收，正在等待回信。';
  if (row.execution === 'cancelled') return '指令已接收，执行已取消。';
  if (row.execution === 'failed') return '指令已接收，执行失败。';
  if (row.execution === 'succeeded') return '指令已接收，执行成功。';
  if (row.execution === 'running') return '指令已接收，正在执行。';
  if (row.dispatch === 'unknown') return '暂时无法获取派发进度，请稍后刷新。';
  if (row.dispatch === 'preparing') return '正在准备工作区和对话。';
  if (row.dispatch === 'queued') return '指令已进入队列，执行进度以对话为准。';
  if (row.dispatch === 'accepted') return '指令已接收，执行进度以对话为准。';
  return '已同意，等待派发。平台将再次复核权限。';
}

export function ApprovalSheet({ row }: { row: ApprovalDetail }) {
  const { message } = App.useApp();
  const pending = row.status === 'pending';
  const failed = row.status === 'failed' || row.dispatch === 'failed' || row.execution === 'failed';
  const info = [
    ['提交时间', time(row.createdAt) + '（北京时间）'], ['审批身份', approver(row)],
    ['开发机 ID', row.devboxId], ['Task ID', row.taskId], ['Chat ID', row.chatId], ['审批单号', row.id],
  ];
  return <article className={styles.sheet}>
    <Flex vertical gap={space[3]}>
      <Flex justify="space-between" align="center" gap={space[2]}>
        <Flex align="center" gap={space[2]}><StatusTag row={row} /><small>{row.display.workspace === 'orca' ? 'Orca Bot 派单' : row.agentId ? 'Agent 派单' : '跨机发送'}</small></Flex>
        <Tooltip title="复制审批单号">
          <Button size="small" type="text" onClick={async () => {
            try { await navigator.clipboard.writeText(row.id); message.success('审批单号已复制'); }
            catch { message.info('请在审批信息中选中单号复制'); }
          }}><code>{row.id.slice(0, 8)}</code><CopyOutlined /></Button>
        </Tooltip>
      </Flex>
      <h2>{title(row)}</h2>
      <Flex gap={space[4]} wrap align="center" className={styles.meta}>
        <span><TeamOutlined /> {row.team}</span><span><UserOutlined /> 派单账号 {row.account}</span>
        {row.linkedRequirementId && <Link href={`/requirements?requirement=${row.linkedRequirementId}&view=work`}>
          需求 #{row.linkedRequirementId} <ExportOutlined /></Link>}
      </Flex>
    </Flex>
    {row.unavailable && <Alert type="warning" showIcon title={row.unavailable} description="审批单已保留，工作区恢复后可继续处理。" />}
    {!pending && <Alert type={failed ? 'error' : 'info'} showIcon title={result(row)}
      description={row.workspaceUnavailable ? '原工作区已归档或不可用。' : undefined} />}
    {!pending && row.status !== 'notifying' && <section>
      <h3>处理记录</h3>
      <Timeline className={styles.timeline} items={[
        { color: 'gray', content: `${time(row.createdAt)}　${row.account} 提交派单` },
        { color: 'gray', content: `${row.recordedAt ? time(row.recordedAt) : '时间未记录'}　${statusLabel(row)}${source(row) ? ' · ' + source(row) : ''}` },
      ]} />
    </section>}
    {row.status !== 'notifying' && (row.display.workspace !== 'unknown' || pending) && <ExecutionScope row={row} />}
    {pending && row.text && <section>
      <Flex align="center" justify="space-between">
        <h3>完整任务指令</h3>
        <Typography.Text type="secondary" copyable={{ text: row.text }}>复制指令</Typography.Text>
      </Flex>
      <p className={styles.pre}>{row.text}</p>
    </section>}
    {!pending && row.status !== 'notifying' && <small><LockOutlined /> 任务指令仅在待审批时展示。</small>}
    <details className={styles.info}><summary>审批信息</summary>
      {info.map(([label, value]) => value && <p key={label}><Tag>{label}</Tag> {value}</p>)}
    </details>
  </article>;
}
