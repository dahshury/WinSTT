import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	act,
	type RenderHookResult,
	renderHook,
	waitFor,
} from "@testing-library/react";
import {
	commandCalls,
	emitNativeEvent,
	mockCommand,
	nativeListenerCount,
} from "@test/native";
import { IntlProvider } from "@test/render";
import { _resetInputDevicesCacheForTests } from "@/entities/audio-device/model/use-input-devices";
import { _resetOutputDevicesCacheForTests } from "@/entities/audio-device/model/use-output-devices";
import { DEFAULT_SETTINGS, useSettingsStore } from "@/entities/setting";
import { settingsLoadSnapshotStrict } from "@/shared/api/ipc-client";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import {
	__test_shouldResetSavedIndex,
	__test_shouldResetSavedOutputDevice,
	useDeviceSwitchFeedback,
} from "./use-device-switch-feedback";

// This suite drives its data through the real ipc-client wrappers and fakes
// the generated commands they reach:
//   onDeviceSwitchFailed         → event `stt:device-switch-failed`
//   onAudioDevicesChanged        → event `audio:devices-changed`
//   settingsSave                 → `settings_patch`
//   audioGetDevices              → `audio_list_input_devices`
//   audioSetSelectedOutputDevice → `audio_set_output_device`
// ---------------------------------------------------------------------------

const originalMediaDevicesDescriptor = Object.getOwnPropertyDescriptor(
	navigator,
	"mediaDevices",
);

type SavedSettings = {
	audio?: { inputDeviceIndex: number | null; inputDevicePriority?: string[] };
	general?: { loopbackDeviceIndex?: number | null; outputDeviceId?: string };
};

/** Every settings section persisted through `settings_patch`. */
function savedSettings(): SavedSettings[] {
	return commandCalls("settings_patch").map(
		([request]) => request.settings as SavedSettings,
	);
}

let audioGetDevicesImpl: () => Promise<
	Array<{ index: number; name: string; isDefault: boolean }>
> = async () => [];
let outputEnumerateResult: Array<{
	deviceId: string;
	kind: MediaDeviceKind;
	label: string;
}> = [];

function installCommandFakes(): void {
	mockCommand("audio_list_input_devices", () => audioGetDevicesImpl() as never);
	mockCommand("settings_snapshot", () => ({
		revision: 1,
		settings: {} as never,
	}));
	mockCommand("settings_patch", (request) => ({
		applied: true,
		changedSections: Object.keys(request.settings ?? {}),
		snapshot: { revision: 1, settings: {} as never },
	}));
}

function installMediaDevicesStub(): void {
	const mediaDevices = {
		addEventListener: () => undefined,
		enumerateDevices: async () =>
			outputEnumerateResult as unknown as MediaDeviceInfo[],
		removeEventListener: () => undefined,
	};
	Object.defineProperty(navigator, "mediaDevices", {
		configurable: true,
		value: mediaDevices,
	});
}

// Reset from the canonical schema defaults (deep-cloned) rather than an
// import-time snapshot of the shared store — sibling suites mutate the global
// `useSettingsStore` and module-eval order is not isolated, so a captured
// `getState()` could already be polluted (e.g. recordingMode: "listen").
function freshSettings() {
	return structuredClone(DEFAULT_SETTINGS);
}

beforeEach(async () => {
	audioGetDevicesImpl = async () => [];
	outputEnumerateResult = [];
	installCommandFakes();
	// Seed the wrapper's last-known settings revision so `settingsSave` issues
	// its patch synchronously instead of first awaiting a snapshot load.
	await settingsLoadSnapshotStrict();
	installMediaDevicesStub();
	_resetInputDevicesCacheForTests();
	_resetOutputDevicesCacheForTests();
	useSettingsStore.setState({
		isLoaded: true,
		settings: {
			...freshSettings(),
			audio: { ...freshSettings().audio, inputDeviceIndex: 6 },
		},
	});
});

