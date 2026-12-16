'use client';

import { elementScroll, measureElement as measureVirtualElement, observeElementOffset, useVirtualizer } from '@tanstack/react-virtual';
import { Button, Spin } from 'antd';
import { ArrowDownOutlined } from '@ant-design/icons';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, TouchEvent, UIEvent, WheelEvent } from 'react';
import type { ChatItemKey as Key } from '../lib/chatHistoryEntries';
import { flushSync } from 'react-dom';
import { space, typography } from '@/theme/tokens';
import { ChatSearch } from './ChatSearch';
import { useChatSearchReadingAnchor } from './useChatSearchReadingAnchor';
import { ChatSearchContext, ChatSearchExpansionContext } from './ChatSearchContext';
import { useChatSearch, type ChatSearchHistoryState } from './useChatSearch';
import type { SearchListItem } from '../lib/chatSearchDocuments';
import { chatSearchDomRanges } from '../lib/chatSearchDom';
import { ChatSearchNavigationRequests } from '../lib/chatSearchNavigation';
import { ChatHistoryNavigator } from './ChatHistoryNavigator';
import { historyEntryAtIndex, historyPromptIndexMap, visibleHistoryEntryIds, type ChatHistoryEntry } from '../lib/chatHistoryEntries';
import type { ChatStreamRecovery } from '../lib/usePageEventSource';
import { VirtualChatScrollAnchor } from '../lib/virtualChatScrollAnchor';
import { chatScrollInputReachesScroller } from '../lib/chatScrollInput';
import {
	appendBoundedDiagnostic,
	classifyVirtualChatCorrection,
} from '@/app/lib/virtualChatDiagnostics.mjs';

const BOTTOM_THRESHOLD_PX = 60;
const DEFAULT_ESTIMATED_HEIGHT = 88;
const OVERSCAN_ITEMS = 6;
const DIAGNOSTIC_IDLE_MS = 160;
const DIAGNOSTIC_EVENT = 'weacon:virtual-chat-scroll-diagnostic';
const DIAGNOSTIC_BUFFER_KEY = '__WEACON_VIRTUAL_CHAT_DIAGNOSTICS__';
const INPUT_INTENT_TTL_MS = 200;

interface VirtualChatScrollDiagnostic {
	startedAt: number;
	durationMs: number;
	scrollDirection: 'backward' | 'forward' | null;
	measurementCorrectionCount: number;
	firstMeasurementCorrectionCount: number;
	reverseCorrectionCount: number;
	maxCorrectionPx: number;
	maxReverseCorrectionPx: number;
	totalCorrectionPx: number;
}

interface DiagnosticSession {
	startedAt: number;
	direction: 'backward' | 'forward' | null;
	correctionCount: number;
	firstCorrectionCount: number;
	reverseCorrectionCount: number;
	maxCorrection: number;
	maxReverseCorrection: number;
	totalCorrection: number;
}

/**
 * Keeps scroll diagnostics outside React state so observing a stutter cannot
 * itself cause another render. Reports contain geometry only, never chat text
 * or message keys, and are retained in a small in-memory browser buffer.
 */
function publishScrollDiagnostic(session: DiagnosticSession) {
	if (session.correctionCount === 0) return;
	const report: VirtualChatScrollDiagnostic = {
		startedAt: session.startedAt,
		durationMs: Math.max(0, performance.now() - session.startedAt),
		scrollDirection: session.direction,
		measurementCorrectionCount: session.correctionCount,
		firstMeasurementCorrectionCount: session.firstCorrectionCount,
		reverseCorrectionCount: session.reverseCorrectionCount,
		maxCorrectionPx: session.maxCorrection,
		maxReverseCorrectionPx: session.maxReverseCorrection,
		totalCorrectionPx: session.totalCorrection,
	};
	const diagnosticWindow = window as typeof window & {
		[DIAGNOSTIC_BUFFER_KEY]?: VirtualChatScrollDiagnostic[];
	};
	diagnosticWindow[DIAGNOSTIC_BUFFER_KEY] = appendBoundedDiagnostic(
		diagnosticWindow[DIAGNOSTIC_BUFFER_KEY] ?? [],
		report,
	);
	window.dispatchEvent(new CustomEvent<VirtualChatScrollDiagnostic>(DIAGNOSTIC_EVENT, { detail: report }));
}

