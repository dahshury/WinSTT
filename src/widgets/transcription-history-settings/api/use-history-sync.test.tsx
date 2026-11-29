import { beforeEach, describe, expect, test } from "bun:test";
import { act, renderHook, waitFor } from "@testing-library/react";
import { DEFAULT_SETTINGS, useSettingsStore } from "@/entities/setting";
import {
	emitNativeEvent,
	mockCommand,
	nativeListenerCount,
} from "@test/native";
import { NATIVE_EVENTS as IPC } from "@/shared/api/native-events";
import { useTranscriptionHistoryStore } from "../model/history-store";
import { useTranscriptionHistorySync } from "./use-history-sync";

// Every history read the hook performs, keyed by the real command name.
const HISTORY_READS = [
	"history_list_all",
	"history_list_transforms",
	"history_list_tts",
] as const;
let invokeImpl: (cmd: string) => Promise<unknown> = () => Promise.resolve([]);

beforeEach(() => {
	invokeImpl = () => Promise.resolve([]);
	useTranscriptionHistoryStore.setState({
		entries: [],
		isLoaded: false,
		transformEntries: [],
		transformsLoaded: false,
		ttsEntries: [],
		ttsLoaded: false,
	});
	useSettingsStore.setState({ settings: structuredClone(DEFAULT_SETTINGS) });
	for (const name of HISTORY_READS) {
		mockCommand(name, () => invokeImpl(name) as never);
	}
});

function fire(channel: (typeof IPC)[keyof typeof IPC], payload: unknown) {
	emitNativeEvent(channel, payload);
}

function listening(channel: (typeof IPC)[keyof typeof IPC]): boolean {
	return nativeListenerCount(channel) > 0;
}