afterEach(() => {
	// Unmount FIRST so each hook's reconcile effect stops reacting to the
	// shared settings store before the next test runs.
	for (const handle of mountedHooks.splice(0)) {
		act(() => handle.unmount());
	}
	_resetInputDevicesCacheForTests();
	_resetOutputDevicesCacheForTests();
	if (originalMediaDevicesDescriptor) {
		Object.defineProperty(
			navigator,
			"mediaDevices",
			originalMediaDevicesDescriptor,
		);
	} else {
		Reflect.deleteProperty(navigator, "mediaDevices");
	}
	useSettingsStore.setState({ settings: freshSettings() });
	audioGetDevicesImpl = async () => [];
});

// Track rendered hooks so afterEach can UNMOUNT them. `useDeviceSwitchFeedback`
// has a reconcile effect that writes to the SHARED `useSettingsStore`; an
// un-unmounted hook from an earlier test keeps reacting to device-list changes
// and clobbers a later test's saved index (the "Received: null" failures).
const mountedHooks: RenderHookResult<unknown, unknown>[] = [];

function renderHookWithProviders() {
	const handle = renderHook(() => useDeviceSwitchFeedback(), {
		wrapper: IntlProvider,
	});
	mountedHooks.push(handle as unknown as RenderHookResult<unknown, unknown>);
	return handle;
}

