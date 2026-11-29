import * as React from "react";
import { useDebouncedCallback } from "@/shared/ui/data-grid/model/use-debounced-callback";
import { Input } from "@/shared/ui/data-grid/primitives/input";

const FILTER_DEBOUNCE_MS = 300;

export interface DataGridTextFilterInputProps {
	inputId: string;
	onValueChange: (value: string | undefined) => void;
	placeholder: string;
	value: string | undefined;
}

/** The filter value box. Every kept cell variant is text, so this is the only
 *  filter input; it mirrors the value locally and pushes it after a debounce. */
export function DataGridTextFilterInput({
	placeholder,
	value,
	inputId,
	onValueChange,
}: DataGridTextFilterInputProps) {
	// eslint-disable-next-line react-doctor/no-derived-useState -- local mirror lets the input update instantly while the parent value prop is only pushed after a debounce; not a derived/synced copy
	const [localValue, setLocalValue] = React.useState(value);

	const debouncedOnChange = useDebouncedCallback(
		(newValue: string | undefined) => {
			onValueChange(newValue);
		},
		FILTER_DEBOUNCE_MS,
	);

	return (
		<Input
			id={inputId}
			type="text"
			placeholder={placeholder}
			className="h-8 w-full rounded"
			value={localValue ?? ""}
			onChange={(event) => {
				const val = event.target.value;
				const newValue = val === "" ? undefined : val;
				setLocalValue(newValue);
				debouncedOnChange(newValue);
			}}
		/>
	);
}
