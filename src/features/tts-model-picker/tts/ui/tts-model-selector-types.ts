"use client";

import type { ReactNode } from "react";
import type { ModelSuggestion } from "@/entities/model-suggestion";
import type { TtsModelInfo, TtsModelState } from "@/entities/tts-catalog";
import type {
	QuantDownloadAction,
	QuantDownloadSnapshot,
} from "./TtsModelCard";

export type TtsModelChange = (modelId: string, quantization?: string) => void;

export interface TtsTriggerDownloadProgress {
	averagePercent: number | null;
	count: number;
	modelId: string;
	percent: number | null;
}
export interface TtsModelSelectorProps {
	currentQuantization: string;
	disabled?: boolean;
	/** Render as an inline panel (no trigger/popup) that fills its host — used by
	 *  a detached picker window. */
	inline?: boolean;
	isLoading?: boolean;
	models: readonly TtsModelInfo[];
	onChange: TtsModelChange;
	/** When set, the trigger opens a detached picker window (passing its
	 *  on-screen rect) INSTEAD of the in-window popup — used by the settings
	 *  panel so the picker can extend beyond the settings window, the same way
	 *  the STT main picker does. The inline popup is fully suppressed in this
	 *  mode. Ignored when `inline` is set (the detached window renders inline). */
	onOpenDetached?: (rect: DOMRect) => void;
	/** Per-quant delete handler — fired after the user confirms in the
	 *  selector-level alert dialog. When omitted, no trash icon is rendered. */
	onDeleteQuant?: (modelId: string, quantization: string) => void;
	/** Per-quant download action — start / pause / resume / cancel. */
	onDownloadAction?: (
		action: QuantDownloadAction,
		modelId: string,
		quantization: string,
	) => void;
	/** Per-quant download snapshot lookup (active downloads only). */
	onDownloadSnapshot?: (
		modelId: string,
		quantization: string,
	) => QuantDownloadSnapshot | undefined;
	/** Host-computed Suggested verdict per model (spec-based recommender:
	 *  per-quant fit against the cross-modality memory budgets + the language
	 *  DE-RANK). `undefined` = the host has no verdict yet (budgets not
	 *  loaded) or doesn't participate — the Suggested filter is then inert
	 *  and its chip hidden. Threaded the same way as the STT picker's
	 *  `getSuggestion`. */
	getSuggestion?: ((modelId: string) => ModelSuggestion | null) | undefined;
	placeholder?: string;
	popupHeightClass?: string;
	popupWidthClass?: string;
	statesById: Record<string, TtsModelState>;
	/** Replaces the default trigger (e.g. a compact status-bar chip). Must render
	 *  a `Combobox.Trigger` internally. */
	trigger?: ReactNode;
	value: string;
}
