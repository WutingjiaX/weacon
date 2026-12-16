'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { assertNoSelfChatMention, pruneChatMentions, SELF_CHAT_REFERENCE_ERROR } from '../lib/chatMentions.mjs';
import { withBase } from '../lib/basePath';
import { isCodexPlatformCommand, nativeSteeringMessageIds, steeringDeliveryResponse } from '../lib/composerSubmitIntent.mjs';
import type { ChatMessageActor } from './ChatMessageAvatar';
import type { ChatResource } from './ChatResources';
import type { ComposerMention } from '../tasks-chat-composer-state';
import type { ChatInteractionSnapshot } from './useChatInteraction';

interface Draft {
  text: string;
  resources: ChatResource[];
  mentions: ComposerMention[];
  collaborationTarget?: unknown;
}
interface Capability { supported?: boolean; canSteer?: boolean; runId?: string; reason?: string }
interface Receipt extends Draft {
  actor?: ChatMessageActor;
  messageId: string;
  runId?: string;
  queueId?: string;
  fingerprint?: string;
  delivery: 'pending' | 'unknown' | 'accepted' | 'rejected';
  error?: string;
  nativeMessageId?: string;
  dismissed?: boolean;
  nativeConfirmed?: boolean;
  acceptedAt?: string;
}
interface DeliveryResponse { actor?: ChatMessageActor; delivery?: Receipt['delivery']; messageId?: string; runId?: string; error?: string; nativeMessageId?: string }
interface Event { stage: string; createdAt?: string; payload: Record<string, unknown> }

const deliveryRank: Record<Receipt['delivery'], number> = { pending: 0, unknown: 1, rejected: 2, accepted: 3 };

function draftFingerprint(draft: Draft): string {
  return JSON.stringify({ ...draft, mentions: pruneChatMentions(draft.text, draft.mentions) });
}

function matchesDraft(fingerprint: string | undefined, draft: Draft): boolean {
  if (!fingerprint) return false;
  const current = draftFingerprint(draft);
  if (fingerprint === current) return true;
  try {
    // Older receipts include deleted mentions. Normalize only for comparison:
    // retain their original message ID, payload and fingerprint for older tabs.
    const previous = JSON.parse(fingerprint) as Draft | null;
    if (!previous || typeof previous.text !== 'string'
      || !Array.isArray(previous.mentions) || !Array.isArray(previous.resources)) return false;
    return draftFingerprint(previous) === current;
  } catch { return false; }
}

function mergeReceipt(previous: Receipt | undefined, next: Receipt): Receipt {
  if (!previous) return next;
  const preferred = deliveryRank[next.delivery] >= deliveryRank[previous.delivery] ? next : previous;
  const other = preferred === next ? previous : next;
  const merged = { ...other, ...preferred, nativeMessageId: preferred.nativeMessageId ?? other.nativeMessageId };
  if ((previous.dismissed || next.dismissed) && merged.delivery === 'accepted' && !merged.nativeConfirmed) {
    return { ...merged, dismissed: true, text: '', resources: [], mentions: [], fingerprint: undefined };
  }
  return merged;
}

function receiptStorageKey(key: string, item: Receipt): string {
  // Separate monotonic states prevent a delayed tab's pending write from
  // overwriting acceptance, including concurrent tabs that have not seen storage events.
  return `${key}:message:${encodeURIComponent(item.messageId)}:${item.delivery}${item.dismissed ? ':dismissed' : ''}`;
}

function storedReceipts(key: string): Receipt[] {
  const items = new Map<string, Receipt>();
  const add = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const item = value as Receipt;
    if (typeof item.messageId !== 'string' || !Object.hasOwn(deliveryRank, item.delivery)) return;
    const normalized = { ...item, text: typeof item.text === 'string' ? item.text : '',
      resources: Array.isArray(item.resources) ? item.resources : [], mentions: Array.isArray(item.mentions) ? item.mentions : [] };
    items.set(item.messageId, mergeReceipt(items.get(item.messageId), normalized));
  };
  const parse = (raw: string | null): unknown => { try { return JSON.parse(raw ?? 'null'); } catch { return null; } };
  const legacy = parse(window.localStorage.getItem(key));
  if (Array.isArray(legacy)) legacy.forEach(add);
  const prefix = `${key}:message:`;
  for (let index = 0; index < window.localStorage.length; index++) {
    const storageKey = window.localStorage.key(index);
    if (storageKey?.startsWith(prefix)) add(parse(window.localStorage.getItem(storageKey)));
  }
  return [...items.values()];
}

