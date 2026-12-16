'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { App } from 'antd';
import { withBase } from '../lib/basePath';
import { resolveComposerSubmitIntent } from '../lib/composerSubmitIntent.mjs';
import { ChatComposerFrame } from './ChatComposerFrame';
import { ChatComposerInput } from './ChatComposerInput';
import { ChatRunningActionButton, ChatSendButton } from './ChatRunningActionButton';
import { space } from '@/theme/tokens';

interface State {
	supported: boolean;
	canSend: boolean;
	canSteer: boolean;
	active: boolean;
	runId?: string;
	reason?: string;
}
interface Draft { text: string; version: string }
interface Pending { messageId: string; text: string; expectedRunId: string; intent: 'send' | 'steer'; draftVersion?: string }
interface Delivery { status: 'pending' | 'accepted' | 'rejected' | 'unknown'; reason?: string; queued?: boolean }

async function requestControl(url: string, init: RequestInit = {}, controller = new AbortController()) {
	const timeout = window.setTimeout(() => controller.abort(), 20_000);
	try {
		const response = await fetch(url, { ...init, signal: controller.signal, cache: 'no-store' });
		const value = await response.json() as State & { ok?: boolean; delivery?: Delivery; error?: string };
		return { response, value };
	} finally { window.clearTimeout(timeout); }
}

function readDraft(raw: string | null): Draft | undefined {
	try {
		const value = JSON.parse(raw ?? 'null') as Draft | null;
		return value && typeof value.text === 'string' && typeof value.version === 'string' ? value : undefined;
	} catch { return undefined; }
}
function readPending(raw: string | null): Pending | undefined {
	try {
		const value = JSON.parse(raw ?? 'null') as Pending | null;
		return value && typeof value.messageId === 'string' && typeof value.text === 'string' && typeof value.expectedRunId === 'string'
			&& ['send', 'steer'].includes(value.intent) ? value : undefined;
	} catch { return undefined; }
}

