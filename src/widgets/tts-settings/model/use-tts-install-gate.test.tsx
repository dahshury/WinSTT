import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
	emitNativeEvent,
	mockCommand,
	nativeListenerCount,
} from "@test/native";
import { DEFAULT_SETTINGS, useSettingsStore } from "@/entities/setting";
import { useTtsModelStateStore } from "@/entities/tts-catalog";
import { useTtsModelPickerStore } from "@/features/tts-model-picker";
import type {
	TtsInstallFailedPayload,
	TtsInstallPhase,
	TtsInstallStatusPayload,
	TtsModelStateEntry,
} from "@/shared/api/ipc-client";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import {
	buildTtsEnablePatch,
	isTtsModelCached,
	pickCachedTtsModel,
	projectInstallPhase,
	resolveTtsEnabledModelPatch,
	resolveToggleAction,
	useTtsInstallGate,
} from "./use-tts-install-gate";

// ── native boundary surface ────────────────────────────────────────────────
// The hook re-triggers the install through the real `tts_init` command (we
// count calls) and subscribes to three backend events, which the tests
// synthesise as server pings through the native harness.
let initTtsCalls = 0;

const INSTALL_FEEDS = [
	NATIVE_EVENTS.TTS_INSTALL_STATUS,
	NATIVE_EVENTS.TTS_INSTALL_FAILED,
	NATIVE_EVENTS.TTS_MODEL_DOWNLOAD_COMPLETE,
] as const;

function pingStatus(payload: TtsInstallStatusPayload): void {
	emitNativeEvent(NATIVE_EVENTS.TTS_INSTALL_STATUS, payload);
}

function pingFailed(payload: TtsInstallFailedPayload): void {
	emitNativeEvent(NATIVE_EVENTS.TTS_INSTALL_FAILED, payload);
}

function pingComplete(payload: { cancelled: boolean }): void {
	emitNativeEvent(NATIVE_EVENTS.TTS_MODEL_DOWNLOAD_COMPLETE, payload);
}

const TEST_MODEL = "test-voice-model";

function makeState(
	id: string,
	state: "cached" | "partial" | "not_cached",
): TtsModelStateEntry {
	return {
		id,
		effectiveQuantization: "fp32",
		estimatedBytes: 0,
		cacheByQuantization: {
			fp32: {
				state,
				downloadedBytes: 0,
				totalBytes: 0,
				progress: state === "cached" ? 1 : 0,
			},
		},
	};
}

function setModelState(state: "cached" | "partial" | "not_cached"): void {
	useTtsModelStateStore.setState({
		statesById: { [TEST_MODEL]: makeState(TEST_MODEL, state) },
		isLoaded: true,
	});
}

function setTtsHotkey(hotkey: string | undefined): void {
	useSettingsStore.setState({
		settings: {
			...DEFAULT_SETTINGS,
			tts:
				hotkey === undefined
					? ({ model: TEST_MODEL } as never)
					: { ...DEFAULT_SETTINGS.tts, model: TEST_MODEL, hotkey },
		},
		isLoaded: true,
	});
}

function currentTts(): { enabled?: boolean; hotkey?: string } {
	return useSettingsStore.getState().settings.tts as {
		enabled?: boolean;
		hotkey?: string;
	};
}

beforeEach(() => {
	initTtsCalls = 0;
	mockCommand("tts_init", () => {
		initTtsCalls += 1;
		return { ready: false } as never;
	});
	useTtsModelPickerStore.getState().close();
	useTtsModelStateStore.setState({ statesById: {}, isLoaded: false });
	// Start each test from the schema defaults (enabled: false, default hotkey),
	// with the selected model pinned to the test id.
	useSettingsStore.setState({
		settings: {
			...DEFAULT_SETTINGS,
			tts: { ...DEFAULT_SETTINGS.tts, model: TEST_MODEL },
		},
		isLoaded: true,
	});
});

afterEach(() => {
	cleanup();
});

// ── Pure helpers ─────────────────────────────────────────────────────────────
describe("projectInstallPhase", () => {
	test("'ready' collapses to null (idle)", () => {
		expect(projectInstallPhase("ready")).toBeNull();
	});

	test("'engine' / 'model' / 'unknown' pass through unchanged", () => {
		expect(projectInstallPhase("engine")).toBe("engine");
		expect(projectInstallPhase("model")).toBe("model");
		expect(projectInstallPhase("unknown")).toBe("unknown");
	});
});

