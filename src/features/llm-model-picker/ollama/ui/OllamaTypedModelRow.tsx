"use client";

import {
	Atom01Icon,
	BinaryCodeIcon,
	Brain01Icon,
	HardDriveIcon,
} from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import type { OllamaLibraryTag } from "@/shared/api/models";
import { PulseDot } from "@/shared/ui/pulse-dot";
import type { MetaEntry } from "@/shared/ui/model-picker/core/model-card/CardMeta";
import { ModelCard } from "@/shared/ui/model-picker/core/model-card/ModelCard";
import {
	formatOllamaDisplayName,
	formatOllamaSize,
	getOllamaPublisher,
} from "../lib/family-helpers";
import {
	activePullNameForRow,
	familySlugFromName,
	type TypedModelQueryInfo,
} from "../lib/ollama-description-helpers";
import {
	InstalledCapabilityBadges,
	OllamaMakerIcon,
	WontFitChip,
} from "./OllamaModelChips";
import { LazyQuantShelf } from "./LazyQuantShelf";
import { defaultTagBodyClick } from "./OllamaQuantShelf.helpers";
import type {
	OllamaHitState,
	OllamaTagsState,
	QuantShelfDeps,
} from "./ollama-selector-types";
import { OLLAMA_DOWNLOADING_CARD_CLASSES } from "./ollama-row-classes";

interface TypedModelRowProps {
	hitState: OllamaHitState;
	info: TypedModelQueryInfo;
	matchingTag: OllamaLibraryTag;
	shelfDeps: QuantShelfDeps;
	tagsState: OllamaTagsState;
}

function typedModelSelfTag(
	info: TypedModelQueryInfo,
	matchingTag: OllamaLibraryTag,
): OllamaLibraryTag {
	const tag: OllamaLibraryTag = { ...matchingTag, name: info.modelName };
	if (info.paramSize) {
		tag.parameterSize = info.paramSize;
	}
	return tag;
}

function buildTypedModelMetaEntries(
	info: TypedModelQueryInfo,
	matchingTag: OllamaLibraryTag,
): MetaEntry[] | undefined {
	const entries: MetaEntry[] = [];
	if (info.paramSize) {
		entries.push({
			key: "params",
			icon: Atom01Icon,
			value: info.paramSize.toUpperCase(),
			tooltip: "Parameter count parsed from the tag",
		});
	}
	if (matchingTag.quantization) {
		entries.push({
			key: "quant",
			icon: BinaryCodeIcon,
			value: matchingTag.quantization,
			tooltip: "Quantization",
		});
	}
	if (matchingTag.contextWindow) {
		entries.push({
			key: "context",
			icon: Brain01Icon,
			value: matchingTag.contextWindow,
			tooltip: "Context window",
		});
	}
	if (matchingTag.sizeBytes) {
		entries.push({
			key: "size",
			icon: HardDriveIcon,
			value: matchingTag.sizeLabel ?? formatOllamaSize(matchingTag.sizeBytes),
			tooltip: "Download size",
		});
	}
	if (entries.length === 0) {
		return;
	}
	return entries;
}

function TypedModelFetchStatus({
	hitState,
	tagsState,
}: {
	hitState: OllamaHitState;
	tagsState: OllamaTagsState;
}) {
	const t = useTranslations("modelPicker");
	const loadingTags = Boolean(
		tagsState?.isLoading && tagsState.tags.length === 0,
	);
	const loadingHit = Boolean(hitState?.isLoading && !hitState.hit);
	if (loadingTags || loadingHit) {
		return (
			<div className="flex items-center gap-2 text-foreground-muted text-xs">
				<PulseDot className="size-2" />
				{t("fetchingQuantizations")}
			</div>
		);
	}
	if (tagsState?.error) {
		return (
			<div className="rounded bg-error/10 p-2 text-error text-xs">
				{t("fetchQuantizationsError")}
			</div>
		);
	}
	return null;
}

function TypedModelShelf({
	hitState,
	info,
	matchingTag,
	shelfDeps,
	tagsState,
}: TypedModelRowProps) {
	const forceKeepNames = new Set([info.modelName]);
	return (
		<div className="flex flex-col gap-2">
			<LazyQuantShelf
				baseSlug={info.baseSlug}
				deps={shelfDeps}
				extraTags={[typedModelSelfTag(info, matchingTag)]}
				forceKeepNames={forceKeepNames}
				paramSize={info.paramSize}
			/>
			<TypedModelFetchStatus hitState={hitState} tagsState={tagsState} />
		</div>
	);
}

/** Description for a typed card: the scraped homepage summary once it resolves,
 *  else the bare tag (monospace) as a placeholder while the hit loads or if the
 *  homepage can't be reached. */
function typedModelDescription(
	info: TypedModelQueryInfo,
	hitState: OllamaHitState,
): ReactNode {
	const description = hitState?.hit?.description;
	if (description) {
		return description;
	}
	return (
		<span className="truncate font-mono text-foreground-secondary">
			{info.modelName}
		</span>
	);
}

export function TypedModelRow({
	hitState,
	info,
	matchingTag,
	shelfDeps,
	tagsState,
}: TypedModelRowProps) {
	const activePullName = activePullNameForRow(
		shelfDeps.pulls,
		info.modelName,
		info.paramSize,
	);
	const publisher = getOllamaPublisher(familySlugFromName(info.baseSlug));
	// Same fit assessment the recommended/installed rows get, so a typed heavy
	// tag (e.g. `gpt-oss:20b`) surfaces a "won't fit" heads-up before download.
	const fit = matchingTag.sizeBytes
		? shelfDeps.getFit?.(matchingTag.sizeBytes)
		: undefined;
	// Capabilities come from the on-demand homepage scrape (`fetchHit`); until it
	// resolves the badge cluster renders nothing, then fills in place.
	const capabilities = hitState?.hit?.capabilities ?? undefined;
	return (
		<ModelCard
			as="div"
			badges={
				<>
					<InstalledCapabilityBadges
						capabilities={capabilities}
						compact
						model={info.modelName}
					/>
					<WontFitChip fit={fit} />
				</>
			}
			className={activePullName ? OLLAMA_DOWNLOADING_CARD_CLASSES : undefined}
			data-model-id={activePullName ?? info.modelName}
			description={typedModelDescription(info, hitState)}
			makerIcon={<OllamaMakerIcon slug={publisher.slug} />}
			meta={buildTypedModelMetaEntries(info, matchingTag)}
			name={formatOllamaDisplayName(info.modelName)}
			onBodyClick={defaultTagBodyClick(shelfDeps, info.modelName)}
			shelf={
				<TypedModelShelf
					hitState={hitState}
					info={info}
					matchingTag={matchingTag}
					shelfDeps={shelfDeps}
					tagsState={tagsState}
				/>
			}
		/>
	);
}
