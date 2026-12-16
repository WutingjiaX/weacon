'use client';

import { BranchesOutlined, DownOutlined, ExportOutlined } from '@ant-design/icons';
import { AgentChatIcon } from './AgentChatIcon';
import type { ChatProvider } from '@/module/tasks/providers';
import { Button, Typography } from 'antd';
import { getSemantic, radius, space, typography } from '@/theme/tokens';

const { Text } = Typography;

// Weacon Platform — subagent 结论回注卡片
// ===========================================================================
// subagent 首个 turn 完成后，其结论作为一条 user turn 注入 main chat，内容用
// <weacon-subagent-result subagent-chat-id="..." label="...">结论</...> 包裹
// （见 module/tasks/subagent-inject.ts 的 wrapAnswer）。main chat 面板据此把这条
// 本是「user 气泡（右侧）」的消息改渲染成一张归属 agent 侧（左侧）的卡片。
//
// 视觉对齐 Claude 官方 subagent 卡片（tasks-claude-chat-panel 的 SubagentConversation）：
// <details> 折叠 + BranchesOutlined 图标 + 名称 + completed 状态标签；并额外提供
// 一个「打开独立会话」跳转按钮（复用 panel 的 onChatSelect）。
// ===========================================================================

const TAG_PATTERN = /^\s*<weacon-subagent-result\s+([^>]*)>([\s\S]*?)<\/weacon-subagent-result>\s*$/;
const ATTRIBUTE_PATTERN = /([a-z-]+)="([^"]*)"/g;

function decodeXml(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}

export interface SubagentResult {
  subagentChatId: string;
  runId?: string;
  agentMessageId?: string;
  agentProvider?: ChatProvider;
  status?: string;
  label: string;
  body: string;
}

/** Detect and parse a subagent-result injection. Returns null for ordinary user text. */
export function parseSubagentResult(value: string): SubagentResult | null {
  const match = value.match(TAG_PATTERN);
  if (!match) return null;
  const attributes: Record<string, string> = {};
  for (const attribute of match[1].matchAll(ATTRIBUTE_PATTERN)) attributes[attribute[1]] = decodeXml(attribute[2]);
  return {
    subagentChatId: attributes['subagent-chat-id'] ?? '',
    ...(attributes['run-id'] ? { runId: attributes['run-id'], status: attributes.status } : {}),
    ...(attributes['agent-message-id'] ? { agentMessageId: attributes['agent-message-id'] } : {}),
    label: attributes.label || 'Subagent',
    body: decodeXml(match[2]).trim(),
  };
}

export function ChatSubagentResultCard({
  result,
  onOpenSubagent,
  openLabel = '打开子对话',
  s,
}: {
  result: SubagentResult;
  onOpenSubagent?: (subagentChatId: string) => void;
  openLabel?: string;
  s: ReturnType<typeof getSemantic>;
}) {
  const clickable = Boolean(result.subagentChatId && onOpenSubagent);
  const agentStatus = { queued: '等待派发', dispatched: '等待派发', running: '执行中', done: '已完成', failed: '执行失败', stopped: '已停止' }[result.status ?? ''];
  return (
    <details
      className="weacon-disclosure"
      open={Boolean(result.body)}
      style={{
        border: `1px solid ${s.borderSecondary}`,
        borderLeft: `3px solid ${s.colorPrimary}`,
        borderRadius: radius.md,
        overflow: 'hidden',
        maxWidth: '100%',
      }}
    >
      <summary style={{
        height: 36,
        boxSizing: 'border-box',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        gap: space[2],
        padding: `0 ${space[3]}px`,
        listStyle: 'none',
      }}>
        {result.agentProvider
          ? <AgentChatIcon provider={result.agentProvider} surface={s.bgElevated} style={{ color: s.colorPrimary }} />
          : <BranchesOutlined style={{ color: s.colorPrimary, flex: '0 0 auto' }} />}
        <Text strong ellipsis={{ tooltip: result.label }} style={{ minWidth: 0, flex: 1 }}>
          {result.agentMessageId ? 'Agent' : 'Subagent'} · {result.label}{result.agentMessageId && agentStatus ? ` · ${agentStatus}` : ''}
          {result.runId ? (result.status === 'failed' ? ' · 续聊失败或停止' : ' · 续聊结论') : ''}
        </Text>
        {clickable && (
          <Button
            size="small"
            type="text"
            icon={<ExportOutlined />}
            aria-label={openLabel}
            title={openLabel}
            onClick={(event) => {
              // Prevent toggling the <details> when clicking the jump button.
              event.preventDefault();
              event.stopPropagation();
              onOpenSubagent!(result.subagentChatId);
            }}
            style={{ flex: '0 0 auto' }}
          />
        )}
        <DownOutlined style={{ color: s.textTertiary, fontSize: typography.fontSize.xs, flex: '0 0 auto' }} />
      </summary>
      {result.body ? <div style={{
        maxHeight: 'min(52vh, 520px)',
        overflowY: 'auto',
        borderTop: `1px solid ${s.borderSecondary}`,
        padding: space[3],
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontSize: typography.fontSize.sm,
        lineHeight: 1.6,
      }}>
        {result.body}
      </div> : null}
    </details>
  );
}
