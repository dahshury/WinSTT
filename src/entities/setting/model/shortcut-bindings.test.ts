import { describe, expect, test } from "bun:test";
import { DEFAULT_SETTINGS } from "./setting";
import { shortcutBindingValue } from "./shortcut-bindings";

describe("shortcutBindingValue", () => {
	test("reads each binding's settings field", () => {
		const settings = {
			...DEFAULT_SETTINGS,
			hotkey: { ...DEFAULT_SETTINGS.hotkey, pushToTalkKey: "F9" },
			tts: { ...DEFAULT_SETTINGS.tts, hotkey: "F10" },
		};
		expect(shortcutBindingValue(settings, "transcribe")).toBe("F9");
		expect(shortcutBindingValue(settings, "read_aloud")).toBe("F10");
		expect(shortcutBindingValue(settings, "repaste")).toBe(
			DEFAULT_SETTINGS.general.repasteHotkey,
		);
	});

	test("an absent section falls back to the default key, not an empty string", () => {
		expect(shortcutBindingValue({}, "transcribe")).toBe(
			DEFAULT_SETTINGS.hotkey.pushToTalkKey,
		);
		expect(shortcutBindingValue(undefined, "transforms")).toBe(
			DEFAULT_SETTINGS.llm.transforms.hotkey,
		);
		expect(shortcutBindingValue({}, "post_processing_profile_swap")).toBe(
			DEFAULT_SETTINGS.llm.profileSwapHotkey,
		);
	});

	test("an explicitly cleared binding stays cleared", () => {
		const settings = {
			...DEFAULT_SETTINGS,
			general: { ...DEFAULT_SETTINGS.general, repasteHotkey: "" },
		};
		expect(shortcutBindingValue(settings, "repaste")).toBe("");
	});
});
