"use client";

import { HugeiconsIcon } from "@hugeicons/react";
import { useState } from "react";
import type { ModelSuggestion } from "@/entities/model-suggestion";
import type { TtsModelInfo } from "@/entities/tts-catalog";
import { matchesFuzzySearch } from "@/shared/lib/fuzzy-search";
import {
	rankGroupsBySearch,
	type SearchRankable,
} from "@/shared/lib/model-search";
import {
	GroupRail,
	type GroupRailItem,
	RailIconChip,
} from "@/shared/ui/model-picker/core/GroupRail";
import {
	ALL_AUTHORS_RAIL_ID,
	buildAllAuthorsRailItem,
} from "@/shared/ui/model-picker/core/group-rail-items";
import { makeNameComparator } from "@/shared/ui/model-picker/core/lib/sort-state";
import { ModelPicker } from "@/shared/ui/model-picker/core/ModelPicker";
import { useFavoriteSet } from "@/shared/ui/model-picker/core/use-favorite-set";
import { SuggestedFilterChip } from "@/shared/ui/model-picker/ui/SuggestedFilterChip";
import { publicAsset } from "@/shared/lib/public-asset";
import { STT_PICKER_WIDTH_CLASS } from "@/shared/ui/model-picker/lib/dimensions";
import {
	collectTtsLanguages,
	collectTtsQuantizations,
	filterTtsModels,
	hasActiveTtsFilters,
} from "../lib/filter-state";
import { sortTtsModels } from "../lib/sort-state";
import {
	buildTtsSearchCorpus,
	getEngineConfig,
	getEngineLabel,
	getEngineLogoSrc,
	getEngineMaker,
	groupModelsByEngine,
	type TtsListGroup,
	TTS_SORTED_GROUP_VALUE,
	withTtsFavoritesGroup,
} from "@/entities/tts-catalog";
import {
	type TtsPendingDelete,
	TtsDeleteQuantConfirmDialog,
} from "./TtsDeleteQuantConfirmDialog";
import { TtsModelList } from "./TtsModelList";
import { TtsFiltersMenu } from "./TtsFiltersMenu";
import { useTtsSelectorUi } from "./use-tts-selector-ui";
import type {
	TtsModelChange,
	TtsModelSelectorProps,
} from "./tts-model-selector-types";
import { summarizeTtsDownloads } from "./TtsTriggerBodies";
import { DefaultTrigger } from "./TtsSelectorTrigger";
import { useTranslations } from "use-intl";

const DEFAULT_TTS_POPUP_HEIGHT = "h-[min(620px,var(--available-height))]";
const DEFAULT_TTS_POPUP_WIDTH = STT_PICKER_WIDTH_CLASS;
/** Maker-rail tiles: the pinned All authors tile + one tile per engine, each
 *  showing the maker's brand logo (the glyph chip is only the fallback for an
 *  engine that ships no logo). Mirrors the STT rail. */
function buildRailItems(
	groups: readonly TtsListGroup[],
	allModelCount: number,
): GroupRailItem[] {
	const items: GroupRailItem[] = [buildAllAuthorsRailItem(allModelCount)];
	for (const group of groups) {
		const engine = group.value;
		const logoSrc = getEngineLogoSrc(engine);
		items.push({
			id: engine,
			label: `${getEngineMaker(engine)} · ${getEngineLabel(engine)}`,
			badge: group.items.length,
			icon: logoSrc ? (
				<img
					alt=""
					className="size-5 rounded-[3px] object-contain"
					height={20}
					src={publicAsset(logoSrc)}
					width={20}
				/>
			) : (
				<RailIconChip>
					<HugeiconsIcon
						className="size-3"
						icon={getEngineConfig(engine).icon}
					/>
				</RailIconChip>
			),
		});
	}
	return items;
}
// Text search delegated to Base UI's filtering pipeline (groups + keyboard).
const filter = (model: TtsModelInfo, query: string) =>
	matchesFuzzySearch(buildTtsSearchCorpus(model), query);

/** Stable A→Z tie-break for equal bang-for-buck scores — mirrors the sort
 *  keys' universal name tie-breaker. */
