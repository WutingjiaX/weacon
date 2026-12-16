'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Empty, Flex, Spin, Typography } from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import ClaudeChatPanel from '../tasks-claude-chat-panel';
import AppServerChatPanel from '../tasks-app-server-chat-panel';
import { clearChatComposerDraft } from '../tasks-chat-composer-state';
import { clearLegacyChatMessageQueue } from './ChatMessageQueue';

type Provider = 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh';
interface TemporaryChatSnapshot {
  ok: boolean;
  error?: string;
  mainChat: { chatId: string; provider: Provider };
  chat: null | {
    chat_id: string;
    session_id?: string | null;
    provider: Provider;
    title?: string;
    run_state?: 'idle' | 'running' | 'stale';
    running?: boolean;
  };
  generation: number;
  state: 'ready' | 'resetting' | 'cleanup_failed';
  resetRequestId?: string | null;
  pendingProvider?: Provider | null;
  readOnly: boolean;
  supportedProviders: Provider[];
  task: { taskId: string; name: string; repos: string[]; agentId: string };
}
interface ResetRequest {
  requestId: string;
  expectedGeneration: number;
  previousChatId?: string;
}

const resetStorageKey = (mainChatId: string) => `weacon:temporary-chat-reset:${encodeURIComponent(mainChatId)}`;

function readPendingReset(mainChatId: string): ResetRequest | null {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(resetStorageKey(mainChatId)) ?? 'null') as Partial<ResetRequest> | null;
    return value && typeof value.requestId === 'string' && typeof value.expectedGeneration === 'number'
      ? { requestId: value.requestId, expectedGeneration: value.expectedGeneration, previousChatId: value.previousChatId } : null;
  } catch { return null; }
}