export function useChatSteering(options: {
  chatId: string;
  running: boolean;
  allowSlashPrompts?: boolean;
  blocked: boolean;
  draft: Draft;
  events: readonly Event[];
  clearDraft: () => void;
  normalSend: () => Promise<void>;
  queueLength: number;
  refreshQueue: () => Promise<unknown>;
  notify: (text: string) => void;
  onAccepted?: (receipt: Receipt) => void;
  interactionSnapshot?: ChatInteractionSnapshot | null;
  refreshInteraction?: () => Promise<ChatInteractionSnapshot | undefined>;
}) {
  const current = useRef(options);
  current.current = options;
  const key = `weacon:chat-steering:v1:${encodeURIComponent(options.chatId)}`;
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [capability, setCapability] = useState<Capability | null>(null);
  const [sending, setSending] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const records = useRef<Receipt[]>([]);
  const locked = useRef(false);
  const identity = useRef(key);
  identity.current = key;
  const persist = useCallback((items: Receipt[]) => {
    // Persist before dispatch. If storage is unavailable, do not risk losing an
    // ambiguous request ID across a reload and sending the message twice.
    const merged = new Map(storedReceipts(key).map((item) => [item.messageId, item]));
    for (const item of items) merged.set(item.messageId, mergeReceipt(merged.get(item.messageId), item));
    const next = [...merged.values()];
    for (const item of next) {
      const storageKey = receiptStorageKey(key, item);
      const serialized = JSON.stringify(item);
      if (window.localStorage.getItem(storageKey) !== serialized) window.localStorage.setItem(storageKey, serialized);
    }
    // Retain the legacy array as a read-only migration source: removing it can
    // erase a message written concurrently by an older, still-open frontend.
    // A durable terminal key dominates any stale state written by another tab.
    const obsolete: string[] = [];
    for (const item of next.filter((entry) => entry.delivery === 'accepted')) {
      const prefix = `${key}:message:${encodeURIComponent(item.messageId)}:`;
      const keep = receiptStorageKey(key, item);
      for (let index = 0; index < window.localStorage.length; index++) {
        const candidate = window.localStorage.key(index);
        if (candidate?.startsWith(prefix) && candidate !== keep && !candidate.endsWith(':accepted:dismissed')) obsolete.push(candidate);
      }
    }
    for (const storageKey of obsolete) window.localStorage.removeItem(storageKey);
    records.current = next;
    setReceipts(next);
    for (const item of next) {
      if (item.delivery === 'accepted') current.current.onAccepted?.(item);
    }
  }, [key]);

  useEffect(() => {
    setCapability(null);
    locked.current = false;
    setSending(false);
    setSendingId(null);
    try {
      records.current = storedReceipts(key);
      persist(records.current);
    } catch { records.current = []; }
    setReceipts(records.current);
  }, [key, persist]);

  const probe = useCallback(async () => {
    if (options.refreshInteraction) {
      const body = await options.refreshInteraction();
      const value = body?.steering;
      if (identity.current === key) setCapability(value ?? null);
      return value;
    }
    const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(options.chatId)}/interaction`), { cache: 'no-store' });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || '无法确认当前对话状态');
    const value = body.steering as Capability | undefined;
    if (identity.current === key) setCapability(value ?? null);
    return value;
  }, [key, options.chatId, options.refreshInteraction]);
  useEffect(() => {
    if (options.refreshInteraction) setCapability(options.interactionSnapshot?.steering ?? null);
  }, [options.interactionSnapshot, options.refreshInteraction]);
  useEffect(() => {
    if (options.refreshInteraction || !options.running || options.blocked) return;
    void probe().catch(() => undefined);
    const timer = window.setInterval(() => void probe().catch(() => undefined), 5_000);
    return () => window.clearInterval(timer);
  }, [options.running, options.blocked, options.refreshInteraction, probe]);

  const settle = useCallback((id: string, result: DeliveryResponse) => {
    if (identity.current !== key || !result.delivery) return;
    const prior = records.current.find((item) => item.messageId === id);
    if (!prior || (prior.delivery === 'rejected' && result.delivery !== 'accepted')) return;
    if (prior.delivery === 'accepted') {
      if ((result.nativeMessageId && result.nativeMessageId !== prior.nativeMessageId)
        || (result.actor && JSON.stringify(result.actor) !== JSON.stringify(prior.actor))) {
        persist(records.current.map((item) => item.messageId === id ? { ...item,
          nativeMessageId: result.nativeMessageId ?? item.nativeMessageId, actor: result.actor ?? item.actor } : item));
      }
      return;
    }
    const proposed = { ...prior, ...result, messageId: id,
      ...(result.delivery === 'accepted' ? { acceptedAt: prior.acceptedAt ?? new Date().toISOString() } : {}) };
    persist(records.current.map((item) => item.messageId === id ? proposed : item));
    // A different tab may already have persisted acceptance before this tab's
    // delayed HTTP response. React to the merged durable state, not that response.
    const next = records.current.find((item) => item.messageId === id) ?? proposed;
    if (next.delivery === 'accepted') {
      if (!prior.queueId && matchesDraft(prior.fingerprint, current.current.draft)) current.current.clearDraft();
      void current.current.refreshQueue().catch(() => undefined);
    } else if (next.delivery === 'rejected') {
      current.current.notify(next.error || '插入未发送，草稿已保留');
      void current.current.refreshQueue().catch(() => undefined);
    }
  }, [key, persist]);

  const syncStored = useCallback(() => {
    if (identity.current !== key) return false;
    const before = records.current;
    persist(records.current);
    let cleared = false;
    for (const item of records.current) {
      const previous = before.find((entry) => entry.messageId === item.messageId);
      if (item.delivery === 'accepted' && previous?.delivery !== 'accepted') {
        if (!previous?.queueId && matchesDraft(previous?.fingerprint, current.current.draft)) {
          current.current.clearDraft();
          cleared = true;
        }
        void current.current.refreshQueue().catch(() => undefined);
      }
    }
    return cleared;
  }, [key, persist]);

  useEffect(() => {
    const synchronize = (event: StorageEvent) => {
      if (event.key !== key && !event.key?.startsWith(`${key}:message:`)) return;
      try { syncStored(); }
      catch { /* Keep the in-memory receipts; storage failure cannot authorize resending. */ }
    };
    window.addEventListener('storage', synchronize);
    return () => window.removeEventListener('storage', synchronize);
  }, [key, syncStored]);

  useEffect(() => {
    let stopped = false;
    const reconcile = async () => {
      for (const item of records.current.filter((entry) => ['pending', 'unknown'].includes(entry.delivery))) {
        try {
          const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(options.chatId)}/interaction?messageId=${encodeURIComponent(item.messageId)}`), { cache: 'no-store' });
          const body = await response.json();
          if (!stopped && identity.current === key) settle(item.messageId, steeringDeliveryResponse(body, response.status, true));
        } catch { /* Keep the original ID; transport errors never authorize a resend. */ }
      }
    };
    void reconcile();
    const timer = window.setInterval(() => void reconcile(), 3_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [key, options.chatId, settle]);

  useEffect(() => {
    try {
      const accepted = options.events.filter((event) => event.stage === 'message-accepted'
        && typeof event.payload.messageId === 'string'
        && (!event.payload.chatId || event.payload.chatId === options.chatId));
      for (const event of accepted) {
        settle(String(event.payload.messageId), { ...event.payload, delivery: 'accepted' });
      }
      const nextById = new Map(records.current.map((item) => [item.messageId, item]));
      for (const event of accepted) {
        const id = String(event.payload.messageId);
        if (!nextById.has(id)) nextById.set(id, {
          messageId: id, text: String(event.payload.text ?? ''),
          actor: event.payload.actor as ChatMessageActor | undefined,
          resources: Array.isArray(event.payload.resources) ? event.payload.resources as ChatResource[] : [],
          mentions: Array.isArray(event.payload.mentions) ? event.payload.mentions as ComposerMention[] : [], delivery: 'accepted',
          acceptedAt: event.createdAt ?? new Date().toISOString(),
          nativeMessageId: typeof event.payload.nativeMessageId === 'string' ? event.payload.nativeMessageId : undefined,
        });
      }
      const nativeIds = nativeSteeringMessageIds(options.events);
      for (const item of nextById.values()) {
        if (!nativeIds.has(item.messageId) && !(item.nativeMessageId && nativeIds.has(item.nativeMessageId))) continue;
        if (item.delivery !== 'accepted') {
          // A native user UUID is proof of receipt even if the Agent crashed
          // before persisting its acknowledgement. Never infer this from text.
          settle(item.messageId, { delivery: 'accepted', nativeMessageId: item.nativeMessageId ?? item.messageId });
          // Let the Agent reconcile its durable receipt and the source queue too.
          void fetch(withBase(`/api/tasks/chat/${encodeURIComponent(options.chatId)}/interaction?messageId=${encodeURIComponent(item.messageId)}`), { cache: 'no-store' })
            .then(() => current.current.refreshQueue()).catch(() => undefined);
        }
        nextById.set(item.messageId, { ...item, delivery: 'accepted', dismissed: true,
          nativeConfirmed: true, fingerprint: undefined });
      }
      const next = [...nextById.values()];
      if (JSON.stringify(next) !== JSON.stringify(records.current)) persist(next);
    } catch { /* Storage failure must not discard existing pending receipts. */ }
  }, [options.events, options.chatId, receipts, persist, settle]);

  const dismiss = useCallback((id: string) => {
    try {
      persist(records.current.map((item) => item.messageId === id && item.delivery === 'accepted'
        ? { ...item, dismissed: true, nativeConfirmed: false, text: '', resources: [], mentions: [], fingerprint: undefined } : item));
    } catch { current.current.notify('无法保存接收状态，请稍后重试'); }
  }, [persist]);

  const submit = useCallback(async (queued?: Draft & { id: string }) => {
    const state = current.current;
    const draft = queued ?? state.draft;
    const fingerprint = draftFingerprint(draft);
    try { if (syncStored()) return; }
    catch { state.notify('无法保存接收状态，请稍后重试'); return; }
    if (locked.current || records.current.some((item) => ['pending', 'unknown'].includes(item.delivery)
      && (queued ? item.queueId === queued.id : matchesDraft(item.fingerprint, draft)))) return;
    if (!draft.text.trim() && !draft.resources.length) return;
    try { assertNoSelfChatMention(draft.text, draft.mentions, state.chatId); }
    catch { state.notify(`${SELF_CHAT_REFERENCE_ERROR}，请移除引用后重发`); return; }
    if (state.blocked) { state.notify('当前状态暂不可插入，请先处理已有交互或等待对话就绪'); return; }
    if (!state.running) {
      if (!queued && !state.queueLength) await state.normalSend();
      else state.notify('当前没有可插入的轮次，草稿和队列已保留');
      return;
    }
    if (draft.collaborationTarget) { state.notify('协同发起消息不能插入当前对话'); return; }
    const mentions = pruneChatMentions(draft.text, draft.mentions);
    if (mentions.some((mention) => mention.kind === 'devbox')) { state.notify('DevBox 目标请使用普通发送或加入队列'); return; }
    if (mentions.some((mention) => mention.kind === 'agent')) { state.notify('Agent 引用请使用正常发送或加入队列'); return; }
    if (mentions.some((mention) => mention.kind === 'user')) { state.notify('用户会话引用需要完整准备资料，请使用正常发送或排队'); return; }
    if (state.allowSlashPrompts ? isCodexPlatformCommand(draft.text) : /^\s*\//.test(draft.text)) { state.notify('运行中插入不支持斜杠命令，请使用命令入口'); return; }
    locked.current = true;
    setSending(true);
    setSendingId(queued?.id ?? 'draft');
    let receipt: Receipt | undefined;
    let dispatched = false;
    try {
      const target = capability?.runId;
      const latest = await probe();
      if (!latest?.supported || !latest.canSteer || !latest.runId) throw new Error(latest?.reason || '当前 Agent 暂不支持插入，请检查版本或等待当前操作结束');
      if (target && latest.runId !== target) throw new Error('当前轮次已变化，请确认后重新插入');
      if (identity.current !== key) return;
      receipt = { ...draft, messageId: crypto.randomUUID(), runId: latest.runId, queueId: queued?.id, fingerprint: queued ? undefined : fingerprint, delivery: 'pending' };
      persist([...records.current.filter((item) => item.messageId !== receipt!.messageId), receipt]);
      dispatched = true;
      const response = await fetch(withBase(queued ? `/api/tasks/chat/${encodeURIComponent(state.chatId)}/queue` : '/api/tasks/chat/send'), {
        method: queued ? 'PATCH' : 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(queued ? { id: queued.id, operation: 'steer', expectedRunId: latest.runId, requestId: receipt.messageId } : {
          chatId: state.chatId, requestId: receipt.messageId, messageId: receipt.messageId, steer: true, expectedRunId: latest.runId,
          text: draft.text.trim(), resourceIds: draft.resources.map((resource) => resource.resourceId),
          mentions: pruneChatMentions(draft.text, draft.mentions).filter((mention) => mention.kind === 'chat' || draft.text.includes(mention.token)),
        }),
      });
      const body = await response.json() as DeliveryResponse;
      settle(receipt.messageId, steeringDeliveryResponse(body, response.status));
    } catch (error) {
      if (identity.current !== key) return;
      if (receipt && dispatched) settle(receipt.messageId, { delivery: 'unknown', error: '接收状态待确认，请勿重复发送' });
      else current.current.notify(error instanceof Error ? error.message : String(error));
    } finally {
      if (identity.current === key) { locked.current = false; setSending(false); setSendingId(null); }
    }
  }, [capability, key, persist, probe, settle, syncStored]);

  const uncertain = receipts.filter((item) => ['pending', 'unknown'].includes(item.delivery));
  const currentDraftUncertain = uncertain.some((item) => matchesDraft(item.fingerprint, options.draft));
  return { submit, dismiss, capability, receipts: receipts.filter((item) => item.delivery !== 'rejected' && !item.dismissed),
    busy: sending || currentDraftUncertain, submitting: sending, currentDraftUncertain,
    injectingId: sending ? sendingId : null, uncertainQueueIds: uncertain.flatMap((item) => item.queueId ? [item.queueId] : []),
  };
}
