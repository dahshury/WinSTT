import { beforeEach, describe, expect, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import { emitNativeEvent, mockCommand } from "@test/native";
import type { ModeTransitionPayload } from "@/shared/api/ipc-client";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import {
	initModeTransitionStore,
	useModeTransitionStore,
} from "./transition-store";

function payload(
	overrides: Partial<ModeTransitionPayload>,
): ModeTransitionPayload {
	return {
		error: null,
		from: "ptt",
		generation: 1,
		phase: "preparing",
		to: "listen",
		...overrides,
	};
}

function reset() {
	useModeTransitionStore.setState({
		isPreparing: false,
		transition: payload({ generation: 0, phase: "idle", to: "ptt" }),
	});
}

describe("useModeTransitionStore", () => {
	beforeEach(() => {
		reset();
	});

	test("a preparing phase locks the mode controls", () => {
		useModeTransitionStore.getState().apply(payload({}));
		expect(useModeTransitionStore.getState().isPreparing).toBe(true);
		expect(useModeTransitionStore.getState().transition.to).toBe("listen");
	});

	test("ready and failed both unlock the controls", () => {
		useModeTransitionStore.getState().apply(payload({}));
		useModeTransitionStore.getState().apply(payload({ phase: "ready" }));
		expect(useModeTransitionStore.getState().isPreparing).toBe(false);

		useModeTransitionStore.getState().apply(payload({ generation: 2 }));
		useModeTransitionStore.getState().apply(
			payload({
				error: "no realtime model",
				generation: 2,
				phase: "failed",
			}),
		);
		// A failed switch must not strand the switcher — the user has to be able
		// to pick a different mode.
		expect(useModeTransitionStore.getState().isPreparing).toBe(false);
		expect(useModeTransitionStore.getState().transition.error).toBe(
			"no realtime model",
		);
	});

	test("a stale generation cannot clear a newer transition", () => {
		useModeTransitionStore.getState().apply(payload({ generation: 5 }));
		// The pull command resolving late (or an event from a superseded switch)
		// must not unlock controls the current switch is still holding.
		useModeTransitionStore
			.getState()
			.apply(payload({ generation: 4, phase: "ready" }));
		expect(useModeTransitionStore.getState().isPreparing).toBe(true);
		expect(useModeTransitionStore.getState().transition.generation).toBe(5);
	});

	test("a settle for the current generation is applied", () => {
		useModeTransitionStore.getState().apply(payload({ generation: 5 }));
		useModeTransitionStore
			.getState()
			.apply(payload({ generation: 5, phase: "ready" }));
		expect(useModeTransitionStore.getState().isPreparing).toBe(false);
	});

	test("subscribing pulls the phase for a window that mounted mid-switch", async () => {
		mockCommand("recording_mode_transition_state", () =>
			payload({ generation: 3 }),
		);
		const unsubscribe = initModeTransitionStore();
		await waitFor(() => {
			expect(useModeTransitionStore.getState().isPreparing).toBe(true);
		});
		expect(useModeTransitionStore.getState().transition.to).toBe("listen");

		emitNativeEvent(
			NATIVE_EVENTS.RECORDING_MODE_TRANSITION,
			payload({ generation: 3, phase: "ready" }),
		);
		expect(useModeTransitionStore.getState().isPreparing).toBe(false);
		unsubscribe();
	});
});
