import type { Column, Table } from "@tanstack/react-table";
import {
	BaselineIcon,
	TextInitialIcon,
} from "@/shared/ui/data-grid/primitives/icons";
import type * as React from "react";
import type {
	CellOpts,
	CellPosition,
	Direction,
	RowHeightValue,
} from "@/shared/ui/data-grid/types";

export function flexRender<TProps extends object>(
	Comp: ((props: TProps) => React.ReactNode) | string | undefined,
	props: TProps,
): React.ReactNode {
	if (typeof Comp === "string") {
		return Comp;
	}
	return Comp?.(props);
}

export function getCellKey(rowIndex: number, columnId: string) {
	return `${rowIndex}:${columnId}`;
}

export function parseCellKey(cellKey: string): Required<CellPosition> {
	const parts = cellKey.split(":");
	const rowIndexStr = parts[0];
	const columnId = parts[1];
	if (rowIndexStr && columnId) {
		const rowIndex = Number.parseInt(rowIndexStr, 10);
		if (!Number.isNaN(rowIndex)) {
			return { rowIndex, columnId };
		}
	}
	return { rowIndex: 0, columnId: "" };
}

export function getRowHeightValue(rowHeight: RowHeightValue): number {
	const rowHeightMap: Record<RowHeightValue, number> = {
		short: 36,
		medium: 56,
		tall: 76,
		"extra-tall": 96,
	};

	return rowHeightMap[rowHeight];
}

export function getColumnBorderVisibility<TData>(params: {
	column: Column<TData>;
	nextColumn?: Column<TData> | undefined;
	isLastColumn: boolean;
}): {
	showEndBorder: boolean;
	showStartBorder: boolean;
} {
	const { column, nextColumn, isLastColumn } = params;

	const isPinned = column.getIsPinned();
	const isFirstRightPinnedColumn =
		isPinned === "right" && column.getIsFirstColumn("right");
	const isLastRightPinnedColumn =
		isPinned === "right" && column.getIsLastColumn("right");

	const nextIsPinned = nextColumn?.getIsPinned();
	const isBeforeRightPinned =
		nextIsPinned === "right" && nextColumn?.getIsFirstColumn("right");

	const showEndBorder =
		!isBeforeRightPinned && (isLastColumn || !isLastRightPinnedColumn);

	const showStartBorder = isFirstRightPinnedColumn;

	return {
		showEndBorder,
		showStartBorder,
	};
}

export function getColumnPinningStyle<TData>(params: {
	column: Column<TData>;
	withBorder?: boolean;
	dir?: Direction;
}): React.CSSProperties {
	const { column, dir = "ltr", withBorder = false } = params;

	const isPinned = column.getIsPinned();
	const isLastLeftPinnedColumn =
		isPinned === "left" && column.getIsLastColumn("left");
	const isFirstRightPinnedColumn =
		isPinned === "right" && column.getIsFirstColumn("right");

	const isRtl = dir === "rtl";

	const leftPosition =
		isPinned === "left" ? `${column.getStart("left")}px` : undefined;
	const rightPosition =
		isPinned === "right" ? `${column.getAfter("right")}px` : undefined;

	return {
		boxShadow: withBorder
			? isLastLeftPinnedColumn
				? isRtl
					? "4px 0 4px -4px var(--color-border) inset"
					: "-4px 0 4px -4px var(--color-border) inset"
				: isFirstRightPinnedColumn
					? isRtl
						? "-4px 0 4px -4px var(--color-border) inset"
						: "4px 0 4px -4px var(--color-border) inset"
					: undefined
			: undefined,
		left: isRtl ? rightPosition : leftPosition,
		right: isRtl ? leftPosition : rightPosition,
		opacity: isPinned ? 0.97 : 1,
		position: isPinned ? "sticky" : "relative",
		background: "var(--color-background)",
		width: column.getSize(),
		zIndex: isPinned ? 1 : undefined,
	};
}

export function getScrollDirection(
	direction: string,
): "left" | "right" | "home" | "end" | undefined {
	if (
		direction === "left" ||
		direction === "right" ||
		direction === "home" ||
		direction === "end"
	) {
		return direction as "left" | "right" | "home" | "end";
	}
	if (direction === "pageleft") {
		return "left";
	}
	if (direction === "pageright") {
		return "right";
	}
	return undefined;
}

