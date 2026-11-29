import * as React from "react";
import { useTranslations } from "use-intl";
import { DataGridCellWrapper } from "@/shared/ui/data-grid/data-grid-cell-wrapper";
import { useDebouncedCallback } from "@/shared/ui/data-grid/model/use-debounced-callback";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
} from "@/shared/ui/data-grid/primitives/popover";
import { Textarea } from "@/shared/ui/data-grid/primitives/textarea";
import { cn } from "@/shared/lib/cn";
import type { DataGridCellProps } from "@/shared/ui/data-grid/types";

export function ShortTextCell<TData>({
	cell,
	tableMeta,
	rowIndex,
	columnId,
	rowHeight,
	state,
}: DataGridCellProps<TData>) {
	const { isEditing, isFocused, readOnly } = state;
	const initialValue = cell.getValue() as string;
	const [value, setValue] = React.useState(initialValue);
	const cellRef = React.useRef<HTMLDivElement>(null);
	const containerRef = React.useRef<HTMLDivElement>(null);
	const prevIsEditingRef = React.useRef(false);

	const prevInitialValueRef = React.useRef(initialValue);
	// eslint-disable-next-line react-hooks-js/refs -- prev-prop compare-and-set: the condition reads the ref during render to derive cell state when the value prop changes (canonical React derive-on-prop-change idiom)
	if (initialValue !== prevInitialValueRef.current) {
		// react-doctor-disable-next-line react-doctor/no-ref-current-in-render, react-hooks-js/refs -- valid prev-prop compare-and-set to derive state on prop change
		prevInitialValueRef.current = initialValue;
		setValue(initialValue);
		// eslint-disable-next-line react-hooks-js/refs -- entangled contentEditable DOM sync during prop-change derivation; rewriting risks cursor/focus regressions
		if (cellRef.current && !isEditing) {
			// eslint-disable-next-line react-hooks-js/refs -- entangled contentEditable DOM sync during prop-change derivation; rewriting risks cursor/focus regressions
			cellRef.current.textContent = initialValue;
		}
	}

	const onBlur = () => {
		// Read the current value directly from the DOM to avoid stale state
		const currentValue = cellRef.current?.textContent ?? "";
		if (!readOnly && currentValue !== initialValue) {
			tableMeta?.onDataUpdate?.({ rowIndex, columnId, value: currentValue });
		}
		tableMeta?.onCellEditingStop?.();
	};

	const onInput = (event: React.FormEvent<HTMLDivElement>) => {
		const currentValue = event.currentTarget.textContent ?? "";
		setValue(currentValue);
	};

	const onWrapperKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
		if (isEditing) {
			if (event.key === "Enter") {
				event.preventDefault();
				const currentValue = cellRef.current?.textContent ?? "";
				if (currentValue !== initialValue) {
					tableMeta?.onDataUpdate?.({
						rowIndex,
						columnId,
						value: currentValue,
					});
				}
				tableMeta?.onCellEditingStop?.({ moveToNextRow: true });
			} else if (event.key === "Tab") {
				event.preventDefault();
				const currentValue = cellRef.current?.textContent ?? "";
				if (currentValue !== initialValue) {
					tableMeta?.onDataUpdate?.({
						rowIndex,
						columnId,
						value: currentValue,
					});
				}
				tableMeta?.onCellEditingStop?.({
					direction: event.shiftKey ? "left" : "right",
				});
			} else if (event.key === "Escape") {
				event.preventDefault();
				setValue(initialValue);
				cellRef.current?.blur();
			}
		} else if (
			isFocused &&
			event.key.length === 1 &&
			!event.ctrlKey &&
			!event.metaKey
		) {
			// Handle typing to pre-fill the value when editing starts
			setValue(event.key);

			queueMicrotask(() => {
				if (cellRef.current && cellRef.current.contentEditable === "true") {
					cellRef.current.textContent = event.key;
					const range = document.createRange();
					const selection = window.getSelection();
					range.selectNodeContents(cellRef.current);
					range.collapse(false);
					selection?.removeAllRanges();
					selection?.addRange(range);
				}
			});
		}
	};

	React.useEffect(() => {
		const wasEditing = prevIsEditingRef.current;
		prevIsEditingRef.current = isEditing;

		if (isEditing && !wasEditing && cellRef.current) {
			cellRef.current.focus();

			if (!cellRef.current.textContent && value) {
				cellRef.current.textContent = value;
			}

			if (cellRef.current.textContent) {
				const range = document.createRange();
				const selection = window.getSelection();
				range.selectNodeContents(cellRef.current);
				range.collapse(false);
				selection?.removeAllRanges();
				selection?.addRange(range);
			}
		}
	}, [isEditing, value]);

	const displayValue = isEditing ? "" : (value ?? "");

	return (
		<DataGridCellWrapper<TData>
			ref={containerRef}
			cell={cell}
			tableMeta={tableMeta}
			rowIndex={rowIndex}
			columnId={columnId}
			rowHeight={rowHeight}
			state={state}
			onKeyDown={onWrapperKeyDown}
		>
			<div
				// eslint-disable-next-line react-doctor/prefer-tag-over-role -- contentEditable div cannot be an <input>; role=textbox is correct
				role="textbox"
				data-slot="grid-cell-content"
				contentEditable={isEditing}
				tabIndex={-1}
				ref={cellRef}
				onBlur={onBlur}
				onInput={onInput}
				suppressContentEditableWarning
				className={cn("size-full overflow-hidden outline-none", {
					"whitespace-nowrap **:inline **:whitespace-nowrap [&_br]:hidden":
						isEditing,
				})}
			>
				{displayValue}
			</div>
		</DataGridCellWrapper>
	);
}