describe("isTtsModelCached", () => {
	test("undefined state → not cached", () => {
		expect(isTtsModelCached(undefined)).toBe(false);
	});

	test("a fully-cached quant → cached", () => {
		expect(isTtsModelCached(makeState(TEST_MODEL, "cached"))).toBe(true);
	});

	test("only a partial quant → not cached (must finish downloading)", () => {
		expect(isTtsModelCached(makeState(TEST_MODEL, "partial"))).toBe(false);
	});

	test("not-cached quant → not cached", () => {
		expect(isTtsModelCached(makeState(TEST_MODEL, "not_cached"))).toBe(false);
	});
});

describe("pickCachedTtsModel", () => {
	test("returns the first model with a cached quantization", () => {
		expect(
			pickCachedTtsModel([{ id: "uncached" }, { id: "cached" }], {
				uncached: makeState("uncached", "not_cached"),
				cached: makeState("cached", "cached"),
			}),
		).toBe("cached");
	});

	test("returns null when no model is cached", () => {
		expect(
			pickCachedTtsModel([{ id: "a" }, { id: "b" }], {
				a: makeState("a", "not_cached"),
				b: makeState("b", "partial"),
			}),
		).toBeNull();
	});
});

describe("resolveTtsEnabledModelPatch", () => {
	test("does not patch when TTS is disabled", () => {
		expect(
			resolveTtsEnabledModelPatch({
				cloudFallbackAllowed: false,
				enabled: false,
				isCloud: false,
				model: TEST_MODEL,
				models: [{ id: TEST_MODEL }],
				statesById: { [TEST_MODEL]: makeState(TEST_MODEL, "not_cached") },
				statesLoaded: true,
			}),
		).toBeNull();
	});

	test("does not patch cloud TTS", () => {
		expect(
			resolveTtsEnabledModelPatch({
				cloudFallbackAllowed: false,
				enabled: true,
				isCloud: true,
				model: TEST_MODEL,
				models: [{ id: TEST_MODEL }],
				statesById: {},
				statesLoaded: true,
			}),
		).toBeNull();
	});

	test("waits for cache state before reconciling", () => {
		expect(
			resolveTtsEnabledModelPatch({
				cloudFallbackAllowed: false,
				enabled: true,
				isCloud: false,
				model: TEST_MODEL,
				models: [{ id: TEST_MODEL }],
				statesById: {},
				statesLoaded: false,
			}),
		).toBeNull();
	});

	test("keeps enabled TTS when the selected model is cached", () => {
		expect(
			resolveTtsEnabledModelPatch({
				cloudFallbackAllowed: false,
				enabled: true,
				isCloud: false,
				model: TEST_MODEL,
				models: [{ id: TEST_MODEL }],
				statesById: { [TEST_MODEL]: makeState(TEST_MODEL, "cached") },
				statesLoaded: true,
			}),
		).toBeNull();
	});

	test("switches enabled TTS to another cached model when the selected one was deleted", () => {
		expect(
			resolveTtsEnabledModelPatch({
				cloudFallbackAllowed: false,
				enabled: true,
				isCloud: false,
				model: "deleted",
				models: [{ id: "deleted" }, { id: "fallback" }],
				statesById: {
					deleted: makeState("deleted", "not_cached"),
					fallback: makeState("fallback", "cached"),
				},
				statesLoaded: true,
			}),
		).toEqual({ model: "fallback" });
	});

	test("disables enabled local TTS when no cached models remain", () => {
		expect(
			resolveTtsEnabledModelPatch({
				cloudFallbackAllowed: false,
				enabled: true,
				isCloud: false,
				model: TEST_MODEL,
				models: [{ id: TEST_MODEL }],
				statesById: { [TEST_MODEL]: makeState(TEST_MODEL, "not_cached") },
				statesLoaded: true,
			}),
		).toEqual({ enabled: false });
	});

	test("switches enabled local TTS to cloud when no cached models remain and cloud is available", () => {
		expect(
			resolveTtsEnabledModelPatch({
				cloudFallbackAllowed: true,
				enabled: true,
				isCloud: false,
				model: TEST_MODEL,
				models: [{ id: TEST_MODEL }],
				statesById: { [TEST_MODEL]: makeState(TEST_MODEL, "not_cached") },
				statesLoaded: true,
			}),
		).toEqual({ source: "cloud" });
	});
});