export function scrollCellIntoView<TData>(params: {
	container: HTMLDivElement;
	targetCell: HTMLDivElement;
	tableRef: React.RefObject<Table<TData> | null>;
	viewportOffset: number;
	direction?: "left" | "right" | "home" | "end" | undefined;
	isRtl: boolean;
}): void {
	const { container, targetCell, tableRef, direction, viewportOffset, isRtl } =
		params;

	const containerRect = container.getBoundingClientRect();
	const cellRect = targetCell.getBoundingClientRect();

	const hasNegativeScroll = container.scrollLeft < 0;
	const isActuallyRtl = isRtl || hasNegativeScroll;

	const currentTable = tableRef.current;
	const leftPinnedColumns = currentTable?.getLeftVisibleLeafColumns() ?? [];
	const rightPinnedColumns = currentTable?.getRightVisibleLeafColumns() ?? [];

	const leftPinnedWidth = leftPinnedColumns.reduce(
		(sum, c) => sum + c.getSize(),
		0,
	);
	const rightPinnedWidth = rightPinnedColumns.reduce(
		(sum, c) => sum + c.getSize(),
		0,
	);

	const viewportLeft = isActuallyRtl
		? containerRect.left + rightPinnedWidth + viewportOffset
		: containerRect.left + leftPinnedWidth + viewportOffset;
	const viewportRight = isActuallyRtl
		? containerRect.right - leftPinnedWidth - viewportOffset
		: containerRect.right - rightPinnedWidth - viewportOffset;

	const isFullyVisible =
		cellRect.left >= viewportLeft && cellRect.right <= viewportRight;

	if (isFullyVisible) {
		return;
	}

	const isClippedLeft = cellRect.left < viewportLeft;
	const isClippedRight = cellRect.right > viewportRight;

	let scrollDelta = 0;

	if (direction) {
		const shouldScrollRight = isActuallyRtl
			? direction === "right" || direction === "home"
			: direction === "right" || direction === "end";

		if (shouldScrollRight) {
			scrollDelta = cellRect.right - viewportRight;
		} else {
			scrollDelta = -(viewportLeft - cellRect.left);
		}
	} else if (isClippedRight) {
		scrollDelta = cellRect.right - viewportRight;
	} else if (isClippedLeft) {
		scrollDelta = -(viewportLeft - cellRect.left);
	}

	container.scrollLeft += scrollDelta;
}

function countTabs(s: string): number {
	let n = 0;
	for (const ch of s) {
		if (ch === "\t") {
			n++;
		}
	}
	return n;
}

export function parseTsv(
	text: string,
	fallbackColumnCount: number,
): string[][] {
	if (text.startsWith('"') || text.includes('\t"')) {
		const rows: string[][] = [];
		let currentRow: string[] = [];
		let currentField = "";
		let inQuotes = false;
		let i = 0;

		while (i < text.length) {
			const char = text[i];
			const nextChar = text[i + 1];

			if (inQuotes) {
				if (char === '"' && nextChar === '"') {
					currentField += '"';
					i += 2;
				} else if (char === '"') {
					inQuotes = false;
					i++;
				} else {
					currentField += char;
					i++;
				}
			} else if (char === '"' && currentField === "") {
				inQuotes = true;
				i++;
			} else if (char === "\t") {
				currentRow.push(currentField);
				currentField = "";
				i++;
			} else if (char === "\n") {
				currentRow.push(currentField);
				if (currentRow.length > 1 || currentRow.some((f) => f.length > 0)) {
					rows.push(currentRow);
				}
				currentRow = [];
				currentField = "";
				i++;
			} else if (char === "\r" && nextChar === "\n") {
				currentRow.push(currentField);
				if (currentRow.length > 1 || currentRow.some((f) => f.length > 0)) {
					rows.push(currentRow);
				}
				currentRow = [];
				currentField = "";
				i += 2;
			} else {
				currentField += char;
				i++;
			}
		}

		currentRow.push(currentField);
		if (currentRow.length > 1 || currentRow.some((f) => f.length > 0)) {
			rows.push(currentRow);
		}

		return rows;
	}

	const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
	let maxTabCount = 0;
	for (const line of lines) {
		const n = countTabs(line);
		if (n > maxTabCount) {
			maxTabCount = n;
		}
	}
	const columnCount = maxTabCount > 0 ? maxTabCount + 1 : fallbackColumnCount;
	if (columnCount <= 0) {
		return [];
	}

	const expectedTabCount = columnCount - 1;
	const rows: string[][] = [];
	let buf = "";
	let bufTabCount = 0;

	for (const line of lines) {
		const tc = countTabs(line);

		if (tc === expectedTabCount) {
			if (buf && bufTabCount === expectedTabCount) {
				rows.push(buf.split("\t"));
			}
			buf = "";
			bufTabCount = 0;
			rows.push(line.split("\t"));
		} else {
			buf = buf ? `${buf}\n${line}` : line;
			bufTabCount += tc;
			if (bufTabCount === expectedTabCount) {
				rows.push(buf.split("\t"));
				buf = "";
				bufTabCount = 0;
			}
		}
	}

	if (buf && bufTabCount === expectedTabCount) {
		rows.push(buf.split("\t"));
	}

	return rows.length > 0
		? rows
		: lines.flatMap((l) => (l.length > 0 ? [l.split("\t")] : []));
}

export function getIsInPopover(element: unknown): boolean {
	if (!(element instanceof Element)) {
		return false;
	}

	return (
		element.closest("[data-grid-cell-editor]") !== null ||
		element.closest("[data-grid-popover]") !== null ||
		element.closest("[data-slot='dropdown-menu-content']") !== null ||
		element.closest("[data-slot='popover-content']") !== null
	);
}

export function getColumnVariant(variant?: CellOpts["variant"]): {
	icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
	label: string;
} | null {
	switch (variant) {
		case "short-text":
			return { label: "Short text", icon: BaselineIcon };
		case "long-text":
			return { label: "Long text", icon: TextInitialIcon };
		default:
			return null;
	}
}

/** The value a cleared cell takes. Every kept cell variant is text. */
export const EMPTY_CELL_VALUE = "";
