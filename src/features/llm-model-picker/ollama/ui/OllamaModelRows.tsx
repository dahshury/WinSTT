"use client";

import { Button as BaseButton } from "@base-ui/react/button";
import { Combobox } from "@base-ui/react/combobox";
import { useTranslations } from "use-intl";
import type {
	OllamaLibraryTag,
	OllamaModel,
	RecommendedOllamaModel,
} from "@/shared/api/models";
import { cn } from "@/shared/lib/cn";
import { ScrollArea } from "@/shared/ui/scroll-area";
import type { OllamaSortKey, OllamaSortValue } from "../lib/sort-state";
import {
	installedDescriptionForModel,
	ollamaDescriptionForName,
	type TypedModelQueryInfo,
} from "../lib/ollama-description-helpers";
import { makerGroupCount, type MakerGroup } from "../lib/maker-groups";
import type {
	MakerGroupDeps,
	OllamaHitState,
	OllamaTagsState,
	QuantShelfDeps,
} from "./ollama-selector-types";
import {
	FavoritesGroupHeader,
	PublisherGroupHeader,
	SortedGroupHeader,
} from "./OllamaGroupHeaders";
import { OllamaModelRow } from "./OllamaInstalledRow";
import { LibraryRow } from "./OllamaLibraryRow";
import { RecommendedRow } from "./OllamaRecommendedRow";
import { TypedModelRow } from "./OllamaTypedModelRow";

function EmptyState({
	filtered,
	onShowAllSuggested,
	suggestedHiddenCount = 0,
}: {
	filtered: boolean;
	onShowAllSuggested?: (() => void) | undefined;
	suggestedHiddenCount?: number | undefined;
}) {
	const t = useTranslations("modelPicker");
	const showSuggestedHint = suggestedHiddenCount > 0 && onShowAllSuggested;
	return (
		<div className="flex flex-col items-center gap-1 p-6 text-center">
			<p className="font-medium text-body-sm text-foreground">
				{filtered
					? "No models match your search"
					: "No Ollama models installed"}
			</p>
			<p className="text-foreground-muted text-xs">
				{filtered
					? "Try a different search term or enter a full Ollama model tag."
					: "Pull one from the Recommended list below or enter a full Ollama model tag."}
			</p>
			{showSuggestedHint ? (
				<BaseButton
					className={cn(
						"cursor-pointer text-balance text-accent text-xs underline-offset-2 outline-none",
						"hover:underline focus-visible:underline",
					)}
					data-slot="suggested-hidden-hint"
					onClick={onShowAllSuggested}
					type="button"
				>
					{t("suggestedHiddenHint", { count: suggestedHiddenCount })}
				</BaseButton>
			) : null}
		</div>
	);
}

// ── List body ─────────────────────────────────────────────────────────

interface ListBodyProps {
	/** Recommended (not-installed) models the user has starred — pinned into the
	 *  Favorites group alongside installed favorites, matching the STT picker. */
	favoriteRecommended: readonly RecommendedOllamaModel[];
	/** Installed models the user has starred — pinned as a synthetic "Favorites"
	 *  group at the very top (repeated: each also keeps its maker-group row). */
	favoritesVisible: readonly OllamaModel[];
	hasQuery: boolean;
	/** Shared row deps for every maker group (installed + recommended + library). */
	makerDeps: MakerGroupDeps;
	/** Installed + recommended (+ library on search) merged into one group per
	 *  maker, sorted by maker label. */
	makerGroups: readonly MakerGroup[];
	onDelete: ((name: string) => void) | undefined;
	/** Turn the Suggested filter off — the empty-state hint's one-tap escape. */
	onShowAllSuggested?: (() => void) | undefined;
	onToggleFavorite: (name: string) => void;
	shelfDeps: QuantShelfDeps;
	/** Whether pull handlers are wired — gates the typed model search-result row. */
	showTypedModelCard: boolean;
	/** How many models the Suggested flag alone hides (empty-state hint). */
	suggestedHiddenCount?: number | undefined;
	/** Installed models flattened into one globally-sorted column, rendered in
	 *  place of the maker groups while a sort is active. */
	sortedInstalled: readonly OllamaModel[];
	/** Active global sort key, or ``null`` for the default maker-grouped view. */
	sortKey: OllamaSortValue;
	typedModelHitState: OllamaHitState;
	typedModelInfo: TypedModelQueryInfo | null;
	typedModelMatch: OllamaLibraryTag | undefined;
	typedModelTagsState: OllamaTagsState;
	value: string;
}