describe("resolveToggleAction", () => {
	test("true → 'enable'", () => {
		expect(resolveToggleAction(true)).toBe("enable");
	});

	test("false → 'disable'", () => {
		expect(resolveToggleAction(false)).toBe("disable");
	});
});

describe("buildTtsEnablePatch", () => {
	test("non-empty current hotkey → only flips enabled (preserves user binding)", () => {
		expect(buildTtsEnablePatch("LCtrl+S", "LWin+R")).toEqual({ enabled: true });
	});

	test("empty current hotkey → folds in the default binding", () => {
		expect(buildTtsEnablePatch("", "LWin+R")).toEqual({
			enabled: true,
			hotkey: "LWin+R",
		});
	});

	test("whitespace-only hotkey is treated as empty (folds default)", () => {
		expect(buildTtsEnablePatch("   ", "LWin+R")).toEqual({
			enabled: true,
			hotkey: "LWin+R",
		});
	});
});

// ── The hook itself ─────────────────────────────────────────────────────────
describe("useTtsInstallGate (initial state + subscriptions)", () => {
	test("starts idle: no phase/error", () => {
		const { result } = renderHook(() => useTtsInstallGate());
		expect(result.current.installPhase).toBeNull();
		expect(result.current.installError).toBeNull();
	});

	test("subscribes to all three install feeds on mount", () => {
		renderHook(() => useTtsInstallGate());
		expect(INSTALL_FEEDS.map((feed) => nativeListenerCount(feed))).toEqual([
			1, 1, 1,
		]);
	});

	test("unsubscribes from all three feeds on unmount", async () => {
		const { unmount } = renderHook(() => useTtsInstallGate());
		unmount();
		await waitFor(() => {
			expect(INSTALL_FEEDS.map((feed) => nativeListenerCount(feed))).toEqual([
				0, 0, 0,
			]);
		});
	});
});

describe("useTtsInstallGate — install-status ping effect", () => {
	test("projects a non-ready phase and clears any stale error banner", () => {
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => pingFailed({ category: "network", reason: "Offline" }));
		expect(result.current.installError).toBe("Offline");

		act(() => pingStatus({ phase: "model" }));
		expect(result.current.installPhase).toBe("model");
		expect(result.current.installError).toBeNull();
	});

	test("'ready' phase collapses to null (idle) via projectInstallPhase", () => {
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => pingStatus({ phase: "engine" }));
		expect(result.current.installPhase).toBe("engine");
		act(() => pingStatus({ phase: "ready" as TtsInstallPhase }));
		expect(result.current.installPhase).toBeNull();
	});
});

describe("useTtsInstallGate — download-complete effect", () => {
	test("CANCELLED completion clears the phase (install over)", () => {
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => pingStatus({ phase: "model" }));
		expect(result.current.installPhase).toBe("model");
		act(() => pingComplete({ cancelled: true }));
		expect(result.current.installPhase).toBeNull();
	});

	test("SUCCESSFUL completion does NOT clear the phase (avoids the re-enable flash)", () => {
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => pingStatus({ phase: "model" }));
		expect(result.current.installPhase).toBe("model");
		act(() => pingComplete({ cancelled: false }));
		expect(result.current.installPhase).toBe("model");
	});
});

describe("useTtsInstallGate — install-failed effect", () => {
	test("surfaces the classified reason and clears the progress phase", () => {
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => pingStatus({ phase: "engine" }));
		act(() =>
			pingFailed({ category: "model-not-found", reason: "Model missing" }),
		);
		expect(result.current.installPhase).toBeNull();
		expect(result.current.installError).toBe("Model missing");
	});
});

describe("useTtsInstallGate — handleEnabledToggle OFF (disable)", () => {
	test("turning OFF is immediate: flips enabled:false and clears the phase", () => {
		setModelState("cached");
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => pingStatus({ phase: "model" }));
		act(() => result.current.handleEnabledToggle(true));
		expect(currentTts().enabled).toBe(true);

		act(() => result.current.handleEnabledToggle(false));
		expect(currentTts().enabled).toBe(false);
		expect(result.current.installPhase).toBeNull();
	});
});