export interface VirtualChatListProps<T> {
	items: T[];
	resetKey: string;
	getItemKey: (item: T) => Key;
	renderItem: (item: T) => ReactNode;
	estimateSize?: (item: T) => number;
	getItemGap?: (item: T, next?: T) => number;
	emptyState?: ReactNode;
	footer?: ReactNode;
	focusKey?: Key | null;
	onFocusConsumed?: () => void;
	historyEntries?: ChatHistoryEntry[];
	searchItems?: SearchListItem[];
	searchHistoryState?: ChatSearchHistoryState;
	streamRecovery?: ChatStreamRecovery | null;
}

/**
 * Variable-height chat list shared by Claude and Codex.
 *
 * TanStack Virtual owns range calculation and dynamic row measurement. This
 * wrapper owns chat-specific bottom sticking: new output only follows while
 * the reader is already near the latest message, and row resizes (images or
 * expanded tool details) keep a pinned viewport at the bottom.
 */
export function VirtualChatList<T>({
	items,
	resetKey,
	getItemKey,
	renderItem,
	estimateSize,
	getItemGap,
	emptyState,
	footer,
	focusKey,
	onFocusConsumed,
	historyEntries,
	searchItems,
	searchHistoryState,
	streamRecovery,
}: VirtualChatListProps<T>) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const rootRef = useRef<HTMLDivElement>(null);
	const navigationGenerationRef = useRef(0);
	const searchRequests = useRef(new ChatSearchNavigationRequests());
	const pinnedRef = useRef(true);
	const searchReadingRef = useRef(false);
	const scrollAnchorRef = useRef(new VirtualChatScrollAnchor());
	const programmaticScrollTopRef = useRef<number | null>(null);
	const correctionFrameRef = useRef<number | null>(null);
	const reportOffsetRef = useRef<((offset: number, isScrolling: boolean) => void) | null>(null);
	const frameRef = useRef<number | null>(null);
	const diagnosticIdleRef = useRef<number | null>(null);
	const diagnosticSessionRef = useRef<DiagnosticSession | null>(null);
	const previousScrollTopRef = useRef<number | null>(null);
	const scrollDirectionRef = useRef<'backward' | 'forward' | null>(null);
	const inputIntentRef = useRef<{ direction: 'backward' | 'forward'; at: number } | null>(null);
	const pendingMeasurementRef = useRef<{ delta: number; first: boolean; at: number } | null>(null);
	const pendingFirstMeasurementRef = useRef(false);
	const touchYRef = useRef<number | null>(null);
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);
	const [, commitScrollCorrection] = useState(0);
	const [highlightedKey, setHighlightedKey] = useState<Key | null>(null);
	const [visibleHistoryIds, setVisibleHistoryIds] = useState<ReadonlySet<string>>(() => new Set());
	const navigationFrameRef = useRef<number | null>(null);
	const navigatingRef = useRef(false);
	const keyIndexesRef = useRef(new Map<Key, number>());
	keyIndexesRef.current = useMemo(() => new Map(items.map((item, index) => [getItemKey(item), index])), [items, getItemKey]);

	const recordMeasurementCorrection = useCallback((delta: number, firstMeasurement: boolean, reverse: boolean) => {
		const magnitude = Math.abs(delta);
		if (magnitude < 0.5) return false;
		const now = performance.now();
		const session = diagnosticSessionRef.current ?? {
			startedAt: now,
			direction: scrollDirectionRef.current,
			correctionCount: 0,
			firstCorrectionCount: 0,
			reverseCorrectionCount: 0,
			maxCorrection: 0,
			maxReverseCorrection: 0,
			totalCorrection: 0,
		};
		session.correctionCount += 1;
		if (firstMeasurement) session.firstCorrectionCount += 1;
		if (reverse) session.reverseCorrectionCount += 1;
		session.maxCorrection = Math.max(session.maxCorrection, magnitude);
		if (reverse) session.maxReverseCorrection = Math.max(session.maxReverseCorrection, magnitude);
		session.totalCorrection += magnitude;
		diagnosticSessionRef.current = session;
		return true;
	}, []);

	const flushDiagnosticLater = useCallback(() => {
		if (diagnosticIdleRef.current != null) window.clearTimeout(diagnosticIdleRef.current);
		diagnosticIdleRef.current = window.setTimeout(() => {
			diagnosticIdleRef.current = null;
			const session = diagnosticSessionRef.current;
			diagnosticSessionRef.current = null;
			if (session) publishScrollDiagnostic(session);
		}, DIAGNOSTIC_IDLE_MS);
	}, []);

	const scrollToEnd = useCallback(() => {
		const element = scrollRef.current;
		if (!element) return;
		scrollAnchorRef.current.reset();
		pendingFirstMeasurementRef.current = false;
		element.scrollTop = element.scrollHeight;
		programmaticScrollTopRef.current = element.scrollTop;
	}, []);

	const scheduleScrollToEnd = useCallback(() => {
		if (frameRef.current != null) window.cancelAnimationFrame(frameRef.current);
		frameRef.current = window.requestAnimationFrame(() => {
			frameRef.current = null;
			if (pinnedRef.current) scrollToEnd();
		});
	}, [scrollToEnd]);

	const commitObservedScrollCorrection = useCallback(() => {
		if (scrollRef.current && scrollAnchorRef.current.pendingAdjustment !== 0) {
			flushSync(() => commitScrollCorrection((revision) => revision + 1));
		}
	}, []);

	const virtualizer = useVirtualizer({
		count: items.length,
		getScrollElement: () => scrollRef.current,
		getItemKey: (index) => getItemKey(items[index]),
		estimateSize: (index) => (estimateSize?.(items[index]) ?? DEFAULT_ESTIMATED_HEIGHT)
			+ (getItemGap?.(items[index], items[index + 1]) ?? 0),
		observeElementOffset: (instance, onOffset) => {
			const report = (offset: number, isScrolling: boolean) => {
				// Retain input received before the pending DOM layout commits.
				onOffset(scrollAnchorRef.current.observeOffset(offset), isScrolling);
			};
			reportOffsetRef.current = report;
			const unsubscribe = observeElementOffset(instance, report);
			return () => {
				if (reportOffsetRef.current === report) reportOffsetRef.current = null;
				unsubscribe?.();
			};
		},
		measureElement: (element, entry, instance) => {
			const index = Number(element.getAttribute('data-index'));
			const item = items[index];
			// Preserve subpixel heights so cached offsets match the browser's
			// flow layout when the rendered range changes.
			const measuredSize = entry?.borderBoxSize?.[0]?.blockSize
				?? measureVirtualElement(element, entry, instance);
			if (item) {
				const key = getItemKey(item);
				const cachedSize = instance.itemSizeCache.get(key);
				if (entry && measuredSize !== cachedSize) {
					// Flow layout has already moved following rows. Let TanStack
					// record this observation, then restore the anchor before paint.
					queueMicrotask(commitObservedScrollCorrection);
				}
				pendingMeasurementRef.current = {
					delta: measuredSize - (cachedSize ?? estimateSize?.(item) ?? DEFAULT_ESTIMATED_HEIGHT),
					first: cachedSize == null,
					at: performance.now(),
				};
			}
			return measuredSize;
		},
		scrollToFn: (offset, options, instance) => {
			const adjustment = options.adjustments ?? 0;
			if (options.adjustments !== undefined) {
				// The virtualizer updates its logical offset immediately. Defer the
				// DOM write until React commits the updated virtual padding so the
				// browser clamps the corrected position against the new range.
				scrollAnchorRef.current.add(adjustment, scrollRef.current?.scrollTop ?? offset);
				// iOS can deliver this from a touch-end timer without onChange.
				// Guarantee a commit, while coalescing the batch into one frame.
				if (correctionFrameRef.current == null) {
					correctionFrameRef.current = window.requestAnimationFrame(() => {
						correctionFrameRef.current = null;
						if (scrollAnchorRef.current.pendingAdjustment === 0 || !scrollRef.current) return;
						// Let the native offset observer reconcile the logical range AND
						// retire the core's accumulated adjustments, including on iOS.
						reportOffsetRef.current?.(scrollRef.current.scrollTop, instance.isScrolling);
						if (scrollAnchorRef.current.pendingAdjustment !== 0) commitScrollCorrection((revision) => revision + 1);
					});
				}
			}
			if (Math.abs(adjustment) >= 0.5) {
				const now = performance.now();
				const pendingMeasurement = pendingMeasurementRef.current;
				const firstMeasurement = pendingMeasurement != null
					&& now - pendingMeasurement.at <= 16
					&& Math.abs(Math.abs(pendingMeasurement.delta) - Math.abs(adjustment)) < 0.5
					&& pendingMeasurement.first;
				pendingFirstMeasurementRef.current ||= firstMeasurement;
			}
			if (options.adjustments !== undefined) return;
			// Explicit navigation already targets the newly measured layout.
			scrollAnchorRef.current.reset();
			pendingFirstMeasurementRef.current = false;
			elementScroll(offset, options, instance);
			programmaticScrollTopRef.current = scrollRef.current?.scrollTop ?? null;
		},
		overscan: OVERSCAN_ITEMS,
		gap: getItemGap ? 0 : space[4],
		paddingStart: space[4],
		paddingEnd: 50,
		onChange: (_instance, sync) => {
			if (!sync && pinnedRef.current) scheduleScrollToEnd();
		},
	});
	virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
		scrollAnchorRef.current.shouldAdjust(item, instance.getVirtualItems(), instance.scrollOffset ?? 0);
	const virtualItems = virtualizer.getVirtualItems();
	const totalSize = virtualizer.getTotalSize();
	const startPadding = virtualItems[0]?.start ?? 0;
	const endPadding = totalSize - (virtualItems.at(-1)?.end ?? 0);
	const promptIdsByIndex = useMemo(() => historyPromptIndexMap(historyEntries ?? []), [historyEntries]);
	const updateVisibleHistory = useCallback(() => {
		const element = scrollRef.current;
		const rows = virtualizer.getVirtualItems().map((row) => ({
			index: row.index, start: row.start,
			end: row.end - (getItemGap?.(items[row.index], items[row.index + 1]) ?? 0),
		}));
		const next = visibleHistoryEntryIds(promptIdsByIndex, rows, element?.scrollTop ?? 0, element?.clientHeight ?? 0);
		setVisibleHistoryIds((previous) => previous.size === next.size && [...next].every((id) => previous.has(id)) ? previous : next);
	}, [getItemGap, items, promptIdsByIndex, virtualizer]);

	useEffect(() => () => {
		if (frameRef.current != null) window.cancelAnimationFrame(frameRef.current);
		if (correctionFrameRef.current != null) window.cancelAnimationFrame(correctionFrameRef.current);
		if (diagnosticIdleRef.current != null) window.clearTimeout(diagnosticIdleRef.current);
		if (navigationFrameRef.current != null) window.cancelAnimationFrame(navigationFrameRef.current);
	}, []);

	useLayoutEffect(() => {
		if (correctionFrameRef.current != null) window.cancelAnimationFrame(correctionFrameRef.current);
		correctionFrameRef.current = null;
		if (diagnosticIdleRef.current != null) {
			window.clearTimeout(diagnosticIdleRef.current);
			diagnosticIdleRef.current = null;
		}
		previousScrollTopRef.current = null;
		scrollDirectionRef.current = null;
		inputIntentRef.current = null;
		pendingMeasurementRef.current = null;
		scrollAnchorRef.current.reset();
		pendingFirstMeasurementRef.current = false;
		programmaticScrollTopRef.current = null;
		touchYRef.current = null;
		diagnosticSessionRef.current = null;
		pinnedRef.current = true;
		searchReadingRef.current = false;
		navigatingRef.current = false;
		if (navigationFrameRef.current != null) window.cancelAnimationFrame(navigationFrameRef.current);
		setHighlightedKey(null);
		setShowJumpToLatest(false);
		scheduleScrollToEnd();
	}, [resetKey, scheduleScrollToEnd]);

	useLayoutEffect(() => {
		const adjustment = scrollAnchorRef.current.pendingAdjustment;
		const firstMeasurement = pendingFirstMeasurementRef.current;
		pendingFirstMeasurementRef.current = false;
		const element = scrollRef.current;
		const target = scrollAnchorRef.current.take(element?.scrollTop ?? 0);
		if (!element || adjustment === 0) return;
		// All row corrections become a single write after the spacer update. The target
		// includes user movement observed since the measurement batch started.
		const previousScrollTop = element.scrollTop;
		element.scrollTop = target;
		programmaticScrollTopRef.current = element.scrollTop;
		const appliedAdjustment = element.scrollTop - previousScrollTop;
		const intent = inputIntentRef.current;
		const inputDirection = intent && performance.now() - intent.at <= INPUT_INTENT_TTL_MS ? intent.direction : null;
		const { reverse } = classifyVirtualChatCorrection({ inputDirection, adjustment: appliedAdjustment });
		if (recordMeasurementCorrection(appliedAdjustment, firstMeasurement, reverse)) flushDiagnosticLater();
	});

	useLayoutEffect(() => {
		if (pinnedRef.current) scheduleScrollToEnd();
	}, [items.length, scheduleScrollToEnd]);

	useLayoutEffect(() => {
		updateVisibleHistory();
	}, [resetKey, virtualItems, virtualizer.scrollRect?.height, updateVisibleHistory]);

	const cancelNavigation = useCallback((preserveSearch = false) => {
		if (!preserveSearch) searchRequests.current.consume();
		navigationGenerationRef.current += 1;
		if (navigationFrameRef.current != null) window.cancelAnimationFrame(navigationFrameRef.current);
		navigationFrameRef.current = null;
		navigatingRef.current = false;
	}, []);

	const navigateToKey = useCallback((key: Key, highlight = false, target?: { id: string; terms: string[]; requestId: number }, onLocated?: (found: boolean) => void) => {
		if (!keyIndexesRef.current.has(key)) return;
		cancelNavigation(target != null && target.requestId === searchRequests.current.pending);
		if (target) searchRequests.current.begin(target.requestId);
		const generation = navigationGenerationRef.current;
		searchReadingRef.current = Boolean(target);
		pinnedRef.current = false;
		navigatingRef.current = true;
		setShowJumpToLatest(true);
		setHighlightedKey(highlight ? key : null);
		let attempts = 0, located = false;
		// Distant rows are initially estimated. Re-align after mounting/measurement,
		// with a bounded retry and immediate cancellation on user scroll input.
		const align = () => {
			const index = keyIndexesRef.current.get(key);
			if (index == null) { cancelNavigation(); return; }
			const element = scrollRef.current;
			const child = target && [...(element?.querySelectorAll<HTMLElement>('[data-chat-search-key]') ?? [])]
				.find((node) => node.dataset.chatSearchKey === target.id);
			if (!child || !element || !target) virtualizer.scrollToIndex(index, { align: 'start', behavior: 'auto' });
			if (child && element && target) {
				const match = chatSearchDomRanges(child, target.terms)[0];
				const rect = match?.getBoundingClientRect() ?? child.getBoundingClientRect();
				if (rect.height > 0) {
					element.scrollTop += rect.top - element.getBoundingClientRect().top - 65;
					located = Boolean(match);
				}
			}
			if (++attempts < 8) navigationFrameRef.current = window.requestAnimationFrame(align);
			else { cancelNavigation(); onLocated?.(located); }
		};
		align();
		return () => { if (generation === navigationGenerationRef.current) cancelNavigation(true); };
	}, [cancelNavigation, virtualizer]);

	const search = useChatSearch({ chatId: resetKey, items: searchItems, rootRef });
	const searchNavigation = search.navigation;
	const captureReadingAnchor = useChatSearchReadingAnchor(items, resetKey, scrollRef, () => searchReadingRef.current && !navigatingRef.current);
	useLayoutEffect(() => {
		if (!searchNavigation) { searchRequests.current.consume(); return; }
		if (!searchRequests.current.canNavigate(searchNavigation.requestId)) return;
		return navigateToKey(searchNavigation.rowKey, false, { id: searchNavigation.id, terms: search.terms, requestId: searchNavigation.requestId }, (found) => {
			captureReadingAnchor();
			if (!found) search.setNotice('已定位到消息，部分匹配内容暂不可见');
		});
	}, [searchNavigation?.requestId, searchNavigation?.rowKey, navigateToKey, cancelNavigation]);


	useLayoutEffect(() => {
		if (focusKey == null || !keyIndexesRef.current.has(focusKey)) return;
		search.clearNavigation();
		navigateToKey(focusKey, true);
		onFocusConsumed?.();
	}, [focusKey, items, navigateToKey, onFocusConsumed]);

	useEffect(() => {
		if (highlightedKey == null) return;
		const timer = window.setTimeout(() => setHighlightedKey(null), 1000);
		return () => window.clearTimeout(timer);
	}, [highlightedKey]);

	const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
		const element = event.currentTarget;
		const expectedScrollTop = programmaticScrollTopRef.current;
		programmaticScrollTopRef.current = null;
		if (expectedScrollTop != null && Math.abs(element.scrollTop - expectedScrollTop) < 1.5) {
			previousScrollTopRef.current = element.scrollTop;
			updateVisibleHistory();
			return;
		}
		const previousScrollTop = previousScrollTopRef.current;
		if (previousScrollTop != null) {
			const step = element.scrollTop - previousScrollTop;
			if (step < 0) scrollDirectionRef.current = 'backward';
			else if (step > 0) scrollDirectionRef.current = 'forward';
			const session = diagnosticSessionRef.current;
			if (session) {
				if (step < 0) session.direction = 'backward';
				flushDiagnosticLater();
			}
		}
		previousScrollTopRef.current = element.scrollTop;
		const distanceToBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
		const intent = inputIntentRef.current;
		const scrollingUp = intent?.direction === 'backward' && performance.now() - intent.at <= INPUT_INTENT_TTL_MS;
		const pinned = !navigatingRef.current && !searchReadingRef.current && !scrollingUp && distanceToBottom <= BOTTOM_THRESHOLD_PX;
		pinnedRef.current = pinned;
		setShowJumpToLatest(!pinned);
		updateVisibleHistory();
	}, [flushDiagnosticLater, updateVisibleHistory]);

	const recordInputIntent = useCallback((direction: 'backward' | 'forward') => {
		cancelNavigation();
		programmaticScrollTopRef.current = null;
		inputIntentRef.current = { direction, at: performance.now() };
		if (direction === 'backward') {
			pinnedRef.current = false;
			setShowJumpToLatest(true);
			if (frameRef.current != null) window.cancelAnimationFrame(frameRef.current);
			frameRef.current = null;
		}
	}, [cancelNavigation]);

	const handleWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
		if (event.defaultPrevented || event.deltaY === 0) return;
		cancelNavigation();
		const direction = event.deltaY < 0 ? 'backward' : 'forward';
		if (chatScrollInputReachesScroller(event.currentTarget, event.target, direction)) recordInputIntent(direction);
	}, [cancelNavigation, recordInputIntent]);

	const handleTouchStart = useCallback((event: TouchEvent<HTMLDivElement>) => {
		cancelNavigation();
		touchYRef.current = event.touches[0]?.clientY ?? null;
	}, [cancelNavigation]);

	const handleTouchMove = useCallback((event: TouchEvent<HTMLDivElement>) => {
		const currentY = event.touches[0]?.clientY;
		const previousY = touchYRef.current;
		if (currentY == null || previousY == null || currentY === previousY) return;
		touchYRef.current = currentY;
		const direction = previousY - currentY > 0 ? 'forward' : 'backward';
		if (!event.defaultPrevented && chatScrollInputReachesScroller(event.currentTarget, event.target, direction)) recordInputIntent(direction);
	}, [recordInputIntent]);

	const jumpToLatest = useCallback(() => {
		searchReadingRef.current = false;
		cancelNavigation();
		pinnedRef.current = true;
		setShowJumpToLatest(false);
		scrollToEnd();
	}, [cancelNavigation, scrollToEnd]);

	const scrollAnchorEntry = historyEntries ? historyEntryAtIndex(historyEntries, virtualizer.range?.startIndex ?? 0) : undefined;

	return (
		<ChatSearchContext.Provider value={searchNavigation}>
		<ChatSearchExpansionContext.Provider value={search.groupExpansion}>
		<div ref={rootRef} data-chat-search-host={searchItems ? resetKey : undefined} style={{ flex: 1, minHeight: 0, position: 'relative' }}>
			<ChatSearch search={search} historyState={searchHistoryState} />
			<div
				className={historyEntries?.length ? 'virtual-chat-list__scroller virtual-chat-list__scroller--history' : 'virtual-chat-list__scroller'}
				ref={scrollRef}
				onScroll={handleScroll}
				onWheel={handleWheel}
				onTouchStart={handleTouchStart}
				onTouchMove={handleTouchMove}
				onKeyDown={(event) => {
					if (event.defaultPrevented) return;
					const direction = ['ArrowUp', 'PageUp', 'Home'].includes(event.key) ? 'backward'
						: ['ArrowDown', 'PageDown', 'End'].includes(event.key) ? 'forward' : null;
					if (!direction) return;
					cancelNavigation();
					if (chatScrollInputReachesScroller(event.currentTarget, event.target, direction, true)) recordInputIntent(direction);
				}}
				onPointerDown={() => cancelNavigation()}
				style={{ height: '100%', overflowY: 'auto', overflowAnchor: 'none', contain: 'strict' }}
			>
				{items.length === 0 ? emptyState : (
					// The rendered range is contiguous. Keep it in normal flow so
					// adjacent rows move together as soon as any row resizes.
					// Hold the committed extent during a shrink until the virtualizer
					// can capture the scroll offset and apply its correction.
					<div style={{
						display: 'flex',
						flexDirection: 'column',
						boxSizing: 'border-box',
						minHeight: totalSize,
						rowGap: getItemGap ? 0 : space[4],
						paddingTop: startPadding,
						paddingBottom: endPadding,
					}}>
						{virtualItems.map((virtualItem) => (
							<div
								key={virtualItem.key}
								data-index={virtualItem.index}
								data-chat-row-key={String(virtualItem.key)}
								className={`virtual-chat-list__item${virtualItem.key === highlightedKey ? ' virtual-chat-list__item--highlighted' : ''}`}
								ref={virtualizer.measureElement}
								style={{
									position: 'relative',
									boxSizing: 'border-box',
									paddingInline: space[4],
									paddingBottom: getItemGap?.(items[virtualItem.index], items[virtualItem.index + 1]),
								}}
							>
								{renderItem(items[virtualItem.index])}
							</div>
						))}
					</div>
				)}
				{footer}
			</div>
			{streamRecovery && (
				<div className="virtual-chat-list__connection" data-state={streamRecovery} role="status" style={{ padding: space[3] }}>
					<span className="virtual-chat-list__connection-label" style={{ gap: space[2], padding: `${space[2]}px ${space[3]}px`, fontSize: typography.fontSize.sm }}>
						{streamRecovery === 'connecting' && <span aria-hidden="true"><Spin size="small" /></span>}
						{streamRecovery === 'connecting' ? '正在恢复实时连接…' : '实时连接暂不可用'}
					</span>
				</div>
			)}
			<style jsx global>{`
				[data-chat-search-host] ::highlight(weacon-chat-search) { background: var(--bx-color-accent-soft); color: inherit; }
				[data-chat-search-current] { outline: 1px solid var(--bx-control-focus-border); outline-offset: 3px; border-radius: var(--bx-radius-sm); }
			`}</style>
			<style jsx>{`
				.virtual-chat-list__item:hover {
					z-index: 3;
				}
				.virtual-chat-list__scroller--history { margin-inline-start: 22px; }
				@media (any-pointer: coarse) {
					.virtual-chat-list__scroller--history { margin-inline-start: 32px; }
				}
				.virtual-chat-list__item--highlighted {
					animation: history-target-highlight 1000ms ease-out;
					border-radius: var(--ant-border-radius, 8px);
				}
				@keyframes history-target-highlight {
					from { background: var(--bx-color-accent-soft); }
					to { background: transparent; }
				}
				@media (prefers-reduced-motion: reduce) { .virtual-chat-list__item--highlighted { animation: none; } }
			`}</style>
			{historyEntries && <ChatHistoryNavigator key={resetKey} entries={historyEntries}
				scrollAnchorId={scrollAnchorEntry?.id} visibleIds={visibleHistoryIds} onNavigate={(entry) => navigateToKey(entry.targetKey)} />}
			{showJumpToLatest && items.length > 0 && (
				<Button
					type="primary"
					shape="circle"
					size="small"
					icon={<ArrowDownOutlined />}
					onClick={jumpToLatest}
					aria-label="回到最新"
					title="回到最新"
					style={{ position: 'absolute', right: space[4], bottom: space[3], zIndex: 4 }}
				/>
			)}
		</div>
		</ChatSearchExpansionContext.Provider>
		</ChatSearchContext.Provider>
	);
}
