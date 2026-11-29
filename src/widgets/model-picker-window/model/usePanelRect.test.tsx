import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { mockCommand, nativeListenerCount } from "@test/native";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import { usePanelRect } from "./usePanelRect";

const originalRequestAnimationFrame = window.requestAnimationFrame;
const originalCancelAnimationFrame = window.cancelAnimationFrame;

const LIFECYCLE_EVENTS = [
	NATIVE_EVENTS.MODEL_PICKER_ANCHOR,
	NATIVE_EVENTS.MODEL_PICKER_CLOSING,
	NATIVE_EVENTS.MODEL_PICKER_PREPARE,
] as const;

beforeEach(() => {
	// Model a native-hidden WebView whose animation frames are suspended. The
	// readiness handshake must not depend on a frame that cannot arrive yet.
	window.requestAnimationFrame = () => 1;
	window.cancelAnimationFrame = () => undefined;
});

afterEach(() => {
	cleanup();
	window.requestAnimationFrame = originalRequestAnimationFrame;
	window.cancelAnimationFrame = originalCancelAnimationFrame;
});

describe("usePanelRect readiness handshake", () => {
	test("requests the anchor immediately after every native listener installs", async () => {
		// Snapshot which lifecycle listeners are live at the moment the renderer
		// acknowledges readiness: all three must already be installed.
		const listenersAtReady: number[][] = [];
		const ready = mockCommand("window_model_picker_ready", () => {
			listenersAtReady.push(
				LIFECYCLE_EVENTS.map((event) => nativeListenerCount(event)),
			);
			return null;
		});

		renderHook(() => usePanelRect(false));

		await waitFor(() => {
			expect(ready).toHaveBeenCalledTimes(1);
		});
		expect(listenersAtReady).toEqual([[1, 1, 1]]);
	});
});
