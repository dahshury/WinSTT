// Thin wrappers over generated commands used by feature/widget/view code.
// Convention (shared by every `shared/api/ipc/*` module): a command returning a
// `Result` is unwrapped — the data on success, otherwise the backend's error
// value is thrown — so call sites handle failure with try/catch or `.catch`.
// Commands that return plain values pass straight through.
import {
	commands,
	type OnboardingFinishArgs,
	type StoredVoiceLibrary,
} from "@/bindings";
import { unwrapResult } from "../native-boundary";

// ── App lifecycle ────────────────────────────────────────────────────────────
/** Quit without swallowing a rejection (see `windowQuitApp` for log-only). */
export const appQuit = () => commands.appQuit();

// ── Settings reset / transfer ────────────────────────────────────────────────
export const settingsResetDefaults = async () =>
	unwrapResult(await commands.settingsResetDefaults());

export const settingsExportVocabulary = async (kind: string, data: string) =>
	unwrapResult(await commands.settingsExportVocabulary(kind, data));

export const settingsExportFull = async (llmConfigurations: string | null) =>
	unwrapResult(await commands.settingsExportFull(llmConfigurations));

export const settingsImportFull = async () =>
	unwrapResult(await commands.settingsImportFull());

// ── Hotkeys ──────────────────────────────────────────────────────────────────
export const hotkeyChangeBinding = async (id: string, binding: string) =>
	unwrapResult(await commands.hotkeyChangeBinding(id, binding));

export const hotkeyResetBinding = async (id: string) =>
	unwrapResult(await commands.hotkeyResetBinding(id));

// ── Credentials ──────────────────────────────────────────────────────────────
export const cloudVerifyCredential = async (provider: string, apiKey: string) =>
	unwrapResult(await commands.cloudVerifyCredential(provider, apiKey));

// ── Onboarding + OS permissions ──────────────────────────────────────────────
export const onboardingFinish = async (args: OnboardingFinishArgs) =>
	unwrapResult(await commands.onboardingFinish(args));

export const onboardingEnableDictation = async () =>
	unwrapResult(await commands.onboardingEnableDictation());

export const permissionRunPreflight = async () =>
	unwrapResult(await commands.permissionRunPreflight());

export const permissionRequestMicrophone = async () =>
	unwrapResult(await commands.permissionRequestMicrophone());

export const permissionRequestAccessibility = async () =>
	unwrapResult(await commands.permissionRequestAccessibility());

// ── Overlay / recording ──────────────────────────────────────────────────────
export const sttRecordingSnapshot = () => commands.sttRecordingSnapshot();

export const sttSkipPostProcessing = (restoreFocus: boolean) =>
	commands.sttSkipPostProcessing(restoreFocus);

// ── Diagnostics ──────────────────────────────────────────────────────────────
export const diagSetLogStreaming = async (enabled: boolean) =>
	unwrapResult(await commands.diagSetLogStreaming(enabled));

// ── Model-picker window lifecycle ────────────────────────────────────────────
export const windowModelPickerReady = async () =>
	unwrapResult(await commands.windowModelPickerReady());

export const windowModelPickerCloseComplete = async (sequence: number) =>
	unwrapResult(await commands.windowModelPickerCloseComplete(sequence));

// ── Encoder dictionary model ─────────────────────────────────────────────────
export const encoderDictStatus = () => commands.encoderDictStatus();

export const encoderDictDownloadStart = async () =>
	unwrapResult(await commands.encoderDictDownloadStart());

export const encoderDictDownloadPause = async () =>
	unwrapResult(await commands.encoderDictDownloadPause());

export const encoderDictDownloadResume = async () =>
	unwrapResult(await commands.encoderDictDownloadResume());

export const encoderDictDownloadCancel = async () =>
	unwrapResult(await commands.encoderDictDownloadCancel());

export const encoderDictPreload = async () =>
	unwrapResult(await commands.encoderDictPreload());

export const encoderDictUnload = async () =>
	unwrapResult(await commands.encoderDictUnload());

export const encoderDictRemove = async () =>
	unwrapResult(await commands.encoderDictRemove());

// ── History search + post-processing ─────────────────────────────────────────
export const historySearch = async (
	query: string,
	limit: number,
	offset: number,
	kinds: string[],
	dateFrom: number | null,
	dateTo: number | null,
) =>
	unwrapResult(
		await commands.historySearch(query, limit, offset, kinds, dateFrom, dateTo),
	);

export const historyPostProcess = async (id: number, instructions: string) =>
	unwrapResult(await commands.historyPostProcess(id, instructions));

// ── TTS voices + reference clips ─────────────────────────────────────────────
export const ttsListVoices = (modelId: string | null) =>
	commands.ttsListVoices(modelId);

export const ttsGenerateVoiceDesignPrompt = async (description: string) =>
	unwrapResult(await commands.ttsGenerateVoiceDesignPrompt(description));

export const ttsBuildReference = async (paths: string[]) =>
	unwrapResult(await commands.ttsBuildReference(paths));

export const ttsDeleteReferenceClips = async (paths: string[]) =>
	unwrapResult(await commands.ttsDeleteReferenceClips(paths));

export const ttsTranscribeReference = async (path: string) =>
	unwrapResult(await commands.ttsTranscribeReference(path));

export const ttsReadVoiceLibrary = async () =>
	unwrapResult(await commands.ttsReadVoiceLibrary());

export const ttsWriteVoiceLibrary = async (library: StoredVoiceLibrary) =>
	unwrapResult(await commands.ttsWriteVoiceLibrary(library));
