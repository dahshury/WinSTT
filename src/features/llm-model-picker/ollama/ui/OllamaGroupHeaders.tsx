"use client";
import { ArrowUpDownIcon, StarIcon } from "@hugeicons/core-free-icons";
import { FAVORITES_GROUP_VALUE } from "@/shared/ui/model-picker/core/favorites";
import {
	GroupHeader,
	NeutralHeaderIcon,
} from "@/shared/ui/model-picker/core/model-card/GroupHeader";
import { getOllamaPublisherBySlug } from "../lib/family-helpers";
import {
	OLLAMA_SORT_HEADER_LABEL,
	type OllamaSortKey,
} from "../lib/sort-state";
import { OllamaMakerIcon } from "./OllamaModelChips";
import { useTranslations } from "use-intl";

// Shared synthetic-group value so the Favorites rail tile, the group header's
// `data-rail-section`, and the click-to-jump all use the same id across pickers.
const FAVORITES_RAIL_ID = FAVORITES_GROUP_VALUE;
const SORTED_RAIL_ID = "__sorted__";
/** The dim middot count suffix shown after a section label — `· 3 models`. */
function countSubtitle(count: number): string {
	return `· ${count === 1 ? "1 model" : `${count} models`}`;
}

export function PublisherGroupHeader({
	publisherSlug,
	count,
}: {
	count: number;
	publisherSlug: string;
}) {
	const publisher = getOllamaPublisherBySlug(publisherSlug);
	return (
		<GroupHeader
			data-rail-section={publisherSlug}
			icon={<OllamaMakerIcon slug={publisher.slug} />}
			label={publisher.label}
			subtitle={countSubtitle(count)}
		/>
	);
}

export function FavoritesGroupHeader({ count }: { count: number }) {
	const t = useTranslations("modelPicker");
	return (
		<GroupHeader
			data-rail-section={FAVORITES_RAIL_ID}
			icon={<NeutralHeaderIcon icon={StarIcon} tone="favorites" />}
			label={t("favorites")}
			subtitle={countSubtitle(count)}
		/>
	);
}

/**
 * Header for the synthetic flat "Sorted" group shown while a sort is active.
 * Same shared {@link GroupHeader} chrome as the other sections but maker-agnostic,
 * and it spells out the active dimension + direction, e.g. "Sorted · Size ·
 * smallest first". Mirrors the STT picker's `SortedLabel`.
 */
export function SortedGroupHeader({
	count,
	sortKey,
}: {
	count: number;
	sortKey: OllamaSortKey;
}) {
	const t = useTranslations("modelPicker");
	return (
		<GroupHeader
			data-rail-section={SORTED_RAIL_ID}
			icon={<NeutralHeaderIcon icon={ArrowUpDownIcon} />}
			label={t("sorted")}
			subtitle={`· ${OLLAMA_SORT_HEADER_LABEL[sortKey]} · ${count === 1 ? "1 model" : `${count} models`}`}
		/>
	);
}
