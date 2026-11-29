"use client";
import {
	BinaryCodeIcon,
	Copy01Icon,
	GlobeIcon,
	HardDriveDownloadIcon,
	UserMultiple02Icon,
} from "@hugeicons/core-free-icons";
import { useTranslations } from "use-intl";
import type {
	TtsModelInfo,
	TtsModelState,
	TtsSwapTransition,
} from "@/entities/tts-catalog";
import type { ModelPickerTranslateFn } from "@/shared/i18n/translation-types";
import { formatBytes } from "@/shared/lib/format-bytes";
import { ModelSpecHoverCard } from "@/shared/ui/model-spec-card";
import { PulseDot } from "@/shared/ui/pulse-dot";
import {
	SwitchingFromToRow,
	SwitchingQuantBadge,
} from "@/shared/ui/switching-trigger";
import { publicAsset } from "@/shared/lib/public-asset";
import {
	cloningLabel,
	getEngineConfig,
	getEngineLabel,
	getEngineLogoSrc,
	ttsLanguageMeta,
} from "@/entities/tts-catalog";
import { buildTtsSpec } from "../lib/build-tts-spec";
import { AuthorBadge } from "@/shared/ui/model-picker/ui/AuthorBadge";
import {
	SelectedModelSummary,
	type SelectedModelMetaItem,
} from "@/shared/ui/model-picker/ui/SelectedModelSummary";
import type {
	TtsModelSelectorProps,
	TtsTriggerDownloadProgress,
} from "./tts-model-selector-types";

/** The connected spec badge for the closed TTS trigger — the TTS analogue of the
 *  STT / Ollama meta: capability glyphs (multilingual, voice cloning) lead as
 *  icon-only segments, then the numeric facts (voices · quant · size). Voices is
 *  the TTS-distinctive count that stands in for the STT picker's parameter chip. */
function selectedTtsMeta(
	model: TtsModelInfo,
	currentQuantization: string,
	state: TtsModelState | undefined,
	t: ModelPickerTranslateFn,
): SelectedModelMetaItem[] {
	const effectiveQuant =
		currentQuantization === ""
			? (state?.effectiveQuantization ?? model.availableQuantizations[0] ?? "")
			: currentQuantization;
	const bytes =
		model.sizeBytesByQuantization[effectiveQuant] ??
		model.sizeBytesByQuantization[currentQuantization] ??
		state?.estimatedBytes ??
		null;
	const sizeLabel = bytes && bytes > 0 ? formatBytes(bytes) : null;
	const items: SelectedModelMetaItem[] = [];
	if (model.languages.length > 1) {
		items.push({
			key: "multilingual",
			label: "",
			icon: GlobeIcon,
			tone: "teal",
			title: "Multilingual",
			description: ttsLanguageMeta(model.languages).tooltip,
		});
	}
	const cloning = cloningLabel(model, t);
	if (cloning) {
		items.push({
			key: "cloning",
			label: "",
			icon: Copy01Icon,
			tone: "accent",
			title: cloning.label,
			description: cloning.tooltip,
		});
	}
	const voiceLabel =
		model.numVoices === 1 ? "1 voice" : `${model.numVoices} voices`;
	items.push({
		key: "voices",
		label: voiceLabel,
		icon: UserMultiple02Icon,
		title: "Voices",
		description: `${voiceLabel} bundled with this model`,
	});
	items.push({
		key: "quant",
		label: effectiveQuant === "" ? "Auto" : effectiveQuant.toUpperCase(),
		icon: BinaryCodeIcon,
		tone: "warning",
		title: "Selected quantization",
	});
	if (sizeLabel) {
		items.push({
			key: "size",
			label: sizeLabel,
			icon: HardDriveDownloadIcon,
			tone: "success",
			title: "Download size",
			description: `Download size: ${sizeLabel}`,
		});
	}
	return items;
}

/** TTS quant label for the switching badge — mirrors the selected-model meta
 *  chip (`"" → Auto`, else upper-cased). */
function ttsQuantLabel(quant: string): string {
	return quant === "" ? "Auto" : quant.toUpperCase();
}

