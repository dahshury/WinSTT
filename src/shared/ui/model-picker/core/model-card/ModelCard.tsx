"use client";

import { Combobox } from "@base-ui/react/combobox";
import {
	AlertCircleIcon,
	CheckmarkCircle02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ReactNode } from "react";
import { cn } from "@/shared/lib/cn";
import { Tooltip } from "@/shared/ui/tooltip";
import { CardMetaRow, type MetaEntry } from "./CardMeta";
import { PerfBars } from "./CardPerf";
import {
	CARD_BASE,
	CARD_NESTED,
	CARD_SELECTED,
	CARD_SELECTED_VARIANT,
	CARD_UNAVAILABLE,
	RECESSED_SHELF_CLASSES,
} from "./card-constants";
import { FavoriteToggle } from "./FavoriteToggle";
import { useModelPickerShortcut } from "../model-picker-shortcuts";
import { useTranslations } from "use-intl";

export interface ModelCardProps {
	/** Right-aligned action slot (e.g. expand chevron / "+N variants"). */
	actions?: ReactNode;
	/** Dense mode for compact pickers: tighter text and metadata rhythm. */
	compact?: boolean;
	/** Outer element. `combobox-item` = a selectable row (STT, OR model, Ollama
	 *  installed); `div` = a non-selectable / pull-only row (Ollama recommended,
	 *  library, custom). Default `combobox-item`. */
	as?: "combobox-item" | "div";
	/** Muted status badges (e.g. installed / downloading / paused) on their own
	 *  wrap row under the meta-line. */
	badges?: ReactNode;
	/** Merged last over the card classes (e.g. to override the default margin). */
	className?: string | undefined;
	"data-model-id"?: string | undefined;
	/** Two-line clamped description. */
	description?: ReactNode;
	errorMessage?: string | null | undefined;
	favorite?:
		| { isFavorited: boolean; label: string; onToggle: () => void }
		| undefined;
	/** Right-aligned action row pinned to the card's BOTTOM (e.g. OpenRouter's
	 *  providers-expand pill). Distinct from `actions`, which sits top-right beside
	 *  the favourite star. */
	footer?: ReactNode;
	/** Softer accent — a bundle primary whose selected variant is a hidden
	 *  sibling. */
	indirectlySelected?: boolean;
	/** Publisher logo / gray fallback chip, before the name. Omitted for STT
	 *  (the family lives in the group header). */
	makerIcon?: ReactNode;
	/** Homogeneous middot meta-line. */
	meta?: MetaEntry[] | undefined;
	/** Heterogeneous meta-line override (compose with `META_ROW_CLASSES` +
	 *  `MetaSeparator` for visual parity). Ignored when `meta` is set. */
	metaSlot?: ReactNode;
	name: string;
	nested?: boolean;
	/** Card-BODY click handler for non-selectable (`as="div"`) rows — e.g. the
	 *  Ollama recommended/library cards, where clicking the body selects/pulls the
	 *  model's recommended (default) tag. Selectable (`combobox-item`) rows select
	 *  through Base UI's `onValueChange` instead and ignore this. Shelf/action
	 *  controls `stopPropagation`, so they never bubble up to it. */
	onBodyClick?: (() => void) | undefined;
	perf?: { accuracyScore: number; speedScore: number } | null | undefined;
	selected?: boolean;
	/** Override the leading selection indicator. Default (combobox-item mode) is
	 *  the accent `Combobox.ItemIndicator` check. */
	selectionIndicator?: ReactNode;
	/** Recessed bottom shelf for picker-specific controls (precision badges,
	 *  download actions, …). */
	shelf?: ReactNode;
	/** Trailing action(s) after the favourite star (e.g. delete). */
	trailing?: ReactNode;
	unavailable?: boolean;
	/** Badge label when unavailable. Default "Broken". */
	unavailableLabel?: string;
	/** `Combobox.Item` value (selectable rows only). */
	value?: unknown;
}

/** The small error chip shown beside an unavailable model's name. */
function UnavailableBadge({
	errorMessage,
	label,
}: {
	errorMessage?: string | null | undefined;
	label: string;
}) {
	return (
		<Tooltip content={errorMessage || "Unavailable"} side="top">
			<span className="inline-flex shrink-0 items-center gap-1 rounded bg-error/15 px-1.5 py-0.5 font-medium text-[10px] text-error">
				<HugeiconsIcon className="size-3" icon={AlertCircleIcon} />
				{label}
			</span>
		</Tooltip>
	);
}

