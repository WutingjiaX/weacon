'use client';

import { useRef, useState } from 'react';
import { ExportOutlined, LoadingOutlined } from '@ant-design/icons';
import { App, Tooltip } from 'antd';
import { withBase } from '../lib/basePath';
import styles from './ChatSessionPrompt.module.css';

export function ChatSessionJumpButton({ chatId, title }: { chatId: string; title: string }) {
  const { message } = App.useApp();
  const [loading, setLoading] = useState(false);
  const pending = useRef(false);

  const openChat = async () => {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    let target: Window | null = null;
    try {
      // Reserve the tab during the click gesture, before awaiting the metadata.
      target = window.open('about:blank', '_blank');
      if (target) target.opener = null;
      const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}`), { cache: 'no-store' });
      if (response.status === 404) throw new Error('目标对话不存在或已删除');
      if (response.status === 401) throw new Error('请先登录后再打开对话');
      if (!response.ok) throw new Error('无法打开目标对话，请稍后重试');
      const body = await response.json() as { ok?: boolean; chat?: { task_id?: string } };
      if (!body.ok || !body.chat?.task_id) throw new Error('无法打开目标对话，请稍后重试');
      const query = new URLSearchParams({ task: body.chat.task_id, chat: chatId });
      const href = withBase(`/tasks?${query}`);
      if (target) {
        if (!target.closed) target.location.replace(href);
      } else {
        window.location.assign(href);
      }
    } catch (error) {
      target?.close();
      void message.error(error instanceof Error ? error.message : '无法打开目标对话，请稍后重试');
    } finally {
      pending.current = false;
      setLoading(false);
    }
  };

  return (
    <Tooltip title="打开此对话（新标签页）">
      <button
        type="button"
        className={styles.jumpButton}
        aria-label={`打开引用会话 ${title}（新标签页）`}
        aria-busy={loading}
        disabled={loading || !chatId}
        onClick={(event) => { event.stopPropagation(); void openChat(); }}
      >
        {loading ? <LoadingOutlined /> : <ExportOutlined />}
      </button>
    </Tooltip>
  );
}
