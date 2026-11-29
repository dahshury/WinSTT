import * as React from "react";
import { useIsomorphicLayoutEffect } from "@/shared/ui/data-grid/model/use-isomorphic-layout-effect";

/** One laid-out body row: its index and pixel offset inside the grid body. */
export interface RowLayoutItem {
	end: number;
	index: number;
	key: number;
	size: number;
	start: number;
}

export type RowScrollAlign = "auto" | "start" | "center" | "end";

/** The slice of a row virtualizer's API the grid relies on. */
export interface RowLayout {
	getTotalSize: () => number;
	getVirtualItems: () => RowLayoutItem[];
	scrollToIndex: (index: number, options?: { align?: RowScrollAlign }) => void;
}

interface RowLayoutOptions {
	count: number;
	getScrollElement: () => HTMLElement | null;
	/** Pixels hidden under sticky chrome at the top / bottom of the viewport. */
	getScrollPaddingEnd: () => number;
	getScrollPaddingStart: () => number;
	rowHeight: number;
}

function scrollTargetFor(
	item: RowLayoutItem,
	align: RowScrollAlign,
	element: HTMLElement,
	paddingStart: number,
	paddingEnd: number,
): number | null {
	const viewport = element.clientHeight;
	const scrollTop = element.scrollTop;
	if (align === "start") {
		return item.start - paddingStart;
	}
	if (align === "end") {
		return item.end - viewport + paddingEnd;
	}
	if (align === "center") {
		return item.start + item.size / 2 - viewport / 2;
	}
	if (item.start - paddingStart < scrollTop) {
		return item.start - paddingStart;
	}
	if (item.end + paddingEnd > scrollTop + viewport) {
		return item.end - viewport + paddingEnd;
	}
	return null;
}

/**
 * Fixed-height row layout for the grid body. The app's grids are paginated
 * (a handful of rows per page) with one fixed row height, so every row of the
 * page is rendered and positioned at `index * rowHeight` — no windowing, no
 * measuring. Exposes the small virtualizer-shaped API the grid hook uses
 * (`getVirtualItems` / `getTotalSize` / `scrollToIndex`).
 */
export function useRowLayout(options: RowLayoutOptions): {
	/** Stable handle for event handlers / effects (reads the committed layout). */
	layout: RowLayout;
	/** This render's rows — read these during render, not `layout`. */
	items: RowLayoutItem[];
	totalSize: number;
} {
	const optionsRef = React.useRef(options);

	const { count, rowHeight } = options;
	const items = React.useMemo(
		() =>
			Array.from({ length: count }, (_, index) => ({
				index,
				key: index,
				size: rowHeight,
				start: index * rowHeight,
				end: (index + 1) * rowHeight,
			})),
		[count, rowHeight],
	);
	const itemsRef = React.useRef(items);
	// Latest options / rows for the stable methods below; they run in event
	// handlers and effects, after commit.
	useIsomorphicLayoutEffect(() => {
		optionsRef.current = options;
		itemsRef.current = items;
	});

	const [layout] = React.useState<RowLayout>(() => ({
		getTotalSize: () => itemsRef.current.length * optionsRef.current.rowHeight,
		getVirtualItems: () => itemsRef.current,
		scrollToIndex: (index, { align = "auto" } = {}) => {
			const current = optionsRef.current;
			const element = current.getScrollElement();
			const item = itemsRef.current[index];
			if (!(element && item)) {
				return;
			}
			const target = scrollTargetFor(
				item,
				align,
				element,
				current.getScrollPaddingStart(),
				current.getScrollPaddingEnd(),
			);
			if (target === null) {
				return;
			}
			const max = Math.max(0, element.scrollHeight - element.clientHeight);
			element.scrollTop = Math.min(max, Math.max(0, target));
		},
	}));
	return { layout, items, totalSize: count * rowHeight };
}
