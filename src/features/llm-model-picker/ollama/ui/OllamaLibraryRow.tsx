"use client";

import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import type {
	OllamaLibraryHit,
	OllamaLibraryTag,
	OllamaPullProgress,
} from "@/shared/api/models";
import { DownloadProgressBar } from "@/shared/ui/download";
import { PulseDot } from "@/shared/ui/pulse-dot";
import { ModelCard } from "@/shared/ui/model-picker/core/model-card/ModelCard";
import {
	formatOllamaDisplayName,
	getOllamaPublisher,
} from "../lib/family-helpers";
import { familySlugFromName } from "../lib/ollama-description-helpers";
import { InstalledCapabilityBadges, OllamaMakerIcon } from "./OllamaModelChips";
import { LazyQuantShelf } from "./LazyQuantShelf";
import { defaultTagBodyClick } from "./OllamaQuantShelf.helpers";
import type { PausedPullState, QuantShelfDeps } from "./ollama-selector-types";
import { OLLAMA_DOWNLOADING_CARD_CLASSES } from "./ollama-row-classes";

// ── Library section ───────────────────────────────────────────────────

interface LibraryRowProps {
	hit: OllamaLibraryHit;
	installedNames: ReadonlySet<string>;
	isFavorited: boolean;
	onToggleFavorite: (name: string) => void;
	pausedPulls: Readonly<Record<string, PausedPullState>>;
	pulls: Readonly<Record<string, OllamaPullProgress>>;
	/** Quant-shelf deps — the badges replace the old expand-to-see-tags +
	 *  per-tag Pull cluster. The shelf self-fetches the hit's tags on render. */
	shelfDeps: QuantShelfDeps;
	tagsState:
		| {
				error?: string | null;
				isLoading: boolean;
				tags: readonly OllamaLibraryTag[];
		  }
		| undefined;
}

/** Snapshot of how a library hit is represented locally: how many variants
 *  the user has on disk, plus any pull/paused-pull frame keyed under one of
 *  the hit's tags. Lets the row surface progress without forcing the user to
 *  expand it. */
interface LibraryRowStatus {
	activePull: { name: string; progress: OllamaPullProgress } | null;
	installedCount: number;
	pausedPull: { name: string; state: PausedPullState } | null;
}

function deriveLibraryRowStatus(
	hit: OllamaLibraryHit,
	installedNames: ReadonlySet<string>,
	pulls: Readonly<Record<string, OllamaPullProgress>>,
	pausedPulls: Readonly<Record<string, PausedPullState>>,
): LibraryRowStatus {
	const prefix = `${hit.name}:`;
	const matches = (name: string) =>
		name === hit.name || name.startsWith(prefix);

	let installedCount = 0;
	for (const name of installedNames) {
		if (matches(name)) {
			installedCount++;
		}
	}

	let activePull: LibraryRowStatus["activePull"] = null;
	for (const [name, progress] of Object.entries(pulls)) {
		if (matches(name)) {
			activePull = { name, progress };
			break;
		}
	}

	let pausedPull: LibraryRowStatus["pausedPull"] = null;
	for (const [name, state] of Object.entries(pausedPulls)) {
		if (matches(name)) {
			pausedPull = { name, state };
			break;
		}
	}

	return { activePull, installedCount, pausedPull };
}

function libraryRowProgressPercent(status: LibraryRowStatus): number | null {
	if (status.activePull) {
		return Math.round(status.activePull.progress.percent ?? 0);
	}
	if (status.pausedPull) {
		return Math.round(status.pausedPull.state.progress.percent ?? 0);
	}
	return null;
}

function LibraryRowBadges({
	status,
	progressPercent,
}: {
	status: LibraryRowStatus;
	progressPercent: number | null;
}) {
	const t = useTranslations("modelPicker");
	return (
		<>
			{status.installedCount > 0 ? (
				<span className="inline-flex items-center gap-1 rounded-full bg-capability-ready/[0.08] px-1.5 py-px font-medium text-[10px] text-capability-ready/80">
					{"✓ "}
					{t("installedCount", { count: status.installedCount })}
				</span>
			) : null}
			{status.activePull ? (
				<span className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent/10 px-1.5 py-px font-medium text-[10px] text-accent">
					<PulseDot className="size-1.5" />
					{t("downloadingPercent", { percent: progressPercent ?? 0 })}
				</span>
			) : null}
			{!status.activePull && status.pausedPull ? (
				<span className="inline-flex items-center gap-1 rounded-full bg-capability-partial/[0.08] px-1.5 py-px font-medium text-[10px] text-capability-partial/80">
					{t("pausedAtPercent", { percent: progressPercent ?? 0 })}
				</span>
			) : null}
		</>
	);
}

function LibraryRowProgress({
	hit,
	status,
	progressPercent,
}: {
	hit: OllamaLibraryHit;
	status: LibraryRowStatus;
	progressPercent: number | null;
}) {
	if (progressPercent === null) {
		return null;
	}
	const label = status.activePull
		? `${status.activePull.name} · ${progressPercent}%`
		: `${status.pausedPull?.name ?? hit.name} · paused at ${progressPercent}%`;
	return (
		<div className="mt-2">
			<DownloadProgressBar
				label={label}
				percent={progressPercent}
				variant={status.activePull ? "active" : "paused"}
			/>
		</div>
	);
}

