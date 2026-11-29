import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	act,
	type RenderHookResult,
	renderHook,
	waitFor,
} from "@testing-library/react";
import {
	_resetInputDevicesCacheForTests,
	useInputDevices,
} from "./use-input-devices";
import { emitNativeEvent, mockCommand } from "@test/native";
import { NATIVE_EVENTS } from "@/shared/api/native-events";

// `useInputDevices` fetches via `audioGetDevices()` / `audioRefreshDevices()`,
// which call the generated `commands.audioListInputDevices()` /
// `commands.audioRefreshInputDevices()`. Both are faked here and served from one
// queue; every fetch is counted into one recorder so the assertions read the
// same whichever of the two the hook used.
let invokeQueue: unknown[] = [];
let fetchCount = 0;

// Track every rendered hook so afterEach can UNMOUNT it. The hook installs a
// `navigator.mediaDevices` listener and a 200 ms devicechange debounce
// `setTimeout`; leaving instances mounted leaks a pending refresh()/timer that
// resolves during a LATER test file (bun shares one happy-dom + event loop
// across files), polluting victims like useDeviceSwitchFeedback.
const mountedHooks: RenderHookResult<unknown, unknown>[] = [];

function renderTrackedHook() {
	const handle = renderHook(() => useInputDevices());
	mountedHooks.push(handle as unknown as RenderHookResult<unknown, unknown>);
	return handle;
}

interface FakeMediaDevices {
	addEventListener: (type: string, handler: EventListener) => void;
	dispatchEvent: (event: Event) => boolean;
	removeEventListener: (type: string, handler: EventListener) => void;
}

function installFakeMediaDevices(): {
	mediaDevices: FakeMediaDevices;
	addedListeners: Map<string, EventListener[]>;
} {
	const target = new EventTarget();
	const added = new Map<string, EventListener[]>();
	const fake: FakeMediaDevices = {
		addEventListener: (type, handler) => {
			target.addEventListener(type, handler);
			const list = added.get(type) ?? [];
			list.push(handler);
			added.set(type, list);
		},
		removeEventListener: (type, handler) => {
			target.removeEventListener(type, handler);
			const list = added.get(type) ?? [];
			added.set(
				type,
				list.filter((l) => l !== handler),
			);
		},
		dispatchEvent: (event) => target.dispatchEvent(event),
	};
	Object.defineProperty(navigator, "mediaDevices", {
		configurable: true,
		writable: true,
		value: fake,
	});
	return { mediaDevices: fake, addedListeners: added };
}

function nextDevicePayload(): never {
	// `commands.audioListInputDevices()` is infallible (returns the raw array, not a
	// specta Result), so resolve the queued payload directly.
	const value = invokeQueue.shift();
	return (value ?? []) as never;
}

function installDeviceCommandFakes(): void {
	invokeQueue = [];
	fetchCount = 0;
	const serve = () => {
		fetchCount += 1;
		return nextDevicePayload();
	};
	mockCommand("audio_list_input_devices", serve);
	mockCommand("audio_refresh_input_devices", serve);
}

function queueDevices(
	devices: Array<{ index: number; name: string; isDefault: boolean }>,
): void {
	invokeQueue.push(devices);
}

beforeEach(() => {
	_resetInputDevicesCacheForTests();
	installDeviceCommandFakes();
});

afterEach(async () => {
	// Unmount every hook rendered this test so its effect cleanup runs
	// (clears the 200 ms devicechange debounce timer + removes the
	// mediaDevices listener) BEFORE we tear down the fake environment. This
	// prevents a pending refresh()/timer from firing during a later test
	// file and polluting victims (e.g. useDeviceSwitchFeedback).
	for (const handle of mountedHooks.splice(0)) {
		act(() => handle.unmount());
	}
	// Let any in-flight refresh() promise + the (now-cancelled) debounce
	// settle before restoring globals, so nothing resolves post-restore. The
	// preload's own afterEach re-installs the native harness after this.
	await act(async () => {
		await new Promise((r) => setTimeout(r, 0));
	});
	try {
		Object.defineProperty(navigator, "mediaDevices", {
			configurable: true,
			writable: true,
			value: undefined,
		});
	} catch {
		// ignore
	}
	_resetInputDevicesCacheForTests();
});

