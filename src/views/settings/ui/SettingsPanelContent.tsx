import { InformationCircleIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { type ReactNode, Suspense, useEffect } from "react";
import { useTranslations } from "use-intl";
import {
	type SettingsHydrationStatus,
	useSettingsStore,
} from "@/entities/setting";
import { useLlmModelPickerStore } from "@/features/llm-model-picker";
import {
	AboutSettingsPanel,
	AppearanceSettingsPanel,
	IntegrationsSettingsPanel,
	ModelSettingsPanel,
	OllamaModelManagerDialog,
	OutputTab,
	ProcessingTab,
	RecordingSettingsPanel,
	ShortcutsSettingsPanel,
	TranscriptionHistoryPanel,
	TtsModelSection,
} from "./settings-panel-loaders";
import { VocabularyTab } from "./VocabularyTab";

export function SettingsPanelContent({ tab }: { tab: string }): ReactNode {
	switch (tab) {
		case "recording":
			return <RecordingSettingsPanel />;
		case "model":
			return <ModelSettingsPanel />;
		case "processing":
			return <ProcessingTab />;
		case "vocabulary":
			return <VocabularyTab />;
		case "output":
			return <OutputTab />;
		case "readAloud":
			return <TtsModelSection />;
		case "shortcuts":
			return <ShortcutsSettingsPanel />;
		case "appearance":
			return <AppearanceSettingsPanel />;
		case "history":
			return <TranscriptionHistoryPanel />;
		case "integrations":
			return <IntegrationsSettingsPanel />;
		case "about":
			return <AboutSettingsPanel />;
		default:
			return <RecordingSettingsPanel />;
	}
}

/**
 * Host for the LLM Ollama model-picker modal. The dialog is a widget, so it
 * can't be rendered from the LLM settings *widget* (FSD widget→widget ban) —
 * the LLM panel only drives `useLlmModelPickerStore`, and this view-level host
 * renders the actual modal. On install it commits the model (and `enabled` when
 * the open was a toggle-driven turn-on), so the feature is never enabled
 * without a model.
 */
export function LlmModelPickerHost() {
	const open = useLlmModelPickerStore((s) => s.open);
	const feature = useLlmModelPickerStore((s) => s.feature);
	const close = useLlmModelPickerStore((s) => s.close);
	const commitInstalled = useLlmModelPickerStore((s) => s.commitInstalled);
	const currentModel = useSettingsStore((s) => {
		if (feature === "transforms") {
			return s.settings.llm.transforms.model;
		}
		return feature === "readAloud"
			? s.settings.llm.readAloud.model
			: s.settings.llm.dictation.model;
	});
	if (!open) {
		return null;
	}
	return (
		<Suspense fallback={null}>
			<OllamaModelManagerDialog
				currentModel={currentModel}
				isOpen={open}
				onClose={close}
				onModelInstalled={commitInstalled}
			/>
		</Suspense>
	);
}

/** Mounts only once its sibling lazy panel has resolved (Suspense reveals all
 *  children together), signalling that real tab content is in the DOM — the
 *  reveal gate for the transparent settings window. */
export function PanelMountBeacon({ onMounted }: { onMounted: () => void }) {
	useEffect(() => {
		onMounted();
	}, [onMounted]);
	return null;
}

export function SettingsPanelFallback() {
	return (
		<div
			aria-hidden="true"
			className="min-h-[320px]"
			data-slot="settings-panel-fallback"
		/>
	);
}

export function SettingsHydrationPanel({
	error,
	status,
}: {
	error: string | null;
	status: SettingsHydrationStatus;
}) {
	const common = useTranslations("common");
	const settings = useTranslations("settings");
	const message =
		status === "error" ? (error ?? common("loading")) : common("loading");

	return (
		<div
			aria-live="polite"
			className="flex min-h-[320px] flex-col items-center justify-center gap-2 px-6 text-center text-foreground-secondary"
			role={status === "error" ? "alert" : "status"}
		>
			<HugeiconsIcon icon={InformationCircleIcon} size={22} />
			<div className="font-medium text-foreground">{settings("title")}</div>
			<div className="max-w-md text-sm leading-6">{message}</div>
		</div>
	);
}