/** One slot per main chat. The provider panels own history, live events and the composer. */
export function TaskTemporaryChatPanel({ mainChatId, ensureChatRequestId, onEnsureChatConsumed }: {
  mainChatId: string;
  ensureChatRequestId?: string;
  onEnsureChatConsumed?: (requestId: string) => void;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [snapshot, setSnapshot] = useState<TemporaryChatSnapshot | null>(null);
  const snapshotRef = useRef<TemporaryChatSnapshot | null>(null);
  const ensuredRequest = useRef<string | null>(null);
  const [pending, setPending] = useState<ResetRequest | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  const pendingRef = useRef<ResetRequest | null>(null);
  const submittingRef = useRef(false);
  const rejectedRef = useRef(false);
  const failureOrigin = useRef<'read' | 'reset' | null>(null);
  const readSequence = useRef(0);
  const reading = useRef<Promise<TemporaryChatSnapshot | undefined> | null>(null);
  const previousChat = useRef<{ taskId: string; chatId: string } | null>(null);
  const endpoint = withBase(`/api/tasks/chat/${encodeURIComponent(mainChatId)}/temporary-chat`);

  const rememberPending = useCallback((request: ResetRequest | null) => {
    pendingRef.current = request;
    setPending(request);
    try {
      if (request) window.sessionStorage.setItem(resetStorageKey(mainChatId), JSON.stringify(request));
      else window.sessionStorage.removeItem(resetStorageKey(mainChatId));
    } catch { /* A blocked browser store must not block creating a conversation. */ }
  }, [mainChatId]);

  const acceptSnapshot = useCallback((value: TemporaryChatSnapshot) => {
    const request = pendingRef.current;
    if (value.state === 'ready' && request && (
      value.generation > request.expectedGeneration || value.resetRequestId === request.requestId
      || (rejectedRef.current && value.generation === request.expectedGeneration && value.resetRequestId !== request.requestId)
    )) {
      if (request.previousChatId && request.previousChatId !== value.chat?.chat_id) {
        clearChatComposerDraft(value.task.taskId, request.previousChatId);
        clearLegacyChatMessageQueue(request.previousChatId);
      }
      rememberPending(null);
      rejectedRef.current = false;
      if (value.generation > request.expectedGeneration || value.resetRequestId === request.requestId) {
        failureOrigin.current = null;
        setError(null);
      }
    } else if (value.state !== 'ready' && value.resetRequestId) {
      // A second tab or a page refresh can resume the same logical reset.
      rememberPending({
        requestId: value.resetRequestId,
        expectedGeneration: value.generation,
        previousChatId: request?.previousChatId ?? value.chat?.chat_id,
      });
    }
    snapshotRef.current = value;
    setSnapshot(value);
  }, [rememberPending]);

  const refresh = useCallback((): Promise<TemporaryChatSnapshot | undefined> => {
    if (submittingRef.current) return Promise.resolve(undefined);
    if (reading.current) return reading.current;
    const sequence = ++readSequence.current;
    const operation = (async () => {
      try {
        const response = await fetch(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
        const value = await response.json() as TemporaryChatSnapshot;
        if (!response.ok || !value.ok) throw new Error(value.error || '读取临时对话失败');
        if (!mounted.current || sequence !== readSequence.current) return;
        acceptSnapshot(value);
        if (failureOrigin.current !== 'reset') {
          failureOrigin.current = null;
          setError(null);
        }
        return value;
      } catch (failure) {
        if (mounted.current && sequence === readSequence.current) {
          failureOrigin.current = 'read';
          setError(failure instanceof Error ? failure.message : '读取临时对话失败');
        }
      } finally {
        if (sequence === readSequence.current) reading.current = null;
        if (mounted.current && sequence === readSequence.current) setLoading(false);
      }
    })();
    reading.current = operation;
    return operation;
  }, [acceptSnapshot, endpoint]);

  useEffect(() => {
    mounted.current = true;
    rememberPending(readPendingReset(mainChatId));
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3_000);
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      mounted.current = false;
      ++readSequence.current;
      reading.current = null;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh, rememberPending, mainChatId]);

  useEffect(() => {
    const chat = snapshot?.chat;
    const previous = previousChat.current;
    if (previous && chat?.chat_id !== previous.chatId) {
      clearChatComposerDraft(previous.taskId, previous.chatId);
      clearLegacyChatMessageQueue(previous.chatId);
    }
    previousChat.current = chat && snapshot ? { taskId: snapshot.task.taskId, chatId: chat.chat_id } : null;
  }, [snapshot?.chat?.chat_id, snapshot?.task.taskId]);

  const reset = useCallback(async (currentSnapshot = snapshotRef.current) => {
    const snapshot = currentSnapshot;
    if (!snapshot || snapshot.readOnly || submittingRef.current) return;
    const request = pendingRef.current ?? {
      requestId: crypto.randomUUID(), expectedGeneration: snapshot.generation,
      previousChatId: snapshot.chat?.chat_id,
    };
    // Unmount the old composer before resetting so it cannot drain its queue.
    rememberPending(request);
    rejectedRef.current = false;
    submittingRef.current = true;
    ++readSequence.current;
    reading.current = null;
    setSubmitting(true);
    failureOrigin.current = null;
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: request.requestId, expectedGeneration: request.expectedGeneration }),
        signal: AbortSignal.timeout(60_000),
      });
      const value = await response.json() as TemporaryChatSnapshot;
      if (!mounted.current) return;
      if (!response.ok || !value.ok) rejectedRef.current = true;
      if (response.status === 409) {
        // A conflict can also mean cleanup is incomplete; the follow-up GET
        // decides whether this logical request is obsolete or still retryable.
        throw new Error(value.error || '临时对话状态已更新，正在刷新');
      }
      if (!response.ok || !value.ok) {
        if ([400, 403, 404, 422].includes(response.status)) rememberPending(null);
        throw new Error(value.error || '新建临时对话失败');
      }
      acceptSnapshot(value);
    } catch (failure) {
      if (mounted.current) {
        failureOrigin.current = 'reset';
        setError(failure instanceof Error ? failure.message : '新建临时对话失败');
      }
    } finally {
      submittingRef.current = false;
      if (mounted.current) {
        setSubmitting(false);
        setLoading(false);
        // A timeout is uncertain: query first, and retain the UUID for an idempotent retry.
        void refresh();
      }
    }
  }, [acceptSnapshot, endpoint, refresh, rememberPending]);

  useEffect(() => {
    if (!ensureChatRequestId || ensuredRequest.current === ensureChatRequestId) return;
    let cancelled = false;
    void (async () => {
      const current = await refresh();
      if (cancelled || !mounted.current) return;
      ensuredRequest.current = ensureChatRequestId;
      onEnsureChatConsumed?.(ensureChatRequestId);
      if (current && !current.chat && current.state === 'ready' && !current.readOnly
        && !pendingRef.current && current.supportedProviders.includes(current.mainChat.provider)) {
        await reset(current);
      }
    })();
    return () => { cancelled = true; };
  }, [ensureChatRequestId, onEnsureChatConsumed, refresh, reset]);

  const replacing = submitting;
  const blocked = Boolean(pending) || snapshot?.state !== 'ready';
  const chat = snapshot?.chat;
  const supported = snapshot?.supportedProviders ?? [];
  const readOnly = snapshot?.readOnly === true;
  const providerSupported = snapshot ? supported.includes(snapshot.mainChat.provider) : false;
  const createButton = <Button size={chat || pending ? 'small' : 'middle'} icon={<PlusOutlined />} loading={replacing}
    disabled={readOnly || loading || !snapshot || (!providerSupported && !pending) || replacing}
    onClick={() => void reset()}>{pending || snapshot?.state === 'cleanup_failed' ? '重试新建' : chat ? '新建对话' : '创建临时对话'}</Button>;

  return <Flex vertical data-temporary-chat-main={mainChatId} style={{ height: '100%', minHeight: 0 }}>
    {(chat || pending) && <Flex align="center" gap={space[2]} wrap style={{ padding: space[3], borderBottom: `1px solid ${s.borderSecondary}`, flexShrink: 0 }}>
      <Typography.Text type="secondary" style={{ flex: 1 }}>仅保留当前主对话的临时历史</Typography.Text>
      {createButton}
    </Flex>}
    {readOnly && <Alert type="info" message="工作区已归档或正在归档、删除，临时对话仅可查看。" style={{ margin: space[3], flexShrink: 0 }} />}
    {error && <Alert type="error" showIcon message={error} style={{ margin: space[3], flexShrink: 0 }}
      action={<Button size="small" icon={<ReloadOutlined />} onClick={() => void refresh()}>刷新</Button>} />}
    {snapshot?.state === 'cleanup_failed' && <Alert type="error" showIcon message="旧对话清理失败，请重试新建" style={{ margin: space[3], flexShrink: 0 }} />}
    {loading || replacing ? <Flex align="center" justify="center" gap={space[2]} style={{ flex: 1 }}><Spin /><Typography.Text type="secondary">{replacing ? '正在停止并清理旧对话…' : '加载临时对话…'}</Typography.Text></Flex>
      : !snapshot ? <Empty style={{ margin: space[5] }} description="暂时无法加载临时对话，请刷新重试。" />
      : blocked ? <Empty style={{ margin: space[5] }} description={snapshot.state === 'resetting'
        ? '临时对话正在重置。若操作中断，可点击“重试新建”接续同一请求。'
        : '新建结果待确认，请刷新状态或使用同一请求重试。'} />
      : !chat ? <div data-temporary-chat-empty style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <div style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)' }}>{createButton}</div>
        <Typography.Text type="secondary" style={{ position: 'absolute', top: '50%', left: space[5], right: space[5], marginTop: 32, textAlign: 'center' }}>
          {providerSupported ? '沿用主对话 Agent，仅保留最近一份临时历史。' : '当前开发机不支持主对话类型的临时对话，请升级 Weacon Agent。'}
        </Typography.Text>
      </div>
      : <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {chat.provider === 'claude-code' ? <ClaudeChatPanel key={chat.chat_id} chatId={chat.chat_id} sessionId={chat.session_id}
          taskId={snapshot.task.taskId} taskName={snapshot.task.name} devboxName="" repos={snapshot.task.repos} presentation="sidebar"
          readOnly={readOnly} initialRunning={chat.running} initialRunState={chat.run_state} />
          : <AppServerChatPanel providerName={chat.provider === 'dsh' ? 'DeepSeek Harness' : chat.provider === 'traex' ? 'TraeX' : chat.provider === 'pi' ? 'Pi' : 'Codex'} key={chat.chat_id} chatId={chat.chat_id} sessionId={chat.session_id}
            taskId={snapshot.task.taskId} taskName={snapshot.task.name} devboxName="" repos={snapshot.task.repos} presentation="sidebar"
            readOnly={readOnly} initialRunning={chat.running} initialRunState={chat.run_state} />}
      </div>}
  </Flex>;
}