/** Engine/maker chip — the same {@link AuthorBadge} the selected summary uses. */
function TtsEngineChip({
	engine,
	muted = false,
}: {
	engine: TtsModelInfo["engine"];
	muted?: boolean;
}) {
	const logo = getEngineLogoSrc(engine);
	return (
		<AuthorBadge
			icon={getEngineConfig(engine).icon}
			label={getEngineLabel(engine)}
			logoSrc={logo ? publicAsset(logo) : null}
			muted={muted}
		/>
	);
}

/** Engine chip + name slot used inside `SwitchingFromToRow`. Dim + struck on the
 *  `from` leg, accent-emphasized on the `to` leg — mirrors the STT trigger. */
function TtsSwitchingLabel({
	displayName,
	engine,
	side,
}: {
	displayName: string;
	engine: TtsModelInfo["engine"] | undefined;
	side: "from" | "to";
}) {
	const nameClass =
		side === "from"
			? "min-w-0 max-w-[8rem] truncate font-medium text-body text-foreground-dim leading-tight tracking-tight line-through decoration-foreground-dim/40"
			: "min-w-0 truncate font-semibold text-accent text-body leading-tight tracking-tight";
	return (
		<>
			{engine ? (
				<TtsEngineChip engine={engine} muted={side === "from"} />
			) : null}
			<span className={nameClass}>{displayName}</span>
		</>
	);
}

/** The in-flight swap row for the TTS trigger. A pure precision swap (same model
 *  on both legs) collapses to `model · FP16 → INT4`; a model change shows the
 *  `from → to` model row with the target precision appended. */
export function TtsSwitchingBody({
	active,
	ariaLabel,
	models,
	selectedModel,
}: {
	active: TtsSwapTransition;
	ariaLabel: string | undefined;
	models: readonly TtsModelInfo[];
	selectedModel: TtsModelInfo | undefined;
}) {
	const toModel =
		models.find((m) => m.id === active.toModelId) ?? selectedModel;
	const fromModel = active.fromModelId
		? models.find((m) => m.id === active.fromModelId)
		: undefined;
	const sameModel = active.fromModelId === active.toModelId;
	const quantBadge =
		active.toQuant === null ? null : (
			<SwitchingQuantBadge
				from={
					active.fromQuant === null
						? undefined
						: ttsQuantLabel(active.fromQuant)
				}
				to={ttsQuantLabel(active.toQuant)}
			/>
		);
	// Pure precision swap → model once + the precision transition.
	if (sameModel && quantBadge && toModel) {
		return (
			<output
				aria-label={ariaLabel}
				aria-live="polite"
				className="flex min-w-0 flex-1 items-center gap-1.5"
				data-slot="tts-switching-quant"
			>
				<TtsEngineChip engine={toModel.engine} />
				<span className="min-w-0 truncate font-semibold text-body text-foreground leading-tight tracking-tight">
					{toModel.displayName}
				</span>
				<PulseDot className="size-2.5 shrink-0 text-accent" />
				{quantBadge}
			</output>
		);
	}
	return (
		<SwitchingFromToRow
			ariaLabel={ariaLabel}
			from={
				fromModel ? (
					<TtsSwitchingLabel
						displayName={fromModel.displayName}
						engine={fromModel.engine}
						side="from"
					/>
				) : undefined
			}
			to={
				<span className="flex min-w-0 items-center gap-1.5">
					<TtsSwitchingLabel
						displayName={toModel?.displayName ?? active.toModelId}
						engine={toModel?.engine}
						side="to"
					/>
					{active.toQuant === null ? null : (
						<SwitchingQuantBadge to={ttsQuantLabel(active.toQuant)} />
					)}
				</span>
			}
		/>
	);
}

export function ttsSwitchingAriaLabel(
	active: TtsSwapTransition,
	models: readonly TtsModelInfo[],
): string {
	const toName =
		models.find((m) => m.id === active.toModelId)?.displayName ??
		active.toModelId;
	if (active.fromModelId === active.toModelId && active.toQuant !== null) {
		const from =
			active.fromQuant === null
				? ""
				: ` from ${ttsQuantLabel(active.fromQuant)}`;
		return `Switching ${toName} precision${from} to ${ttsQuantLabel(active.toQuant)}`;
	}
	const quant =
		active.toQuant === null ? "" : ` at ${ttsQuantLabel(active.toQuant)}`;
	return `Switching to ${toName}${quant}`;
}

