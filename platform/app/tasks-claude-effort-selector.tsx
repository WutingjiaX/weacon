'use client';

import { useEffect, useRef, useState } from 'react';
import { Dropdown, Tooltip } from 'antd';
import type { GetRef, Button } from 'antd';
import { ChatComposerSelectorButton } from './components/ChatComposerSelectorButton';

export function ClaudeEffortSelector(props: {
  effort: string;
  efforts: string[];
  saving: boolean;
  disabled: boolean;
  ready: boolean;
  request: number;
  onSelect: (effort: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<GetRef<typeof Button>>(null);
  const unavailable = !props.efforts.length && props.effort === 'default';
  const disabled = props.disabled || props.saving || unavailable || !props.ready;
  const expanded = open && !disabled;
  const label = `推理强度 · ${props.effort === 'default' ? '默认' : props.effort}`;

  useEffect(() => {
    if (!props.request) { setOpen(false); return; }
    setOpen(true);
    buttonRef.current?.focus();
  }, [props.request]);

  return (
    <Tooltip title={props.saving ? '正在保存推理强度' : !props.ready ? '正在加载推理强度' : unavailable ? '当前会话暂不支持调整推理强度，请检查 Agent 和 Claude Code 版本' : !props.efforts.length ? '可恢复默认推理强度；其他选项需检查 Agent 和 Claude Code 版本' : '点击编辑推理强度，下轮生效'}>
      <Dropdown
        trigger={['click']}
        placement="topRight"
        open={expanded}
        onOpenChange={(value) => { if (!props.saving) setOpen(value); }}
        disabled={disabled}
        menu={{
          selectable: true,
          selectedKeys: [props.effort],
          items: ['default', ...props.efforts].map((effort) => ({ key: effort, label: effort === 'default' ? '默认（跟随 Claude）' : effort })),
          onClick: ({ key }) => { setOpen(false); if (key !== props.effort) void props.onSelect(key); },
        }}
      >
        <ChatComposerSelectorButton
          ref={buttonRef}
          aria-label="Claude 推理强度"
          aria-haspopup="menu"
          expanded={expanded}
          disabled={disabled}
          saving={props.saving}
          label={label}
        />
      </Dropdown>
    </Tooltip>
  );
}