describe("useInputDevices", () => {
	test("fetches devices on mount and reports the default device", async () => {
		installFakeMediaDevices();
		queueDevices([
			{ index: 0, name: "Built-in Mic", isDefault: true },
			{ index: 1, name: "USB Mic", isDefault: false },
		]);
		const { result } = renderTrackedHook();
		await waitFor(() => expect(result.current.devices.length).toBe(2));
		expect(result.current.defaultDevice?.name).toBe("Built-in Mic");
	});

	test("re-fetches when navigator.mediaDevices fires a devicechange event", async () => {
		const { mediaDevices } = installFakeMediaDevices();
		queueDevices([{ index: 0, name: "Built-in Mic", isDefault: true }]);
		const { result } = renderTrackedHook();
		await waitFor(() => expect(result.current.devices.length).toBe(1));

		queueDevices([
			{ index: 0, name: "Built-in Mic", isDefault: true },
			{ index: 2, name: "Newly Plugged USB", isDefault: false },
		]);
		act(() => {
			mediaDevices.dispatchEvent(new Event("devicechange"));
		});
		await waitFor(() => expect(result.current.devices.length).toBe(2));
		expect(result.current.devices[1]?.name).toBe("Newly Plugged USB");
		// Two invocations: one on mount, one on devicechange.
		expect(fetchCount).toBe(2);
	});

	test("updates when the backend broadcasts a changed input-device list", async () => {
		installFakeMediaDevices();
		queueDevices([{ index: 0, name: "Built-in Mic", isDefault: true }]);
		const { result } = renderTrackedHook();
		await waitFor(() => expect(result.current.devices.length).toBe(1));

		act(() => {
			emitNativeEvent(NATIVE_EVENTS.AUDIO_DEVICES_CHANGED, {
				devices: [
					{ index: 0, name: "Built-in Mic", isDefault: true },
					{ index: 4, name: "Bluetooth Headset Mic", isDefault: false },
				],
			});
		});

		await waitFor(() => expect(result.current.devices.length).toBe(2));
		expect(result.current.devices[1]?.name).toBe("Bluetooth Headset Mic");
	});

	test("removes the devicechange listener on unmount", async () => {
		const { addedListeners } = installFakeMediaDevices();
		const { unmount } = renderHook(() => useInputDevices());
		await waitFor(() =>
			expect(addedListeners.get("devicechange")?.length ?? 0).toBe(1),
		);
		unmount();
		expect(addedListeners.get("devicechange")?.length ?? 0).toBe(0);
	});

	test("coalesces a burst of devicechange events into a single re-fetch", async () => {
		// A failed PyAudio open flaps the OS device state and fires 5-10
		// devicechange events in rapid succession.  Without debouncing,
		// each one triggers its own list_input_devices round-trip — a
		// burst we observed at 11:16:15 in the debug log.  The hook
		// should collapse them to one enumeration.
		const { mediaDevices } = installFakeMediaDevices();
		queueDevices([{ index: 0, name: "Built-in Mic", isDefault: true }]);
		const { result } = renderTrackedHook();
		await waitFor(() => expect(result.current.devices.length).toBe(1));

		const callsBeforeBurst = fetchCount;

		// Queue the result for the (single) coalesced refetch.
		queueDevices([
			{ index: 0, name: "Built-in Mic", isDefault: true },
			{ index: 3, name: "After Burst", isDefault: false },
		]);
		// Fire six events back-to-back within the debounce window.
		act(() => {
			for (let i = 0; i < 6; i++) {
				mediaDevices.dispatchEvent(new Event("devicechange"));
			}
		});

		await waitFor(() => expect(result.current.devices.length).toBe(2));

		const callsAfterBurst = fetchCount;
		// Exactly ONE additional call despite six events.
		expect(callsAfterBurst - callsBeforeBurst).toBe(1);
	});

	test("new hook instances reuse the cached list while refreshing in the background", async () => {
		installFakeMediaDevices();
		queueDevices([{ index: 0, name: "Built-in Mic", isDefault: true }]);
		const first = renderTrackedHook();
		await waitFor(() => expect(first.result.current.devices.length).toBe(1));

		queueDevices([
			{ index: 0, name: "Built-in Mic", isDefault: true },
			{ index: 2, name: "Hot Plug USB Mic", isDefault: false },
		]);
		const second = renderTrackedHook();
		expect(second.result.current.devices.map((d) => d.name)).toEqual([
			"Built-in Mic",
		]);

		await waitFor(() =>
			expect(second.result.current.devices.map((d) => d.name)).toContain(
				"Hot Plug USB Mic",
			),
		);
	});
});
