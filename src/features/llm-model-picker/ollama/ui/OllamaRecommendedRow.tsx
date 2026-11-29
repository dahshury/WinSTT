"use client";

import { Atom01Icon, HardDriveIcon } from "@hugeicons/core-free-icons";
import type {
	OllamaLibraryTag,
	RecommendedOllamaModel,
} from "@/shared/api/models";
import type { MetaEntry } from "@/shared/ui/model-picker/core/model-card/CardMeta";
import { ModelCard } from "@/shared/ui/model-picker/core/model-card/ModelCard";
import { formatOllamaSize, getOllamaPublisher } from "../lib/family-helpers";
import {
	isSameOllamaTag,
	libraryBaseSlug,
	paramSizeFromName,
} from "../lib/quant-shelf-helpers";
import { activePullNameForRow } from "../lib/ollama-description-helpers";
import {
	LiteTierChip,
	OllamaMakerIcon,
	RecommendedStar,
	WontFitChip,
} from "./OllamaModelChips";
import { LazyQuantShelf } from "./LazyQuantShelf";
import { OllamaQuantShelf } from "./OllamaQuantShelf";
import { defaultTagBodyClick } from "./OllamaQuantShelf.helpers";
import type { OllamaFitInfo, QuantShelfDeps } from "./ollama-selector-types";
import { OLLAMA_DOWNLOADING_CARD_CLASSES } from "./ollama-row-classes";

// ── Recommended rows ──────────────────────────────────────────────────

interface RecommendedRowProps {
	description: string | undefined;
	fit: OllamaFitInfo | undefined;
	isFavorited: boolean;
	model: RecommendedOllamaModel;
	onToggleFavorite: (name: string) => void;
	/** Quant-shelf deps — the badges replace the recommended row's old
	 *  Pull/Stop/Resume/Discard cluster. Pull/paused state is read from
	 *  `shelfDeps.pulls`/`pausedPulls` per tag. */
	shelfDeps: QuantShelfDeps;
}

/** The recommended/default tag's accurate download size: the SCRAPED size of the
 *  exact tag a card-body click pulls (Ollama's reported total for all its layers),
 *  falling back to the catalog's rounded estimate until the family's tags load. So
 *  the card size, the badge tooltip, and the actual download all report the same
 *  number. */
function recommendedDownloadSizeBytes(
	model: RecommendedOllamaModel,
	getTags: ((baseSlug: string) => readonly OllamaLibraryTag[]) | undefined,
): number {
	const scraped = getTags
		? getTags(libraryBaseSlug(model.name)).find((tag) =>
				isSameOllamaTag(tag.name, model.name),
			)?.sizeBytes
		: undefined;
	return scraped ?? model.sizeBytes;
}

/** The recommended model's param-count + download-size facts as a middot meta-line. */
function buildRecommendedMetaEntries(
	model: RecommendedOllamaModel,
	sizeBytes: number,
): MetaEntry[] {
	return [
		{
			key: "params",
			icon: Atom01Icon,
			value: model.paramSize,
			tooltip: "Parameter count",
		},
		{
			key: "size",
			icon: HardDriveIcon,
			value: formatOllamaSize(sizeBytes),
			tooltip: "Download size",
		},
	];
}

/** Synthesize the recommended model's own tag so its shelf shows a download
 *  badge immediately, before the family's sibling tags resolve. Optional fields
 *  are omitted (not `undefined`) for `exactOptionalPropertyTypes`. */
function recommendedSelfTag(model: RecommendedOllamaModel): OllamaLibraryTag {
	const tag: OllamaLibraryTag = { name: model.name };
	if (model.sizeBytes) {
		tag.sizeBytes = model.sizeBytes;
		tag.sizeLabel = formatOllamaSize(model.sizeBytes);
	}
	const paramSize = paramSizeFromName(model.name);
	if (paramSize) {
		tag.parameterSize = paramSize;
	}
	return tag;
}

export function RecommendedRow({
	model,
	description,
	fit,
	isFavorited,
	onToggleFavorite,
	shelfDeps,
}: RecommendedRowProps) {
	const recPublisher = getOllamaPublisher((model.family ?? "").toLowerCase());
	// The shelf replaces the old Pull cluster: badges for each quant of this
	// recommended model's param size, with click-to-pull / pause / resume / cancel
	// folded in. Filter by the tag's param token (matching `model.paramSize`'s
	// size), falling back to all when unparseable.
	const paramSize = paramSizeFromName(model.name);
	const downloadSizeBytes = recommendedDownloadSizeBytes(
		model,
		shelfDeps.getTags,
	);
	const activePullName = activePullNameForRow(
		shelfDeps.pulls,
		model.name,
		paramSize || model.paramSize,
	);
	const placeholder = (
		<OllamaQuantShelf
			getFit={shelfDeps.getFit}
			installedNames={shelfDeps.installedNames}
			onDiscard={shelfDeps.onDiscard}
			onPull={shelfDeps.onPull}
			onResume={shelfDeps.onResume}
			onSelect={shelfDeps.onSelect}
			onStop={shelfDeps.onStop}
			paramSize={paramSize}
			pausedPulls={shelfDeps.pausedPulls}
			pulls={shelfDeps.pulls}
			selectedName={shelfDeps.selectedName}
			suggestedFits={shelfDeps.suggestedFits}
			tags={[recommendedSelfTag(model)]}
		/>
	);
	return (
		<ModelCard
			as="div"
			badges={
				<>
					<RecommendedStar />
					<LiteTierChip model={model.name} />
					<WontFitChip fit={fit} />
				</>
			}
			description={description ?? model.description}
			className={activePullName ? OLLAMA_DOWNLOADING_CARD_CLASSES : undefined}
			data-model-id={activePullName ?? model.name}
			favorite={{
				isFavorited,
				label: model.displayName,
				onToggle: () => onToggleFavorite(model.name),
			}}
			makerIcon={<OllamaMakerIcon slug={recPublisher.slug} />}
			meta={buildRecommendedMetaEntries(model, downloadSizeBytes)}
			name={model.displayName}
			perf={model.performance}
			// Card-body click = use the recommended (default) tag: `model.name` is the
			// bare recommended pull tag (e.g. `gemma3:4b`). Select it if installed,
			// else pull it. The per-quant badges keep their own explicit clicks.
			onBodyClick={defaultTagBodyClick(shelfDeps, model.name)}
			// Lazily scrape the family's sibling tags (gated in the main process) so
			// the card shows every quant for its param size; the default pull badge
			// stands in as the placeholder until they resolve.
			shelf={
				<LazyQuantShelf
					baseSlug={libraryBaseSlug(model.name)}
					deps={shelfDeps}
					paramSize={paramSize}
					placeholder={placeholder}
				/>
			}
		/>
	);
}