interface InstalledModelsSectionProps {
	descriptionsByBase: ReadonlyMap<string, string>;
	isCatalogModel: (name: string) => boolean;
	isFavorite: (name: string) => boolean;
	onDelete: ((name: string) => void) | undefined;
	onToggleFavorite: (name: string) => void;
	shelfDeps: QuantShelfDeps;
	sortedInstalled: readonly OllamaModel[];
	sortKey: OllamaSortKey;
	value: string;
}

/**
 * The installed-models section of the sorted list. Favorites / Recommended /
 * Library are rendered by `ListBody` around it and are unaffected — the sort
 * applies only to installed models.
 */
function InstalledModelsSection({
	descriptionsByBase,
	isCatalogModel,
	isFavorite,
	onDelete,
	onToggleFavorite,
	shelfDeps,
	sortedInstalled,
	sortKey,
	value,
}: InstalledModelsSectionProps) {
	return (
		<div>
			<SortedGroupHeader count={sortedInstalled.length} sortKey={sortKey} />
			<div className="flex flex-col gap-0.5 p-1">
				{sortedInstalled.map((m) => (
					<OllamaModelRow
						description={installedDescriptionForModel(m, descriptionsByBase)}
						isCatalogModel={isCatalogModel(m.name)}
						isFavorited={isFavorite(m.name)}
						isSelected={m.name === value}
						key={m.name}
						model={m}
						onDelete={onDelete}
						onToggleFavorite={onToggleFavorite}
						shelfDeps={shelfDeps}
					/>
				))}
			</div>
		</div>
	);
}

/** One maker's section: installed rows first (selectable), then recommended
 *  rows (curated, star-badged), then library hits (only present on search). */
function MakerGroupSection({
	group,
	deps,
}: {
	deps: MakerGroupDeps;
	group: MakerGroup;
}) {
	return (
		<div>
			<PublisherGroupHeader
				count={makerGroupCount(group)}
				publisherSlug={group.slug}
			/>
			<div className="flex flex-col gap-1.5 p-1.5">
				{group.installed.map((m) => (
					<OllamaModelRow
						description={installedDescriptionForModel(
							m,
							deps.descriptionsByBase,
						)}
						isCatalogModel={deps.isCatalogModel(m.name)}
						isFavorited={deps.isFavorite(m.name)}
						isSelected={m.name === deps.value}
						key={m.name}
						model={m}
						onDelete={deps.onDelete}
						onToggleFavorite={deps.onToggleFavorite}
						shelfDeps={deps.shelfDeps}
					/>
				))}
				{group.recommended.map((m) => (
					<RecommendedRow
						description={ollamaDescriptionForName(
							m.name,
							deps.descriptionsByBase,
						)}
						fit={deps.getFit?.(m.sizeBytes)}
						isFavorited={deps.isFavorite(m.name)}
						key={m.name}
						model={m}
						onToggleFavorite={deps.onToggleFavorite}
						shelfDeps={deps.shelfDeps}
					/>
				))}
				{group.library.map((hit) => (
					<LibraryRow
						hit={hit}
						installedNames={deps.installedNames}
						isFavorited={deps.isFavorite(hit.name)}
						key={hit.name}
						onToggleFavorite={deps.onToggleFavorite}
						pausedPulls={deps.pausedPulls}
						pulls={deps.pulls}
						shelfDeps={deps.shelfDeps}
						tagsState={deps.tagsByModel[hit.name.toLowerCase()]}
					/>
				))}
			</div>
		</div>
	);
}

