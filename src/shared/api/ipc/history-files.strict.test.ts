import { describe, expect, test } from "bun:test";
import {
	invokedCommandNames,
	mockCommand,
	simulateNoNativeRuntime,
} from "@test/native";
import {
	clearTranscriptionHistory,
	deleteTranscriptionHistoryEntry,
	diagSaveBundle,
} from "./history-files";

describe("strict destructive and diagnostics commands", () => {
	test("rejects a clear response that did not clear", async () => {
		mockCommand("history_clear", () => ({ cleared: false }));

		await expect(clearTranscriptionHistory()).rejects.toThrow(
			"did not clear history",
		);
	});

	test("preserves a native delete failure instead of returning a fallback", async () => {
		mockCommand("history_delete", () =>
			Promise.reject(new Error("history db is locked")),
		);

		await expect(deleteTranscriptionHistoryEntry("42")).rejects.toThrow(
			"history db is locked",
		);
	});

	test("preserves diagnostic bundle command failures", async () => {
		mockCommand("diag_save_bundle", () =>
			Promise.reject(new Error("bundle write failed")),
		);

		await expect(diagSaveBundle()).rejects.toThrow("bundle write failed");
	});

	test("serves the preview result without invoking when there is no native runtime", async () => {
		simulateNoNativeRuntime();

		expect(await clearTranscriptionHistory()).toEqual({ cleared: true });
		expect(invokedCommandNames()).toEqual([]);
	});
});
