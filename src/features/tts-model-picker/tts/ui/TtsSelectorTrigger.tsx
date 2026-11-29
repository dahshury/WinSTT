"use client";

import { Combobox } from "@base-ui/react/combobox";
import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ComponentPropsWithoutRef, MouseEvent } from "react";
import {
	type TtsModelInfo,
	type TtsModelState,
	useTtsSwapStore,
} from "@/entities/tts-catalog";
import { Button } from "@/shared/ui/button";
import {
	buildSwitchingClassName,
	MODEL_TRIGGER_GLASS_CLASSES,
	SwapSweepBar,
	SwitchingPill,
} from "@/shared/ui/switching-trigger";
import type { TtsTriggerDownloadProgress } from "./tts-model-selector-types";
import {
	TtsDownloadingBody,
	TtsSwitchingBody,
	TtsTriggerBody,
	ttsSwitchingAriaLabel,
} from "./TtsTriggerBodies";
import { useTranslations } from "use-intl";

function TtsTriggerButton({
	buttonProps,
	currentQuantization,
	downloadProgress,
	disabled,
	open,
	placeholder,
	models = [],
	selectedModel,
	state,
}: {
	buttonProps: ComponentPropsWithoutRef<"button">;
	currentQuantization: string;
	downloadProgress: TtsTriggerDownloadProgress | null;
	disabled: boolean;
	open: boolean;
	placeholder: string;
	/** Catalog used to resolve the swap's from/to ids → display names. */
	models?: readonly TtsModelInfo[];
	selectedModel: TtsModelInfo | undefined;
	state: TtsModelState | undefined;
}) {
	const t = useTranslations("modelPicker");
	const swap = useTtsSwapStore((s) => s.active);
	const isSwitching = swap !== null;
	const isDownloadingTarget =
		swap !== null && downloadProgress?.modelId === swap.toModelId;
	const isBackgroundDownload = swap === null && downloadProgress !== null;
	const isDownloading = isDownloadingTarget || isBackgroundDownload;
	const isTriggerActive = isSwitching || isDownloading;
	const downloadTarget = downloadProgress
		? models.find((model) => model.id === downloadProgress.modelId)
		: undefined;
	const reportedPercent =
		downloadProgress && downloadProgress.count >= 2
			? downloadProgress.averagePercent
			: downloadProgress?.percent;
	const ariaLabel = isDownloading
		? `Downloading ${downloadProgress?.count && downloadProgress.count >= 2 ? `${downloadProgress.count} models` : (downloadTarget?.displayName ?? "model")} (${reportedPercent == null ? "starting" : `${reportedPercent} percent`}). Currently selected: ${selectedModel?.displayName ?? "none"}.`
		: swap
			? ttsSwitchingAriaLabel(swap, models)
			: undefined;
	return (
		<Button
			{...buttonProps}
			aria-expanded={open}
			aria-label={ariaLabel}
			className={`${MODEL_TRIGGER_GLASS_CLASSES} ${buildSwitchingClassName(isTriggerActive)}`}
			data-slot="tts-model-selector-trigger"
			data-state={open ? "open" : "closed"}
			data-switching={isTriggerActive}
			disabled={disabled}
			type="button"
		>
			<span
				aria-hidden="true"
				className="pointer-events-none absolute inset-x-3 top-0 h-px bg-gradient-to-r from-transparent via-accent/55 to-transparent opacity-0 transition-opacity duration-200 group-data-[state=open]:opacity-100 group-data-[switching=true]:opacity-100"
			/>
			{isDownloading && downloadProgress ? (
				<TtsDownloadingBody
					currentQuantization={currentQuantization}
					download={downloadProgress}
					models={models}
					placeholder={placeholder}
					selectedModel={selectedModel}
					state={state}
				/>
			) : swap ? (
				<TtsSwitchingBody
					active={swap}
					ariaLabel={ariaLabel}
					models={models}
					selectedModel={selectedModel}
				/>
			) : (
				<TtsTriggerBody
					currentQuantization={currentQuantization}
					placeholder={placeholder}
					selectedModel={selectedModel}
					state={state}
				/>
			)}
			{isTriggerActive ? (
				<SwitchingPill
					label={isDownloading ? t("statusDownloading") : t("statusSwitching")}
					showDot={!isDownloading}
				/>
			) : (
				<HugeiconsIcon
					className="ms-2 size-4 shrink-0 text-foreground-muted transition-[transform,color] duration-200 ease-out group-data-[state=open]:rotate-180 group-data-[state=open]:text-foreground"
					icon={ArrowDown01Icon}
				/>
			)}
			{isTriggerActive ? <SwapSweepBar /> : null}
		</Button>
	);
}

export function DefaultTrigger({
	currentQuantization,
	downloadProgress,
	disabled,
	open,
	placeholder,
	models,
	selectedModel,
	state,
}: {
	currentQuantization: string;
	downloadProgress: TtsTriggerDownloadProgress | null;
	disabled: boolean;
	open: boolean;
	placeholder: string;
	models: readonly TtsModelInfo[];
	selectedModel: TtsModelInfo | undefined;
	state: TtsModelState | undefined;
}) {
	return (
		<Combobox.Trigger
			nativeButton
			render={(p) => (
				<TtsTriggerButton
					buttonProps={p as ComponentPropsWithoutRef<"button">}
					currentQuantization={currentQuantization}
					downloadProgress={downloadProgress}
					disabled={disabled}
					models={models}
					open={open}
					placeholder={placeholder}
					selectedModel={selectedModel}
					state={state}
				/>
			)}
		/>
	);
}

/** Standalone trigger button — same glass-card visual as {@link DefaultTrigger}
 *  but WITHOUT the `Combobox.Trigger` wrapper. For the settings panel, which
 *  opens the detached picker BrowserWindow on click instead of an in-window
 *  popup (mirrors `SttModelSelectorTriggerButton`). */
export function TtsModelSelectorTriggerButton({
	currentQuantization,
	downloadProgress,
	onActivate,
	disabled,
	placeholder,
	models,
	selectedModel,
	state,
}: {
	currentQuantization: string;
	downloadProgress: TtsTriggerDownloadProgress | null;
	onActivate: (event: MouseEvent<HTMLButtonElement>) => void;
	disabled: boolean;
	placeholder: string;
	models: readonly TtsModelInfo[];
	selectedModel: TtsModelInfo | undefined;
	state: TtsModelState | undefined;
}) {
	return (
		<TtsTriggerButton
			buttonProps={{ type: "button", onClick: onActivate }}
			currentQuantization={currentQuantization}
			downloadProgress={downloadProgress}
			disabled={disabled}
			models={models}
			open={false}
			placeholder={placeholder}
			selectedModel={selectedModel}
			state={state}
		/>
	);
}
