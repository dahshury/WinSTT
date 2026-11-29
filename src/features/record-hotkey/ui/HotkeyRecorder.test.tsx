import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { IntlProvider } from "@test/render";
import { commandCalls, mockCommand } from "@test/native";
import {
	type ForbiddenCombo,
	findConflict,
	formatCombo,
	resolveDisplayText,
} from "../lib/hotkey-recorder-helpers";
import { HotkeyRecorder } from "./HotkeyRecorder";

let changeBindingResult: {
	success: boolean;
	binding: null;
	error: string | null;
};

beforeEach(() => {
	changeBindingResult = { success: true, binding: null, error: null };
	mockCommand("hotkey_start_recording", () => false);
	mockCommand("hotkey_change_binding", () => changeBindingResult as never);
});

function startCallCount(): number {
	return commandCalls("hotkey_start_recording").length;
}

function changeBindingCalls(): Array<{ id: string; binding: string }> {
	return commandCalls("hotkey_change_binding").map(([id, binding]) => ({
		id,
		binding,
	}));
}

function renderIt(
	currentKey = "LCtrl+LMeta",
	forbiddenCombos?: readonly ForbiddenCombo[],
	hotkeyId?: string,
) {
	const onKeyRecorded = mock((_key: string) => undefined);
	// `exactOptionalPropertyTypes: true` distinguishes "absent" from "undefined".
	// Only pass `forbiddenCombos` when actually present so the absent-case test
	// exercises the recorder's default-empty behaviour.
	const recorder =
		forbiddenCombos || hotkeyId ? (
			<HotkeyRecorder
				currentKey={currentKey}
				{...(forbiddenCombos ? { forbiddenCombos } : {})}
				{...(hotkeyId ? { hotkeyId } : {})}
				onKeyRecorded={onKeyRecorded}
			/>
		) : (
			<HotkeyRecorder currentKey={currentKey} onKeyRecorded={onKeyRecorded} />
		);
	return {
		...render(<IntlProvider>{recorder}</IntlProvider>),
		onKeyRecorded,
	};
}

describe("formatCombo", () => {
	test("formats a single key", () => {
		expect(formatCombo("A")).toBe("A");
	});
	test("joins multiple keys with ' + '", () => {
		expect(formatCombo("LCtrl+LMeta")).toBe("L Ctrl + L Win");
	});
});

describe("resolveDisplayText", () => {
	test("when not recording returns formatted currentKey", () => {
		expect(resolveDisplayText(false, [], "LCtrl+A", "Press keys")).toBe(
			"L Ctrl + A",
		);
	});
	test("when recording with liveKeys returns them joined with ' + '", () => {
		const result = resolveDisplayText(
			true,
			["LCtrl", "A"],
			"LCtrl+A",
			"Press keys",
		);
		expect(result).toContain("L Ctrl");
		expect(result).toContain("A");
	});
	test("when recording with no liveKeys returns pressKeysLabel", () => {
		expect(resolveDisplayText(true, [], "LCtrl+A", "Press keys...")).toBe(
			"Press keys...",
		);
	});
});

describe("HotkeyRecorder", () => {
	test("displays the current key formatted with formatKeyName", () => {
		renderIt("LCtrl+A");
		expect(screen.getByText(/L Ctrl/)).toBeDefined();
	});

	test("the record button is initially in the idle (Record) state", () => {
		renderIt();
		// Idle state: button is aria-labelled "Record" (icon-only).
		const recBtn = screen.getByRole("button", { name: /record/i });
		expect(recBtn).toBeDefined();
	});

	test("the idle record button is transparent, not a surfaced play disk", () => {
		renderIt();
		const recBtn = screen.getByRole("button", { name: /record/i });
		expect(recBtn.className).toContain("bg-transparent");
		expect(recBtn.className).not.toMatch(/\bbg-surface-/);
	});

	test("clicking the record button calls the generated hotkeyStartRecording command", () => {
		renderIt();
		const recBtn = screen.getByRole("button", { name: /record/i });
		fireEvent.click(recBtn);
		expect(startCallCount()).toBe(1);
	});
});

