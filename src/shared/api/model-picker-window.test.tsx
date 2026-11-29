import { afterEach, describe, expect, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import {
	emitNativeEvent,
	mockCommand,
	mockCommandError,
	nativeListenerCount,
} from "@test/native";
import { closeModelPicker, openModelPickerAtRect } from "./model-picker-window";
import {
	setModelPickerWindowOpen,
	useModelPickerWindowOpen,
} from "./model-picker-window-state";
import { NATIVE_EVENTS } from "./native-events";

const anchor = { x: 10, y: 20, width: 300, height: 40 };

afterEach(() => {
	act(() => setModelPickerWindowOpen(false));
});

describe("detached model picker hover state", () => {
	test("suppresses hover immediately and restores it when the native picker closes", () => {
		const command = mockCommand("window_open", () => null);
		const { result } = renderHook(useModelPickerWindowOpen);
		act(() => openModelPickerAtRect(anchor, { pickerKind: "tts" }));
		expect(result.current).toBe(true);
		expect(command).toHaveBeenCalledWith(
			"model-picker",
			10,
			20,
			300,
			40,
			"tts",
			null,
			null,
		);
		expect(
			nativeListenerCount(NATIVE_EVENTS.MODEL_PICKER_CLOSING),
		).toBeGreaterThan(0);
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.MODEL_PICKER_CLOSING);
		});
		expect(result.current).toBe(false);
	});

	test("restores hover when opening the picker fails", async () => {
		mockCommandError("window_open", "Window unavailable");
		const { result } = renderHook(useModelPickerWindowOpen);
		await act(async () => openModelPickerAtRect(anchor));
		expect(result.current).toBe(false);
	});

	test("explicit close restores hover", () => {
		mockCommand("window_close", () => null);
		const { result } = renderHook(useModelPickerWindowOpen);
		act(() => setModelPickerWindowOpen(true));
		act(() => closeModelPicker());
		expect(result.current).toBe(false);
	});
});
