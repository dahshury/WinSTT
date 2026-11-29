import { type ReactNode, Suspense } from "react";
import { useTranslations } from "use-intl";
import { useSettingsStore } from "@/entities/setting";
import { cn } from "@/shared/lib/cn";
import { ResourceWarningDialog } from "@/shared/ui/resource-warning-dialog";
import {
	useEncoderFitGate,
	useEncoderModel,
} from "@/widgets/dictionary-settings";
import {
	AiHandlingSection,
	DictionaryContextControl,
	DictionarySettingsPanel,
	EncoderModelCard,
	SnippetsSettingsPanel,
} from "./settings-panel-loaders";

// Composes the Dictionary + Snippets ("vocabulary") tab. The dictionary works with OR without LLM
// cleanup: the LLM owns it when cleanup is on (and the per-section "AI handling" toggle keeps it),
// otherwise the on-device encoder model does (when the user has it both enabled and downloaded).
// The encoder card carries the master on/off switch — turning it off disables the feature and
// removes the model. When neither path can act, the editing UI is disabled (greyed + inert),
// leaving only the encoder card interactive. Snippets follow the same split: the LLM expands them
// contextually unless the user offloads them to the deterministic fuzzy expander.
export function VocabularyTab(): ReactNode {
	const recordingMode = useSettingsStore(
		(s) => s.settings.general?.recordingMode ?? "ptt",
	);
	const llmCleanupEnabled = useSettingsStore(
		(s) => s.settings.llm?.dictation?.enabled ?? false,
	);
	const encoderEnabled = useSettingsStore(
		(s) => s.settings.general?.encoderDictionaryEnabled ?? true,
	);
	const llmHandlesDictionary = useSettingsStore(
		(s) => s.settings.general?.llmHandlesDictionary ?? true,
	);
	const llmHandlesSnippets = useSettingsStore(
		(s) => s.settings.general?.llmHandlesSnippets ?? true,
	);
	const updateGeneral = useSettingsStore((s) => s.updateGeneralSettings);
	const model = useEncoderModel();
	const fitGate = useEncoderFitGate();
	const applyEncoderToggle = (next: boolean) => {
		// Enable/disable only — the downloaded model stays on disk so re-enabling is instant.
		// Deleting it (to reclaim ~310 MB) is an explicit action via the card's trash button.
		updateGeneral({ encoderDictionaryEnabled: next });
		// Preload + warm immediately on enable so the first dictation is fast; drop it from
		// memory on disable to free the session it was holding. Both no-op if not downloaded.
		if (next) {
			model.preload();
		} else {
			model.unload();
		}
	};
	const handleEncoderToggle = (next: boolean) => {
		// Turning it OFF frees memory — always safe, never gated. Turning it ON
		// loads the ~310 MB encoder session, so gate it against available RAM the
		// same way STT/LLM models are: a critical mismatch surfaces the shared
		// resource-warning dialog before the model is enabled.
		if (next) {
			fitGate.requestEnable(() => applyEncoderToggle(true));
		} else {
			applyEncoderToggle(false);
		}
	};
	const t = useTranslations("dictionary");
	const tModel = useTranslations("model");
	const isListenMode = recordingMode === "listen";
	// The non-LLM path can act only when the feature is on AND the model is present.
	const encoderActive =
		!isListenMode && encoderEnabled && model.state === "present";
	// The LLM owns a section only when cleanup is on AND its per-section toggle keeps it there;
	// offloading a section routes it back to its deterministic path (encoder model / fuzzy expander).
	const llmOwnsDictionary =
		!isListenMode && llmCleanupEnabled && llmHandlesDictionary;
	const dictionaryDisabled =
		isListenMode ||
		(!(llmOwnsDictionary || encoderActive) && model.state !== "loading");
	// Deterministic snippet expansion also runs inside the cleanup pass, so snippets are inert
	// (whichever path expands them) until dictation cleanup is on.
	const snippetsDisabled = isListenMode || !llmCleanupEnabled;
	return (
		<>
			{isListenMode ? (
				<div
					className="mt-8 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2.5 text-foreground-secondary text-sm leading-5"
					role="note"
				>
					{t("unavailableInListen")}
				</div>
			) : null}
			{llmCleanupEnabled ? (
				<Suspense fallback={null}>
					<AiHandlingSection
						llmHandlesDictionary={llmHandlesDictionary}
						llmHandlesSnippets={llmHandlesSnippets}
						onChange={updateGeneral}
					/>
				</Suspense>
			) : null}
			{llmOwnsDictionary ? null : (
				<>
					{/* Without cleanup, matches a section's own top gap so the encoder card sits
					    the same distance below the page header as any first section does. */}
					<div
						className={llmCleanupEnabled || isListenMode ? undefined : "pt-8"}
					>
						<EncoderModelCard
							enabled={encoderEnabled}
							inactiveReason={
								isListenMode ? t("unavailableInListen") : undefined
							}
							model={model}
							onToggle={handleEncoderToggle}
						/>
					</div>
					{/* Below the card: how much context the on-device dictionary reads
					    per word (speed ↔ accuracy). Greyed until the feature is active,
					    since it only affects the non-LLM encoder path. */}
					<DictionaryContextControl
						disabled={!encoderActive}
						disabledTooltip={
							encoderActive
								? undefined
								: isListenMode
									? t("unavailableInListen")
									: t("contextDisabled")
						}
					/>
				</>
			)}
			<div
				className={cn(
					dictionaryDisabled && "settings-dim pointer-events-none select-none",
				)}
				{...(dictionaryDisabled ? { inert: true } : {})}
			>
				<DictionarySettingsPanel />
			</div>
			<div
				className={cn(
					snippetsDisabled && "settings-dim pointer-events-none select-none",
				)}
				{...(snippetsDisabled ? { inert: true } : {})}
			>
				<SnippetsSettingsPanel />
			</div>
			<ResourceWarningDialog
				assessment={fitGate.pendingWarning?.assessment ?? null}
				cancelLabel={tModel("resourceWarning.cancel")}
				candidateName={t("encoderTitle")}
				confirmLabel={tModel("resourceWarning.proceedAnyway")}
				kind="dictation"
				onCancel={fitGate.clearWarning}
				onConfirm={() => {
					const proceed = fitGate.pendingWarning?.proceed;
					fitGate.clearWarning();
					proceed?.();
				}}
				onOpenChange={(open) => {
					if (!open) {
						fitGate.clearWarning();
					}
				}}
				open={fitGate.pendingWarning !== null}
				t={(key, vars) =>
					tModel(`resourceWarning.${key}` as Parameters<typeof tModel>[0], vars)
				}
			/>
		</>
	);
}
