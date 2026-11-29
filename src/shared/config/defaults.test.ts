import { describe, expect, test } from "bun:test";
import { STT_LANGUAGES, ONNX_QUANTIZATIONS } from "./defaults";

describe("STT_LANGUAGES", () => {
	test("first entry is the auto-detect placeholder with empty code", () => {
		expect(STT_LANGUAGES[0]).toEqual({ code: "", name: "Auto-detect" });
	});

	test("contains English with code 'en'", () => {
		expect(
			STT_LANGUAGES.some((l) => l.code === "en" && l.name === "English"),
		).toBe(true);
	});

	test("language codes are unique", () => {
		const codes = STT_LANGUAGES.map((l) => l.code);
		expect(new Set(codes).size).toBe(codes.length);
	});

	test("every entry has a non-empty name and a string code", () => {
		for (const entry of STT_LANGUAGES) {
			expect(typeof entry.code).toBe("string");
			expect(entry.name.length).toBeGreaterThan(0);
		}
	});
});

describe("ONNX_QUANTIZATIONS", () => {
	test("includes int4 for Qwen3-ASR's int4-only ONNX export", () => {
		expect(ONNX_QUANTIZATIONS).toContain("int4");
	});
});