interface IdentityColumnProps {
	badges?: ReactNode;
	description?: ReactNode;
	errorMessage?: string | null | undefined;
	compact?: boolean;
	indicator: ReactNode;
	makerIcon?: ReactNode;
	metaRow: ReactNode;
	name: string;
	unavailable: boolean;
	unavailableLabel: string;
}

/**
 * The left identity column — deliberately a FIXED-height stack so every card in
 * every picker reads as the same "medium" specimen regardless of how much
 * content it carries. Three zones, each with reserved height:
 *   1. name row (one line, truncated)
 *   2. a single detail line: the middot meta strip + any capability/status
 *      badges inlined at its end (never a second wrapping row that would grow
 *      the card)
 *   3. the description, clamped to two lines and reserving that height even
 *      when the text is shorter or absent — so a rich card and a sparse card
 *      occupy the identical footprint.
 * (An unavailable card swaps zones 2–3 for a single error line.)
 */
function IdentityColumn({
	badges,
	description,
	errorMessage,
	compact = false,
	indicator,
	makerIcon,
	metaRow,
	name,
	unavailable,
	unavailableLabel,
}: IdentityColumnProps) {
	const metaRowHeightClass = compact ? "min-h-[18px]" : "min-h-[20px]";
	const descriptionClass = compact
		? "line-clamp-1 min-h-[17px]"
		: "line-clamp-2 min-h-[30px]";
	const rootGapClass = compact ? "gap-1" : "gap-1.5";
	const metaGapClass = compact ? "gap-x-1.5" : "gap-x-2";
	const descriptionLeadingClass = compact ? "leading-tight" : "leading-snug";
	return (
		<div className={cn("flex min-w-0 flex-1 flex-col", rootGapClass)}>
			<div className="flex min-w-0 items-center gap-1.5">
				{indicator}
				{makerIcon}
				<span className="min-w-0 truncate font-semibold text-body text-foreground leading-tight">
					{name}
				</span>
				{unavailable ? (
					<UnavailableBadge
						errorMessage={errorMessage}
						label={unavailableLabel}
					/>
				) : null}
			</div>
			{unavailable ? (
				errorMessage ? (
					<span className="truncate text-[11px] text-foreground-dim leading-tight">
						{errorMessage}
					</span>
				) : null
			) : (
				<>
					{/* Detail line: the meta strip (allowed to shrink/clip) plus any
					    capability/status badges pinned to its end. Kept to ONE line
					    (`overflow-hidden`) so a busy card never sprouts an extra row,
					    and to a fixed height (`min-h-[20px]`, tall enough for a badge
					    pill) so a card WITH badges is the exact same height as one with
					    only the plain meta text. */}
					<div
						className={cn(
							"flex min-w-0 items-center overflow-hidden",
							metaRowHeightClass,
							metaGapClass,
						)}
					>
						<div className="min-w-0 flex-1 overflow-hidden">{metaRow}</div>
						{badges ? (
							<div className="flex shrink-0 items-center gap-1">{badges}</div>
						) : null}
					</div>
					{/* Description reserves two lines of height unconditionally, so the
					    card's footprint doesn't change with the length of the copy. */}
					<p
						className={cn(
							"text-[11px] text-foreground-muted",
							descriptionClass,
							descriptionLeadingClass,
						)}
					>
						{description}
					</p>
				</>
			)}
		</div>
	);
}

interface RightClusterProps {
	actions?: ReactNode;
	compact?: boolean;
	favorite?:
		| { isFavorited: boolean; label: string; onToggle: () => void }
		| undefined;
	perf?: { accuracyScore: number; speedScore: number } | null | undefined;
	shortcutLabel?: string | undefined;
	trailing?: ReactNode;
	unavailable: boolean;
}

/** The top-right module: perf bars + the actions/favourite/trailing cluster. */
function RightCluster({
	actions,
	favorite,
	compact = false,
	perf,
	shortcutLabel,
	trailing,
	unavailable,
}: RightClusterProps) {
	const t = useTranslations("modelPicker");
	return (
		<div
			className={cn("flex shrink-0 items-start", compact ? "gap-2" : "gap-3")}
		>
			{!unavailable && perf ? (
				<PerfBars
					accuracyScore={perf.accuracyScore}
					speedScore={perf.speedScore}
				/>
			) : null}
			<div className="flex items-center gap-0.5">
				{shortcutLabel ? (
					<kbd
						aria-label={t("keyboardShortcutAria", { shortcut: shortcutLabel })}
						className="me-1 inline-flex h-4 min-w-0 select-none items-center justify-center rounded-sm border border-divider bg-foreground/[0.045] px-1.5 font-mono font-medium text-[9px] text-foreground-dim tabular-nums leading-none"
					>
						{shortcutLabel}
					</kbd>
				) : null}
				{actions}
				{favorite && !unavailable ? (
					<FavoriteToggle
						isFavorited={favorite.isFavorited}
						label={favorite.label}
						onToggle={favorite.onToggle}
					/>
				) : null}
				{trailing}
			</div>
		</div>
	);
}

