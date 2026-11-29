import { Combobox } from "@base-ui/react/combobox";
import { ArrowDown01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useState } from "react";
import { cn } from "@/shared/lib/cn";
import { surfaceBg, surfaceClasses } from "@/shared/lib/surface";
import {
	ComboboxPopupShell,
	comboboxPopupClassName,
	optionMatchesQuery,
} from "@/shared/ui/combobox-base";
import { CheckboxGroup, CheckboxItem } from "@/shared/ui/checkbox-group";
import { ScrollArea } from "@/shared/ui/scroll-area";
import {
	OptionBadge,
	type SelectOption,
	usePopupSurfaceLevels,
} from "@/shared/ui/select";
import { Tooltip } from "@/shared/ui/tooltip";
import "@/shared/ui/searchable-select/searchable-select.css";
import { useTranslations } from "use-intl";

const COLLAPSED_SELECTION_THRESHOLD = 3;

export type MultiComboboxOption<T extends string = string> = SelectOption & {
	id: T;
};

export interface MultiComboboxProps<T extends string = string> {
	ariaLabel: string;
	disabled?: boolean;
	emptyLabel: string;
	onChange: (value: T[]) => void;
	options: readonly MultiComboboxOption<T>[];
	placeholder: string;
	/** Heading shown above the selected-item summary inside the open popup. */
	selectedHeading: string;
	selectedCountLabel: (count: number) => string;
	/** aria-label for a chip's remove button, e.g. "Remove English". */
	removeLabel: (item: string) => string;
	value: readonly T[];
}

export type LanguageMultiComboboxProps = MultiComboboxProps;

function SelectedChip({
	label,
	onRemove,
	removeLabel,
}: {
	label: string;
	onRemove: () => void;
	removeLabel: (item: string) => string;
}) {
	return (
		<span className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-surface-1 py-0.5 pr-0.5 pl-1.5 text-body-sm text-foreground">
			<span className="truncate">{label}</span>
			<button
				aria-label={removeLabel(label)}
				className="flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-xs border-none bg-transparent p-0 text-foreground-dim transition-colors hover:bg-error-dim hover:text-error"
				// Keep focus on the combobox input so removing a chip doesn't
				// blur/close the popup; the click still toggles the item off.
				onMouseDown={(event) => event.preventDefault()}
				onClick={onRemove}
				type="button"
			>
				<HugeiconsIcon icon={Cancel01Icon} size={11} />
			</button>
		</span>
	);
}

function SelectedCountChip({
	label,
	tooltip,
}: {
	label: string;
	tooltip: string;
}) {
	return (
		<Tooltip content={tooltip} side="bottom">
			<span className="inline-flex h-6 min-w-9 items-center justify-center rounded-md border border-border bg-surface-1 px-2 font-mono font-semibold text-body-sm text-foreground">
				{label}
			</span>
		</Tooltip>
	);
}

function summarizeSelection(
	labels: readonly string[],
	selectedCountLabel: (count: number) => string,
	placeholder: string,
): string {
	if (labels.length === 0) {
		return placeholder;
	}
	if (labels.length < COLLAPSED_SELECTION_THRESHOLD) {
		return labels.join(", ");
	}
	return selectedCountLabel(labels.length);
}

