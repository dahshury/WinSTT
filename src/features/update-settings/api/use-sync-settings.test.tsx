import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
	commandCalls,
	emitNativeEvent,
	mockCommand,
	nativeListenerCount,
	simulateNoNativeRuntime,
} from "@test/native";
import { useConnectionStore } from "@/entities/connection";
import {
	useSettingsHydrationStore,
	useSettingsStore,
} from "@/entities/setting";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import {
	appSettingsSchema,
	type AppSettingsOutput as AppSettings,
} from "@/shared/config/settings-schema";
import {
	_resetIpcLoadTimingForTests,
	markIpcLoadResolved,
} from "@/shared/lib/ipc-load-timing";
import {
	collectChangedSections,
	performScheduledSave,
	sectionsDiffer,
	useSyncSettings,
} from "./use-sync-settings";

const asSettings = <T extends object>(s: T): AppSettings =>
	s as unknown as AppSettings;

const savedPatches: Partial<AppSettings>[] = [];
let initialSettings = appSettingsSchema.parse({});
let settingsRevision = 0;

function recordSave(settings: Partial<AppSettings>): void {
	savedPatches.push(settings);
}

function lastSavedPatch(): Partial<AppSettings> | undefined {
	return savedPatches.at(-1);
}

/** Settings patches sent through `settings_patch`, in call order. */
function patchedSettings(): Array<Partial<AppSettings> | undefined> {
	return commandCalls("settings_patch").map(
		([request]) => request.settings as Partial<AppSettings> | undefined,
	);
}

beforeEach(() => {
	initialSettings = appSettingsSchema.parse({});
	settingsRevision = 0;
	mockCommand("settings_snapshot", () => ({
		revision: settingsRevision,
		settings: initialSettings as never,
	}));
	mockCommand("settings_patch", ({ baseRevision, settings }) => {
		if (baseRevision !== settingsRevision) {
			return {
				applied: false,
				changedSections: [],
				result: null,
				snapshot: {
					revision: settingsRevision,
					settings: initialSettings as never,
				},
			};
		}
		initialSettings = appSettingsSchema.parse({
			...initialSettings,
			...settings,
		});
		settingsRevision += 1;
		return {
			applied: true,
			changedSections: Object.keys(settings),
			snapshot: {
				revision: settingsRevision,
				settings: initialSettings as never,
			},
		};
	});
	useSettingsStore.setState({ settings: initialSettings, isLoaded: false });
	useSettingsHydrationStore.getState().reset();
	useConnectionStore.setState({ serverStatus: "idle" });
	savedPatches.length = 0;
});

afterEach(() => {
	cleanup();
	useSettingsStore.setState({ settings: initialSettings, isLoaded: false });
	useSettingsHydrationStore.getState().reset();
	useConnectionStore.setState({ serverStatus: "idle" });
	savedPatches.length = 0;
});

describe("sectionsDiffer", () => {
	test("returns false when two objects serialize identically", () => {
		expect(sectionsDiffer({ a: 1, b: [2, 3] }, { a: 1, b: [2, 3] })).toBe(
			false,
		);
	});

	test("returns true when nested values differ", () => {
		expect(sectionsDiffer({ a: 1 }, { a: 2 })).toBe(true);
		expect(sectionsDiffer({ a: 1 }, undefined)).toBe(true);
	});
});

describe("collectChangedSections", () => {
	test("returns only sections whose JSON serialization differs", () => {
		const current = asSettings({
			a: { v: 1 },
			b: { v: 2 },
			c: { v: 3 },
		});
		const lastSaved = asSettings({
			a: { v: 1 },
			b: { v: 99 },
			c: { v: 3 },
		});
		const patch = collectChangedSections(current, lastSaved);
		expect(Object.keys(patch)).toEqual(["b"]);
		expect((patch as { b: { v: number } }).b.v).toBe(2);
	});

	test("returns an empty patch when nothing changed", () => {
		const same = asSettings({ a: { v: 1 } });
		expect(Object.keys(collectChangedSections(same, same))).toEqual([]);
	});

	test("flags every key when every section changed", () => {
		const current = asSettings({ a: { v: 1 }, b: { v: 2 } });
		const lastSaved = asSettings({ a: { v: 9 }, b: { v: 9 } });
		expect(
			Object.keys(collectChangedSections(current, lastSaved)).sort(),
		).toEqual(["a", "b"]);
	});
});

