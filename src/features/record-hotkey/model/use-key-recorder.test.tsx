import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, renderHook, waitFor } from "@testing-library/react";
import { commandCalls, mockCommand } from "@test/native";
import { useKeyRecorder } from "./use-key-recorder";

beforeEach(() => {
	mockCommand("hotkey_start_recording", () => false);
});

// Track held modifier codes so dispatched events carry a realistic modifier
// bitmask: a real browser event always reports its own modifier as down on
// keydown / up on keyup, and the recorder now reconciles its held set against
// that bitmask (stale-keyup pruning).
const heldCodes = new Set<string>();
afterEach(() => {
	heldCodes.clear();
});

function familyHeld(prefix: "Control" | "Shift" | "Alt" | "Meta"): boolean {
	return heldCodes.has(`${prefix}Left`) || heldCodes.has(`${prefix}Right`);
}

function keyEvent(type: "keydown" | "keyup", code: string) {
	if (type === "keydown") {
		heldCodes.add(code);
	} else {
		heldCodes.delete(code);
	}
	window.dispatchEvent(
		new KeyboardEvent(type, {
			bubbles: true,
			cancelable: true,
			code,
			ctrlKey: familyHeld("Control"),
			shiftKey: familyHeld("Shift"),
			altKey: familyHeld("Alt"),
			metaKey: familyHeld("Meta"),
		}),
	);
}

describe("useKeyRecorder", () => {
	test("initial state: not recording, no key, no liveKeys", () => {
		const { result } = renderHook(() => useKeyRecorder());
		expect(result.current.recording).toBe(false);
		expect(result.current.key).toBeNull();
		expect(result.current.liveKeys).toEqual([]);
	});

	test("startRecording sets recording=true and invokes hotkey_start_recording", async () => {
		const { result } = renderHook(() => useKeyRecorder());
		act(() => result.current.startRecording());
		await waitFor(() => {
			expect(result.current.recording).toBe(true);
		});
		expect(commandCalls("hotkey_start_recording")).toHaveLength(1);
	});

	test("stopRecording sets recording=false", async () => {
		const { result } = renderHook(() => useKeyRecorder());
		act(() => result.current.startRecording());
		act(() => result.current.stopRecording());
		await waitFor(() => {
			expect(result.current.recording).toBe(false);
		});
		expect(commandCalls("hotkey_stop_recording")).toHaveLength(1);
	});

	test("liveKeys updates as DOM keydowns arrive", async () => {
		const { result } = renderHook(() => useKeyRecorder());
		act(() => result.current.startRecording());
		act(() => keyEvent("keydown", "ControlLeft"));
		act(() => keyEvent("keydown", "KeyA"));
		await waitFor(() => {
			expect(result.current.liveKeys).toEqual(["LCtrl", "A"]);
		});
	});

	test("stopRecording sets the final key, clears liveKeys, and stops recording", async () => {
		const { result } = renderHook(() => useKeyRecorder());
		act(() => result.current.startRecording());
		act(() => keyEvent("keydown", "ControlLeft"));
		act(() => keyEvent("keydown", "KeyA"));
		act(() => result.current.stopRecording());
		await waitFor(() => {
			expect(result.current.key).toBe("LCtrl+A");
		});
		expect(result.current.recording).toBe(false);
		expect(result.current.liveKeys).toEqual([]);
	});

	test("Escape cancels the recording without setting a key", async () => {
		const { result } = renderHook(() => useKeyRecorder());
		act(() => result.current.startRecording());
		act(() => keyEvent("keydown", "Escape"));
		await waitFor(() => {
			expect(result.current.recording).toBe(false);
		});
		expect(result.current.key).toBeNull();
		expect(commandCalls("hotkey_stop_recording")).toHaveLength(1);
	});

	test("stopRecording commits a two-modifier combo captured in the renderer", async () => {
		const recorded: string[] = [];
		const { result } = renderHook(() =>
			useKeyRecorder({ onKeyRecorded: (k) => recorded.push(k) }),
		);

		act(() => result.current.startRecording());
		act(() => keyEvent("keydown", "ControlLeft"));
		act(() => keyEvent("keydown", "MetaLeft"));
		act(() => result.current.stopRecording());

		await waitFor(() => {
			expect(result.current.key).toBe("LCtrl+LMeta");
		});
		expect(recorded).toEqual(["LCtrl+LMeta"]);
		expect(result.current.recording).toBe(false);
	});

	test("a swallowed modifier keyup cannot strand a stale modifier", () => {
		const { result } = renderHook(() => useKeyRecorder());
		act(() => result.current.startRecording());
		act(() => keyEvent("keydown", "AltLeft"));
		// Windows swallows the Alt keyup (e.g. during the Alt+Shift keyboard
		// layout switch): no keyup ever arrives, but the NEXT event's modifier
		// bitmask reports Alt as up — the recorder must reconcile against it.
		heldCodes.delete("AltLeft");
		act(() => keyEvent("keydown", "ShiftLeft"));
		expect(result.current.liveKeys).toEqual(["LShift"]);
	});

	test("stopRecording ignores a lone modifier key", async () => {
		const recorded: string[] = [];
		const { result } = renderHook(() =>
			useKeyRecorder({ onKeyRecorded: (k) => recorded.push(k) }),
		);

		act(() => result.current.startRecording());
		act(() => keyEvent("keydown", "ControlLeft"));
		act(() => result.current.stopRecording());

		await waitFor(() => {
			expect(result.current.recording).toBe(false);
		});
		expect(result.current.key).toBeNull();
		expect(recorded).toEqual([]);
	});

	test("only the instance that started recording commits the combo", async () => {
		const pttCalled: string[] = [];
		const ttsCalled: string[] = [];
		const pttHook = renderHook(() =>
			useKeyRecorder({ onKeyRecorded: (k) => pttCalled.push(k) }),
		);
		const ttsHook = renderHook(() =>
			useKeyRecorder({ onKeyRecorded: (k) => ttsCalled.push(k) }),
		);

		// Only TTS starts recording — PTT is idle but its window keydown
		// listener is still mounted.
		act(() => ttsHook.result.current.startRecording());
		act(() => keyEvent("keydown", "ControlLeft"));
		act(() => keyEvent("keydown", "KeyT"));
		act(() => ttsHook.result.current.stopRecording());

		await waitFor(() => {
			expect(ttsHook.result.current.key).toBe("LCtrl+T");
		});
		expect(ttsCalled).toEqual(["LCtrl+T"]);
		expect(pttCalled).toEqual([]);
		expect(pttHook.result.current.key).toBeNull();
	});

	test("unmount removes the window key listeners", () => {
		const recorded: string[] = [];
		const { result, unmount } = renderHook(() =>
			useKeyRecorder({ onKeyRecorded: (k) => recorded.push(k) }),
		);
		act(() => result.current.startRecording());
		unmount();
		act(() => keyEvent("keydown", "ControlLeft"));
		act(() => keyEvent("keydown", "KeyT"));
		expect(recorded).toEqual([]);
	});
});