const bySuggestionName = makeNameComparator((m: TtsModelInfo) => m.displayName);

/** The Suggested flat column: best bang-for-buck first (the engine's headline
 *  score = weighted harmonic mean of effective quality × speed at the best
 *  fitting quant, language mismatches de-ranked), name A→Z on ties. Models
 *  without a verdict sink to the end. */
function sortByBangForBuck(
	models: readonly TtsModelInfo[],
	getSuggestion: (modelId: string) => ModelSuggestion | null,
): TtsModelInfo[] {
	return models.toSorted((a, b) => {
		const scoreA = getSuggestion(a.id)?.score ?? 0;
		const scoreB = getSuggestion(b.id)?.score ?? 0;
		return scoreB - scoreA || bySuggestionName(a, b);
	});
}

/** Relevance projection for ranked search — engine label (maker) + name fields
 *  earn the exact/prefix/substring tiers; visibility stays Base UI's `filter`. */
function ttsSearchRankable(model: TtsModelInfo): SearchRankable {
	return {
		maker: getEngineLabel(model.engine),
		names: [model.displayName, model.id],
	};
}

/**
 * Top-level TTS voice/model picker — the TTS analogue of `SttModelSelector`.
 * Composes the shared {@link ModelPicker} shell with the engine-grouped
 * {@link TtsModelList}, a maker rail keyed by engine, per-window favorites, and
 * the selector-level delete-confirm dialog and TTS-specific sort/filter menu.
 * TTS deliberately omits STT-only hardware/streaming filters while exposing
 * voice capabilities, languages, precisions, availability, and cache state.
 */
