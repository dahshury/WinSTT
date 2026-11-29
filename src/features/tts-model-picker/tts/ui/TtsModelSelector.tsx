"use client";

import type { TtsModelSelectorProps } from "./tts-model-selector-types";
import { summarizeTtsDownloads } from "./TtsTriggerBodies";
import { TtsModelSelectorTriggerButton } from "./TtsSelectorTrigger";
import { TtsModelSelectorPanel } from "./TtsModelSelectorPanel";

export type { TtsModelSelectorProps } from "./tts-model-selector-types";

/** Detached-open mode (settings panel): render only the standalone trigger
 *  button that opens the floating picker window on click; the in-window popup is
 *  fully suppressed. Mirrors `SttModelSelectorDetachedTrigger`. */
function TtsModelSelectorDetachedTrigger({
	models,
	value,
	currentQuantization,
	disabled = false,
	isLoading = false,
	placeholder = "Select a voice model",
	onOpenDetached,
	onDownloadSnapshot,
	statesById,
}: TtsModelSelectorProps) {
	const selectedModel = models.find((m) => m.id === value) ?? null;
	const triggerDownloadProgress = summarizeTtsDownloads(
		models,
		onDownloadSnapshot,
	);
	return (
		<TtsModelSelectorTriggerButton
			currentQuantization={currentQuantization}
			disabled={disabled || isLoading}
			downloadProgress={triggerDownloadProgress}
			models={models}
			onActivate={(event) =>
				onOpenDetached?.(event.currentTarget.getBoundingClientRect())
			}
			placeholder={placeholder}
			selectedModel={selectedModel ?? undefined}
			state={selectedModel ? statesById[selectedModel.id] : undefined}
		/>
	);
}

/**
 * Top-level TTS voice/model picker. When `onOpenDetached` is supplied (and not
 * `inline`), it renders a standalone trigger that opens the detached
 * model-picker window; otherwise it renders the full in-window popup panel.
 */
export function TtsModelSelector(props: TtsModelSelectorProps) {
	if (props.onOpenDetached && !props.inline) {
		return <TtsModelSelectorDetachedTrigger {...props} />;
	}
	return <TtsModelSelectorPanel {...props} />;
}