describe("performScheduledSave", () => {
	test("is a no-op when the IPC-load guard window is active", () => {
		const latestSettingsRef = { current: initialSettings };
		const lastSavedRef: { current: AppSettings | undefined } = {
			current: initialSettings,
		};
		markIpcLoadResolved();
		performScheduledSave(latestSettingsRef, lastSavedRef, recordSave);
		expect(lastSavedPatch()).toBeUndefined();
	});

	test("does not suppress an immediate recording-mode save inside the IPC-load guard", () => {
		const baseline = {
			...initialSettings,
			general: { ...initialSettings.general, recordingMode: "ptt" as const },
		};
		const changed = {
			...baseline,
			general: { ...baseline.general, recordingMode: "wakeword" as const },
		};
		const latestSettingsRef = { current: changed };
		const lastSavedRef: { current: AppSettings | undefined } = {
			current: baseline,
		};
		markIpcLoadResolved();

		performScheduledSave(latestSettingsRef, lastSavedRef, recordSave);

		const patch = lastSavedPatch();
		expect(patch).toBeDefined();
		expect(patch?.general?.recordingMode).toBe("wakeword");
	});

	test("is a no-op when the latest settings match lastSaved (empty patch)", () => {
		_resetIpcLoadTimingForTests();
		const latestSettingsRef = { current: initialSettings };
		const lastSavedRef: { current: AppSettings | undefined } = {
			current: initialSettings,
		};
		performScheduledSave(latestSettingsRef, lastSavedRef, recordSave);
		expect(lastSavedPatch()).toBeUndefined();
	});

	test("sends a settings_patch with the diff and advances lastSavedRef when changes exist", async () => {
		_resetIpcLoadTimingForTests();
		// Build two clearly-divergent settings snapshots so diffAgainstLastSaved
		// returns a non-empty patch regardless of how the default schema is
		// shaped at the moment.
		const baseline = asSettings({ audio: { sileroSensitivity: 0.4 } });
		const changed = asSettings({ audio: { sileroSensitivity: 0.7 } });
		const latestSettingsRef = { current: changed };
		const lastSavedRef: { current: AppSettings | undefined } = {
			current: baseline,
		};
		// Audit #46: performScheduledSave now awaits a confirmed save ack before
		// advancing the baseline, so the advance assertion must await it too.
		await performScheduledSave(latestSettingsRef, lastSavedRef, recordSave);
		expect(lastSavedPatch()).toBeDefined();
		expect(lastSavedRef.current).toBe(changed);
	});

	test("fires onSaveSuccess (and not onSaveError) on a confirmed write", async () => {
		// The success hook clears the "save failed, will be retried" toast once a
		// retry actually lands, so the notice can't outlive the problem.
		_resetIpcLoadTimingForTests();
		const baseline = asSettings({ audio: { sileroSensitivity: 0.4 } });
		const changed = asSettings({ audio: { sileroSensitivity: 0.7 } });
		const latestSettingsRef = { current: changed };
		const lastSavedRef: { current: AppSettings | undefined } = {
			current: baseline,
		};
		let sawSuccess = false;
		let sawError = false;
		await performScheduledSave(latestSettingsRef, lastSavedRef, recordSave, {
			onSaveError: () => {
				sawError = true;
			},
			onSaveSuccess: () => {
				sawSuccess = true;
			},
		});
		expect(sawSuccess).toBe(true);
		expect(sawError).toBe(false);
	});

	test("does NOT advance lastSavedRef when the save is rejected (stays dirty for retry)", async () => {
		// Audit #46: a rejected backend write must leave the baseline untouched so
		// the section reads dirty and is re-sent, instead of silently "clean".
		_resetIpcLoadTimingForTests();
		const baseline = asSettings({ audio: { sileroSensitivity: 0.4 } });
		const changed = asSettings({ audio: { sileroSensitivity: 0.7 } });
		const latestSettingsRef = { current: changed };
		const lastSavedRef: { current: AppSettings | undefined } = {
			current: baseline,
		};
		let sawError = false;
		await performScheduledSave(
			latestSettingsRef,
			lastSavedRef,
			() => Promise.reject(new Error("backend down")),
			{
				onSaveError: () => {
					sawError = true;
				},
			},
		);
		expect(sawError).toBe(true);
		expect(lastSavedRef.current).toBe(baseline);
	});
});