export function LongTextCell<TData>({
	cell,
	tableMeta,
	rowIndex,
	columnId,
	rowHeight,
	state,
}: DataGridCellProps<TData>) {
	const t = useTranslations("dataGrid");
	const { isEditing, isFocused, readOnly } = state;
	const initialValue = cell.getValue() as string;
	const [value, setValue] = React.useState(initialValue ?? "");
	const textareaRef = React.useRef<HTMLTextAreaElement>(null);
	const containerRef = React.useRef<HTMLDivElement>(null);
	const pendingCharRef = React.useRef<string | null>(null);
	// eslint-disable-next-line react-hooks-js/refs -- popover offset is derived from a live DOM measurement; reading during render preserves existing positioning behavior
	const sideOffset = -(containerRef.current?.clientHeight ?? 0);

	const prevInitialValueRef = React.useRef(initialValue);
	// eslint-disable-next-line react-hooks-js/refs -- prev-prop compare-and-set: the condition reads the ref during render to derive cell state when the value prop changes (canonical React derive-on-prop-change idiom)
	if (initialValue !== prevInitialValueRef.current) {
		// react-doctor-disable-next-line react-doctor/no-ref-current-in-render, react-hooks-js/refs -- valid prev-prop compare-and-set to derive state on prop change
		prevInitialValueRef.current = initialValue;
		setValue(initialValue ?? "");
	}

	const debouncedSave = useDebouncedCallback((newValue: string) => {
		if (!readOnly) {
			tableMeta?.onDataUpdate?.({ rowIndex, columnId, value: newValue });
		}
	}, 300);

	const onSave = () => {
		if (!readOnly && value !== initialValue) {
			tableMeta?.onDataUpdate?.({ rowIndex, columnId, value });
		}
		tableMeta?.onCellEditingStop?.();
	};

	const onCancel = () => {
		setValue(initialValue ?? "");
		if (!readOnly) {
			tableMeta?.onDataUpdate?.({ rowIndex, columnId, value: initialValue });
		}
		tableMeta?.onCellEditingStop?.();
	};

	const onOpenChange = (open: boolean) => {
		if (open && !readOnly) {
			tableMeta?.onCellEditingStart?.(rowIndex, columnId);
		} else {
			if (!readOnly && value !== initialValue) {
				tableMeta?.onDataUpdate?.({ rowIndex, columnId, value });
			}
			tableMeta?.onCellEditingStop?.();
		}
	};

	const onOpenAutoFocus: NonNullable<
		React.ComponentProps<typeof PopoverContent>["onOpenAutoFocus"]
	> = (event) => {
		event.preventDefault();
		if (textareaRef.current) {
			textareaRef.current.focus();
			const length = textareaRef.current.value.length;
			textareaRef.current.setSelectionRange(length, length);

			// Insert pending character using execCommand so it's part of undo history
			// Use requestAnimationFrame to ensure focus has fully settled
			if (pendingCharRef.current) {
				const char = pendingCharRef.current;
				pendingCharRef.current = null;
				requestAnimationFrame(() => {
					if (
						textareaRef.current &&
						document.activeElement === textareaRef.current
					) {
						document.execCommand("insertText", false, char);
						textareaRef.current.scrollTop = textareaRef.current.scrollHeight;
					}
				});
			} else {
				textareaRef.current.scrollTop = textareaRef.current.scrollHeight;
			}
		}
	};

	const onWrapperKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
		if (
			isFocused &&
			!isEditing &&
			!readOnly &&
			event.key.length === 1 &&
			!event.ctrlKey &&
			!event.metaKey
		) {
			// Store the character to be inserted after textarea focuses
			// This ensures it's part of the textarea's undo history
			pendingCharRef.current = event.key;
		}
	};

	const onBlur = () => {
		if (!readOnly && value !== initialValue) {
			tableMeta?.onDataUpdate?.({ rowIndex, columnId, value });
		}
		tableMeta?.onCellEditingStop?.();
	};

	const onChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
		const newValue = event.target.value;
		setValue(newValue);
		debouncedSave(newValue);
	};

	const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			onCancel();
		} else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			onSave();
		} else if (event.key === "Tab") {
			event.preventDefault();
			if (value !== initialValue) {
				tableMeta?.onDataUpdate?.({ rowIndex, columnId, value });
			}
			tableMeta?.onCellEditingStop?.({
				direction: event.shiftKey ? "left" : "right",
			});
			return;
		}
		// Stop propagation to prevent grid navigation
		event.stopPropagation();
	};

	return (
		<Popover open={isEditing} onOpenChange={onOpenChange}>
			<PopoverAnchor asChild>
				<DataGridCellWrapper<TData>
					ref={containerRef}
					cell={cell}
					tableMeta={tableMeta}
					rowIndex={rowIndex}
					columnId={columnId}
					rowHeight={rowHeight}
					state={state}
					onKeyDown={onWrapperKeyDown}
				>
					<span data-slot="grid-cell-content">{value}</span>
				</DataGridCellWrapper>
			</PopoverAnchor>
			<PopoverContent
				data-grid-cell-editor=""
				align="start"
				side="bottom"
				sideOffset={sideOffset}
				className="w-[400px] rounded-none p-0"
				onOpenAutoFocus={onOpenAutoFocus}
			>
				<Textarea
					placeholder={t("enterText")}
					className="max-h-[300px] min-h-[150px] resize-none overflow-y-auto rounded-none border-0 shadow-none focus-visible:ring-1 focus-visible:ring-ring"
					ref={textareaRef}
					value={value}
					onBlur={onBlur}
					onChange={onChange}
					onKeyDown={onKeyDown}
				/>
			</PopoverContent>
		</Popover>
	);
}
