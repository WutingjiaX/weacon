'use client';

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Button, Input, Tooltip } from 'antd';
import type { InputRef } from 'antd';
import type { TextAreaProps } from 'antd/es/input';
import { ExpandOutlined, ShrinkOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space } from '@/theme/tokens';
import { AgentMentionComposer } from './AgentMentionComposer';
import { isRichChatMention, type ChatMention } from '../lib/chatMentions.mjs';

/** 托管与本地对话共用正文编辑、展开及焦点行为，业务操作由调用方提供。 */
export const ChatComposerInput = forwardRef<InputRef, TextAreaProps & {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  mentions?: ChatMention[];
  onRestoreMentions?: (mentions: ChatMention[]) => void;
}>(function ChatComposerInput({ expanded, onExpandedChange, mentions = [], onRestoreMentions, ...props }, ref) {
  const textarea = useRef<InputRef>(null);
  const hasTags = mentions.some(isRichChatMention);
  const [rich, setRich] = useState(false);
  useEffect(() => { if (hasTags) setRich(true); }, [hasTags]);
  useImperativeHandle(ref, () => textarea.current!);
  const { mode } = useTheme();
  const s = getSemantic(mode);
  return <>
    {rich || hasTags ? <AgentMentionComposer {...props} ref={textarea} expanded={expanded} mentions={mentions} onRestoreMentions={onRestoreMentions}
      autoFocus={props.autoFocus || (typeof document !== 'undefined' && document.activeElement === textarea.current?.nativeElement)} /> : <Input.TextArea {...props} ref={textarea} variant="borderless" className="weacon-chat-composer"
      autoSize={expanded ? { minRows: 5, maxRows: 15 } : { minRows: 1, maxRows: 6 }}
      style={{ width: '100%', resize: 'none', padding: `${space[3]}px 40px ${space[3]}px ${space[3]}px`,
        borderRadius: radius.lg, background: 'transparent' }} />}
    <Tooltip title={expanded ? '收起输入框' : '展开输入框'}>
      <Button type="text" size="small" icon={expanded ? <ShrinkOutlined /> : <ExpandOutlined />}
        aria-label={expanded ? '收起输入框' : '展开输入框'} aria-pressed={expanded}
        onClick={() => {
          onExpandedChange(!expanded);
          window.requestAnimationFrame(() => textarea.current?.focus());
        }}
        style={{ position: 'absolute', top: space[2], right: 6, zIndex: 2, color: s.textSecondary }} />
    </Tooltip>
  </>;
});
