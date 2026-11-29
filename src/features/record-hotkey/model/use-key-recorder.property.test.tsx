import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { mockCommand } from "@test/native";
import { useKeyRecorder } from "./use-key-recorder";

// ─── Driver ────────────────────────────────────────────────────────────
// The hook's state machine is driven by four actions:
//   1. startRecording()  → invokes hotkey_start_recording (suspends live shortcuts)
//   2. stopRecording()   → commits the peak combo, invokes hotkey_stop_recording
//   3. window keydown    → a key joins the held/peak set while recording
//   4. window keyup      → a key leaves the held set while recording
//
// Key capture is renderer-side (DOM keydown/keyup in the settings window);
// the properties below drive random permutations of these actions and verify
// the recorder's invariants.

beforeEach(() => {
	mockCommand("hotkey_start_recording", () => false);
});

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

// ─── Arbitraries ───────────────────────────────────────────────────────
// DOM key codes the recorder understands; mix modifiers + ordinary keys to
// mirror the real hotkey vocabulary. Escape is excluded (it cancels).
const KEY_CODE = fc.constantFrom(
	"ControlLeft",
	"ControlRight",
	"ShiftLeft",
	"ShiftRight",
	"AltLeft",
	"AltRight",
	"MetaLeft",
	"MetaRight",
	"KeyA",
	"KeyB",
	"Enter",
	"Tab",
	"F1",
	"Space",
);

type Action =
	| { tag: "start" }
	| { tag: "stop" }
	| { tag: "down"; code: string }
	| { tag: "up"; code: string };

const ACTION_ARB: fc.Arbitrary<Action> = fc.oneof(
	fc.constant<Action>({ tag: "start" }),
	fc.constant<Action>({ tag: "stop" }),
	KEY_CODE.map<Action>((code) => ({ tag: "down", code })),
	KEY_CODE.map<Action>((code) => ({ tag: "up", code })),
);

function applyAction(
	result: { current: ReturnType<typeof useKeyRecorder> },
	action: Action,
) {
	switch (action.tag) {
		case "start":
			act(() => result.current.startRecording());
			break;
		case "stop":
			act(() => result.current.stopRecording());
			break;
		case "down":
			act(() => keyEvent("keydown", action.code));
			break;
		case "up":
			act(() => keyEvent("keyup", action.code));
			break;
		default: {
			const _exhaustive: never = action;
			throw new Error(`unreachable: ${String(_exhaustive)}`);
		}
	}
}

function isStringOrNull(v: unknown): v is string | null {
	return v === null || typeof v === "string";
}

// ─── Properties ────────────────────────────────────────────────────────

test("property: state fields are always well-typed (no undefined leaks)", () => {
	fc.assert(
		fc.property(fc.array(ACTION_ARB, { maxLength: 20 }), (actions) => {
			heldCodes.clear();
			const { result, unmount } = renderHook(() => useKeyRecorder());
			try {
				for (const action of actions) {
					applyAction(result, action);
					expect(typeof result.current.recording).toBe("boolean");
					expect(isStringOrNull(result.current.key)).toBe(true);
					expect(Array.isArray(result.current.liveKeys)).toBe(true);
					for (const k of result.current.liveKeys) {
						expect(typeof k).toBe("string");
					}
				}
			} finally {
				unmount();
			}
		}),
		{ numRuns: 75 },
	);
});

test("property: a final stop terminates recording (no stuck-in-recording state)", () => {
	fc.assert(
		fc.property(fc.array(ACTION_ARB, { maxLength: 15 }), (actions) => {
			heldCodes.clear();
			const { result, unmount } = renderHook(() => useKeyRecorder());
			try {
				for (const action of actions) {
					applyAction(result, action);
				}
				applyAction(result, { tag: "stop" });
				expect(result.current.recording).toBe(false);
				// Once stopped, further keys never flow into liveKeys.
				const before = result.current.liveKeys;
				applyAction(result, { tag: "down", code: "KeyA" });
				expect(result.current.liveKeys).toEqual(before);
			} finally {
				unmount();
			}
		}),
		{ numRuns: 75 },
	);
});