describe("useTtsInstallGate — handleEnabledToggle ON (model already cached → enable)", () => {
	test("selected model on disk → enables straight away, picker stays closed", () => {
		setModelState("cached");
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => result.current.handleEnabledToggle(true));
		expect(currentTts().enabled).toBe(true);
		expect(useTtsModelPickerStore.getState().open).toBe(false);
	});

	test("enable locks the section in the SAME click (optimistic 'unknown' phase, no IPC round-trip window)", () => {
		setModelState("cached");
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => result.current.handleEnabledToggle(true));
		expect(currentTts().enabled).toBe(true);
		expect(result.current.installPhase).toBe("unknown");
	});

	test("a real backend ping replaces the optimistic phase; 'ready' releases the lock", () => {
		setModelState("cached");
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => result.current.handleEnabledToggle(true));
		act(() => pingStatus({ phase: "model" }));
		expect(result.current.installPhase).toBe("model");
		act(() => pingStatus({ phase: "ready" as TtsInstallPhase }));
		expect(result.current.installPhase).toBeNull();
	});

	test("safety timeout releases an optimistic lock the backend never confirmed", async () => {
		setModelState("cached");
		const { result } = renderHook(() => useTtsInstallGate(20));
		act(() => result.current.handleEnabledToggle(true));
		expect(result.current.installPhase).toBe("unknown");
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 40));
		});
		expect(result.current.installPhase).toBeNull();
	});

	test("safety timeout is cancelled once a real ping arrives (lock persists past it)", async () => {
		setModelState("cached");
		const { result } = renderHook(() => useTtsInstallGate(20));
		act(() => result.current.handleEnabledToggle(true));
		act(() => pingStatus({ phase: "model" }));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 40));
		});
		expect(result.current.installPhase).toBe("model");
	});

	test("markWarmupPending (external local-enable commits) locks and self-releases", async () => {
		const { result } = renderHook(() => useTtsInstallGate(20));
		act(() => result.current.markWarmupPending());
		expect(result.current.installPhase).toBe("unknown");
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 40));
		});
		expect(result.current.installPhase).toBeNull();
	});

	test("enable with empty persisted hotkey folds the default binding in", () => {
		setTtsHotkey("");
		setModelState("cached");
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => result.current.handleEnabledToggle(true));
		expect(currentTts().enabled).toBe(true);
		expect(currentTts().hotkey).toBe(DEFAULT_SETTINGS.tts.hotkey);
	});

	test("enable with a user hotkey preserves it (only flips enabled)", () => {
		setTtsHotkey("LCtrl+Alt+T");
		setModelState("cached");
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => result.current.handleEnabledToggle(true));
		expect(currentTts().enabled).toBe(true);
		expect(currentTts().hotkey).toBe("LCtrl+Alt+T");
	});
});

describe("useTtsInstallGate — handleEnabledToggle ON (model NOT cached → open picker)", () => {
	test("not on disk → opens the model selector and leaves enabled untouched", () => {
		setModelState("not_cached");
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => result.current.handleEnabledToggle(true));
		expect(currentTts().enabled).toBe(false);
		const picker = useTtsModelPickerStore.getState();
		expect(picker.open).toBe(true);
		expect(picker.enableOnInstall).toBe(true);
	});

	test("no state loaded yet → treated as not cached → opens the picker", () => {
		// statesById is empty (reset in beforeEach).
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => result.current.handleEnabledToggle(true));
		expect(currentTts().enabled).toBe(false);
		expect(useTtsModelPickerStore.getState().open).toBe(true);
	});
});

describe("useTtsInstallGate — retryInstall", () => {
	test("clears the error, sets phase to 'engine', and re-dispatches init_tts", () => {
		const { result } = renderHook(() => useTtsInstallGate());
		act(() => pingFailed({ category: "network", reason: "Boom" }));
		expect(result.current.installError).toBe("Boom");

		act(() => result.current.retryInstall());
		expect(result.current.installError).toBeNull();
		expect(result.current.installPhase).toBe("engine");
		expect(initTtsCalls).toBe(1);
	});
});
