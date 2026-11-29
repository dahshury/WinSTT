import type { FilterFn, Row } from "@tanstack/react-table";
import type {
	FilterOperator,
	FilterValue,
	TextFilterOperator,
} from "@/shared/ui/data-grid/types";

const TEXT_FILTER_OPERATORS: ReadonlyArray<{
	label: string;
	value: TextFilterOperator;
}> = [
	{ label: "Contains", value: "contains" },
	{ label: "Does not contain", value: "notContains" },
	{ label: "Is", value: "equals" },
	{ label: "Is not", value: "notEquals" },
	{ label: "Starts with", value: "startsWith" },
	{ label: "Ends with", value: "endsWith" },
	{ label: "Is empty", value: "isEmpty" },
	{ label: "Is not empty", value: "isNotEmpty" },
];

/** Every kept cell variant is text, so every column filters with text operators. */
export function getDefaultOperator(): FilterOperator {
	return "contains";
}

export function getFilterOperators(): ReadonlyArray<{
	label: string;
	value: FilterOperator;
}> {
	return TEXT_FILTER_OPERATORS;
}

function isEmptyCell(cellValue: unknown): boolean {
	return cellValue === null || cellValue === undefined || cellValue === "";
}

export function getFilterFn<TData>(): FilterFn<TData> {
	return (row: Row<TData>, columnId: string, filterValue: unknown): boolean => {
		if (!filterValue || typeof filterValue !== "object") {
			return true;
		}

		const { operator, value } = filterValue as FilterValue;
		const cellValue = row.getValue(columnId);

		if (operator === "isEmpty") {
			return isEmptyCell(cellValue);
		}
		if (operator === "isNotEmpty") {
			return !isEmptyCell(cellValue);
		}
		if (value === undefined || value === null || value === "") {
			return true;
		}

		const cellValueStr = String(cellValue ?? "").toLowerCase();
		const filterValueStr = value.toLowerCase();

		switch (operator) {
			case "contains":
				return cellValueStr.includes(filterValueStr);
			case "notContains":
				return !cellValueStr.includes(filterValueStr);
			case "equals":
				return cellValueStr === filterValueStr;
			case "notEquals":
				return cellValueStr !== filterValueStr;
			case "startsWith":
				return cellValueStr.startsWith(filterValueStr);
			case "endsWith":
				return cellValueStr.endsWith(filterValueStr);
			default:
				return true;
		}
	};
}
