type ScrollDirection = 'backward' | 'forward';

function canScroll(element: Element, direction: ScrollDirection): boolean {
	return direction === 'backward'
		? element.scrollTop > 0
		: element.scrollTop < element.scrollHeight - element.clientHeight;
}

/** Whether the browser can route this input to the outer conversation scroller. */
export function chatScrollInputReachesScroller(
	scroller: HTMLElement,
	target: EventTarget | null,
	direction: ScrollDirection,
	keyboard = false,
): boolean {
	if (!(target instanceof Element) || !scroller.contains(target)) return false;
	if (keyboard && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return false;
	if (!canScroll(scroller, direction)) return false;
	for (let node: Element | null = target; node && node !== scroller; node = node.parentElement) {
		const style = getComputedStyle(node);
		if (!/^(auto|scroll|overlay)$/.test(style.overflowY)) continue;
		// Containment also blocks chaining when the inner content fits entirely.
		if (canScroll(node, direction) || /^(contain|none)$/.test(style.overscrollBehaviorY)) return false;
	}
	return true;
}