export function ListBody(props: ListBodyProps) {
	const {
		favoriteRecommended,
		favoritesVisible,
		hasQuery,
		makerDeps,
		makerGroups,
		onDelete,
		onShowAllSuggested,
		onToggleFavorite,
		shelfDeps,
		showTypedModelCard,
		sortedInstalled,
		sortKey,
		suggestedHiddenCount,
		typedModelHitState,
		typedModelInfo,
		typedModelMatch,
		typedModelTagsState,
		value,
	} = props;

	const showTypedModel =
		showTypedModelCard &&
		typedModelInfo !== null &&
		typedModelMatch !== undefined;

	if (
		makerGroups.length === 0 &&
		favoritesVisible.length === 0 &&
		favoriteRecommended.length === 0 &&
		!showTypedModel
	) {
		return (
			<EmptyState
				filtered={hasQuery}
				onShowAllSuggested={onShowAllSuggested}
				suggestedHiddenCount={suggestedHiddenCount}
			/>
		);
	}

	return (
		<ScrollArea
			className="min-h-0 flex-1"
			data-slot="ollama-model-list-shell"
			rubberBandOnTouch={false}
			verticalOnly
			verticalScrollbarClassName="mt-8 mb-1"
			viewportClassName="flex min-h-0 flex-col"
		>
			<Combobox.List className="min-h-full p-0" data-slot="ollama-model-list">
				{/* A global sort flattens EVERY model into one sorted column (matching the
			    STT picker), so the Favorites group — which is intrinsically unsorted /
			    starred-order — is suppressed while sorting; the favorited models still
			    appear in the flat sorted column. */}
				{sortKey === null &&
				favoritesVisible.length + favoriteRecommended.length > 0 ? (
					<div>
						<FavoritesGroupHeader
							count={favoritesVisible.length + favoriteRecommended.length}
						/>
						<div className="flex flex-col gap-1.5 p-1.5">
							{favoritesVisible.map((m) => (
								<OllamaModelRow
									description={installedDescriptionForModel(
										m,
										makerDeps.descriptionsByBase,
									)}
									isCatalogModel={makerDeps.isCatalogModel(m.name)}
									isFavorited
									isSelected={m.name === value}
									key={`fav-${m.name}`}
									model={m}
									onDelete={onDelete}
									onToggleFavorite={onToggleFavorite}
									shelfDeps={shelfDeps}
								/>
							))}
							{favoriteRecommended.map((m) => (
								<RecommendedRow
									description={ollamaDescriptionForName(
										m.name,
										makerDeps.descriptionsByBase,
									)}
									fit={makerDeps.getFit?.(m.sizeBytes)}
									isFavorited
									key={`fav-${m.name}`}
									model={m}
									onToggleFavorite={onToggleFavorite}
									shelfDeps={shelfDeps}
								/>
							))}
						</div>
					</div>
				) : null}
				{showTypedModel && typedModelInfo && typedModelMatch ? (
					<div className="p-1.5">
						<TypedModelRow
							hitState={typedModelHitState}
							info={typedModelInfo}
							matchingTag={typedModelMatch}
							shelfDeps={shelfDeps}
							tagsState={typedModelTagsState}
						/>
					</div>
				) : null}
				{/* Default view: one section per maker, merging that maker's installed +
			    recommended models so every model sits under its real maker. An active
			    sort instead flattens all installed models into
			    one globally-sorted column. */}
				{sortKey === null ? (
					makerGroups.map((group) => (
						<MakerGroupSection
							deps={makerDeps}
							group={group}
							key={group.slug}
						/>
					))
				) : (
					<InstalledModelsSection
						descriptionsByBase={makerDeps.descriptionsByBase}
						isCatalogModel={makerDeps.isCatalogModel}
						isFavorite={makerDeps.isFavorite}
						onDelete={onDelete}
						onToggleFavorite={onToggleFavorite}
						shelfDeps={shelfDeps}
						sortedInstalled={sortedInstalled}
						sortKey={sortKey}
						value={value}
					/>
				)}
			</Combobox.List>
		</ScrollArea>
	);
}