/** Default glass-card-ish trigger — engine chip + display name + the connected
 *  spec badge (right-aligned), sharing the STT / Ollama badge strategy. During a
 *  model / precision swap it flips to the shared switching view (from → to +
 *  `FP16 → INT4` badge), matching the STT and Ollama triggers. */
export function TtsTriggerBody({
	selectedModel,
	placeholder,
	currentQuantization,
	state,
}: {
	currentQuantization: string;
	placeholder: string;
	selectedModel: TtsModelInfo | undefined;
	state: TtsModelState | undefined;
}) {
	const t = useTranslations("modelPicker");
	if (!selectedModel) {
		return (
			<span className="font-medium text-body text-foreground-muted italic tracking-tight">
				{placeholder}
			</span>
		);
	}
	const engineLogo = getEngineLogoSrc(selectedModel.engine);
	return (
		<ModelSpecHoverCard spec={buildTtsSpec(selectedModel, t)}>
			<div className="flex min-w-0 flex-1">
				<SelectedModelSummary
					leading={
						<AuthorBadge
							icon={getEngineConfig(selectedModel.engine).icon}
							label={getEngineLabel(selectedModel.engine)}
							logoSrc={engineLogo ? publicAsset(engineLogo) : null}
						/>
					}
					meta={selectedTtsMeta(selectedModel, currentQuantization, state, t)}
					metaPlacement="right"
					name={{
						full: selectedModel.displayName,
						main: selectedModel.displayName,
					}}
				/>
			</div>
		</ModelSpecHoverCard>
	);
}

/** Collapse the per-quant badge snapshots into the single status surface in the
 * closed selector. This deliberately mirrors the STT trigger's aggregate view:
 * one download names its model, while concurrent downloads show a count and
 * their mean progress. */
export function summarizeTtsDownloads(
	models: readonly TtsModelInfo[],
	getSnapshot: TtsModelSelectorProps["onDownloadSnapshot"],
): TtsTriggerDownloadProgress | null {
	if (!getSnapshot) {
		return null;
	}
	const active: Array<{ modelId: string; percent: number | null }> = [];
	for (const model of models) {
		for (const quant of model.availableQuantizations) {
			const snapshot = getSnapshot(model.id, quant);
			if (snapshot) {
				active.push({ modelId: model.id, percent: snapshot.progress });
			}
		}
	}
	const primary = active[0];
	if (!primary) {
		return null;
	}
	const knownPercents = active.flatMap(({ percent }) =>
		percent === null ? [] : [percent],
	);
	return {
		modelId: primary.modelId,
		percent: primary.percent,
		count: active.length,
		averagePercent:
			knownPercents.length === active.length
				? Math.round(
						knownPercents.reduce((sum, percent) => sum + percent, 0) /
							knownPercents.length,
					)
				: null,
	};
}

export function TtsDownloadingBody({
	currentQuantization,
	download,
	models,
	placeholder,
	selectedModel,
	state,
}: {
	currentQuantization: string;
	download: TtsTriggerDownloadProgress;
	models: readonly TtsModelInfo[];
	placeholder: string;
	selectedModel: TtsModelInfo | undefined;
	state: TtsModelState | undefined;
}) {
	const target = models.find((model) => model.id === download.modelId);
	const multi = download.count >= 2;
	const targetLabel = multi
		? `${download.count} downloads`
		: (target?.displayName ?? "model");
	const percent = multi ? download.averagePercent : download.percent;
	return (
		<output
			aria-live="polite"
			className="flex min-w-0 flex-1 items-center gap-2"
			data-slot="tts-downloading-body"
		>
			<TtsTriggerBody
				currentQuantization={currentQuantization}
				placeholder={placeholder}
				selectedModel={selectedModel}
				state={state}
			/>
			<span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-surface-secondary/60 px-2 py-0.5 font-medium text-[10px] text-foreground-secondary leading-none">
				<PulseDot className="size-1.5 text-accent" />
				<span className="truncate">↓ {targetLabel}</span>
				<span className="font-mono text-foreground tabular-nums">
					{percent === null ? "Starting…" : `${percent}%`}
				</span>
			</span>
		</output>
	);
}
