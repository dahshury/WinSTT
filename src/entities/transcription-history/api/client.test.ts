import { beforeEach, describe, expect, test } from "bun:test";
import {
	invokedCommandNames,
	mockCommand,
	simulateNoNativeRuntime,
} from "@test/native";
import type { PaginatedHistory } from "../model/transcription-history";
import {
	deleteHistoryRow,
	listHistoryPage,
	loadHistoryAudio,
	toggleHistoryRow,
} from "./client";

// Every history command is faked through the native harness; `invokeImpl`
// is the per-test backend response shared by all four.
interface InvokeCall {
	args: unknown[];
	command: string;
}

let invokeCalls: InvokeCall[] = [];
let invokeImpl: (command: string) => Promise<unknown> = async () => undefined;

async function recordInvoke(
	command: string,
	...args: unknown[]
): Promise<never> {
	invokeCalls.push({ command, args });
	return (await invokeImpl(command)) as never;
}

beforeEach(() => {
	invokeCalls = [];
	invokeImpl = async () => undefined;
	mockCommand("history_list", (offset, limit) =>
		recordInvoke("history_list", offset, limit),
	);
	mockCommand("history_delete_row", (id) =>
		recordInvoke("history_delete_row", id),
	);
	mockCommand("history_toggle", (id) => recordInvoke("history_toggle", id));
	mockCommand("history_load_audio_by_row", (id) =>
		recordInvoke("history_load_audio_by_row", id),
	);
});

describe("listHistoryPage", () => {
	test("forwards the command + options and returns the resolved page", async () => {
		const page: PaginatedHistory = {
			entries: [
				{
					fileName: "rec.wav",
					id: 7,
					postProcessedText: null,
					postProcessPrompt: null,
					postProcessRequested: false,
					saved: false,
					timestamp: 1,
					title: "hi",
					transcriptionText: "hello",
				},
			],
			hasMore: true,
		};
		invokeImpl = async () => page;
		const result = await listHistoryPage({ offset: 10, limit: 20 });
		expect(result).toEqual(page);
		expect(invokeCalls).toEqual([{ command: "history_list", args: [10, 20] }]);
	});

	test("falls back to an empty page when invoke resolves null", async () => {
		invokeImpl = async () => null;
		const result = await listHistoryPage({ offset: 0, limit: 5 });
		expect(result).toEqual({ entries: [], hasMore: false });
	});

	test("returns an empty page (no invoke) without a native runtime", async () => {
		simulateNoNativeRuntime();
		const result = await listHistoryPage({ offset: 0, limit: 5 });
		expect(result).toEqual({ entries: [], hasMore: false });
		expect(invokeCalls).toEqual([]);
		expect(invokedCommandNames()).toEqual([]);
	});
});

describe("deleteHistoryRow", () => {
	test("returns true only when the result reports deleted === true", async () => {
		invokeImpl = async () => ({ deleted: true });
		expect(await deleteHistoryRow(42)).toBe(true);
		expect(invokeCalls).toEqual([
			{ command: "history_delete_row", args: [42] },
		]);
	});

	test("returns false when deleted is false", async () => {
		invokeImpl = async () => ({ deleted: false });
		expect(await deleteHistoryRow(42)).toBe(false);
	});

	test("returns false when the result is null (not strictly === true)", async () => {
		invokeImpl = async () => null;
		expect(await deleteHistoryRow(42)).toBe(false);
	});

	test("returns false without a native runtime", async () => {
		simulateNoNativeRuntime();
		expect(await deleteHistoryRow(1)).toBe(false);
	});
});

describe("toggleHistoryRow", () => {
	test("returns the saved boolean from the result", async () => {
		invokeImpl = async () => ({ saved: true });
		expect(await toggleHistoryRow(3)).toBe(true);
		expect(invokeCalls).toEqual([{ command: "history_toggle", args: [3] }]);
		invokeImpl = async () => ({ saved: false });
		expect(await toggleHistoryRow(3)).toBe(false);
	});

	test("coalesces saved === null to null (?? operator keeps null distinct from false)", async () => {
		invokeImpl = async () => ({ saved: null });
		expect(await toggleHistoryRow(3)).toBeNull();
	});

	test("returns null when the whole result is null", async () => {
		invokeImpl = async () => null;
		expect(await toggleHistoryRow(3)).toBeNull();
	});

	test("returns null (no invoke) without a native runtime", async () => {
		simulateNoNativeRuntime();
		expect(await toggleHistoryRow(3)).toBeNull();
		expect(invokeCalls).toEqual([]);
	});
});

describe("loadHistoryAudio", () => {
	test("returns the data-uri string from invoke", async () => {
		invokeImpl = async () => "data:audio/wav;base64,AAAA";
		expect(await loadHistoryAudio(9)).toBe("data:audio/wav;base64,AAAA");
		expect(invokeCalls).toEqual([
			{ command: "history_load_audio_by_row", args: [9] },
		]);
	});

	test("passes through a null result (entry has no WAV)", async () => {
		invokeImpl = async () => null;
		expect(await loadHistoryAudio(9)).toBeNull();
	});

	test("returns null without a native runtime", async () => {
		simulateNoNativeRuntime();
		expect(await loadHistoryAudio(9)).toBeNull();
	});
});