describe("useDeviceSwitchFeedback", () => {
	test("persists the fallback index immediately, bypassing debounce", () => {
		renderHookWithProviders();
		expect(nativeListenerCount(NATIVE_EVENTS.STT_DEVICE_SWITCH_FAILED)).toBe(1);
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.STT_DEVICE_SWITCH_FAILED, {
				errorMessage: "Cannot open input device 6",
				fallbackIndex: null,
				requestedIndex: 6,
			});
		});
		// settingsSave must fire synchronously in the same tick — otherwise the
		// stale index 6 stays in persisted store across an early app close.
		expect(savedSettings().length).toBe(1);
		expect(savedSettings()[0]?.audio?.inputDeviceIndex).toBe(null);
		// And the Zustand store reflects the fallback.
		expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
			null,
		);
	});

	test("forwards the server-reported fallback index when non-null", () => {
		renderHookWithProviders();
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.STT_DEVICE_SWITCH_FAILED, {
				errorMessage: "device gone",
				fallbackIndex: 2,
				requestedIndex: 6,
			});
		});
		expect(savedSettings()[0]?.audio?.inputDeviceIndex).toBe(2);
		expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
			2,
		);
	});

	test("auto-resets to system default when saved index is missing from the live list", async () => {
		// Saved index 6 was set in beforeEach; live list reports only idx=9 (e.g.
		// after the WASAPI-only enumeration switch dropped the previously-saved
		// MME duplicate at 6).
		audioGetDevicesImpl = async () => [
			{ index: 9, name: "Microphone (WO Mic Device)", isDefault: true },
		];
		renderHookWithProviders();
		await waitFor(() => {
			expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
				null,
			);
		});
		// And the reset must be persisted immediately so it survives an early close.
		expect(savedSettings().length).toBeGreaterThanOrEqual(1);
		expect(savedSettings().at(-1)?.audio?.inputDeviceIndex).toBe(null);
	});

	test("auto-resets output to system default when the saved output device disappears", async () => {
		outputEnumerateResult = [
			{ deviceId: "default", kind: "audiooutput", label: "Default Speakers" },
			{ deviceId: "spk-live", kind: "audiooutput", label: "Built-in Speakers" },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: { ...freshSettings().audio, inputDeviceIndex: null },
				general: {
					...freshSettings().general,
					loopbackDeviceIndex: 4,
					outputDeviceId: "bt-headset",
				},
			},
		});

		renderHookWithProviders();

		await waitFor(() => {
			expect(useSettingsStore.getState().settings.general?.outputDeviceId).toBe(
				"",
			);
		});
		expect(savedSettings().at(-1)?.general?.outputDeviceId).toBe("");
		expect(
			useSettingsStore.getState().settings.general?.loopbackDeviceIndex,
		).toBeNull();
		expect(commandCalls("audio_set_output_device")).toContainEqual(["default"]);
	});

	test("does not touch the saved output device when it is still in the live list", async () => {
		outputEnumerateResult = [
			{ deviceId: "default", kind: "audiooutput", label: "Default Speakers" },
			{
				deviceId: "bt-headset",
				kind: "audiooutput",
				label: "Bluetooth Headset",
			},
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: { ...freshSettings().audio, inputDeviceIndex: null },
				general: { ...freshSettings().general, outputDeviceId: "bt-headset" },
			},
		});

		renderHookWithProviders();
		await new Promise((r) => setTimeout(r, 20));

		expect(useSettingsStore.getState().settings.general?.outputDeviceId).toBe(
			"bt-headset",
		);
		expect(savedSettings().some((call) => call.general != null)).toBe(false);
	});

	test("upgrades a legacy numbered selection to a named preference", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 6, name: "Microphone (Some Mic)", isDefault: true },
			{ index: 9, name: "Microphone (Another)", isDefault: false },
		];
		renderHookWithProviders();
		await waitFor(() => {
			expect(
				useSettingsStore.getState().settings.audio?.inputDevicePriority,
			).toEqual(["Microphone (Some Mic)"]);
		});
		expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
			6,
		);
		expect(savedSettings().at(-1)?.audio?.inputDevicePriority).toEqual([
			"Microphone (Some Mic)",
		]);
	});

	test("re-points the saved index at the highest-priority connected device", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 6, name: "Built-in Mic", isDefault: true },
			{ index: 9, name: "USB Mic", isDefault: false },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: {
					...freshSettings().audio,
					inputDeviceIndex: 6,
					inputDevicePriority: ["USB Mic", "Built-in Mic"],
				},
			},
		});
		renderHookWithProviders();
		await waitFor(() => {
			expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
				9,
			);
		});
		// Persisted immediately so the backend's live-read sees it.
		expect(savedSettings().at(-1)?.audio?.inputDeviceIndex).toBe(9);
	});

	test("falls back and reconnects by name when a different mic reuses the saved index", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 0, name: "WO Mic", isDefault: true },
			{ index: 1, name: "Sony Headset", isDefault: false },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: {
					...freshSettings().audio,
					inputDeviceIndex: 1,
					inputDevicePriority: ["Sony Headset"],
				},
			},
		});
		renderHookWithProviders();
		await new Promise((resolve) => setTimeout(resolve, 20));
		act(() =>
			emitNativeEvent(NATIVE_EVENTS.AUDIO_DEVICES_CHANGED, {
				devices: [{ index: 1, name: "WO Mic", isDefault: true }],
			}),
		);
		await waitFor(() =>
			expect(
				useSettingsStore.getState().settings.audio?.inputDeviceIndex,
			).toBeNull(),
		);
		expect(
			useSettingsStore.getState().settings.audio?.inputDevicePriority,
		).toEqual(["Sony Headset"]);
		act(() =>
			emitNativeEvent(NATIVE_EVENTS.AUDIO_DEVICES_CHANGED, {
				devices: [
					{ index: 1, name: "WO Mic", isDefault: true },
					{ index: 4, name: "Sony Headset", isDefault: false },
				],
			}),
		);
		await waitFor(() =>
			expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
				4,
			),
		);
		expect(savedSettings().at(-1)?.audio?.inputDeviceIndex).toBe(4);
	});

	test("system default stays automatic across Windows default changes", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 0, name: "WO Mic", isDefault: true },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: {
					...freshSettings().audio,
					inputDeviceIndex: null,
				},
			},
		});
		renderHookWithProviders();
		await new Promise((resolve) => setTimeout(resolve, 20));
		act(() =>
			emitNativeEvent(NATIVE_EVENTS.AUDIO_DEVICES_CHANGED, {
				devices: [
					{ index: 0, name: "WO Mic", isDefault: false },
					{ index: 1, name: "Sony Headset", isDefault: true },
				],
			}),
		);
		expect(
			useSettingsStore.getState().settings.audio?.inputDeviceIndex,
		).toBeNull();
		expect(
			useSettingsStore.getState().settings.audio?.inputDevicePriority,
		).toEqual([]);
		expect(savedSettings()).toHaveLength(0);
	});

	test("waits for settings hydration before migrating a legacy selection", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 6, name: "Sony Headset", isDefault: false },
		];
		useSettingsStore.setState({ isLoaded: false });
		renderHookWithProviders();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(savedSettings()).toHaveLength(0);
		act(() => useSettingsStore.getState().setLoaded(true));
		await waitFor(() =>
			expect(savedSettings().at(-1)?.audio?.inputDevicePriority).toEqual([
				"Sony Headset",
			]),
		);
	});

	test("leaves the index alone when the top-priority device is already selected", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 6, name: "Built-in Mic", isDefault: true },
			{ index: 9, name: "USB Mic", isDefault: false },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: {
					...freshSettings().audio,
					inputDeviceIndex: 9,
					inputDevicePriority: ["USB Mic", "Built-in Mic"],
				},
			},
		});
		renderHookWithProviders();
		await new Promise((r) => setTimeout(r, 20));
		expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
			9,
		);
		expect(savedSettings().length).toBe(0);
	});

	test("orphaned index resolves to the priority device, not to system default", async () => {
		// The saved index is gone from the list AND a priority entry is
		// connected: the priority sync owns the re-point; the null-reset path
		// must stand down (no "System default" flicker).
		audioGetDevicesImpl = async () => [
			{ index: 2, name: "Built-in Mic", isDefault: true },
			{ index: 4, name: "USB Mic", isDefault: false },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: {
					...freshSettings().audio,
					inputDeviceIndex: 42,
					inputDevicePriority: ["USB Mic"],
				},
			},
		});
		renderHookWithProviders();
		await waitFor(() => {
			expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
				4,
			);
		});
		expect(
			savedSettings().some((call) => call.audio?.inputDeviceIndex === null),
		).toBe(false);
	});

	test("orphaned index still resets to system default when no priority entry is connected", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 2, name: "Built-in Mic", isDefault: true },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: {
					...freshSettings().audio,
					inputDeviceIndex: 42,
					inputDevicePriority: ["Unplugged USB Mic"],
				},
			},
		});
		renderHookWithProviders();
		await waitFor(() => {
			expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
				null,
			);
		});
	});

	describe("shouldResetSavedIndex (pure)", () => {
		const list = [{ index: 6 }, { index: 9 }];

		test("false when no index was ever saved (null/undefined)", () => {
			expect(__test_shouldResetSavedIndex(null, list)).toBe(false);
			expect(__test_shouldResetSavedIndex(undefined, list)).toBe(false);
		});

		test("false while the device list is still empty (loading / no hardware)", () => {
			expect(__test_shouldResetSavedIndex(6, [])).toBe(false);
		});

		test("false when the saved index is present in the live list", () => {
			expect(__test_shouldResetSavedIndex(6, list)).toBe(false);
			expect(__test_shouldResetSavedIndex(9, list)).toBe(false);
		});

		test("true when the saved index is absent from a non-empty live list", () => {
			expect(__test_shouldResetSavedIndex(42, list)).toBe(true);
		});
	});

	describe("shouldResetSavedOutputDevice (pure)", () => {
		const sinkIds = ["default", "speaker-1"];

		test("false when no output device was saved", () => {
			expect(__test_shouldResetSavedOutputDevice("", sinkIds)).toBe(false);
			expect(__test_shouldResetSavedOutputDevice(null, sinkIds)).toBe(false);
			expect(__test_shouldResetSavedOutputDevice(undefined, sinkIds)).toBe(
				false,
			);
		});

		test("false while the sink-id list is still empty", () => {
			expect(__test_shouldResetSavedOutputDevice("speaker-1", [])).toBe(false);
		});

		test("false when the saved output device is present", () => {
			expect(__test_shouldResetSavedOutputDevice("speaker-1", sinkIds)).toBe(
				false,
			);
		});

		test("true when the saved output device is absent from a non-empty list", () => {
			expect(__test_shouldResetSavedOutputDevice("bt-headset", sinkIds)).toBe(
				true,
			);
		});
	});

	test("does not reset while the live list is still empty (loading state)", async () => {
		// audioGetDevicesImpl stays as the beforeEach default: returns []. An
		// empty list could mean either "still loading" or "no hardware at all";
		// in both cases we leave the saved index alone — server-side fallback
		// in PyAudioSource.setup() handles audio routing, and resetting on an
		// empty list would clobber the user's selection during boot.
		renderHookWithProviders();
		await new Promise((r) => setTimeout(r, 20));
		expect(useSettingsStore.getState().settings.audio?.inputDeviceIndex).toBe(
			6,
		);
		expect(savedSettings().length).toBe(0);
	});
});
