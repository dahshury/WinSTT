import { lazy } from "react";

// Import thunks for every lazily-loaded panel module. Declared once so the
// prefetcher can warm the EXACT same dynamic-import chunks that the lazy()
// factories below await. A dynamic import is memoized by module specifier, so
// prefetching a module (on idle, or on tab hover) means the chunk is already in
// the module cache when the tab is clicked — the panel renders immediately
// instead of waiting on a fetch + parse round-trip. The window still opens fast
// because nothing here is imported at module-eval time; prefetch only runs after
// the window is ready (idle) or when the user signals intent (hover/focus).
const loadRecording = () => import("@/widgets/recording-settings");
const loadModel = () => import("@/widgets/model-settings");
const loadShortcuts = () => import("@/widgets/shortcuts-settings");
const loadAppearance = () => import("@/widgets/appearance-settings");
const loadHistory = () => import("@/widgets/transcription-history-settings");
const loadIntegrations = () => import("@/widgets/integrations-settings");
const loadAbout = () => import("@/widgets/about-settings");
const loadTts = () => import("@/widgets/tts-settings");
const loadOllamaManager = () => import("@/widgets/ollama-model-manager");
const loadDictionary = () => import("@/widgets/dictionary-settings");
const loadSnippets = () => import("@/widgets/snippets-settings");
const loadLlm = () => import("@/widgets/llm-settings");
const loadProcessingExtras = () => import("@/widgets/processing-extras");
const loadOutput = () => import("@/widgets/output-settings");

// Per-tab module loaders. Hovering/focusing a sidebar tab warms its chunk(s),
// and the idle prefetch walks every entry so any tab is instant once warm.
const TAB_LOADERS: Record<string, Array<() => Promise<unknown>>> = {
	recording: [loadRecording],
	model: [loadModel],
	processing: [loadLlm, loadProcessingExtras],
	vocabulary: [loadDictionary, loadSnippets],
	output: [loadOutput],
	readAloud: [loadTts],
	shortcuts: [loadShortcuts],
	appearance: [loadAppearance],
	history: [loadHistory],
	integrations: [loadIntegrations],
	about: [loadAbout],
};

export function prefetchSettingsTab(tab: string): void {
	for (const load of TAB_LOADERS[tab] ?? []) {
		void load();
	}
}

// Warm every panel chunk (plus the modal hosts that aren't tied to a tab) once
// the window is idle, so the first click on ANY tab is instant.
export function prefetchAllSettingsPanels(): void {
	for (const tab of Object.keys(TAB_LOADERS)) {
		prefetchSettingsTab(tab);
	}
	void loadOllamaManager();
}

export const RecordingSettingsPanel = lazy(async () => ({
	default: (await loadRecording()).RecordingSettingsPanel,
}));
export const ModelSettingsPanel = lazy(async () => ({
	default: (await loadModel()).ModelSettingsPanel,
}));
export const ShortcutsSettingsPanel = lazy(async () => ({
	default: (await loadShortcuts()).ShortcutsSettingsPanel,
}));
export const AppearanceSettingsPanel = lazy(async () => ({
	default: (await loadAppearance()).AppearanceSettingsPanel,
}));
export const TranscriptionHistoryPanel = lazy(async () => ({
	default: (await loadHistory()).TranscriptionHistoryPanel,
}));
export const IntegrationsSettingsPanel = lazy(async () => ({
	default: (await loadIntegrations()).IntegrationsSettingsPanel,
}));
export const AboutSettingsPanel = lazy(async () => ({
	default: (await loadAbout()).AboutSettingsPanel,
}));
export const TtsModelSection = lazy(async () => ({
	default: (await loadTts()).TtsModelSection,
}));
export const TtsModelPickerHost = lazy(async () => ({
	default: (await loadTts()).TtsModelPickerHost,
}));
export const OllamaModelManagerDialog = lazy(async () => ({
	default: (await loadOllamaManager()).OllamaModelManagerDialog,
}));
export const AiHandlingSection = lazy(async () => ({
	default: (await loadDictionary()).AiHandlingSection,
}));
export const DictionaryContextControl = lazy(async () => ({
	default: (await loadDictionary()).DictionaryContextControl,
}));
export const DictionarySettingsPanel = lazy(async () => ({
	default: (await loadDictionary()).DictionarySettingsPanel,
}));
export const EncoderModelCard = lazy(async () => ({
	default: (await loadDictionary()).EncoderModelCard,
}));
export const SnippetsSettingsPanel = lazy(async () => ({
	default: (await loadSnippets()).SnippetsSettingsPanel,
}));

export const ProcessingTab = lazy(async () => {
	const [{ LlmSettingsPanel }, { ProcessingExtrasPanel }] = await Promise.all([
		loadLlm(),
		loadProcessingExtras(),
	]);
	return {
		default() {
			return (
				<>
					<LlmSettingsPanel />
					<ProcessingExtrasPanel />
				</>
			);
		},
	};
});

export const OutputTab = lazy(async () => {
	const { OutputSettingsPanel, PlaybackSettingsPanel } = await loadOutput();
	return {
		default() {
			return (
				<>
					<PlaybackSettingsPanel />
					<OutputSettingsPanel />
				</>
			);
		},
	};
});
