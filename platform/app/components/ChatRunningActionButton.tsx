'use client';

import { ArrowUpOutlined, BorderOutlined, EnterOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import type { CSSProperties } from 'react';
import { useEffect, useState } from 'react';

const actionButtonStyle: CSSProperties = { width: 24, height: 24, flexShrink: 0, fontSize: 14 };

export function ChatSendButton({ disabled, expanded, onSend, loading = false, hint }: {
  disabled: boolean;
  expanded: boolean;
  onSend: () => void;
  loading?: boolean;
  hint?: string;
}) {
  return (
    <Tooltip title={hint ?? (expanded ? '发送 · ⌘ Enter' : '发送')}>
      <Button
        type="primary"
        shape="circle"
        size="small"
        icon={<ArrowUpOutlined />}
        aria-label="发送"
        disabled={disabled}
        loading={loading}
        style={actionButtonStyle}
        onClick={onSend}
      />
    </Tooltip>
  );
}

interface ChatRunningActionButtonProps {
  hasContent: boolean;
  queueDisabled: boolean;
  steerDisabled: boolean;
  steering: boolean;
  stopping: boolean;
  stopLabel?: string;
  queueHint?: string;
  steerHint?: string;
  onQueue: () => void;
  onSteer: () => void;
  onStop: () => void;
  allowStop?: boolean;
  expanded?: boolean;
}

/** 运行中统一入口：空草稿停止，有草稿排队，按住 Command / Shift 引导。 */
export function ChatRunningActionButton({
  hasContent, queueDisabled, steerDisabled, steering, stopping,
  stopLabel = '终止当前对话', queueHint, steerHint, onQueue, onSteer, onStop, allowStop = true, expanded = false,
}: ChatRunningActionButtonProps) {
  const [guideHeld, setGuideHeld] = useState(false);

  useEffect(() => {
    const sync = (event: KeyboardEvent) => setGuideHeld(event.metaKey || event.shiftKey);
    const reset = () => setGuideHeld(false);
    const visibility = () => { if (document.hidden) reset(); };
    window.addEventListener('keydown', sync, true);
    window.addEventListener('keyup', sync, true);
    window.addEventListener('blur', reset);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('keydown', sync, true);
      window.removeEventListener('keyup', sync, true);
      window.removeEventListener('blur', reset);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  const guiding = hasContent && guideHeld;
  const label = !hasContent ? stopLabel : guiding ? '引导' : '加入队列';
  const disabled = stopping || (hasContent && (steering || (guiding ? steerDisabled : queueDisabled)));
  const hint = !hasContent ? stopLabel : guiding ? steerHint || '引导当前对话' : queueHint || '加入队列 · 按住 Command 或 Shift 切换为引导';

  if (!hasContent && !allowStop) return <ChatSendButton disabled expanded={expanded} onSend={onQueue} />;

  return (
    <Tooltip title={hint}>
      <Button
        danger={!hasContent}
        type="primary"
        shape="circle"
        size="small"
        icon={!hasContent ? <BorderOutlined style={{ fontSize: 10 }} /> : guiding ? <EnterOutlined style={{ transform: 'scaleX(-1)' }} /> : <ArrowUpOutlined />}
        loading={stopping || (hasContent && steering)}
        disabled={disabled}
        aria-label={label}
        style={actionButtonStyle}
        onPointerMove={(event) => setGuideHeld(event.metaKey || event.shiftKey)}
        onClick={(event) => {
          if (stopping) return;
          if (!hasContent) { onStop(); return; }
          if (steering) return;
          // 点击时读取修饰键，避免键盘状态更新与点击相邻时执行错误动作。
          if (event.metaKey || event.shiftKey) {
            if (!steerDisabled) onSteer();
          } else if (!queueDisabled) onQueue();
        }}
      />
    </Tooltip>
  );
}