export function MultiCombobox<T extends string>({
	ariaLabel,
	disabled = false,
	emptyLabel,
	onChange,
	options,
	placeholder,
	selectedHeading,
	selectedCountLabel,
	removeLabel,
	value,
}: MultiComboboxProps<T>) {
	const tCommon = useTranslations("common");
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const selected = new Set(value);
	const visibleOptions = options.filter((option) =>
		optionMatchesQuery(option, query),
	);
	// Selected chips reflect the full selection in selection order, independent
	// of the search query, so the summary always shows every chosen item.
	const selectedOptions = value
		.map((id) => options.find((option) => option.id === id))
		.filter((option): option is MultiComboboxOption<T> => Boolean(option));
	const selectedLabels = selectedOptions.map((option) => option.label);
	const checkedIndices = new Set<number>();
	visibleOptions.forEach((option, index) => {
		if (selected.has(option.id)) {
			checkedIndices.add(index);
		}
	});

	const {
		triggerLevel: inputLevel,
		popupLevel,
		popupShadow,
	} = usePopupSurfaceLevels({ selfElevate: false });
	const popupBg = surfaceBg(popupLevel);
	const closedDisplay = summarizeSelection(
		selectedLabels,
		selectedCountLabel,
		placeholder,
	);
	const closedTooltip =
		!open && selectedLabels.length >= COLLAPSED_SELECTION_THRESHOLD
			? selectedLabels.join("\n")
			: undefined;
	const selectedTooltip = selectedLabels.join("\n");
	const selectedSummaryCollapsed =
		selectedLabels.length >= COLLAPSED_SELECTION_THRESHOLD;

	const toggleOption = (id: T): void => {
		const next = selected.has(id)
			? value.filter((candidate) => candidate !== id)
			: [...value, id];
		onChange(next);
	};

	const closedTrigger = (
		<div className="relative isolate flex w-full items-center">
			<Combobox.Input
				aria-label={ariaLabel}
				className={cn(
					`flex h-8 w-full items-center rounded-lg ${surfaceClasses(inputLevel)} pr-7 pl-2.5 font-inherit text-body text-foreground leading-normal outline-none placeholder:text-foreground-muted focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-surface-1`,
					disabled && "cursor-not-allowed opacity-40",
				)}
				onClick={() => {
					if (!disabled) {
						setOpen(true);
					}
				}}
				placeholder={placeholder}
			/>
			<Combobox.Trigger
				aria-label={tCommon("openPopup")}
				className={cn(
					"absolute top-1/2 right-1.5 flex size-5 shrink-0 -translate-y-1/2 items-center justify-center rounded-xs border-none bg-transparent p-0 text-foreground-dim",
					disabled ? "cursor-not-allowed opacity-40" : "cursor-pointer",
				)}
			>
				<HugeiconsIcon icon={ArrowDown01Icon} size={14} />
			</Combobox.Trigger>
		</div>
	);

	return (
		<Combobox.Root
			disabled={disabled}
			filter={null}
			inputValue={open ? query : closedDisplay}
			items={[]}
			onInputValueChange={setQuery}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) {
					setQuery("");
				}
			}}
			open={open}
			value={null}
		>
			{closedTooltip ? (
				<Tooltip content={closedTooltip} side="top">
					{closedTrigger}
				</Tooltip>
			) : (
				closedTrigger
			)}

			<ComboboxPopupShell popupLevel={popupLevel}>
				<Combobox.Popup
					className={comboboxPopupClassName(
						popupLevel,
						popupShadow,
						"searchable-select-popup relative overflow-hidden",
					)}
				>
					<ScrollArea
						rubberBandOnTouch
						verticalOnly
						verticalScrollbarClassName="my-1 me-1"
						viewportClassName="h-auto py-1 [max-height:min(16rem,var(--available-height))]"
					>
						{selectedOptions.length > 0 ? (
							<div
								className={cn(
									"sticky top-0 z-raised mb-1 border-divider border-b px-2 pt-1 pb-2",
									popupBg,
								)}
							>
								<div className="px-0.5 pb-1 font-semibold text-[10px] text-foreground-muted uppercase tracking-wider">
									{selectedHeading}
								</div>
								<div className="flex max-h-[4.5rem] flex-wrap gap-1 overflow-y-auto">
									{selectedSummaryCollapsed ? (
										<SelectedCountChip
											label={selectedCountLabel(selectedLabels.length)}
											tooltip={selectedTooltip}
										/>
									) : (
										selectedOptions.map((option) => (
											<SelectedChip
												key={option.id}
												label={option.label}
												onRemove={() => toggleOption(option.id)}
												removeLabel={removeLabel}
											/>
										))
									)}
								</div>
							</div>
						) : null}
						{visibleOptions.length === 0 ? (
							<div className="px-2.5 py-2 text-body-sm text-foreground-muted">
								{emptyLabel}
							</div>
						) : (
							<CheckboxGroup
								checkedIndices={checkedIndices}
								className="w-full px-1"
							>
								{visibleOptions.map((option, index) => {
									const checked = selected.has(option.id);
									return (
										<CheckboxItem
											checked={checked}
											className="py-2"
											index={index}
											key={option.id}
											label={option.label}
											leading={
												option.badge ? (
													<OptionBadge text={option.badge} />
												) : null
											}
											onToggle={() => toggleOption(option.id)}
										/>
									);
								})}
							</CheckboxGroup>
						)}
					</ScrollArea>
				</Combobox.Popup>
			</ComboboxPopupShell>
		</Combobox.Root>
	);
}

export function LanguageMultiCombobox(props: LanguageMultiComboboxProps) {
	return <MultiCombobox {...props} />;
}
