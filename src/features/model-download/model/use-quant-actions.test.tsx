import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderHook } from "@testing-library/react";
import { commandCalls } from "@test/native";
import type { OnnxQuantization } from "@/shared/config/defaults";
import { type QuantDownloadState, useDownloadStore } from "./download-store";
import { useQuantActions } from "./use-quant-actions";

const INITIAL_STATE = useDownloadStore.getInitialState();

function makeQuantEntry(
	modelId: string,
	quantization: string,
	paused: boolean,
): QuantDownloadState {
	return {
		modelId,
		quantization,
		phase: paused ? "paused" : "downloading",
		requestId: "test-request",
		revision: 1,
		progress: 25,
		downloadedBytes: 100,
		totalBytes: 400,
		speedBps: 10,
		paused,
	};
}

beforeEach(() => {
	useDownloadStore.setState({ quantDownloads: {}, quantOwners: {} });
});

afterEach(() => {
	useDownloadStore.setState({
		quantDownloads: INITIAL_STATE.quantDownloads,
		quantOwners: INITIAL_STATE.quantOwners,
	});
});

const Q4 = "q4" as OnnxQuantization;

describe("useQuantActions", () => {
	test("exposes the documented handler surface", () => {
		const { result } = renderHook(() => useQuantActions());
		expect(typeof result.current.handleDeleteQuant).toBe("function");
		expect(typeof result.current.handleDownloadAction).toBe("function");
		expect(typeof result.current.handleDownloadSnapshot).toBe("function");
	});

	test("handleDeleteQuant drops the local snapshot AND fires stt_delete_model_quantization", async () => {
		useDownloadStore.setState({
			quantDownloads: {
				"whisper-base@q4": makeQuantEntry("whisper-base", "q4", false),
			},
		});
		const { result } = renderHook(() => useQuantActions());
		result.current.handleDeleteQuant("whisper-base", Q4);

		// Local snapshot wiped synchronously so the badge's stale stop/pause
		// chrome disappears the instant the user confirms delete.
		expect(
			useDownloadStore.getState().quantDownloads["whisper-base@q4"],
		).toBeUndefined();

		// And the per-quant delete command was issued with the right args.
		await Promise.resolve();
		expect(commandCalls("stt_delete_model_quantization")).toContainEqual([
			"whisper-base",
			"q4",
		]);
	});

	test("handleDownloadSnapshot returns the live entry for an existing key", () => {
		const entry = makeQuantEntry("whisper-base", "q4", true);
		useDownloadStore.setState({ quantDownloads: { "whisper-base@q4": entry } });
		const { result } = renderHook(() => useQuantActions());
		expect(result.current.handleDownloadSnapshot("whisper-base", Q4)).toEqual(
			entry,
		);
	});

	test("handleDownloadSnapshot returns undefined for a missing key", () => {
		const { result } = renderHook(() => useQuantActions());
		expect(result.current.handleDownloadSnapshot("nope", Q4)).toBeUndefined();
	});

	test("handleDownloadSnapshot keys on the empty quant as `modelId@`", () => {
		const empty = "" as OnnxQuantization;
		const entry = makeQuantEntry("whisper-base", "", false);
		useDownloadStore.setState({ quantDownloads: { "whisper-base@": entry } });
		const { result } = renderHook(() => useQuantActions());
		expect(
			result.current.handleDownloadSnapshot("whisper-base", empty),
		).toEqual(entry);
	});

	test("action 'start' waits for lifecycle state and fires predownload IPC", async () => {
		const { result } = renderHook(() => useQuantActions());
		result.current.handleDownloadAction("start", "whisper-base", Q4);

		// The backend lifecycle is authoritative; no optimistic entry is seeded.
		const seeded =
			useDownloadStore.getState().quantDownloads["whisper-base@q4"];
		expect(seeded).toBeUndefined();

		await Promise.resolve();
		expect(commandCalls("stt_predownload_quant")).toContainEqual([
			"whisper-base",
			"q4",
		]);
	});

	test("action 'start' can tag the initiating selector owner", () => {
		const { result } = renderHook(() => useQuantActions());
		result.current.handleDownloadAction(
			"start",
			"whisper-base",
			Q4,
			"realtime",
		);

		expect(useDownloadStore.getState().quantOwners["whisper-base@q4"]).toBe(
			"realtime",
		);
	});

	test("action 'pause' preserves authoritative state and fires pause IPC", async () => {
		useDownloadStore.setState({
			quantDownloads: {
				"whisper-base@q4": makeQuantEntry("whisper-base", "q4", false),
			},
		});
		const { result } = renderHook(() => useQuantActions());
		result.current.handleDownloadAction("pause", "whisper-base", Q4);

		// The lifecycle event owns the phase change; the local frame is untouched.
		expect(
			useDownloadStore.getState().quantDownloads["whisper-base@q4"]?.paused,
		).toBe(false);

		await Promise.resolve();
		expect(commandCalls("stt_pause_quant_download")).toContainEqual([
			"whisper-base",
			"q4",
		]);
	});

	test("action 'pause' on an unknown entry still fires the pause IPC (no local flip to apply)", async () => {
		const { result } = renderHook(() => useQuantActions());
		result.current.handleDownloadAction("pause", "ghost", Q4);
		// No entry to flip — store stays empty, but the server command still goes.
		expect(
			useDownloadStore.getState().quantDownloads["ghost@q4"],
		).toBeUndefined();
		await Promise.resolve();
		expect(commandCalls("stt_pause_quant_download")).toContainEqual([
			"ghost",
			"q4",
		]);
	});

	test("action 'resume' preserves authoritative state and fires resume IPC", async () => {
		useDownloadStore.setState({
			quantDownloads: {
				"whisper-base@q4": makeQuantEntry("whisper-base", "q4", true),
			},
		});
		const { result } = renderHook(() => useQuantActions());
		result.current.handleDownloadAction("resume", "whisper-base", Q4);

		expect(
			useDownloadStore.getState().quantDownloads["whisper-base@q4"]?.paused,
		).toBe(true);

		await Promise.resolve();
		expect(commandCalls("stt_resume_quant_download")).toContainEqual([
			"whisper-base",
			"q4",
		]);
	});

	test("action 'resume' on an unknown entry fires resume IPC and leaves the map empty", async () => {
		const { result } = renderHook(() => useQuantActions());
		result.current.handleDownloadAction("resume", "ghost", Q4);
		expect(
			useDownloadStore.getState().quantDownloads["ghost@q4"],
		).toBeUndefined();
		await Promise.resolve();
		expect(commandCalls("stt_resume_quant_download")).toContainEqual([
			"ghost",
			"q4",
		]);
	});

	test("action 'cancel' preserves state until cancellation and fires cancel IPC", async () => {
		const entry = makeQuantEntry("whisper-base", "q4", false);
		useDownloadStore.setState({ quantDownloads: { "whisper-base@q4": entry } });
		const { result } = renderHook(() => useQuantActions());
		result.current.handleDownloadAction("cancel", "whisper-base", Q4);

		// The terminal lifecycle frame clears the badge; cancellation is not deletion.
		expect(
			useDownloadStore.getState().quantDownloads["whisper-base@q4"],
		).toEqual(entry);

		await Promise.resolve();
		expect(commandCalls("stt_cancel_quant_download")).toContainEqual([
			"whisper-base",
			"q4",
		]);
	});
});
