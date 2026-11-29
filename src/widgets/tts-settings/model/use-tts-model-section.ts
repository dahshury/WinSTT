import { useTranslations } from "use-intl";
import {
	DEFAULT_SETTINGS,
	useSettingsStore,
	useSettingsTabStore,
} from "@/entities/setting";
import {
	useTtsCatalogStore,
	useTtsModelStateStore,
	useTtsSwapStore,
} from "@/entities/tts-catalog";
import {
	defaultVoiceForTtsModel,
	resolveTtsModelSelectionPatch,
	useTtsModelDownloads,
} from "@/features/tts-model-picker";
import { openModelPickerAtRect } from "@/shared/api/model-picker-window";
import {
	ttsCancel,
	ttsCloudPreview,
	ttsGenerateVoiceDesignPrompt,
	ttsOpenRouterPreview,
	ttsSpeak,
} from "@/shared/api/ipc-client";
import { clampTtsSpeed } from "@/shared/config/tts-speed";
import { deriveCloudGate } from "../lib/cloud-gate";
import { isAuthoredVoice, isCloneClipPath } from "../lib/clone-voice";
import { deriveInlineTagsGate } from "../lib/inline-tags-gate";
import { isPostProcessingReady } from "../lib/post-processing-gate";
import { demoSentenceForLang, deriveLanguage } from "../lib/voice-demo-text";
import {
	buildLanguageGroups,
	buildStyleVoiceGroups,
	buildVoiceGroups,
	resolveSupertonicLanguage,
	SUPERTONIC_MODEL_ID,
} from "../lib/voice-groups";
import { useCloudTtsVoices } from "./use-cloud-tts-voices";
import { useTtsDownloadProgress } from "./use-tts-download-progress";
import {
	isTtsModelCached,
	pickCachedTtsModel,
	useTtsInstallGate,
} from "./use-tts-install-gate";
import { useTtsEnabledReconciler } from "./use-tts-enabled-reconciler";
import { useTtsEnableControls } from "./use-tts-enable-controls";
import { useTtsPlayback } from "./use-tts-playback";
import { useTtsReferenceVoice } from "./use-tts-reference-voice";
import { useTtsVoiceCatalog } from "./use-tts-voice-catalog";
/**
 * Owns the full TTS-model-section state machine — source/install/preview/enable
 * derivation plus every handler — leaving `TtsModelSection.tsx` as pure JSX
 * composition (mirrors how `model-settings` splits its `use-*` hooks). The
 * return shape is intentionally flat: the JSX reads it field-by-field.
 */
