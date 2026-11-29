import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
	type CommandName,
	emitNativeEvent,
	mockCommand,
	type NativeEventName,
	nativeListenerCount,
} from "@test/native";
import { useSettingsStore } from "@/entities/setting";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import { useHotkeyStore } from "../model/hotkey-store";
import {
	__test_decidePressAction,
	__test_shouldReleaseMicOnUp,
	usePushToTalk,
} from "./use-push-to-talk";

const initialSettings = useSettingsStore.getState().settings;

// The hook reaches the backend through the generated `commands.*` bindings.
// Fake those commands and record each call as `{ channel: <command name>,
// args: [<wire args>] }` so assertions read the real command name plus the
// `{accelerator}` / `{parameter,value}` / `{method,args}` envelope.
const sentChannels: Array<{ channel: CommandName; args: unknown[] }> = [];
const invokes: CommandName[] = [];

function installCommandFakes(): void {
	sentChannels.length = 0;
	invokes.length = 0;
	mockCommand("hotkey_register", () => {
		invokes.push("hotkey_register");
		return true;
	});
	mockCommand("hotkey_unregister", (accelerator) => {
		sentChannels.push({
			channel: "hotkey_unregister",
			args: [{ accelerator }],
		});
	});
	mockCommand("stt_set_parameter", (parameter, value) => {
		sentChannels.push({
			channel: "stt_set_parameter",
			args: [{ parameter, value }],
		});
	});
	mockCommand("stt_call_method", (method, args) => {
		sentChannels.push({
			channel: "stt_call_method",
			args: [{ method, args: args ?? undefined }],
		});
	});
}

beforeEach(() => {
	installCommandFakes();
	useSettingsStore.setState({
		settings: {
			...initialSettings,
			general: {
				...initialSettings.general,
				onboarded: true,
				onboardedAt: 1,
			},
		},
	});
	useHotkeyStore.setState({
		micPhase: "idle",
		isActive: false,
		accelerator: "LCtrl+LMeta",
	});
});

afterEach(() => {
	useSettingsStore.setState({ settings: initialSettings });
	// Reset the hotkey-store singleton so sibling test files (notably
	// hotkey-store.test.ts which snapshots `useHotkeyStore.getState()` at
	// module load) see the canonical defaults regardless of the order Bun
	// happens to load files in this worker.
	useHotkeyStore.setState({
		micPhase: "idle",
		isActive: false,
		accelerator: "LCtrl+LMeta",
	});
});

function fire(event: NativeEventName) {
	emitNativeEvent(event);
}

