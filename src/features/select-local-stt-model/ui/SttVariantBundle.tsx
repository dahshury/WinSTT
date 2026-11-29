"use client";

import { Button as BaseButton } from "@base-ui/react/button";
import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type {
	FitAssessmentEntry,
	ModelStateEntry,
	SystemInfoEntry,
} from "@/shared/api/ipc-client";
import type { ModelInfo } from "@/entities/model-catalog";
import type { OnnxQuantization } from "@/shared/config/defaults";
import { cn } from "@/shared/lib/cn";
import { Tooltip } from "@/shared/ui/tooltip";
import { Collapsible } from "@/shared/ui/model-picker/core/Collapsible";
import type { QuantDownloadCallbacks } from "@/shared/ui/model-picker/core/model-card/QuantShelf";
import type { VariantBundle } from "../lib/family-helpers";
import { SttModelCard } from "./SttModelCard";
import type { MouseEvent } from "react";
import { useTranslations } from "use-intl";

export interface SttVariantBundleProps
	extends QuantDownloadCallbacks<OnnxQuantization> {
	compact?: boolean;
	bundle: VariantBundle;
	currentQuantization: OnnxQuantization;
	/** Whether the bundle's nested variants are visible. */
	expanded: boolean;
	/** Optional live RAM/VRAM fit assessment lookup per model row. */
	getFitAssessment?:
		| ((modelId: string) => FitAssessmentEntry | null)
		| undefined;
	/** Forwarded to each card so its star toggle reflects the live state. */
	isFavorite?: ((modelId: string) => boolean) | undefined;
	onSelect: (modelId: string, quantization?: OnnxQuantization) => void;
	/** Toggle handler — fires on chevron click; should not propagate to the row. */
	onToggleExpanded: (baseId: string) => void;
	/** Forwarded to each card so its star toggle stars / unstars the model. */
	onToggleFavorite?: ((modelId: string) => void) | undefined;
	/**
	 * Every model rendered ALONGSIDE this bundle in the same group — not just the
	 * bundle's own variants. `variantDisplayName` strips the size token unless
	 * dropping it would collide with another name in this set, and a collision can
	 * absolutely span two separate bundles: `ARK-ASR 0.6B` and `ARK-ASR 3B` bundle
	 * apart (different base ids) yet both collapse to "ARK-ASR", so a bundle-local
	 * peer set left them rendering as two rows with the identical name. Defaults to
	 * the bundle's own variants when omitted.
	 */
	peers?: readonly ModelInfo[] | undefined;
	selectedId: string | undefined;
	statesById: Record<string, ModelStateEntry>;
	systemInfo: SystemInfoEntry | null;
}

/** Visual label for the variant-count chip on the trigger. */
function siblingChip(siblingCount: number): string {
	return siblingCount === 1 ? "+1 variant" : `+${siblingCount} variants`;
}

/**
 * Trigger button rendered inside the primary card's ``actions`` slot.
 *
 * Why a slot rather than absolute positioning: the previous chevron sat
 * ``absolute top-2 right-3`` and overlapped the right-edge AttributeGroup
 * whenever the model had a "Multilingual" badge. Living inside the card's
 * flex layout makes that collision impossible by construction.
 *
 * 12-principles applied (paired with the {@link Collapsible} below):
 *
 * - Secondary action: the chevron rotates 180deg on the same
 *   ``transition-transform duration-200`` as the panel's grid-row
 *   expand, so the two motions resolve in lockstep.
 * - Anticipation: the trigger lights up on hover before activation.
 */
function ExpandTrigger({
	baseId,
	expanded,
	onToggleExpanded,
	primaryName,
	siblingCount,
	compact = false,
}: {
	baseId: string;
	expanded: boolean;
	onToggleExpanded: (baseId: string) => void;
	primaryName: string;
	siblingCount: number;
	compact?: boolean;
}) {
	const t = useTranslations("modelPicker");
	const toggleVariantExpansion = (e: MouseEvent<HTMLButtonElement>) => {
		// Lives visually inside the primary card; intercept so the
		// Combobox.Item doesn't also fire its "select" action.
		e.preventDefault();
		e.stopPropagation();
		onToggleExpanded(baseId);
	};
	const chipLabel = siblingChip(siblingCount);
	return (
		<Tooltip
			content={
				expanded ? "Hide variants" : `Show ${chipLabel.replace("+", "").trim()}`
			}
			side="top"
		>
			<BaseButton
				aria-controls={`bundle-siblings-${baseId}`}
				aria-expanded={expanded}
				aria-label={
					expanded
						? t("collapseVariants", { name: primaryName })
						: t("expandVariants", { name: primaryName })
				}
				className={cn(
					"inline-flex shrink-0 cursor-pointer items-center rounded font-medium leading-none transition-[transform,background-color,color,box-shadow] duration-150 ease-out",
					compact
						? "h-4 gap-1 px-1.5 text-[9px]"
						: "h-5 gap-1 px-1.5 text-[10px]",
					"active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100",
					expanded
						? "bg-foreground/[0.10] text-foreground ring-1 ring-foreground/15"
						: "bg-surface-5 text-foreground-muted shadow-surface-1 ring-1 ring-border hover:bg-surface-6 hover:text-foreground-secondary",
				)}
				onClick={toggleVariantExpansion}
				type="button"
			>
				<span className="tabular-nums">{chipLabel}</span>
				<HugeiconsIcon
					className={cn(
						compact ? "size-2.5" : "size-3",
						"transition-transform duration-200 ease-out motion-reduce:transition-none",
						expanded && "rotate-180",
					)}
					icon={ArrowDown01Icon}
				/>
			</BaseButton>
		</Tooltip>
	);
}