test("property: keys are ignored while not recording", () => {
	fc.assert(
		fc.property(fc.array(KEY_CODE, { maxLength: 4 }), (codes) => {
			heldCodes.clear();
			const calls: string[] = [];
			const { result, unmount } = renderHook(() =>
				useKeyRecorder({ onKeyRecorded: (k) => calls.push(k) }),
			);
			try {
				for (const code of codes) {
					applyAction(result, { tag: "down", code });
				}
				expect(result.current.liveKeys).toEqual([]);
				expect(result.current.key).toBeNull();
				expect(calls).toEqual([]);
			} finally {
				unmount();
			}
		}),
		{ numRuns: 60 },
	);
});

test("property: at most one commit per start (a second stop is a no-op)", () => {
	fc.assert(
		fc.property(fc.array(KEY_CODE, { minLength: 1, maxLength: 4 }), (codes) => {
			heldCodes.clear();
			const calls: string[] = [];
			const { result, unmount } = renderHook(() =>
				useKeyRecorder({ onKeyRecorded: (k) => calls.push(k) }),
			);
			try {
				applyAction(result, { tag: "start" });
				for (const code of codes) {
					applyAction(result, { tag: "down", code });
				}
				applyAction(result, { tag: "stop" });
				const committed = [...calls];
				expect(committed.length).toBeLessThanOrEqual(1);
				applyAction(result, { tag: "stop" });
				expect(calls).toEqual(committed);
			} finally {
				unmount();
			}
		}),
		{ numRuns: 60 },
	);
});

test("property: idempotent stop — repeated stops leave recording stopped", () => {
	fc.assert(
		fc.property(fc.integer({ min: 2, max: 6 }), (n) => {
			const { result, unmount } = renderHook(() => useKeyRecorder());
			try {
				applyAction(result, { tag: "start" });
				for (let i = 0; i < n; i++) {
					applyAction(result, { tag: "stop" });
				}
				expect(result.current.recording).toBe(false);
			} finally {
				unmount();
			}
		}),
		{ numRuns: 50 },
	);
});

test("property: start resets prior key + liveKeys cleanly (no leaked state)", () => {
	fc.assert(
		fc.property(fc.array(ACTION_ARB, { maxLength: 12 }), (actions) => {
			heldCodes.clear();
			const { result, unmount } = renderHook(() => useKeyRecorder());
			try {
				for (const action of actions) {
					applyAction(result, action);
				}
				applyAction(result, { tag: "start" });
				expect(result.current.recording).toBe(true);
				expect(result.current.key).toBeNull();
				expect(result.current.liveKeys).toEqual([]);
			} finally {
				unmount();
			}
		}),
		{ numRuns: 60 },
	);
});

test("property: only the recording instance commits on shared window keys", () => {
	fc.assert(
		fc.property(fc.array(KEY_CODE, { minLength: 1, maxLength: 4 }), (codes) => {
			heldCodes.clear();
			const ownerCalls: string[] = [];
			const otherCalls: string[] = [];
			const owner = renderHook(() =>
				useKeyRecorder({ onKeyRecorded: (k) => ownerCalls.push(k) }),
			);
			const other = renderHook(() =>
				useKeyRecorder({ onKeyRecorded: (k) => otherCalls.push(k) }),
			);
			try {
				applyAction(owner.result, { tag: "start" });
				for (const code of codes) {
					applyAction(owner.result, { tag: "down", code });
				}
				applyAction(owner.result, { tag: "stop" });
				applyAction(other.result, { tag: "stop" });
				expect(other.result.current.key).toBeNull();
				expect(otherCalls).toEqual([]);
				expect(ownerCalls.length).toBeLessThanOrEqual(1);
			} finally {
				owner.unmount();
				other.unmount();
			}
		}),
		{ numRuns: 50 },
	);
});

test("property: invariant — recording=true implies startRecording ran at least once", () => {
	fc.assert(
		fc.property(fc.array(ACTION_ARB, { maxLength: 20 }), (actions) => {
			heldCodes.clear();
			const { result, unmount } = renderHook(() => useKeyRecorder());
			let hasStarted = false;
			try {
				for (const action of actions) {
					if (action.tag === "start") {
						hasStarted = true;
					}
					applyAction(result, action);
					if (result.current.recording) {
						expect(hasStarted).toBe(true);
					}
				}
			} finally {
				unmount();
			}
		}),
		{ numRuns: 60 },
	);
});