export function TtsModelSelectorPanel({
	models,
	value,
	currentQuantization,
	onChange,
	onDeleteQuant,
	onDownloadAction,
	onDownloadSnapshot,
	getSuggestion,
	statesById,
	disabled = false,
	isLoading = false,
	placeholder = "Select a voice model",
	popupHeightClass = DEFAULT_TTS_POPUP_HEIGHT,
	popupWidthClass = DEFAULT_TTS_POPUP_WIDTH,
	trigger,
	inline = false,
}: TtsModelSelectorProps) {
	const t = useTranslations("modelPicker");
	const [pendingDelete, setPendingDelete] = useState<TtsPendingDelete | null>(
		null,
	);
	const handleRequestDelete = onDeleteQuant
		? (
				modelId: string,
				quantization: string,
				displayName: string,
				quantLabel: string,
			) => {
				setPendingDelete({ modelId, quantization, displayName, quantLabel });
			}
		: undefined;
	const handleConfirmDelete = () => {
		if (pendingDelete && onDeleteQuant) {
			onDeleteQuant(pendingDelete.modelId, pendingDelete.quantization);
		}
		setPendingDelete(null);
	};

	// Per-window starred-model set → drives the per-card star + the synthetic
	// "Favorites" group. Plus a separate starred-AUTHOR set so engine rail tiles
	// can be favorited (starred engines float to the top of the side rail) —
	// the same two-favorites model the STT picker uses.
	const { isFavorite, toggleFavorite } = useFavoriteSet(
		"winstt:tts-favorite-models",
	);
	const { favorites: favoriteAuthors, toggleFavorite: toggleAuthorFavorite } =
		useFavoriteSet("winstt:tts-favorite-authors");

	const selectedModel = models.find((m) => m.id === value) ?? null;
	const triggerDownloadProgress = summarizeTtsDownloads(
		models,
		onDownloadSnapshot,
	);
	const { dispatch, open, openGuard, state: uiState } = useTtsSelectorUi();
	const { activeRailId, filters, search, sort } = uiState;
	const hasSearch = search.trim().length > 0;
	const effectiveOpen = inline ? true : open;
	const shouldBuildList = effectiveOpen;

	// Suggested (spec-based recommender). The host injects the verdict; when
	// absent the flag is inert (predicate null) and the chip stays hidden.
	// A model with NO suggestion entry stays visible (lenient — mirrors the
	// STT picker's unknown-verdict rule). Language mismatches are DE-RANKED
	// by the adapter (score × factor), never hidden here.
	const suggestionsAvailable = getSuggestion !== undefined;
	const suggestedPredicate = getSuggestion
		? (m: TtsModelInfo) => getSuggestion(m.id)?.visible !== false
		: null;
	const suggestedFilterOn = suggestionsAvailable && filters.suggestedOnly;
	const filteredModels = shouldBuildList
		? filterTtsModels(models, filters, statesById, suggestedPredicate)
		: [];
	// How many models the Suggested flag alone is hiding — drives the
	// empty-state "N models hidden by Suggested — tap to show all" hint.
	const suggestedHiddenCount =
		shouldBuildList && suggestedFilterOn
			? filterTtsModels(
					models,
					{ ...filters, suggestedOnly: false },
					statesById,
					suggestedPredicate,
				).length - filteredModels.length
			: 0;
	const engineGroups = groupModelsByEngine(filteredModels);
	// During an active search, order engines + their voices best-match-first so
	// the closest hit leads (mirrors the STT / OpenRouter pickers).
	const rankedEngineGroups =
		hasSearch && sort === null
			? rankGroupsBySearch(
					engineGroups,
					search,
					ttsSearchRankable,
					(group, items) => ({ ...group, items }),
				)
			: engineGroups;
	// With Suggested ON and NO explicit sort, the all-authors view flattens
	// into a single bang-for-buck-sorted column (best for this machine first).
	// A user-chosen sort key overrides the ordering — but never the hiding or
	// the per-quant badge gating.
	const suggestedFlattenActive =
		suggestedFilterOn && sort === null && getSuggestion !== undefined;
	const allGroups: TtsListGroup[] = suggestedFlattenActive
		? [
				{
					value: TTS_SORTED_GROUP_VALUE,
					items: sortByBangForBuck(filteredModels, getSuggestion),
				},
			]
		: sort === null
			? withTtsFavoritesGroup(rankedEngineGroups, isFavorite)
			: [
					{
						value: TTS_SORTED_GROUP_VALUE,
						items: sortTtsModels(filteredModels, sort),
					},
				];
	// A text query spans ALL authors: it overrides the selected rail so e.g.
	// "piper" still surfaces Piper voices while the Kokoro rail is active.
	// Without this, the rail (engine) filter AND the text query both constrain
	// the list, so searching for a maker not under the current rail yields a
	// confusing empty "No models found". The rail only narrows when idle.
	const groups: TtsListGroup[] =
		hasSearch || sort !== null || activeRailId === ALL_AUTHORS_RAIL_ID
			? allGroups
			: engineGroups.filter((group) => group.value === activeRailId);
	const filtersActive = hasActiveTtsFilters(filters);
	const availableLanguages = shouldBuildList ? collectTtsLanguages(models) : [];
	const availableQuantizations = shouldBuildList
		? collectTtsQuantizations(models)
		: [];
	const railItems = buildRailItems(engineGroups, filteredModels.length);
	const visibleModelCount =
		hasSearch || sort !== null || activeRailId === ALL_AUTHORS_RAIL_ID
			? filteredModels.length
			: groups.reduce((sum, group) => sum + group.items.length, 0);

	const handleSelect: TtsModelChange = (modelId, quantization) => {
		onChange(modelId, quantization);
		// The search is controlled here (so it can span authors), so Base UI's own
		// "clear input on commit" no longer runs — reset it ourselves so a later
		// reopen / inline reuse starts clean. Mirrors the STT picker.
		if (hasSearch) {
			dispatch({ type: "setSearch", search: "" });
		}
	};

	const handleRailClick = (id: string) => {
		// Picking an engine/maker is a "browse this maker" intent — drop any active
		// query or global sort (which would otherwise override the rail, per `groups`
		// above) so the click actually narrows the list to the chosen engine.
		if (hasSearch) {
			dispatch({ type: "setSearch", search: "" });
		}
		if (sort !== null && id !== ALL_AUTHORS_RAIL_ID) {
			dispatch({ type: "setSort", sort: null });
		}
		dispatch({ type: "setActiveRailId", id });
	};

	return (
		<>
			<ModelPicker<TtsModelInfo, TtsModelInfo | null>
				disabled={disabled || isLoading}
				filter={filter}
				filtersLeadingSlot={
					suggestionsAvailable ? (
						<SuggestedFilterChip
							active={filters.suggestedOnly}
							onToggle={() =>
								dispatch({
									type: "setFilters",
									filters: {
										...filters,
										suggestedOnly: !filters.suggestedOnly,
									},
								})
							}
						/>
					) : undefined
				}
				filtersMenuSlot={
					<TtsFiltersMenu
						availableLanguages={availableLanguages}
						availableQuantizations={availableQuantizations}
						filters={filters}
						onFiltersChange={(next) =>
							dispatch({ type: "setFilters", filters: next })
						}
						onSortChange={(next) => dispatch({ type: "setSort", sort: next })}
						showSuggestedFilter={suggestionsAvailable}
						sort={sort}
					/>
				}
				inline={inline}
				inputValue={search}
				onInputValueChange={(next) =>
					dispatch({ type: "setSearch", search: next })
				}
				isItemEqualToValue={(a, b) => a?.id === b?.id}
				isLoading={isLoading}
				items={shouldBuildList ? groups : []}
				itemToStringLabel={(item) => item?.displayName ?? ""}
				list={
					shouldBuildList ? (
						<TtsModelList
							currentQuantization={currentQuantization}
							getDownloadSnapshot={onDownloadSnapshot}
							// Per-quant badge gating: while Suggested is ON, badges outside
							// the fitting set render disabled/greyed.
							getFittingQuants={
								suggestedFilterOn && getSuggestion
									? (modelId: string) =>
											getSuggestion(modelId)?.fittingQuants ?? null
									: undefined
							}
							hasActiveFilters={filtersActive}
							hasSearch={hasSearch}
							isFavorite={isFavorite}
							onDownloadAction={onDownloadAction}
							onRequestDeleteQuant={handleRequestDelete}
							onSelect={handleSelect}
							onShowAllSuggested={() =>
								dispatch({
									type: "setFilters",
									filters: { ...filters, suggestedOnly: false },
								})
							}
							onToggleFavorite={toggleFavorite}
							selectedId={value}
							sort={sort}
							statesById={statesById}
							suggestedFlattenActive={suggestedFlattenActive}
							suggestedHiddenCount={suggestedHiddenCount}
							visibleModelCount={visibleModelCount}
						/>
					) : null
				}
				onOpenChange={openGuard.handleOpenChange}
				onValueChange={(next) => {
					if (next && next.available !== false) {
						const supportsCurrent =
							next.availableQuantizations.includes(currentQuantization);
						const fallback = supportsCurrent
							? undefined
							: (next.availableQuantizations[0] ?? "");
						handleSelect(next.id, fallback);
					}
				}}
				open={effectiveOpen}
				popupHeightClass={popupHeightClass}
				popupRef={(node) => {
					openGuard.setPopupNode(node);
				}}
				popupWidthClass={popupWidthClass}
				searchPlaceholder={t("searchTtsPlaceholder")}
				selectedItemKey={value || undefined}
				sidebarSlot={
					shouldBuildList && railItems.length > 1 ? (
						<GroupRail
							activeId={activeRailId}
							favorites={favoriteAuthors}
							items={railItems}
							onClick={handleRailClick}
							onToggleFavorite={toggleAuthorFavorite}
						/>
					) : undefined
				}
				trigger={
					inline
						? undefined
						: (trigger ?? (
								<DefaultTrigger
									currentQuantization={currentQuantization}
									disabled={disabled || isLoading}
									downloadProgress={triggerDownloadProgress}
									models={models}
									open={open}
									placeholder={placeholder}
									selectedModel={selectedModel ?? undefined}
									state={
										selectedModel ? statesById[selectedModel.id] : undefined
									}
								/>
							))
				}
				value={selectedModel}
			/>
			<TtsDeleteQuantConfirmDialog
				onCancel={() => setPendingDelete(null)}
				onConfirm={handleConfirmDelete}
				pending={pendingDelete}
			/>
		</>
	);
}