/**
 * Render a {@link VariantBundle} as either a flat ``SttModelCard``
 * (singleton bundle) or a collapsible group whose primary is the base
 * architecture and whose hidden siblings are derivative variants —
 * ``.en`` English-only siblings and/or Lite-Whisper SVD compressions.
 *
 * Expansion uses the shared {@link Collapsible} (grid-template-rows
 * animation) so it shares its ease curve, duration, and a11y contract
 * with OpenRouter's hosting-provider drawer. Expansion state is owned
 * by the parent selector (one shared ``Set<string>``) so it survives
 * re-renders driven by filter / search changes.
 */
export function SttVariantBundle({
	bundle,
	currentQuantization,
	expanded,
	compact = false,
	isFavorite,
	onSelect,
	onRequestDeleteQuant,
	canDeleteQuant,
	getDownloadSnapshot,
	getFitAssessment,
	getFittingQuants,
	onDownloadAction,
	onToggleExpanded,
	onToggleFavorite,
	peers,
	selectedId,
	statesById,
	systemInfo,
}: SttVariantBundleProps) {
	const [primary, ...siblings] = bundle.variants;
	if (primary === undefined) {
		return null;
	}
	const sharedCardProps = {
		currentQuantization,
		getFittingQuants,
		isFavorite,
		onSelect,
		onRequestDeleteQuant,
		canDeleteQuant,
		getDownloadSnapshot,
		onDownloadAction,
		onToggleFavorite,
		selectedId,
		// The naming peer set: everything visible in this group, falling back to the
		// bundle's own variants. Must NOT be bundle-local — see `peers` on the props.
		siblings: peers ?? bundle.variants,
		statesById,
		systemInfo,
	};
	if (siblings.length === 0) {
		// No siblings — flat card identical to the legacy rendering so
		// families without derivatives look unchanged.
		return (
			<SttModelCard
				{...sharedCardProps}
				compact={compact}
				fitAssessment={getFitAssessment?.(primary.id) ?? null}
				model={primary}
				state={statesById[primary.id]}
			/>
		);
	}
	// "Has the user picked one of the hidden siblings?" — drives a softer
	// highlight on the primary so the bundle is findable at a glance even
	// when its strongest-highlight selected sibling lives below the chevron.
	const hasSelectedVariant = siblings.some((m) => m.id === selectedId);
	// Wrapper is a layout-only Fragment so the primary card keeps the shared
	// ModelCard margins — singletons and bundle primaries resolve to the same
	// width.
	return (
		<>
			<SttModelCard
				compact={compact}
				{...sharedCardProps}
				fitAssessment={getFitAssessment?.(primary.id) ?? null}
				hasSelectedVariant={hasSelectedVariant}
				variantExpander={
					<ExpandTrigger
						baseId={bundle.baseId}
						expanded={expanded}
						compact={compact}
						onToggleExpanded={onToggleExpanded}
						primaryName={primary.displayName}
						siblingCount={siblings.length}
					/>
				}
				model={primary}
				state={statesById[primary.id]}
			/>
			<Collapsible
				className={cn(
					compact ? "px-1.5" : "px-2",
					expanded && (compact ? "pb-0.5" : "pb-1"),
				)}
				data-slot="stt-variant-siblings"
				isOpen={expanded}
			>
				<div
					className={cn(
						"ml-1 flex flex-col border-border/60 border-l-2 pl-1",
						compact ? "gap-1" : "gap-1.5",
					)}
					id={`bundle-siblings-${bundle.baseId}`}
				>
					{siblings.map((m) => (
						<SttModelCard
							compact={compact}
							key={m.id}
							{...sharedCardProps}
							fitAssessment={getFitAssessment?.(m.id) ?? null}
							model={m}
							nested
							state={statesById[m.id]}
						/>
					))}
				</div>
			</Collapsible>
		</>
	);
}