function LibraryRowHeader({
	hit,
	isFavorited,
	onToggleFavorite,
	status,
	progressPercent,
	shelf,
	onBodyClick,
}: {
	hit: OllamaLibraryHit;
	isFavorited: boolean;
	/** Card-body click — selects/pulls the hit's recommended (default `:latest`)
	 *  tag. Omitted (no body action) when the default is actively downloading. */
	onBodyClick: (() => void) | undefined;
	onToggleFavorite: (name: string) => void;
	progressPercent: number | null;
	/** The quant shelf — replaces the old expand-to-see-tags chevron. The
	 *  badges ARE the tag list now. */
	shelf: ReactNode;
	status: LibraryRowStatus;
}) {
	const hitDisplayName = formatOllamaDisplayName(hit.name);
	const hitPublisher = getOllamaPublisher(familySlugFromName(hit.name));
	const caps = hit.capabilities ?? [];
	// Demote status badges + capability pills off the name row to the card's
	// subordinate `badges` wrap-row (mirrors RecommendedRow), so the name owns
	// the top line.
	const capabilityBadges =
		caps.length > 0 ? (
			<InstalledCapabilityBadges capabilities={caps} model={hit.name} />
		) : null;
	const hasBadges =
		status.installedCount > 0 ||
		Boolean(status.activePull) ||
		Boolean(status.pausedPull);
	const badges =
		hasBadges || capabilityBadges ? (
			<>
				<LibraryRowBadges progressPercent={progressPercent} status={status} />
				{capabilityBadges}
			</>
		) : undefined;
	return (
		<ModelCard
			as="div"
			badges={badges}
			className={
				status.activePull ? OLLAMA_DOWNLOADING_CARD_CLASSES : undefined
			}
			data-model-id={status.activePull?.name ?? hit.name}
			description={hit.description || undefined}
			favorite={{
				isFavorited,
				label: hitDisplayName,
				onToggle: () => onToggleFavorite(hit.name),
			}}
			makerIcon={<OllamaMakerIcon slug={hitPublisher.slug} />}
			name={hitDisplayName}
			// Card-body click = pull/select the hit's recommended default tag (its
			// bare slug → `:latest`). The per-quant badges keep their explicit clicks.
			onBodyClick={onBodyClick}
			shelf={shelf}
		/>
	);
}

/** The subordinate "pulls · updated" provenance line + download progress,
 *  rendered as PEERS below the library card (the card itself owns name / maker /
 *  badges / description). Indented to align under the card body. */
function LibraryRowFooter({
	hit,
	status,
	progressPercent,
}: {
	hit: OllamaLibraryHit;
	status: LibraryRowStatus;
	progressPercent: number | null;
}) {
	const t = useTranslations("modelPicker");
	const hitPublisher = getOllamaPublisher(familySlugFromName(hit.name));
	return (
		<div className="mt-1 px-2">
			<div className="flex items-center gap-2 text-[10px] text-foreground-muted">
				<span>{t("byPublisher", { publisher: hitPublisher.label })}</span>
				{hit.pulls ? (
					<span>· {t("pullsCount", { count: hit.pulls })}</span>
				) : null}
				{hit.updated ? (
					<span>· {t("updatedAt", { date: hit.updated })}</span>
				) : null}
			</div>
			<LibraryRowProgress
				hit={hit}
				progressPercent={progressPercent}
				status={status}
			/>
		</div>
	);
}

/** The library row's shelf: the quant-badge strip (the tag list, as badges), or
 *  the inline loading / error hint while the hit's sibling tags resolve. The
 *  shelf shows EVERY quant the hit has (a library hit spans all param sizes), so
 *  no param-size filter is applied. */
function LibraryRowShelf({
	hit,
	tagsState,
	shelfDeps,
}: {
	hit: OllamaLibraryHit;
	shelfDeps: QuantShelfDeps;
	tagsState: LibraryRowProps["tagsState"];
}) {
	const t = useTranslations("modelPicker");
	if (tagsState?.isLoading && (tagsState?.tags.length ?? 0) === 0) {
		return (
			<div className="flex items-center gap-2 text-foreground-muted text-xs">
				<PulseDot className="size-2" />
				{t("loadingQuantizations")}
			</div>
		);
	}
	if (tagsState?.error) {
		return (
			<div className="rounded bg-error/10 p-2 text-error text-xs">
				{tagsState.error}
			</div>
		);
	}
	return (
		<LazyQuantShelf
			baseSlug={hit.name}
			deps={shelfDeps}
			paramSize={undefined}
		/>
	);
}

export function LibraryRow({
	hit,
	isFavorited,
	onToggleFavorite,
	tagsState,
	installedNames,
	pulls,
	pausedPulls,
	shelfDeps,
}: LibraryRowProps) {
	const status = deriveLibraryRowStatus(
		hit,
		installedNames,
		pulls,
		pausedPulls,
	);
	const progressPercent = libraryRowProgressPercent(status);
	return (
		<div>
			<LibraryRowHeader
				hit={hit}
				isFavorited={isFavorited}
				onBodyClick={defaultTagBodyClick(shelfDeps, hit.name)}
				onToggleFavorite={onToggleFavorite}
				progressPercent={progressPercent}
				shelf={
					<LibraryRowShelf
						hit={hit}
						shelfDeps={shelfDeps}
						tagsState={tagsState}
					/>
				}
				status={status}
			/>
			<LibraryRowFooter
				hit={hit}
				progressPercent={progressPercent}
				status={status}
			/>
		</div>
	);
}
