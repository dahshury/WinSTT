"use client";
import {
	Atom01Icon,
	BinaryCodeIcon,
	Brain01Icon,
	Delete02Icon,
	HardDriveIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ComponentPropsWithoutRef } from "react";
import { useTranslations } from "use-intl";
import type { OllamaModel } from "@/shared/api/models";
import {
	findRecommendedModel,
	isLiteOllamaModel,
} from "@/entities/llm-catalog";
import { Button } from "@/shared/ui/button";
import type { MetaEntry } from "@/shared/ui/model-picker/core/model-card/CardMeta";
import { ModelCard } from "@/shared/ui/model-picker/core/model-card/ModelCard";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/shared/ui/model-picker/ui/Tooltip";
import {
	formatOllamaDisplayName,
	formatOllamaSize,
	getOllamaFamily,
	getOllamaPublisher,
	resolveOllamaParameterSize,
} from "../lib/family-helpers";
import { paramSizeFromName } from "../lib/quant-shelf-helpers";
import {
	activePullNameForRow,
	formatOllamaContextWindow,
} from "../lib/ollama-description-helpers";
import {
	InstalledCapabilityBadges,
	LiteTierChip,
	OllamaMakerIcon,
} from "./OllamaModelChips";
import { InstalledQuantShelf } from "./InstalledQuantShelf";
import type { QuantShelfDeps } from "./ollama-selector-types";
import { OLLAMA_DOWNLOADING_CARD_CLASSES } from "./ollama-row-classes";

// ── Installed rows ────────────────────────────────────────────────────

/** The installed model's spec facts as a homogeneous middot meta-line: parameter
 *  count and disk size. The quantization level is NO LONGER shown here — it now
 *  lives as a badge in the precision shelf below the card (so it reads at a
 *  glance alongside the model's other available quants). Empty facts are dropped
 *  so a model missing one doesn't render a stray separator. */
function buildInstalledMetaEntries(model: OllamaModel): MetaEntry[] {
	const entries: MetaEntry[] = [];
	const paramSize = resolveOllamaParameterSize(model);
	if (paramSize) {
		entries.push({
			key: "params",
			icon: Atom01Icon,
			value: paramSize,
			tooltip: "Parameter count",
		});
	}
	if (model.details?.format) {
		entries.push({
			key: "format",
			icon: BinaryCodeIcon,
			value: model.details.format.toUpperCase(),
			tooltip: "Model format",
		});
	}
	const contextWindow = formatOllamaContextWindow(model.contextLength);
	if (contextWindow) {
		entries.push({
			key: "context",
			icon: Brain01Icon,
			value: contextWindow,
			tooltip: "Context window reported by Ollama",
		});
	}
	entries.push({
		key: "size",
		icon: HardDriveIcon,
		value: formatOllamaSize(model.size),
		tooltip: "Disk size",
	});
	return entries;
}

/** The trailing delete affordance for an installed card — slotted into
 *  {@link ModelCard}'s `trailing` so it sits after the favourite star, matching
 *  the STT card's delete placement. */
function OllamaDeleteButton({
	model,
	onDelete,
}: {
	model: OllamaModel;
	onDelete: (name: string) => void;
}) {
	const t = useTranslations("modelPicker");
	return (
		<Tooltip>
			<TooltipTrigger
				render={(props) => (
					<Button
						{...(props as ComponentPropsWithoutRef<"button">)}
						aria-label={t("deleteNamed", { name: model.name })}
						className="flex size-6 items-center justify-center rounded text-foreground-muted opacity-0 transition-opacity hover:bg-error/10 hover:text-error focus-visible:opacity-100 group-hover:opacity-100"
						onClick={(e) => {
							e.preventDefault();
							e.stopPropagation();
							onDelete(model.name);
						}}
						type="button"
					>
						<HugeiconsIcon className="size-3.5" icon={Delete02Icon} />
					</Button>
				)}
			/>
			<TooltipContent side="top">{t("delete")}</TooltipContent>
		</Tooltip>
	);
}

export function OllamaModelRow({
	model,
	description,
	isCatalogModel,
	isSelected,
	isFavorited,
	onDelete,
	onToggleFavorite,
	shelfDeps,
}: {
	description: string | undefined;
	/** True when this installed model is part of the curated catalog. Catalog
	 *  cards persist for the app's lifetime, so they suppress the whole-card
	 *  delete and rely on per-quant shelf deletes instead. */
	isCatalogModel: boolean;
	isFavorited: boolean;
	isSelected: boolean;
	model: OllamaModel;
	onDelete: ((name: string) => void) | undefined;
	onToggleFavorite: (name: string) => void;
	/** Quant-shelf deps. Omitted (no `librarySearch` prop) → no shelf, and the
	 *  card keeps its prior installed-only chrome. */
	shelfDeps: QuantShelfDeps | undefined;
}) {
	const displayName = formatOllamaDisplayName(model.name);
	const publisher = getOllamaPublisher(getOllamaFamily(model));
	const performance = findRecommendedModel(model.name)?.performance;
	const activePullName = shelfDeps
		? activePullNameForRow(
				shelfDeps.pulls,
				model.name,
				resolveOllamaParameterSize(model) ?? paramSizeFromName(model.name),
			)
		: null;
	return (
		<ModelCard
			as="combobox-item"
			badges={
				model.capabilities?.length || isLiteOllamaModel(model.name) ? (
					<>
						{model.capabilities?.length ? (
							<InstalledCapabilityBadges
								capabilities={model.capabilities}
								model={model.name}
							/>
						) : null}
						<LiteTierChip model={model.name} />
					</>
				) : null
			}
			className={activePullName ? OLLAMA_DOWNLOADING_CARD_CLASSES : undefined}
			data-model-id={activePullName ?? model.name}
			description={description}
			favorite={{
				isFavorited,
				label: displayName,
				onToggle: () => onToggleFavorite(model.name),
			}}
			makerIcon={<OllamaMakerIcon slug={publisher.slug} />}
			meta={buildInstalledMetaEntries(model)}
			name={displayName}
			perf={performance}
			selected={isSelected}
			shelf={
				shelfDeps ? (
					<InstalledQuantShelf deps={shelfDeps} model={model} />
				) : undefined
			}
			trailing={
				onDelete && !isCatalogModel ? (
					<OllamaDeleteButton model={model} onDelete={onDelete} />
				) : undefined
			}
			value={model.name}
		/>
	);
}
