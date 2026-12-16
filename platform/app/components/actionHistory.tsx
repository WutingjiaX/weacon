'use client';

// Weacon Platform — 执行历史共享渲染 / 类型
// ===========================================================================
// 「执行记录」并入「开发机」页：右侧 DevBox 详情内联渲染该机的 action 历史（run 列表 +
// 阶段时间线）。这里放**纯渲染/纯数据**的可复用件——run/event 类型、阶段
// 标签、单事件渲染、git 输出 <pre>——由 DevboxDetail 直接引用，避免在多处复制粘贴。
// /api/actions?agentId=<id> 返回调用方有权使用的指定 DevBox 的 run，
// /api/actions/<id> 返回单 run 的阶段时间线。约定同其它 view（antd + tokens）。
// ===========================================================================

import { Space, Typography } from 'antd';
import { fmtLocalTime } from '../lib/datetime';
import { space, typography } from '@/theme/tokens';
import { BusinessTag, type BusinessTagType } from './BusinessTag';

const { Text, Paragraph } = Typography;

export interface ActionRun {
  action_id: string;
  agent_id: string | null;
  hostname: string | null;
  action_type: string | null;
  status: string; // 最新阶段
  events: number;
  started_at: string;
  updated_at: string;
}

export interface ActionEvent {
  id: number;
  type: string; // 阶段：started | progress | done | failed
  payload: unknown;
  created_at: string;
}

// 单条阶段事件：阶段名 + 时间，展开错误、终态摘要，以及流式命令输出。
export function EventItem({ event }: { event: ActionEvent }) {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  const error = typeof p.error === 'string' ? p.error : undefined;
  const stdout = typeof p.stdout === 'string' ? p.stdout : undefined;
  const stderr = typeof p.stderr === 'string' ? p.stderr : undefined;
  const text = typeof p.text === 'string' ? p.text : undefined;
  const stream = p.stream === 'stdout' || p.stream === 'stderr' ? p.stream : undefined;
  return (
    <div>
      <Space size={space[2]}>
        <StageTag stage={event.type} />
        <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
          {fmtLocalTime(event.created_at)}
        </Text>
      </Space>
      {error && <Pre tone="danger" text={error} />}
      {text && <Pre text={text} label={stream} />}
      {stderr && <Pre text={stderr} />}
      {stdout && <Pre text={stdout} />}
    </div>
  );
}

// git 输出摘要：等宽、可滚、保留换行。
function Pre({ text, tone, label }: { text: string; tone?: 'danger'; label?: 'stdout' | 'stderr' }) {
  return (
    <Paragraph
      style={{
        marginTop: space[2],
        marginBottom: 0,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-all',
        fontFamily: typography.fontFamilyCode,
        fontSize: typography.fontSize.xs,
      }}
    >
      {label && <Text type="secondary">[{label}] </Text>}
      <Text type={tone === 'danger' ? 'danger' : 'secondary'}>{text}</Text>
    </Paragraph>
  );
}

// 阶段 → 业务标签语义。started/progress 进行中、done 成功、failed 失败。
export function StageTag({ stage }: { stage: string }) {
  const map: Record<string, { type: BusinessTagType; label: string }> = {
    started: { type: 'running', label: 'started' },
    progress: { type: 'running', label: 'progress' },
    done: { type: 'success', label: 'done' },
    failed: { type: 'error', label: 'failed' },
  };
  const m = map[stage] ?? { type: 'neutral' as const, label: stage };
  return <BusinessTag type={m.type}>{m.label}</BusinessTag>;
}

export function stageColor(stage: string): string {
  if (stage === 'done') return 'var(--bx-color-success)';
  if (stage === 'failed') return 'var(--bx-color-error)';
  return 'var(--bx-color-running)';
}