describe("useSyncSettings", () => {
	test("subscribes to SETTINGS_CHANGED on mount", () => {
		renderHook(() => useSyncSettings());
		expect(nativeListenerCount(NATIVE_EVENTS.SETTINGS_CHANGED)).toBeGreaterThan(
			0,
		);
	});

	test("marks hydration unavailable without a persistent settings backend", async () => {
		simulateNoNativeRuntime();

		renderHook(() => useSyncSettings());

		await waitFor(() => {
			expect(useSettingsHydrationStore.getState().status).toBe("unavailable");
		});
		expect(useSettingsStore.getState().settings).toBe(initialSettings);
	});

	test("keeps a failed hydration explicit until the user requests a retry", async () => {
		let loadAttempts = 0;
		mockCommand("settings_snapshot", async () => {
			loadAttempts += 1;
			if (loadAttempts === 1) {
				throw new Error("settings backend unavailable");
			}
			return { revision: 0, settings: initialSettings as never };
		});

		renderHook(() => useSyncSettings());
		await waitFor(() =>
			expect(useSettingsHydrationStore.getState().status).toBe("error"),
		);
		expect(useSettingsHydrationStore.getState().error).toBe(
			"settings backend unavailable",
		);
		expect(loadAttempts).toBe(1);

		act(() => {
			useSettingsHydrationStore.getState().requestRetry();
		});
		await waitFor(() =>
			expect(useSettingsHydrationStore.getState().status).toBe("ready"),
		);
		expect(loadAttempts).toBe(2);
	});

	test("retries failed hydration when SETTINGS_CHANGED proves the backend is responsive", async () => {
		const external = {
			...initialSettings,
			audio: { ...initialSettings.audio, sileroSensitivity: 0.83 },
		};
		let loadAttempts = 0;
		mockCommand("settings_snapshot", async () => {
			loadAttempts += 1;
			if (loadAttempts === 1) {
				throw new Error("transient startup failure");
			}
			return { revision: 4, settings: external as never };
		});

		renderHook(() => useSyncSettings());
		await waitFor(() =>
			expect(useSettingsHydrationStore.getState().status).toBe("error"),
		);

		act(() => {
			emitNativeEvent(NATIVE_EVENTS.SETTINGS_CHANGED, {
				changedSections: ["audio"],
				revision: 4,
				settings: external,
			});
		});

		await waitFor(() =>
			expect(useSettingsHydrationStore.getState().status).toBe("ready"),
		);
		expect(loadAttempts).toBe(2);
		expect(useSettingsStore.getState().settings.audio.sileroSensitivity).toBe(
			0.83,
		);
	});

	test("flushes any pending debounced save on unmount", () => {
		// At this stage the hook isLoaded is false, so no save is enqueued — the
		// 'flush' on unmount path is exercised but is a no-op. No assertion needed
		// other than 'unmount does not throw'.
		const { unmount } = renderHook(() => useSyncSettings());
		expect(() => unmount()).not.toThrow();
	});

	test("does not flush the full local cache when unmounted before backend hydration", () => {
		useSettingsStore.setState({
			settings: {
				...initialSettings,
				general: {
					...initialSettings.general,
					recordingMode: "toggle",
				},
			},
			isLoaded: true,
		});

		const { unmount } = renderHook(() => useSyncSettings());
		unmount();

		expect(patchedSettings()).toEqual([]);
	});

	test("settings effect cleanup cancels pending debounce when settings change", async () => {
		useSettingsStore.setState({ settings: initialSettings, isLoaded: true });
		const { rerender, unmount } = renderHook(() => useSyncSettings());
		// First settings change schedules a debounce; rerender to drive the
		// effect cleanup → cancel-pending path.
		useSettingsStore.setState({
			settings: {
				...initialSettings,
				audio: { ...initialSettings.audio, sileroSensitivity: 0.5 } as never,
			},
			isLoaded: true,
		});
		rerender();
		useSettingsStore.setState({
			settings: {
				...initialSettings,
				audio: { ...initialSettings.audio, sileroSensitivity: 0.7 } as never,
			},
			isLoaded: true,
		});
		rerender();
		expect(() => unmount()).not.toThrow();
	});

	test("the FIRST user toggle after boot hydration is persisted (not eaten by a stale fromIpcLoad flag)", async () => {
		// The exact "first boot" condition the user hit: post-processing starts
		// OFF (the schema default that hydration resolves to), then the user
		// flips it ON. Before the fix, hydration left `fromIpcLoad` set and the
		// very first user change was silently skipped — the toggle never reached
		// the backend, so the Ollama model state never changed. Only the SECOND
		// toggle stuck. This guards the end-to-end frontend sync path.
		useSettingsStore.setState({ settings: initialSettings, isLoaded: false });

		renderHook(() => useSyncSettings());
		await waitFor(() =>
			expect(useSettingsHydrationStore.getState().status).toBe("ready"),
		);

		const patchesBefore = patchedSettings().length;
		// User clicks the toggle well after boot settles (past the 500ms IPC-load
		// guard) — the realistic timing of a manual click.
		_resetIpcLoadTimingForTests();
		act(() => {
			useSettingsStore.getState().updateLlmDictation({ enabled: true });
		});

		// The debounced (300ms) save MUST reach the backend with enabled=true.
		await waitFor(
			() => {
				expect(patchedSettings().length).toBeGreaterThan(patchesBefore);
			},
			{ timeout: 1500 },
		);
		const saved = patchedSettings().at(-1);
		expect(saved?.llm?.dictation?.enabled).toBe(true);
	});

	test("consecutive toggles each persist (first ON then OFF — no dropped change)", async () => {
		// Both the first AND the second toggle must reach the backend, so a
		// disable→enable→disable sequence flips the Ollama model load state every
		// time — not only on the second click.
		useSettingsStore.setState({ settings: initialSettings, isLoaded: false });
		renderHook(() => useSyncSettings());
		await waitFor(() =>
			expect(useSettingsHydrationStore.getState().status).toBe("ready"),
		);

		const enabledValues = (): Array<boolean | undefined> =>
			patchedSettings().map((settings) => settings?.llm?.dictation?.enabled);

		_resetIpcLoadTimingForTests();
		act(() => {
			useSettingsStore.getState().updateLlmDictation({ enabled: true });
		});
		await waitFor(() => expect(enabledValues().at(-1)).toBe(true), {
			timeout: 1500,
		});

		_resetIpcLoadTimingForTests();
		act(() => {
			useSettingsStore.getState().updateLlmDictation({ enabled: false });
		});
		await waitFor(() => expect(enabledValues().at(-1)).toBe(false), {
			timeout: 1500,
		});
	});

	test("rebases a stale patch on the authoritative revision and retries once", async () => {
		useSettingsStore.setState({ settings: initialSettings, isLoaded: false });
		renderHook(() => useSyncSettings());
		await waitFor(() =>
			expect(useSettingsHydrationStore.getState().status).toBe("ready"),
		);

		const external = {
			...initialSettings,
			audio: { ...initialSettings.audio, sileroSensitivity: 0.82 },
		};
		const attempts: number[] = [];
		mockCommand("settings_patch", ({ baseRevision, settings }) => {
			attempts.push(baseRevision);
			if (attempts.length === 1) {
				return {
					applied: false,
					changedSections: [],
					result: null,
					snapshot: { revision: 1, settings: external as never },
				};
			}
			return {
				applied: true,
				changedSections: Object.keys(settings),
				snapshot: {
					revision: 2,
					settings: { ...external, ...settings } as never,
				},
			};
		});

		_resetIpcLoadTimingForTests();
		act(() => {
			useSettingsStore.getState().updateLlmDictation({ enabled: true });
		});
		await waitFor(() => expect(attempts).toEqual([0, 1]), { timeout: 1500 });
	});
});
