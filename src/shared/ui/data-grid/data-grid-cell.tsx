import {
	LongTextCell,
	ShortTextCell,
} from "@/shared/ui/data-grid/data-grid-cell-variants";
import type { DataGridCellProps } from "@/shared/ui/data-grid/types";

/** Routes a cell to its editor. Only the text variants the app's grids use
 *  (`short-text`, `long-text`) are kept; anything else renders as short text. */
export function DataGridCell<TData>(props: DataGridCellProps<TData>) {
	const variant = props.cell.column.columnDef.meta?.cell?.variant;
	const Comp = variant === "long-text" ? LongTextCell : ShortTextCell;
	return <Comp {...props} />;
}