describe("useTranscriptionHistorySync", () => {
	test("subscribes to history:added on mount", () => {
		renderHook(() => useTranscriptionHistorySync());
		expect(listening(IPC.HISTORY_ADDED)).toBe(true);
	});

	test("hydrates the store from history:get-all on mount", async () => {
		invokeImpl = (cmd) =>
			Promise.resolve(
				cmd === "history_list_all"
					? [
							{
								id: "a",
								timestamp: 1,
								text: "hi",
								wordCount: 1,
								durationMs: 1000,
							},
						]
					: [],
			);
		renderHook(() => useTranscriptionHistorySync());
		await waitFor(() => {
			expect(useTranscriptionHistoryStore.getState().isLoaded).toBe(true);
		});
		expect(
			useTranscriptionHistoryStore.getState().entries.map((e) => e.id),
		).toEqual(["a"]);
	});

	test("hydrates transform history on mount", async () => {
		invokeImpl = (cmd) =>
			Promise.resolve(
				cmd === "history_list_transforms"
					? [
							{
								durationMs: 0,
								id: "transform-a",
								source: "uia",
								text: "after",
								timestamp: 1,
								wordCount: 1,
							},
						]
					: [],
			);
		renderHook(() => useTranscriptionHistorySync());
		await waitFor(() => {
			expect(useTranscriptionHistoryStore.getState().transformsLoaded).toBe(
				true,
			);
		});
		expect(
			useTranscriptionHistoryStore.getState().transformEntries.map((e) => e.id),
		).toEqual(["transform-a"]);
	});

	test("appends entries broadcast on history:added", () => {
		renderHook(() => useTranscriptionHistorySync());
		act(() => {
			fire(IPC.HISTORY_ADDED, {
				id: "b",
				timestamp: 2,
				text: "yo",
				wordCount: 1,
				durationMs: 800,
			});
		});
		expect(
			useTranscriptionHistoryStore.getState().entries.map((e) => e.id),
		).toEqual(["b"]);
	});

	test("appends transform entries broadcast on transform-history:added", () => {
		renderHook(() => useTranscriptionHistorySync());
		act(() => {
			fire(IPC.TRANSFORM_HISTORY_ADDED, {
				durationMs: 0,
				id: "transform-b",
				source: "clipboard",
				text: "after",
				timestamp: 2,
				wordCount: 1,
			});
		});
		expect(
			useTranscriptionHistoryStore.getState().transformEntries.map((e) => e.id),
		).toEqual(["transform-b"]);
	});

	test("skips the get-all refetch when the store is already hydrated", async () => {
		// Mounted at the window root, the hook must NOT refetch on a remount — a
		// refetch swaps in a fresh array and busts the History stats caches. With
		// both stores already loaded, hydration is skipped and existing entries are
		// left untouched even though the backend would return different rows.
		const reads: string[] = [];
		invokeImpl = (cmd) => {
			if (cmd === "history_list_all" || cmd === "history_list_transforms") {
				reads.push(cmd);
			}
			return Promise.resolve([
				{
					id: "fresh",
					timestamp: 9,
					text: "x",
					wordCount: 1,
					durationMs: 1000,
				},
			]);
		};
		useTranscriptionHistoryStore.setState({
			entries: [
				{
					id: "kept",
					timestamp: 1,
					text: "hi",
					wordCount: 1,
					durationMs: 1000,
				},
			],
			isLoaded: true,
			transformEntries: [],
			transformsLoaded: true,
		});
		renderHook(() => useTranscriptionHistorySync());
		// Still subscribes for live updates even when hydration is skipped.
		expect(listening(IPC.HISTORY_ADDED)).toBe(true);
		await Promise.resolve();
		expect(reads).toEqual([]);
		expect(
			useTranscriptionHistoryStore.getState().entries.map((e) => e.id),
		).toEqual(["kept"]);
	});

	test("unmount removes the history:added listener", async () => {
		const { unmount } = renderHook(() => useTranscriptionHistorySync());
		unmount();
		await waitFor(() => {
			expect(listening(IPC.HISTORY_ADDED)).toBe(false);
			expect(listening(IPC.TRANSFORM_HISTORY_ADDED)).toBe(false);
		});
	});

	test("late-arriving fetch result is dropped after unmount (no setState on unmounted component)", async () => {
		// Set up a fetch promise the test can resolve manually.
		const resolvers: Array<(value: unknown[]) => void> = [];
		invokeImpl = () =>
			new Promise<unknown[]>((resolve) => {
				resolvers.push(resolve);
			});

		const { unmount } = renderHook(() => useTranscriptionHistorySync());
		unmount();
		// Resolve AFTER unmount — the cancelled guard must prevent store writes.
		for (const resolve of resolvers) {
			resolve([
				{ id: "late", timestamp: 1, text: "x", wordCount: 1, durationMs: 1000 },
			]);
		}
		await Promise.resolve();
		expect(useTranscriptionHistoryStore.getState().entries).toEqual([]);
		expect(useTranscriptionHistoryStore.getState().transformEntries).toEqual(
			[],
		);
		expect(useTranscriptionHistoryStore.getState().isLoaded).toBe(false);
		expect(useTranscriptionHistoryStore.getState().transformsLoaded).toBe(
			false,
		);
	});

	test("refreshes all collections after a retention setting is applied", async () => {
		useTranscriptionHistoryStore.setState({
			entries: [
				{
					durationMs: 1000,
					id: "old-stt",
					text: "old",
					timestamp: 1,
					wordCount: 1,
				},
			],
			isLoaded: true,
			transformEntries: [],
			transformsLoaded: true,
			ttsEntries: [],
			ttsLoaded: true,
		});
		invokeImpl = (cmd) => {
			if (cmd === "history_list_all") {
				return Promise.resolve([
					{
						durationMs: 500,
						id: "retained-stt",
						text: "retained",
						timestamp: 2,
						wordCount: 1,
					},
				]);
			}
			return Promise.resolve([]);
		};
		renderHook(() => useTranscriptionHistorySync());

		act(() => {
			fire(IPC.SETTINGS_CHANGED, {
				changedSections: ["general"],
				settings: {
					...structuredClone(DEFAULT_SETTINGS),
					general: {
						...structuredClone(DEFAULT_SETTINGS.general),
						historyMaxEntries: 42,
					},
				},
			});
		});

		await waitFor(() => {
			expect(
				useTranscriptionHistoryStore
					.getState()
					.entries.map((entry) => entry.id),
			).toEqual(["retained-stt"]);
		});
	});
});
