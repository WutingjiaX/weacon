'use client';

import type { Dispatch, SetStateAction } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Spin, Typography } from 'antd';
import { CloseOutlined, ReloadOutlined, UserOutlined } from '@ant-design/icons';
import { space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import type { ComposerMention } from '../tasks-chat-composer-state';

export interface ChatUserReference {
  id: string;
  userId: string;
  userName?: string;
  status: 'queued' | 'preparing' | 'ready' | 'failed' | 'cancelled' | 'deleting' | 'deleted';
  total: number;
  completed: number;
  error?: string;
  used?: boolean;
}
interface ReferenceResponse {
  ok?: boolean;
  reference?: ChatUserReference;
  references?: ChatUserReference[];
  unavailableReferenceIds?: string[];
  error?: string;
}

interface Preparation {
  chatId: string;
  promise: Promise<void>;
  cancelled: boolean;
  observed: boolean;
}

export function useChatUserReferences(chatId: string, mentions: ComposerMention[], hydrated: boolean, setMentions: Dispatch<SetStateAction<ComposerMention[]>>) {
  const userKey = JSON.stringify([...new Set(mentions.filter((item) => item.kind === 'user' && item.userId).map((item) => item.userId!))].sort());
  const userIds = useMemo(() => JSON.parse(userKey) as string[], [userKey]);
  const [references, setReferences] = useState<ChatUserReference[]>([]);
  const [error, setError] = useState('');
  const [preparingUsers, setPreparingUsers] = useState<string[]>([]);
  const identity = useRef(chatId);
  const desired = useRef(new Set<string>());
  const pending = useRef(new Map<string, Preparation>());
  const revisions = useRef(new Map<string, number>());
  const retained = useRef(new Set<string>());
  const currentMentions = useRef(mentions);
  const knownReferences = useRef(references);
  currentMentions.current = mentions;
  knownReferences.current = references;
  if (identity.current !== chatId) {
    identity.current = chatId;
    desired.current = new Set(userIds);
    revisions.current = new Map();
    retained.current.clear();
  }
  // Selection POSTs start before React commits their token. Once observed, a
  // missing token cancels intent immediately, including before passive effects.
  for (const [userId, request] of pending.current) {
    if (request.chatId !== chatId) continue;
    if (userIds.includes(userId)) request.observed = true;
    else if (request.observed) { request.cancelled = true; desired.current.delete(userId); }
  }
  const previous = useRef<{ chatId: string; mentions: ComposerMention[] }>({ chatId, mentions: [] });
  const url = withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/user-references`);
  const cleanupReference = useCallback(async (targetUrl: string, referenceId: string) => {
    await fetch(`${targetUrl}?referenceId=${encodeURIComponent(referenceId)}`, { method: 'DELETE' }).catch(() => undefined);
  }, []);

  const remember = useCallback((next: ChatUserReference[], bind: boolean) => {
    setReferences((current) => [...current.filter((item) => !next.some((ref) => ref.id === item.id)), ...next]);
    if (!bind) return;
    setMentions((current) => {
      let changed = false;
      const updated = current.map((mention) => {
        const reference = mention.kind === 'user' ? next.find((item) => item.userId === mention.userId) : undefined;
        if (!reference || mention.referenceId === reference.id) return mention;
        changed = true;
        return { ...mention, referenceId: reference.id };
      });
      return changed ? updated : current;
    });
  }, [setMentions]);

  const prepare = useCallback((userId: string): Promise<void> => {
    desired.current.add(userId);
    const existing = pending.current.get(userId);
    if (existing?.chatId === chatId) {
      existing.cancelled = false;
      return existing.promise;
    }
    revisions.current.set(userId, (revisions.current.get(userId) ?? 0) + 1);
    setPreparingUsers((current) => [...new Set([...current, userId])]);
    const request: Preparation = { chatId, cancelled: false, observed: currentMentions.current.some((mention) => mention.kind === 'user' && mention.userId === userId), promise: Promise.resolve() };
    request.promise = (async () => {
      try {
        const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId }) });
        const body = await response.json() as ReferenceResponse;
        if (!response.ok || !body.ok || !body.reference) throw new Error(body.error || '用户会话资料准备失败');
        const reference = body.reference;
        if (identity.current !== chatId || request.cancelled || !desired.current.has(userId)) {
          await cleanupReference(url, reference.id);
          return;
        }
        remember([reference], true);
        setError('');
      } catch (failure) {
        if (identity.current === chatId && !request.cancelled && desired.current.has(userId)) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (pending.current.get(userId) === request) {
          pending.current.delete(userId);
          if (identity.current === chatId) setPreparingUsers((current) => current.filter((id) => id !== userId));
        }
      }
    })();
    pending.current.set(userId, request);
    return request.promise;
  }, [chatId, cleanupReference, remember, url]);

  useEffect(() => {
    setReferences([]);
    setPreparingUsers([]);
    setError('');
    return () => {
      for (const request of pending.current.values()) if (request.chatId === chatId) request.cancelled = true;
    };
  }, [chatId]);

  useEffect(() => {
    if (!hydrated) return;
    if (previous.current.chatId === chatId) {
      for (const mention of previous.current.mentions.filter((item) => item.kind === 'user' && item.userId && !userIds.includes(item.userId))) {
        const userId = mention.userId!;
        desired.current.delete(userId);
        const request = pending.current.get(userId);
        if (request?.chatId === chatId) request.cancelled = true;
        revisions.current.set(userId, (revisions.current.get(userId) ?? 0) + 1);
        if (retained.current.delete(userId)) continue;
        if (mention.referenceId) void cleanupReference(url, mention.referenceId);
        else if (!request) void fetch(`${url}?userId=${encodeURIComponent(userId)}`, { method: 'DELETE' }).catch(() => undefined);
      }
    }
    for (const userId of userIds) desired.current.add(userId);
    previous.current = { chatId, mentions };
    if (!userIds.length) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const sampledRevisions = new Map(revisions.current);
      try {
        const pinned = [...new Set(currentMentions.current.filter((item) => item.kind === 'user' && item.referenceId).map((item) => item.referenceId!))];
        const pollUrl = pinned.length ? `${url}?referenceIds=${encodeURIComponent(pinned.join(','))}` : url;
        const response = await fetch(pollUrl, { cache: 'no-store' });
        const body = await response.json() as ReferenceResponse;
        if (!response.ok || !body.ok) throw new Error(body.error || '无法读取用户会话资料进度');
        if (disposed) return;
        const next = body.references ?? [];
        for (const userId of userIds) {
          if (disposed || !desired.current.has(userId)) break;
          if (pending.current.get(userId)?.chatId === chatId || sampledRevisions.get(userId) !== revisions.current.get(userId)) continue;
          const mention = currentMentions.current.find((item) => item.kind === 'user' && item.userId === userId);
          if (!mention) continue;
          if (mention.referenceId && body.unavailableReferenceIds?.includes(mention.referenceId)) {
            // Keep the immutable id until an explicit retry; a missing actor-owned
            // snapshot must never silently change an uncertain send's context.
            const unavailableError = '用户引用记录已失效或不属于当前账号，请重试或移除后重新选择';
            remember([{ id: mention.referenceId, userId, status: 'failed', total: 0, completed: 0, error: unavailableError }], false);
            setError(unavailableError);
            continue;
          }
          const latest = next.find((item) => item.userId === userId);
          const reference = next.find((item) => item.userId === userId && item.id === mention.referenceId) ?? latest;
          if (reference && reference.id === mention.referenceId) {
            if (!reference.used && ['cancelled', 'deleting', 'deleted'].includes(reference.status) && latest && latest.id !== reference.id
              && !latest.used && !['cancelled', 'deleting', 'deleted'].includes(latest.status)) remember([latest], true);
            else remember([reference], false);
          } else if (reference && !reference.used && !['cancelled', 'deleting', 'deleted'].includes(reference.status)
            && (!mention.referenceId || knownReferences.current.some((item) => item.id === mention.referenceId && item.used === false))) {
            remember([reference], true);
          } else if (!mention.referenceId) {
            await prepare(userId);
          }
        }
      } catch (failure) {
        if (!disposed) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (!disposed) timer = setTimeout(() => void poll(), 2000);
      }
    };
    void poll();
    return () => { disposed = true; if (timer) clearTimeout(timer); };
  }, [chatId, cleanupReference, hydrated, mentions, prepare, remember, url, userIds]);

  const active = references.filter((item) => userIds.includes(item.userId)
    && mentions.some((mention) => mention.kind === 'user' && mention.userId === item.userId && mention.referenceId === item.id));
  return {
    references: active.map((item) => preparingUsers.includes(item.userId) ? { ...item, status: 'preparing' as const } : item),
    error,
    prepare,
    retain: () => { for (const userId of userIds) retained.current.add(userId); },
    blocked: userIds.some((userId) => preparingUsers.includes(userId) || !active.some((item) => item.userId === userId && item.status === 'ready')),
  };
}

export function ChatUserReferenceProgress({ mentions, references, error, onRetry, onRemove }: {
  mentions: ComposerMention[];
  references: ChatUserReference[];
  error: string;
  onRetry: (userId: string) => void;
  onRemove: (mention: ComposerMention) => void;
}) {
  const users = mentions.filter((item) => item.kind === 'user' && item.userId);
  if (!users.length) return null;
  return <div style={{ display: 'flex', flexDirection: 'column', gap: space[1], marginBottom: space[2] }}>
    <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>引用用户在当前需求的会话，由当前对话分析</Typography.Text>
    {users.map((mention) => {
      const reference = references.find((item) => item.userId === mention.userId);
      const failed = ['failed', 'cancelled', 'deleted', 'deleting'].includes(reference?.status ?? '');
      const ready = reference?.status === 'ready';
      return <div key={mention.userId} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: space[1], fontSize: typography.fontSize.xs }}>
        <UserOutlined /><span>@{mention.label || reference?.userName || mention.userId}</span>
        {!ready && !failed && <Spin size="small" />}
        <Typography.Text type={failed ? 'danger' : 'secondary'} style={{ fontSize: typography.fontSize.xs }}>
          {ready ? `会话资料已就绪 ${reference.completed}/${reference.total}` : failed ? reference?.error || '会话资料准备失败' : `准备会话资料 ${reference?.completed ?? 0}/${reference?.total ?? 0}`}
        </Typography.Text>
        {(failed || error) && <Button type="text" size="small" icon={<ReloadOutlined />} onClick={() => onRetry(mention.userId!)}>重试</Button>}
        <Button type="text" size="small" icon={<CloseOutlined />} aria-label={`移除用户引用 ${mention.label || mention.userId}`} onClick={() => onRemove(mention)} />
      </div>;
    })}
    {error && <Typography.Text type="danger" style={{ fontSize: typography.fontSize.xs }}>{error}</Typography.Text>}
  </div>;
}