/**
 * The universal model card — the single source of visual identity shared by the
 * STT, Ollama, and OpenRouter pickers. A pure layout skeleton: each picker's
 * adapter feeds it picker-specific content via slots (meta, perf, description,
 * badges, favourite, actions, shelf) so the chrome is literally the same code
 * while the content differs.
 *
 * Expansion is external: provider grids (OpenRouter) and library tag grids
 * (Ollama) render as peer rows BELOW the card, owned by the picker's list.
 */
export function ModelCard({
	as = "combobox-item",
	compact = false,
	value,
	className,
	"data-model-id": dataModelId,
	makerIcon,
	name,
	onBodyClick,
	selected = false,
	indirectlySelected = false,
	nested = false,
	unavailable = false,
	unavailableLabel = "Broken",
	errorMessage,
	selectionIndicator,
	meta,
	metaSlot,
	badges,
	description,
	perf,
	favorite,
	footer,
	actions,
	trailing,
	shelf,
}: ModelCardProps) {
	const t = useTranslations("modelPicker");
	const shortcutLabel = useModelPickerShortcut(dataModelId);
	// A `div` card becomes body-clickable (rather than just exposing actions)
	// when given a handler and not unavailable — `combobox-item` rows select via
	// Base UI and ignore `onBodyClick`.
	const bodyClickable =
		as === "div" && !unavailable && onBodyClick !== undefined;
	const cardClass = cn(
		CARD_BASE,
		nested && CARD_NESTED,
		selected && CARD_SELECTED,
		indirectlySelected && CARD_SELECTED_VARIANT,
		unavailable && CARD_UNAVAILABLE,
		bodyClickable && "cursor-pointer",
		className,
	);

	const indicator =
		selectionIndicator ??
		(as === "combobox-item" ? (
			// Renders only when the Item's value matches the root's selected value
			// (Base UI resolves this) — no manual guard needed.
			<Combobox.ItemIndicator className="flex shrink-0 items-center">
				<HugeiconsIcon
					className="size-4 text-accent"
					icon={CheckmarkCircle02Icon}
				/>
			</Combobox.ItemIndicator>
		) : null);

	const body = (
		<>
			<div
				className={cn(
					"flex items-start justify-between",
					compact ? "gap-2" : "gap-3",
				)}
			>
				<IdentityColumn
					badges={badges}
					compact={compact}
					description={description}
					errorMessage={errorMessage}
					indicator={indicator}
					makerIcon={makerIcon}
					metaRow={meta ? <CardMetaRow entries={meta} /> : metaSlot}
					name={name}
					unavailable={unavailable}
					unavailableLabel={unavailableLabel}
				/>
				<RightCluster
					compact={compact}
					actions={actions}
					favorite={favorite}
					perf={perf}
					shortcutLabel={shortcutLabel}
					trailing={trailing}
					unavailable={unavailable}
				/>
			</div>
			{!unavailable && footer ? (
				<div
					className={cn(
						"flex items-center justify-end",
						compact ? "mt-0.5" : null,
					)}
				>
					{footer}
				</div>
			) : null}
			{!unavailable && shelf ? (
				<div className={RECESSED_SHELF_CLASSES}>{shelf}</div>
			) : null}
		</>
	);

	if (as === "combobox-item") {
		return (
			<Combobox.Item
				className={cardClass}
				data-model-id={dataModelId}
				disabled={unavailable}
				value={value as never}
			>
				{body}
			</Combobox.Item>
		);
	}
	if (bodyClickable) {
		return (
			<div className={cardClass} data-model-id={dataModelId}>
				<button
					aria-label={t("selectModelAria", { name })}
					className="absolute inset-0 rounded-lg border-0 bg-transparent p-0 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/70"
					onClick={onBodyClick}
					type="button"
				/>
				<div className="pointer-events-none relative z-raised flex flex-col gap-2.5 [&_a]:pointer-events-auto [&_button]:pointer-events-auto [&_input]:pointer-events-auto [&_select]:pointer-events-auto [&_textarea]:pointer-events-auto [&_[role=button]]:pointer-events-auto">
					{body}
				</div>
			</div>
		);
	}
	return (
		<div className={cardClass} data-model-id={dataModelId}>
			{body}
		</div>
	);
}