/** Reuse native Composer UI while keeping local delivery separate from managed turns. */
export function LocalChatComposer({ chatId, onAccepted, hideUntilSupported }: {
	chatId: string; onAccepted: () => void; hideUntilSupported?: boolean;
}) {
	const { message, modal } = App.useApp();
	const [state, setState] = useState<State>();
	const [hidden, setHidden] = useState(false);
	const [draft, setDraft] = useState<Draft>({ text: '', version: '' });
	const text = draft.text;
	const [pending, setPending] = useState<Pending>();
	const [delivery, setDelivery] = useState<Delivery>();
	const [busy, setBusy] = useState(false);
	const [storageReady, setStorageReady] = useState(false);
	const [error, setError] = useState<string>();
	const [expanded, setExpanded] = useState(false);
	const latest = useRef(onAccepted);
	const submitting = useRef(false);
	const resolving = useRef(false);
	latest.current = onAccepted;
	const url = withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/local-control`);
	const storageKey = `weacon-local-delivery:${chatId}`;
	const draftKey = `weacon-local-draft:${chatId}`;
	useEffect(() => { if (error) void message.error(error); }, [error, message]);

	useEffect(() => {
		try {
			const saved = readPending(sessionStorage.getItem(storageKey));
			const storedDraft = readDraft(sessionStorage.getItem(draftKey));
			const restored = storedDraft ?? { text: saved?.text ?? '', version: saved?.draftVersion ?? crypto.randomUUID() };
			setDraft(restored);
			if (saved) {
				// Migrate pre-draft receipts without changing the logical message ID.
				const restoredPending = { ...saved, draftVersion: saved.draftVersion ?? (restored.text === saved.text ? restored.version : undefined) };
				setPending(restoredPending); setDelivery({ status: 'unknown' });
				if (!storedDraft) sessionStorage.setItem(draftKey, JSON.stringify(restored));
				if (!saved.draftVersion) sessionStorage.setItem(storageKey, JSON.stringify(restoredPending));
			}
			setStorageReady(true);
		} catch { setError('无法保存消息接收凭据，请允许当前页面使用会话存储后重试'); }
	}, [storageKey, draftKey]);

	function changeDraft(value: string) {
		const next = { text: value, version: crypto.randomUUID() };
		setDraft(next);
		try { sessionStorage.setItem(draftKey, JSON.stringify(next)); setStorageReady(true); setError(undefined); }
		catch { setStorageReady(false); setError('草稿保存失败，请先复制正文并恢复页面存储后重试'); }
	}
	const clearMatchingDraft = useCallback((submitted: Pending) => {
		const stored = readDraft(sessionStorage.getItem(draftKey));
		if (stored && (stored.version !== submitted.draftVersion || stored.text !== submitted.text)) return;
		if (stored) sessionStorage.removeItem(draftKey);
		setDraft((current) => current.version === submitted.draftVersion && current.text === submitted.text ? { text: '', version: '' } : current);
	}, [draftKey]);
	const removeMatchingPending = useCallback((submitted: Pending) => {
		if (readPending(sessionStorage.getItem(storageKey))?.messageId === submitted.messageId) sessionStorage.removeItem(storageKey);
	}, [storageKey]);

	useEffect(() => {
		let controller: AbortController | undefined;
		let stopped = false;
		let polling = false;
		let denied = false;
		const refresh = async () => {
			if (polling || denied || document.visibilityState !== 'visible') return;
			polling = true;
			controller = new AbortController();
			try {
				const { response, value } = await requestControl(url, {}, controller);
				if (stopped) return;
				if ([401, 403, 404].includes(response.status)) { denied = true; setHidden(true); return; }
				setState(response.ok && value.ok ? value : { supported: false, active: false, canSend: false, canSteer: false, reason: '本地续聊暂不可用，请稍后重试' });
			} catch { if (!stopped) setState({ supported: false, active: false, canSend: false, canSteer: false, reason: '来源设备暂不可用' }); }
			finally { polling = false; }
		};
		void refresh();
		const timer = window.setInterval(() => void refresh(), 8000);
		return () => { stopped = true; controller?.abort(); window.clearInterval(timer); };
	}, [url]);

	const settle = useCallback((value: Delivery, submitted: Pending) => {
		setDelivery(value);
		if (value.status !== 'accepted' && value.status !== 'rejected') return;
		try {
			if (value.status === 'accepted') clearMatchingDraft(submitted);
			removeMatchingPending(submitted);
		} catch { setError('接收状态已确认，但草稿存储暂不可用，请恢复页面存储后再次查询'); return; }
		setPending((current) => current?.messageId === submitted.messageId ? undefined : current);
		if (value.status === 'accepted') {
			latest.current();
		} else setError(value.reason ?? '消息未发送，草稿已保留');
	}, [clearMatchingDraft, removeMatchingPending]);

	useEffect(() => {
		if (!pending || busy || hidden) return;
		let stopped = false;
		let querying = false;
		let controller: AbortController | undefined;
		const reconcile = async () => {
			if (querying || document.visibilityState !== 'visible') return;
			querying = true;
			controller = new AbortController();
			try {
				const { value } = await requestControl(`${url}?messageId=${encodeURIComponent(pending.messageId)}`, {}, controller);
				if (!stopped) {
					if (value.delivery) settle(value.delivery, pending);
					else setDelivery({ status: 'unknown' });
				}
			} catch { if (!stopped) setDelivery({ status: 'unknown' }); }
			finally { querying = false; }
		};
		void reconcile();
		const timer = window.setInterval(() => void reconcile(), 3000);
		return () => { stopped = true; controller?.abort(); window.clearInterval(timer); };
	}, [pending, busy, hidden, url, settle]);

	function resolveUncertain() {
		if (!pending || busy || delivery?.status !== 'unknown' || resolving.current) return;
		const submitted = pending;
		resolving.current = true;
		modal.confirm({
			title: '上一条消息接收结果待确认',
			content: '正在自动确认，消息可能已经发送。请先在原终端核对，继续输入不会撤回上一条消息。',
			okText: '已在终端核对，继续输入', cancelText: '继续等待',
			afterClose: () => { resolving.current = false; },
			onOk: () => {
				try {
					if (readPending(sessionStorage.getItem(storageKey))?.messageId !== submitted.messageId) return;
					removeMatchingPending(submitted); clearMatchingDraft(submitted);
					setPending((current) => current?.messageId === submitted.messageId ? undefined : current);
					setDelivery(undefined); setError(undefined);
				} catch { setError('页面存储暂不可用，请恢复后重试'); }
			},
		});
	}
	async function send(intent: 'send' | 'steer' = 'send') {
		if (pending) { resolveUncertain(); return; }
		if (!state?.runId || !(intent === 'steer' ? state.canSteer : state.canSend) || !text.trim() || submitting.current || !storageReady) return;
		const submitted: Pending = { messageId: crypto.randomUUID(), text, expectedRunId: state.runId, intent, draftVersion: draft.version };
		try { sessionStorage.setItem(storageKey, JSON.stringify(submitted)); }
		catch { setError('无法保存接收凭据，消息尚未发送'); return; }
		submitting.current = true;
		setPending(submitted); setBusy(true); setError(undefined); setDelivery({ status: 'pending' });
		try {
			const { response, value } = await requestControl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(submitted) });
			if (value.delivery) settle(value.delivery, submitted);
			else if ([400, 401, 403].includes(response.status)) settle({ status: 'rejected', reason: value.error }, submitted);
			else setDelivery({ status: 'unknown', reason: value.error ?? '接收结果待确认，请查询原消息，勿重复发送' });
		} catch { setDelivery({ status: 'unknown', reason: '接收结果待确认，请查询原消息，勿重复发送' }); }
		finally { submitting.current = false; setBusy(false); }
	}
	if (hidden || (hideUntilSupported && !state?.supported && !pending && !text.trim())) return null;
	const sending = busy || (Boolean(pending) && delivery?.status === 'pending');
	const hint = pending ? sending ? '正在发送' : '接收结果待确认，正在自动确认；点击查看' : state?.reason ?? (!state ? '正在连接…' : undefined);
	return <ChatComposerFrame collaboration={false}>
			<div style={{ position: 'relative' }}>
				<ChatComposerInput value={text} maxLength={32_000} disabled={!state?.supported} expanded={expanded} onExpandedChange={setExpanded}
					placeholder="输入消息" onChange={(event) => changeDraft(event.target.value)}
					onKeyDown={(event) => {
						const intent = resolveComposerSubmitIntent(event, expanded);
						if (intent === 'ignore') { event.preventDefault(); return; }
						if (intent !== 'send' && intent !== 'steer') return;
						event.preventDefault();
						void send(intent === 'steer' && state?.active ? 'steer' : 'send');
					}} />
			</div>
			<div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end', gap: space[2], padding: `0 ${space[2]}px ${space[2]}px` }}>
				{state?.supported && state.active && !pending ? <ChatRunningActionButton hasContent={Boolean(text.trim())} allowStop={false} expanded={expanded}
					queueDisabled={!storageReady || busy || !state.canSend}
					steerDisabled={!storageReady || busy || !state.canSteer} steering={busy} stopping={false}
					queueHint={state.reason} steerHint={state.reason}
					onQueue={() => void send('send')} onSteer={() => void send('steer')} onStop={() => {}} />
					: <ChatSendButton expanded={expanded} loading={sending} hint={hint}
						disabled={pending ? sending : !storageReady || !text.trim() || busy || !state?.canSend} onSend={() => void send()} />}
			</div>
		</ChatComposerFrame>;
}