describe("usePushToTalk", () => {
	test("registers the global hotkey on mount and does NOT unregister on unmount", () => {
		// The backend `hotkey_change_binding` rebinds the single "transcribe" slot atomically, so the
		// hook deliberately has no cleanup `hotkeyUnregister` — a separate fire-and-forget
		// unregister could race past the awaited re-register (StrictMode double-invoke) and leave
		// the hotkey dead. The global hotkey is meant to outlive the window mount.
		const { unmount } = renderHook(() => usePushToTalk());
		expect(invokes).toContain("hotkey_register");
		unmount();
		expect(sentChannels.some((c) => c.channel === "hotkey_unregister")).toBe(
			false,
		);
	});

	test("hotkey-pressed in PTT mode enters the 'opening' phase and disables the silence endpoint", () => {
		// Sibling tests in the suite call useSettingsStore.setState(...) without
		// resetting on teardown, so initialSettings (captured at module load) may
		// have the recordingMode "listen" — under which usePushToTalk's press
		// listener short-circuits before touching micPhase. Force PTT explicitly
		// to make the test resilient to that pollution.
		useSettingsStore.setState({
			settings: {
				...useSettingsStore.getState().settings,
				general: {
					...useSettingsStore.getState().settings.general,
					recordingMode: "ptt",
				},
			},
		});
		renderHook(() => usePushToTalk());
		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBeGreaterThan(
			0,
		);
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		// The keypress only ARMS the mic ("opening") — the badge must NOT jump straight
		// to a "live" recording state until the backend confirms captured audio
		// (stt:capture-active). This is the whole point of the change.
		expect(useHotkeyStore.getState().micPhase).toBe("opening");
		// The renderer no longer relays `set_microphone` — the backend (handler.rs)
		// dispatches the recorder for ptt/toggle on the hotkey thread. The press
		// handler's only OUTBOUND IPC is the PTT recorder-config re-assert that
		// pins the auto-stop disables (silence endpoint) the instant the recording
		// starts. Assert THAT is what the press emits.
		expect(
			sentChannels.some(
				(c) =>
					c.channel === "stt_set_parameter" &&
					(c.args[0] as { parameter: string; value: unknown }).parameter ===
						"silence_endpoint_enabled" &&
					(c.args[0] as { parameter: string; value: unknown }).value === false,
			),
		).toBe(true);
	});

	test("hotkey-released in PTT mode returns the phase to idle", () => {
		renderHook(() => usePushToTalk());
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		fire(NATIVE_EVENTS.HOTKEY_RELEASED);
		expect(useHotkeyStore.getState().micPhase).toBe("idle");
	});

	test("capture-active promotes the PTT phase from opening to live", () => {
		useSettingsStore.setState({
			settings: {
				...useSettingsStore.getState().settings,
				general: {
					...useSettingsStore.getState().settings.general,
					recordingMode: "ptt",
				},
			},
		});
		renderHook(() => usePushToTalk());
		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBeGreaterThan(
			0,
		);
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		expect(useHotkeyStore.getState().micPhase).toBe("opening");
		// Backend confirms the mic is delivering audio.
		fire(NATIVE_EVENTS.STT_CAPTURE_ACTIVE);
		expect(useHotkeyStore.getState().micPhase).toBe("live");
		// Releasing the key ends the recording → back to idle.
		fire(NATIVE_EVENTS.HOTKEY_RELEASED);
		expect(useHotkeyStore.getState().micPhase).toBe("idle");
	});

	test("recording-stop returns a live phase to idle", () => {
		useSettingsStore.setState({
			settings: {
				...useSettingsStore.getState().settings,
				general: {
					...useSettingsStore.getState().settings.general,
					recordingMode: "ptt",
				},
			},
		});
		renderHook(() => usePushToTalk());
		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBeGreaterThan(
			0,
		);
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		fire(NATIVE_EVENTS.STT_CAPTURE_ACTIVE);
		expect(useHotkeyStore.getState().micPhase).toBe("live");
		fire(NATIVE_EVENTS.STT_RECORDING_STOP);
		expect(useHotkeyStore.getState().micPhase).toBe("idle");
	});

	test("recording-stop clears toggle active state at a mode boundary", () => {
		useSettingsStore.setState({
			settings: {
				...useSettingsStore.getState().settings,
				general: {
					...useSettingsStore.getState().settings.general,
					recordingMode: "toggle",
				},
			},
		});
		renderHook(() => usePushToTalk());
		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBeGreaterThan(
			0,
		);
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		expect(useHotkeyStore.getState().isActive).toBe(true);

		fire(NATIVE_EVENTS.STT_RECORDING_STOP);

		expect(useHotkeyStore.getState().isActive).toBe(false);
		expect(useHotkeyStore.getState().micPhase).toBe("idle");
	});

	test("changing recording mode resets the toggle latch", () => {
		useSettingsStore.setState({
			settings: {
				...useSettingsStore.getState().settings,
				general: {
					...useSettingsStore.getState().settings.general,
					recordingMode: "toggle",
				},
			},
		});
		renderHook(() => usePushToTalk());
		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBeGreaterThan(
			0,
		);
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		expect(useHotkeyStore.getState().isActive).toBe(true);

		act(() => {
			useSettingsStore.setState({
				settings: {
					...useSettingsStore.getState().settings,
					general: {
						...useSettingsStore.getState().settings.general,
						recordingMode: "ptt",
					},
				},
			});
		});

		expect(useHotkeyStore.getState().isActive).toBe(false);
	});

	test("listen mode short-circuits press without changing the phase", () => {
		useSettingsStore.setState({
			settings: {
				...initialSettings,
				general: { ...initialSettings.general, recordingMode: "listen" },
			},
		});
		renderHook(() => usePushToTalk());
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		expect(useHotkeyStore.getState().micPhase).toBe("idle");
	});

	test("toggle mode flips isActive/phase on each press and never relays set_microphone", () => {
		useSettingsStore.setState({
			settings: {
				...useSettingsStore.getState().settings,
				general: {
					...useSettingsStore.getState().settings.general,
					recordingMode: "toggle",
				},
			},
		});
		renderHook(() => usePushToTalk());
		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBeGreaterThan(
			0,
		);
		// The backend (handler.rs) owns the recorder start/stop for toggle mode now;
		// the renderer mirrors the active/pressed pill state ONLY and must NOT
		// double-dispatch the mic via `set_microphone` (the Stage-machine dedupe
		// this replaced). `micCalls()` counts any such leaked relay — it must stay 0.
		const micCalls = (): number =>
			sentChannels
				.filter((c) => c.channel === "stt_call_method")
				.map((c) => c.args[0] as { method: string; args?: unknown[] })
				.filter((m) => m.method === "set_microphone").length;

		// First press: toggle on → arming ("opening") until capture is confirmed.
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		expect(useHotkeyStore.getState().isActive).toBe(true);
		expect(useHotkeyStore.getState().micPhase).toBe("opening");
		expect(micCalls()).toBe(0);

		// Release in toggle mode is a no-op for the phase — the recording continues
		// after the key lifts, so the badge must stay armed (unlike PTT).
		fire(NATIVE_EVENTS.HOTKEY_RELEASED);
		expect(useHotkeyStore.getState().micPhase).toBe("opening");
		expect(micCalls()).toBe(0);

		// Second press: toggle off — active state flips back, phase returns to idle,
		// still no mic relay.
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		expect(useHotkeyStore.getState().isActive).toBe(false);
		expect(useHotkeyStore.getState().micPhase).toBe("idle");
		expect(micCalls()).toBe(0);
	});

	test("mirrors pushToTalkKey changes into the hotkey store accelerator", () => {
		const { rerender } = renderHook(() => usePushToTalk());
		// On mount the hook mirrors the persisted `settings.hotkey.pushToTalkKey`
		// (here the schema default) into the store accelerator. The default is
		// "LCtrl+LMeta" (settings-schema.ts) — the default WinSTT PTT combo.
		expect(useHotkeyStore.getState().accelerator).toBe("LCtrl+LMeta");

		act(() => {
			useSettingsStore.setState({
				settings: {
					...useSettingsStore.getState().settings,
					hotkey: {
						...useSettingsStore.getState().settings.hotkey,
						pushToTalkKey: "LAlt+Space",
					},
				},
			});
		});
		rerender();
		expect(useHotkeyStore.getState().accelerator).toBe("LAlt+Space");
		// Hotkey was re-registered with the new accelerator.
		expect(
			invokes.filter((c) => c === "hotkey_register").length,
		).toBeGreaterThanOrEqual(2);
	});

	test("PTT press re-asserts the silence endpoint + timing disables", () => {
		useSettingsStore.setState({
			settings: {
				...useSettingsStore.getState().settings,
				general: {
					...useSettingsStore.getState().settings.general,
					recordingMode: "ptt",
				},
			},
		});
		renderHook(() => usePushToTalk());
		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBeGreaterThan(
			0,
		);
		// Drop any mount-time pushes so we inspect only what the PRESS emits.
		sentChannels.length = 0;
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);

		const params = sentChannels
			.filter((c) => c.channel === "stt_set_parameter")
			.map((c) => c.args[0] as { parameter: string; value: unknown });
		expect(params).toContainEqual({
			parameter: "silence_endpoint_enabled",
			value: false,
		});
		expect(params).toContainEqual({
			parameter: "silence_timing",
			value: false,
		});

		// The renderer no longer relays `set_microphone` (the backend's handler.rs
		// starts the recorder on the hotkey thread). What it MUST still guarantee is
		// that the endpoint disable is asserted BEFORE the timing disable, in the
		// documented order, so neither the VAD silence endpoint nor the smart-endpoint
		// pause tuning can fire mid-hold. Verify that ordering instead.
		const idxEndpoint = sentChannels.findIndex(
			(c) =>
				c.channel === "stt_set_parameter" &&
				(c.args[0] as { parameter: string }).parameter ===
					"silence_endpoint_enabled",
		);
		const idxTiming = sentChannels.findIndex(
			(c) =>
				c.channel === "stt_set_parameter" &&
				(c.args[0] as { parameter: string }).parameter === "silence_timing",
		);
		expect(idxEndpoint).toBeGreaterThanOrEqual(0);
		expect(idxTiming).toBeGreaterThan(idxEndpoint);
	});

	test("toggle press does NOT force the silence endpoint off (VAD still segments)", () => {
		useSettingsStore.setState({
			settings: {
				...useSettingsStore.getState().settings,
				general: {
					...useSettingsStore.getState().settings.general,
					recordingMode: "toggle",
					manualToggleStop: false,
				},
			},
		});
		renderHook(() => usePushToTalk());
		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBeGreaterThan(
			0,
		);
		sentChannels.length = 0;
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		const forcedOff = sentChannels
			.filter((c) => c.channel === "stt_set_parameter")
			.map((c) => c.args[0] as { parameter: string; value: unknown })
			.some(
				(p) => p.parameter === "silence_endpoint_enabled" && p.value === false,
			);
		expect(forcedOff).toBe(false);
	});

	test("subscribes to recording-stop and tears the listener down on unmount", async () => {
		const { unmount } = renderHook(() => usePushToTalk());
		const beforeUnmount = nativeListenerCount(NATIVE_EVENTS.STT_RECORDING_STOP);
		expect(beforeUnmount).toBeGreaterThanOrEqual(1);
		// Firing the event must not throw and must leave the badge idle.
		fire(NATIVE_EVENTS.STT_RECORDING_STOP);
		expect(useHotkeyStore.getState().micPhase).toBe("idle");
		unmount();
		await waitFor(() => {
			expect(nativeListenerCount(NATIVE_EVENTS.STT_RECORDING_STOP)).toBe(
				beforeUnmount - 1,
			);
		});
	});

	describe("decidePressAction (pure)", () => {
		test("ignores server-driven listen mode", () => {
			expect(__test_decidePressAction("listen", false)).toBeNull();
		});

		test("ignores server-driven wakeword mode", () => {
			expect(__test_decidePressAction("wakeword", true)).toBeNull();
		});

		test("ptt always turns mic on and does not persist active state", () => {
			expect(__test_decidePressAction("ptt", false)).toEqual({
				micOn: true,
				persistActive: false,
			});
			// currentActive is irrelevant for ptt.
			expect(__test_decidePressAction("ptt", true)).toEqual({
				micOn: true,
				persistActive: false,
			});
		});

		test("toggle flips the running active state and persists it", () => {
			expect(__test_decidePressAction("toggle", false)).toEqual({
				micOn: true,
				persistActive: true,
			});
			expect(__test_decidePressAction("toggle", true)).toEqual({
				micOn: false,
				persistActive: true,
			});
		});
	});

	describe("shouldReleaseMicOnUp (pure)", () => {
		test("only ptt releases the mic on key-up", () => {
			expect(__test_shouldReleaseMicOnUp("ptt")).toBe(true);
			expect(__test_shouldReleaseMicOnUp("toggle")).toBe(false);
			expect(__test_shouldReleaseMicOnUp("listen")).toBe(false);
			expect(__test_shouldReleaseMicOnUp("wakeword")).toBe(false);
		});
	});

	test("resets isActive on unmount", () => {
		useSettingsStore.setState({
			settings: {
				...useSettingsStore.getState().settings,
				general: {
					...useSettingsStore.getState().settings.general,
					recordingMode: "toggle",
				},
			},
		});
		const { unmount } = renderHook(() => usePushToTalk());
		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBeGreaterThan(
			0,
		);
		fire(NATIVE_EVENTS.HOTKEY_PRESSED);
		expect(useHotkeyStore.getState().isActive).toBe(true);
		unmount();
		expect(useHotkeyStore.getState().isActive).toBe(false);
	});
});
