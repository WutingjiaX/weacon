'use client';

import { useEffect, useRef, useState, type DragEvent } from 'react';
import { App } from 'antd';
import { isChatStatus, type ChatStatus } from '@/module/tasks/chat-status';
import type { ChatBoardItem } from './chatBoard';
import { withBase } from './basePath';

export function useChatBoardDrag<T extends ChatBoardItem>({ items, readOnly, onStatusChanged, onRefresh }: {
  items: T[];
  readOnly?: boolean;
  onStatusChanged?: (chatId: string, status: ChatStatus) => void;
  onRefresh: () => void;
}) {
  const { message } = App.useApp();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropStatus, setDropStatus] = useState<ChatStatus | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const dragged = useRef<string | null>(null);
  const pending = useRef(false);
  const suppressClick = useRef(false);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; clearTimeout(clickTimer.current); };
  }, []);
  const canDrag = (item: T) => item.chat.chat_kind !== 'orca-chat' && !readOnly && !pending.current && items.some((row) => row.chat.chat_id === item.chat.chat_id);
  const canDrop = (status: ChatStatus | 'unset') => !readOnly && !pending.current && isChatStatus(status)
    && Boolean(dragged.current && items.some((item) => item.chat.chat_id === dragged.current && item.chat.status !== status));
  const start = (event: DragEvent<HTMLButtonElement>, item: T) => {
    if (!canDrag(item)) { event.preventDefault(); return; }
    clearTimeout(clickTimer.current);
    suppressClick.current = true;
    dragged.current = item.chat.chat_id;
    setDraggedId(item.chat.chat_id);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-weacon-chat', item.chat.chat_id);
  };
  const end = () => {
    dragged.current = null;
    setDraggedId(null);
    setDropStatus(null);
    clearTimeout(clickTimer.current);
    clickTimer.current = setTimeout(() => { suppressClick.current = false; }, 0);
  };
  const over = (event: DragEvent<HTMLElement>, status: ChatStatus | 'unset') => {
    if (!canDrop(status) || !isChatStatus(status)) { event.dataTransfer.dropEffect = 'none'; setDropStatus(null); return; }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropStatus(status);
  };
  const drop = async (event: DragEvent<HTMLElement>, status: ChatStatus | 'unset') => {
    if (!canDrop(status) || !isChatStatus(status) || !dragged.current) return;
    event.preventDefault();
    event.stopPropagation();
    const chatId = dragged.current;
    pending.current = true;
    setPendingId(chatId);
    end();
    try {
      const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}`), {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status }),
      });
      const body = await response.json() as { ok?: boolean; error?: string; chatId?: string; status?: unknown };
      if (!response.ok || !body.ok) throw new Error(body.error || '对话状态更新失败');
      if (body.chatId !== chatId || body.status !== status) throw new Error('状态更新结果不一致，请刷新看板核对');
      if (mounted.current) onStatusChanged?.(chatId, status);
    } catch (error) {
      if (mounted.current) message.error(error instanceof Error ? error.message : '状态更新结果暂未确认，请检查刷新后的看板');
    } finally {
      pending.current = false;
      if (mounted.current) { setPendingId(null); onRefresh(); }
    }
  };
  return { draggedId, dropStatus, pendingId, canDrag, start, end, over, drop,
    leave: () => setDropStatus(null), allowClick: () => !suppressClick.current };
}