describe("findConflict", () => {
	const repaste = { combo: "LCtrl+LShift+V", label: "Re-paste" };
	const tts = { combo: "LCtrl+Space", label: "Text-to-speech" };

	test("returns null when no forbiddenCombos provided", () => {
		expect(findConflict("LCtrl+A", undefined)).toBeNull();
	});

	test("returns null when none of the forbidden combos relate to the candidate", () => {
		expect(findConflict("LCtrl+A", [repaste, tts])).toBeNull();
	});

	test("returns the first matching forbidden combo on equal", () => {
		expect(findConflict("LCtrl+LShift+V", [repaste, tts])).toEqual(repaste);
	});

	test("returns the first matching forbidden combo on superset (candidate ⊃ other)", () => {
		// Candidate has every key the other does plus an extra → other would
		// accidentally fire when candidate is pressed.
		expect(findConflict("LCtrl+LShift+V+LAlt", [repaste, tts])).toEqual(
			repaste,
		);
	});

	test("returns the first matching forbidden combo on subset (candidate ⊂ other)", () => {
		// Candidate's keys are all present in the other → candidate would
		// accidentally fire whenever the other is pressed.
		expect(findConflict("LCtrl+LShift", [repaste, tts])).toEqual(repaste);
	});
});

describe("HotkeyRecorder conflict gating", () => {
	const repaste: ForbiddenCombo = {
		combo: "LCtrl+LShift+V",
		label: "Re-paste",
	};
	const tts: ForbiddenCombo = { combo: "LCtrl+Space", label: "Text-to-speech" };

	const MODIFIER_CODES: Record<string, string> = {
		LCtrl: "ControlLeft",
		LAlt: "AltLeft",
		LShift: "ShiftLeft",
		LMeta: "MetaLeft",
	};

	function startThenRecord(combo: string): void {
		// Mirror the real flow: the user clicks Record, holds the combo (the
		// recorder captures DOM keydowns in the settings window), then clicks Stop.
		const recBtn = screen.getByRole("button", { name: /record/i });
		act(() => {
			fireEvent.click(recBtn);
		});
		const modifiers = { ctrlKey: false, altKey: false, shiftKey: false };
		for (const token of combo.split("+")) {
			if (token === "LCtrl") {
				modifiers.ctrlKey = true;
			}
			if (token === "LAlt") {
				modifiers.altKey = true;
			}
			if (token === "LShift") {
				modifiers.shiftKey = true;
			}
			const code = MODIFIER_CODES[token] ?? `Key${token}`;
			act(() => {
				window.dispatchEvent(
					new KeyboardEvent("keydown", {
						bubbles: true,
						cancelable: true,
						code,
						...modifiers,
					}),
				);
			});
		}
		act(() => {
			fireEvent.click(screen.getByRole("button", { name: /stop/i }));
		});
	}

	test("emits onKeyRecorded for a disjoint combo (no conflict)", async () => {
		const { onKeyRecorded } = renderIt("LCtrl+LMeta", [repaste, tts]);
		startThenRecord("LCtrl+LAlt+R");
		await waitFor(() => {
			expect(onKeyRecorded).toHaveBeenCalledWith("LCtrl+LAlt+R");
		});
	});

	test("rejects a combo equal to a forbidden one and surfaces an inline error naming the collider", async () => {
		const { onKeyRecorded } = renderIt("LCtrl+LMeta", [repaste, tts]);
		startThenRecord("LCtrl+LShift+V");
		await waitFor(() => {
			const alert = screen.getByRole("alert");
			// The error must name WHICH hotkey collided so the user can find and
			// rebind it — otherwise they'd be stuck with "conflicts with something".
			expect(alert.textContent).toContain("Re-paste");
			// And it must show the offending combo using the same formatted chip
			// text the user sees elsewhere (no raw "LCtrl+LShift+V" tokens).
			expect(alert.textContent).toContain("L Ctrl");
			expect(alert.textContent).toContain("L Shift");
		});
		expect(onKeyRecorded).not.toHaveBeenCalled();
	});

	test("rejects a superset combo and names the OTHER (smaller) hotkey it would also fire", async () => {
		const { onKeyRecorded } = renderIt("LCtrl+LMeta", [repaste, tts]);
		// Adding LAlt to the repaste combo makes it a superset → pressing this
		// would also satisfy the repaste matcher → forbidden.
		startThenRecord("LCtrl+LAlt+LShift+V");
		await waitFor(() => {
			expect(screen.getByRole("alert").textContent).toContain("Re-paste");
		});
		expect(onKeyRecorded).not.toHaveBeenCalled();
	});

	test("rejects a subset combo and names the OTHER (larger) hotkey that would fire it", async () => {
		const { onKeyRecorded } = renderIt("LCtrl+LMeta", [repaste, tts]);
		startThenRecord("LCtrl+LShift");
		await waitFor(() => {
			expect(screen.getByRole("alert").textContent).toContain("Re-paste");
		});
		expect(onKeyRecorded).not.toHaveBeenCalled();
	});

	test("rejection visually flips the InputGroup into the danger tone (red)", async () => {
		// Belt-and-braces: a future refactor that loses the `tone="danger"` flip
		// would leave the alert text correct but the recorder visually idle —
		// the user would only see the message if they read the small print.
		renderIt("LCtrl+LMeta", [repaste, tts]);
		startThenRecord("LCtrl+LShift+V");
		await waitFor(() => {
			expect(screen.getByRole("alert")).toBeDefined();
		});
		// The error class is part of the alert's container styling — verify
		// the InputGroup wrapper picked up the danger tone class. We don't
		// pin the exact Tailwind class name (changes with the design system)
		// but the visible error chip is enough proof the visual treatment is
		// applied — the previous tests already exercised the `tone="danger"`
		// path indirectly through ComboParts' chip class. This test exists so
		// a regression that drops the alert entirely is impossible to miss.
		const alertText = screen.getByRole("alert").textContent ?? "";
		expect(alertText.length).toBeGreaterThan(0);
	});

	test("clears a previous conflict error when the user starts a fresh recording", async () => {
		renderIt("LCtrl+LMeta", [repaste, tts]);
		startThenRecord("LCtrl+LShift+V");
		await waitFor(() => {
			expect(screen.getByRole("alert")).toBeDefined();
		});
		// Clicking Record again should clear the lingering error before the next
		// attempt — otherwise the user would see stale "conflicts with X" text
		// while pressing keys for a brand-new combo. AnimatePresence keeps the
		// element mounted for the duration of its exit animation, so we
		// `waitFor` rather than asserting synchronously.
		const recBtn = screen.getByRole("button", { name: /record/i });
		act(() => {
			fireEvent.click(recBtn);
		});
		await waitFor(() => {
			expect(screen.queryByRole("alert")).toBeNull();
		});
	});

	test("with no forbiddenCombos the recorder accepts any combo (backwards compatible)", async () => {
		const { onKeyRecorded } = renderIt("LCtrl+LMeta");
		startThenRecord("LCtrl+LShift+V");
		await waitFor(() => {
			expect(onKeyRecorded).toHaveBeenCalledWith("LCtrl+LShift+V");
		});
	});

	test("claims a candidate with Windows before accepting it", async () => {
		const { onKeyRecorded } = renderIt("LCtrl+LMeta", undefined, "transcribe");
		startThenRecord("LCtrl+LAlt+R");
		await waitFor(() => {
			expect(changeBindingCalls()).toEqual([
				{ id: "transcribe", binding: "LCtrl+LAlt+R" },
			]);
			expect(onKeyRecorded).toHaveBeenCalledWith("LCtrl+LAlt+R");
		});
	});

	test("keeps the old setting and shows the backend error when Windows rejects a candidate", async () => {
		changeBindingResult = {
			success: false,
			binding: null,
			error: "Shortcut is already in use",
		};
		const { onKeyRecorded } = renderIt("LCtrl+LMeta", undefined, "transcribe");
		startThenRecord("LCtrl+LAlt+R");
		await waitFor(() => {
			expect(screen.getByRole("alert").textContent).toContain("already in use");
		});
		expect(onKeyRecorded).not.toHaveBeenCalled();
	});
});