export function useTtsModelSection() {
	const t = useTranslations("tts");
	const tIntegrations = useTranslations("integrations");
	const tts = useSettingsStore((s) => s.settings.tts);
	const update = useSettingsStore((s) => s.updateTtsSettings);
	const integrations = useSettingsStore((s) => s.settings.integrations);
	const openrouterKey = useSettingsStore(
		(s) => s.settings.llm.openrouterApiKey,
	);
	const llmDictation = useSettingsStore((s) => s.settings.llm.dictation);
	const goToIntegrations = useSettingsTabStore((s) => s.setActiveTab);

	const elevenVerified =
		integrations.elevenlabs.apiKey.trim().length > 0 &&
		integrations.elevenlabs.verified === true;
	const cloud = useCloudTtsVoices(elevenVerified);
	const { cloudAllowed: elevenCloudAllowed, noVoiceAccess } = deriveCloudGate(
		elevenVerified,
		cloud,
	);
	const openrouterConfigured = openrouterKey.trim().length > 0;
	// Gate for every LLM-assisted voice affordance in this tab. There is no
	// master post-processing switch — the feature runs iff its own `enabled` is
	// true AND a model is configured.
	const postProcessingReady = isPostProcessingReady({
		dictation: llmDictation,
		openrouterApiKey: openrouterKey,
	});
	const cloudAllowed = elevenCloudAllowed || openrouterConfigured;
	const effectiveSource: "local" | "cloud" =
		tts?.source === "cloud" && cloudAllowed ? "cloud" : "local";
	const isCloud = effectiveSource === "cloud";

	const {
		installPhase,
		installError,
		handleEnabledToggle: handleLocalEnabledToggle,
		markWarmupPending,
		retryInstall,
	} = useTtsInstallGate();

	const enabled = tts?.enabled ?? false;
	const model = tts?.model ?? DEFAULT_SETTINGS.tts.model;
	const voice = tts?.voice ?? "af_heart";
	const lang = tts?.lang ?? DEFAULT_SETTINGS.tts.lang;
	const speed = tts?.speed ?? DEFAULT_SETTINGS.tts.speed;
	const hotkey = tts?.hotkey ?? "";

	const ttsModels = useTtsCatalogStore((s) => s.models);
	const ttsStatesById = useTtsModelStateStore((s) => s.statesById);
	const ttsStatesLoaded = useTtsModelStateStore((s) => s.isLoaded);
	const {
		getSnapshot: getTtsDownloadSnapshot,
		onDownloadAction: onTtsDownloadAction,
	} = useTtsModelDownloads();
	const currentTtsQuant = ttsStatesById[model]?.effectiveQuantization ?? "";
	const selectedModelInfo = useTtsCatalogStore((s) => s.getModel(model));
	const voiceDefault = defaultVoiceForTtsModel(selectedModelInfo, model);
	const selectedLocalModelCached = isTtsModelCached(ttsStatesById[model]);
	const cachedLocalModel = ttsStatesLoaded
		? pickCachedTtsModel(ttsModels, ttsStatesById)
		: null;
	const isCloningModel = (selectedModelInfo?.cloning ?? "none") !== "none";
	// Cloning models that use the reference-clip TRANSCRIPT (OmniVoice, Audio8, Qwen3-TTS
	// Base) — the UI collects it
	// (auto-transcribed with the selected STT model into an editable field).
	const needsRefText =
		selectedModelInfo?.cloning === "zero_shot_audio_transcript";
	// Rows with NO unconditioned voice (Audio8): synthesis errors until a clip —
	// and its transcript — exist, so the clone field warns instead of implying the
	// model is ready. Read from the catalog rather than derived: `numVoices === 1`
	// is a sentinel shared with rows that DO ship a bundled voice (OmniVoice,
	// Chatterbox), so deriving it would warn on models that work fine.
	const requiresReferenceClip =
		selectedModelInfo?.requiresReferenceClip === true;
	// Voice-design models (Qwen3-TTS-VoiceDesign) don't pick from a voice bank —
	// the voice is *described* by a free-text prompt stored (overloaded) in
	// `settings.tts.voice`, exactly like cloning overloads it with a ref-audio
	// path. An empty prompt is the valid default (the model's built-in voice).
	const isVoiceDesignModel = selectedModelInfo?.voiceDesign === true;
	// Character budget for that prompt. Comes from the catalog row so the number
	// is decided once, in `catalog.rs`, and never re-typed in the UI. `0` on any
	// non-voice-design row (and on servers predating the field) = "no cap known".
	const voiceDesignMaxChars = selectedModelInfo?.voiceDesignMaxChars ?? 0;
	// A row that takes a style instruction ALONGSIDE its voice, rather than instead
	// of it (OmniVoice's `<|instruct_start|>` span). These rows clone, so the prompt
	// editor is an EXTRA field over `tts.voiceInstruct` and does not displace the
	// clone control the way `voiceDesign` displaces the voice dropdown.
	const isVoiceInstructModel = selectedModelInfo?.voiceInstruct === true;
	const voiceInstruct = tts?.voiceInstruct ?? "";
	// Longest reference clip this engine accepts, straight from its catalog row —
	// the backend trims to exactly this number, so quoting anything else in the UI
	// would be a second, drifting definition of the cap. `0` = the server didn't
	// say, so no cap is quoted at all.
	const maxRefClipSecs = selectedModelInfo?.maxRefClipSecs ?? 0;
	// Inline paralinguistic tags: the read-aloud text is annotated by the
	// post-processing LLM before synthesis. The vocabulary AND the delimiters are
	// catalog facts (`tags` / `tagSyntax`), so the row only exists for the engines
	// that actually ship one — and it needs the same post-processing pipeline as
	// the voice-design generator, hence the shared gate rather than a second
	// derivation of it.
	const inlineTagsGate = deriveInlineTagsGate({
		cloud: isCloud,
		model: selectedModelInfo,
		postProcessingReady,
	});
	const inlineTagsEnabled = tts?.inlineTags ?? DEFAULT_SETTINGS.tts.inlineTags;
	// A cloning model's `voice` legitimately holds a clip PATH, which is never in
	// the engine's voice catalog. Tell the catalog hook to leave it alone so its
	// stale-voice self-heal can't wipe the clip on the next refetch. A leftover
	// preset id from a previous model (`af_heart`) is NOT a path and is still
	// healed to a real preset.
	const voiceIsClipPath = isCloningModel && isCloneClipPath(voice);
	// The heal must skip the voice-design prompt for the same reason. Its catalog
	// row DOES return a voice (a single entry whose id is the empty string), so
	// without this the authored prompt is "healed" to `""` on every remount.
	const voiceIsAuthored = isAuthoredVoice({
		isCloningModel,
		isVoiceDesignModel,
		voice,
	});
	const catalog = useTtsVoiceCatalog(
		enabled,
		model,
		voice,
		update,
		voiceIsAuthored,
	);
	const isSupertonicModel =
		selectedModelInfo?.engine === "supertonic" || model === SUPERTONIC_MODEL_ID;
	// Engines whose every voice speaks every catalog language (Supertonic,
	// Magpie) pick the speech language on its own axis, not through the voice.
	const hasLanguageAxis =
		isSupertonicModel || selectedModelInfo?.engine === "magpie";
	const supertonicLanguage = hasLanguageAxis
		? resolveSupertonicLanguage(lang, catalog)
		: lang;
	const effectiveSpeed = isSupertonicModel
		? clampTtsSpeed(SUPERTONIC_MODEL_ID, speed)
		: speed;

	// Reconcile a hydrated-but-stale `enabled: true` — extracted hook so the
	// verify-before-punish behavior (the TTS toggle on→off→on flicker fix) is
	// unit-testable against the real stores.
	useTtsEnabledReconciler({
		cloudAllowed,
		enabled,
		installPhase,
		isCloud,
		model,
		models: ttsModels,
		statesById: ttsStatesById,
		statesLoaded: ttsStatesLoaded,
		update,
	});

	const {
		applySavedVoice,
		clearClipReport,
		cloneBusy,
		cloneError,
		cloneRefText,
		discardVoice,
		effectiveMaxRefSecs,
		handleBrowseReferenceClips,
		handleCloneRefTextChange,
		handleSetReferenceClips,
		liveSavedVoice,
		overwriteSavedVoice,
		referenceClip,
	} = useTtsReferenceVoice({
		catalog,
		enabled,
		isCloningModel,
		isVoiceDesignModel,
		maxRefClipSecs,
		model,
		needsRefText,
		t,
		tts,
		update,
		voice,
		voiceIsClipPath,
	});

	const handleModelChange = (nextModel: string, quant?: string): void => {
		const modelChanged = nextModel !== model;
		const quantChanged = quant !== undefined && quant !== currentTtsQuant;
		if (!(modelChanged || quantChanged)) {
			return;
		}
		// Optimistically open the swap indicator on the trigger BEFORE persisting so
		// the transition shows immediately; the backend confirms/clears it via
		// `tts:install-status`. Only while a LOCAL engine is actually wanted — a
		// cloud voice or a disabled feature triggers no engine rebuild.
		if (enabled && !isCloud) {
			useTtsSwapStore.getState().begin({
				fromModelId: model,
				toModelId: nextModel,
				fromQuant: quantChanged ? currentTtsQuant : null,
				toQuant: quantChanged ? (quant ?? null) : null,
			});
		}
		if (modelChanged) {
			update(resolveTtsModelSelectionPatch(nextModel, ttsModels, speed, quant));
		} else if (quant !== undefined) {
			update({ quantization: quant });
		}
	};

	const {
		playback,
		isLoading,
		isSpeaking,
		previewVoiceId,
		setPreviewVoiceId,
		errorReason,
	} = useTtsPlayback();

	const downloadProgress = useTtsDownloadProgress(installPhase);
	const voiceGroups = hasLanguageAxis
		? buildStyleVoiceGroups(catalog)
		: buildVoiceGroups(catalog);
	// A cloning engine's own voices (the "default" sentinel) — offered
	// as a flat list beside the clip card, since the clip overrides them.
	const clonePresetOptions = catalog.voices.map((v) => ({
		id: v.id,
		label: v.label,
	}));
	// A voice-design row's ready-made prompts (Maya1's voice descriptions): every
	// catalog voice except the empty "default" sentinel, whose `id` IS the prompt.
	const voiceDesignPresets = isVoiceDesignModel
		? catalog.voices
				.filter((v) => v.id.trim().length > 0)
				.map((v) => ({ id: v.id, label: v.label }))
		: [];
	const languageGroups = hasLanguageAxis
		? buildLanguageGroups(catalog, t("language"))
		: undefined;

	const langForVoice = (voiceId: string): string =>
		hasLanguageAxis
			? supertonicLanguage
			: (catalog.voices.find((v) => v.id === voiceId)?.language ??
				deriveLanguage(voiceId));

	const previewVoice = (nextVoiceId: string, previewLang: string): void => {
		ttsCancel();
		setPreviewVoiceId(nextVoiceId);
		ttsSpeak({
			text: demoSentenceForLang(previewLang, t("testVoiceSample")),
			voice: nextVoiceId,
			lang: previewLang,
			speed: effectiveSpeed,
		});
	};

	const previewCloudVoice = (
		nextVoiceId: string,
		previewLang: string,
	): void => {
		const previewUrl = cloud.voices.find(
			(v) => v.id === nextVoiceId,
		)?.previewUrl;
		if (previewUrl) {
			ttsCancel();
			setPreviewVoiceId(nextVoiceId);
			ttsCloudPreview({ previewUrl });
			return;
		}
		if (!cloud.lockedVoiceIds.has(nextVoiceId)) {
			previewVoice(nextVoiceId, previewLang);
		}
	};

	const previewOpenRouterVoice = (modelId: string, voiceId: string): void => {
		ttsCancel();
		setPreviewVoiceId(`openrouter:${modelId}:${voiceId}`);
		ttsOpenRouterPreview({
			model: modelId,
			voice: voiceId,
			speed: tts?.cloud?.speed ?? DEFAULT_SETTINGS.tts.cloud.speed,
		});
	};

	const handleVoiceChange = (nextVoice: string): void => {
		if (isCloningModel) {
			clearClipReport();
			update({ voice: nextVoice });
			return;
		}
		if (hasLanguageAxis) {
			update({ voice: nextVoice, lang: supertonicLanguage });
			previewVoice(nextVoice, supertonicLanguage);
			return;
		}
		const meta = catalog.voices.find((v) => v.id === nextVoice);
		const nextLang = meta?.language ?? deriveLanguage(nextVoice);
		update({ voice: nextVoice, lang: nextLang });
		previewVoice(nextVoice, nextLang);
	};

	// Voice-design prompt is stored (overloaded) in `voice`. Empty is allowed and
	// is the default (the model's built-in voice) — never coerce or reject it.
	const handleVoiceDesignPromptChange = (nextPrompt: string): void => {
		update({ voice: nextPrompt });
	};

	// The instruct is NOT the voice: rows carrying one (OmniVoice) also clone, so
	// `voice` already holds the reference-clip path and the instruction needs its
	// own field. Same editor component, different backing setting.
	const handleVoiceInstructChange = (nextInstruct: string): void => {
		update({ voiceInstruct: nextInstruct });
	};

	// "A Batman-like voice" → a real voice-design instruct, via the configured
	// post-processing LLM. Handed to the dialog ONLY when that pipeline can
	// actually run (`llm.dictation.enabled` + a configured model, exactly the
	// backend's `post_processing_ready`), so the affordance is never a button
	// that exists only to report it can't work. The backend already clips the
	// answer to the model's budget; the field clamps again defensively.
	const generateVoiceDesignPrompt = async (
		description: string,
	): Promise<string> => {
		try {
			return await ttsGenerateVoiceDesignPrompt(description);
		} catch (error) {
			throw error instanceof Error ? error : new Error(String(error));
		}
	};

	const handleInlineTagsChange = (next: boolean): void => {
		update({ inlineTags: next });
	};

	const handleLanguageChange = (nextLang: string): void => {
		update({ lang: nextLang });
	};

	const handleSpeedChange = (next: number): void => {
		update({
			speed: isSupertonicModel
				? clampTtsSpeed(SUPERTONIC_MODEL_ID, next)
				: next,
		});
	};

	const handleSpeedReset = (): void => {
		update({ speed: DEFAULT_SETTINGS.tts.speed });
	};

	const voicePlaceholder =
		catalog.voices.length === 0
			? t("noVoicesYet")
			: isSupertonicModel
				? "10 style voices; choose the speech language separately."
				: hasLanguageAxis
					? "Every voice speaks every language; choose the speech language separately."
					: t("voiceCaption");

	const installing =
		!isCloud && (installPhase !== null || downloadProgress.active);

	const {
		handleCancelInstall,
		handleEnabledToggle,
		handleSourceChange,
		sourceOpts,
		unloadingLocalModel,
	} = useTtsEnableControls({
		cachedLocalModel,
		cloud,
		cloudAllowed,
		elevenVerified,
		enabled,
		goToIntegrations,
		handleLocalEnabledToggle,
		hotkey,
		isCloud,
		markWarmupPending,
		selectedLocalModelCached,
		tIntegrations,
		tts,
		ttsStatesLoaded,
		update,
	});

	return {
		t,
		tIntegrations,
		cloud,
		noVoiceAccess,
		elevenVerified,
		elevenCloudAllowed,
		openrouterConfigured,
		effectiveSource,
		isCloud,
		installError,
		retryInstall,
		enabled,
		model,
		voice,
		voiceDefault,
		supertonicLanguage,
		effectiveSpeed,
		ttsModels,
		ttsStatesById,
		currentTtsQuant,
		getTtsDownloadSnapshot,
		onTtsDownloadAction,
		openDetachedTtsPicker: (rect: DOMRect) =>
			openModelPickerAtRect(rect, { pickerKind: "tts" }),
		isSupertonicModel,
		hasLanguageAxis,
		isCloningModel,
		isVoiceDesignModel,
		voiceDesignMaxChars,
		voiceDesignPresets,
		maxRefClipSecs: effectiveMaxRefSecs,
		referenceClip,
		clonePresetOptions,
		liveSavedVoice,
		applySavedVoice,
		overwriteSavedVoice,
		handleSetReferenceClips,
		handleBrowseReferenceClips,
		discardVoice,
		// `undefined` — not a disabled handler — when post-processing can't run, so
		// the dialog omits the AI affordance entirely rather than rendering it dead.
		generateVoiceDesignPrompt: postProcessingReady
			? generateVoiceDesignPrompt
			: undefined,
		playback,
		isLoading,
		isSpeaking,
		previewVoiceId,
		errorReason,
		downloadProgress,
		voiceGroups,
		languageGroups,
		langForVoice,
		previewVoice,
		previewCloudVoice,
		previewOpenRouterVoice,
		handleModelChange,
		handleVoiceChange,
		handleVoiceDesignPromptChange,
		isVoiceInstructModel,
		voiceInstruct,
		handleVoiceInstructChange,
		// `undefined` — not a disabled row — for every engine without a tag
		// vocabulary, so the tab shows no dead capability the model can't perform.
		inlineTags: inlineTagsGate.supported
			? {
					blockedBy: inlineTagsGate.blockedBy,
					enabled: inlineTagsEnabled,
					onChange: handleInlineTagsChange,
					tagList: inlineTagsGate.tagList,
				}
			: undefined,
		needsRefText,
		requiresReferenceClip,
		cloneRefText,
		cloneBusy,
		cloneError,
		handleCloneRefTextChange,
		handleLanguageChange,
		handleSpeedChange,
		handleSpeedReset,
		voicePlaceholder,
		installing,
		unloadingLocalModel,
		handleCancelInstall,
		handleEnabledToggle,
		handleSourceChange,
		sourceOpts,
	};
}
