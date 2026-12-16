import type { VirtualItem } from '@tanstack/react-virtual';

/** One measurement batch, completed after React commits the new row positions. */
export class VirtualChatScrollAnchor {
	private anchor: Pick<VirtualItem, 'key' | 'index'> | null = null;
	private adjustment = 0;
	private physicalOffset: number | null = null;

	get pendingAdjustment(): number {
		return this.adjustment;
	}

	shouldAdjust(item: VirtualItem, rows: VirtualItem[], scrollOffset: number): boolean {
		// Keep the first visible message's top fixed, including when it is partly
		// clipped. Resizing that message itself must not move its visible text.
		this.anchor ??= rows.find((row) => row.end > scrollOffset) ?? null;
		return this.anchor != null && item.index < this.anchor.index;
	}

	add(adjustment: number, scrollTop: number) {
		this.physicalOffset ??= scrollTop;
		this.adjustment += adjustment;
	}

	observeOffset(scrollTop: number): number {
		if (this.physicalOffset != null) this.physicalOffset = scrollTop;
		return scrollTop + this.adjustment;
	}

	take(scrollTop: number): number {
		// A shrinking sizer can clamp scrollTop during the DOM commit, before
		// the layout effect runs. Use the pre-commit position to avoid applying
		// that shrink a second time. observeOffset retains intervening input.
		const target = this.adjustment === 0 ? scrollTop : (this.physicalOffset ?? scrollTop) + this.adjustment;
		this.reset();
		return target;
	}

	reset() {
		this.anchor = null;
		this.adjustment = 0;
		this.physicalOffset = null;
	}
}
