'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatProvider } from '@/module/tasks/providers';
import type { getSemantic } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import { ChatSubagentResultCard, parseSubagentResult } from './ChatSubagentResult';
import type { ChatResource } from './ChatResources';
import type { ChatMessageActor } from './ChatMessageAvatar';

interface AgentDispatchRow {
  chatId: string | null;
  taskId?: string | null;
  requestId?: string;
  standalone?: boolean;
  messageId: string;
  name: string;
  provider: ChatProvider;
  status: 'dispatched' | 'queued' | 'running' | 'done' | 'failed';
  answer: string | null;
  prompt: string;
  injected: number | boolean;
  createdAt: string;
  stopped: number | boolean;
  resources: ChatResource[];
  actor: ChatMessageActor;
}
export interface AgentDispatchGroup {
  messageId: string;
  prompt: string;
  occurredAt: string;
  resources: ChatResource[];
  actor: ChatMessageActor;
  children: AgentDispatchRow[];
}

export function useAgentChatDispatches(chatId: string) {
  const [value, setValue] = useState<{ chatId: string; rows: AgentDispatchRow[] }>({ chatId: '', rows: [] });
  const currentChat = useRef(chatId);
  currentChat.current = chatId;
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/agent-dispatches`), { cache: 'no-store', signal });
      if (!response.ok || signal?.aborted) return;
      const body = await response.json() as { dispatches: AgentDispatchRow[] };
      if (!signal?.aborted && currentChat.current === chatId) setValue((prior) => prior.chatId === chatId && JSON.stringify(prior.rows) === JSON.stringify(body.dispatches)
        ? prior : { chatId, rows: body.dispatches });
    } catch { /* A transient history failure is retried on the next refresh. */ }
  }, [chatId]);
  useEffect(() => {
    const controller = new AbortController();
    const poll = () => { if (!document.hidden) void refresh(controller.signal); };
    void refresh(controller.signal);
    const timer = setInterval(poll, 5000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [refresh]);
  const groups = useMemo(() => {
    const result = new Map<string, AgentDispatchGroup>();
    if (value.chatId !== chatId) return result;
    for (const row of value.rows) {
      const group = result.get(row.messageId);
      if (group) group.children.push(row);
      else result.set(row.messageId, { messageId: row.messageId, prompt: row.prompt, occurredAt: row.createdAt,
        resources: row.resources, actor: row.actor, children: [row] });
    }
    return result;
  }, [chatId, value]);
  return { groups, refresh };
}

type TimelineRow = { kind: string; occurredAt?: string; actionId?: string; text?: string };

export function mergeAgentDispatchMessages<T extends TimelineRow>(
  messages: T[],
  groups: Map<string, AgentDispatchGroup>,
  create: (group: AgentDispatchGroup) => T,
): T[] {
  if (!groups.size) return messages;
  const merged = messages.filter((message) => {
    if (message.kind !== 'user') return true;
    if (message.actionId && groups.has(message.actionId)) return false;
    const result = message.text ? parseSubagentResult(message.text) : null;
    if (!result?.agentMessageId) return true;
    return !groups.get(result.agentMessageId)?.children.some((child) => child.chatId === result.subagentChatId);
  });
  let from = 0;
  for (const group of groups.values()) {
    const at = Date.parse(group.occurredAt);
    while (from < merged.length && !(Date.parse(merged[from].occurredAt ?? '') >= at)) from++;
    merged.splice(from, 0, create(group));
    from++;
  }
  return merged;
}

export function AgentChatDispatchCards({ group, onOpen, s }: {
  group: AgentDispatchGroup;
  onOpen?: (chatId: string, taskId?: string) => void;
  s: ReturnType<typeof getSemantic>;
}) {
  return <div style={{ display: 'grid', gap: 6, marginTop: 8, paddingLeft: 24 }}>
    {group.children.map((item) => <ChatSubagentResultCard key={item.requestId ?? item.chatId} s={s}
      openLabel={item.standalone ? '打开 Agent 对话' : undefined}
      onOpenSubagent={onOpen ? (chatId) => onOpen(chatId, item.taskId ?? undefined) : undefined}
      result={{ subagentChatId: item.chatId ?? '', label: item.name, body: item.answer ?? '', agentProvider: item.provider,
        agentMessageId: item.messageId, status: item.stopped ? 'stopped' : item.status }} />)}
  </div>;
}
