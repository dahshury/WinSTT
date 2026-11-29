import { beforeEach, describe, expect, test } from "bun:test";
import { renderHook, waitFor } from "@testing-library/react";
import {
	commandCalls,
	emitNativeEvent,
	mockCommand,
	nativeListenerCount,
	simulateNoNativeRuntime,
} from "@test/native";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import { useDownloadStore } from "../model/download-store";
import { useDownloadListener } from "./use-download-listener";

beforeEach(() => {
	useDownloadStore.setState({
		isDownloading: false,
		modelName: null,
		progress: null,
		downloadedBytes: 0,
		totalBytes: 0,
		speedBps: 0,
		etaSeconds: 0,
		cancelled: false,
		quantDownloads: {},
		lifecycles: {},
		quantOwners: {},
	});
});

describe("useDownloadListener", () => {
	test("does not query or subscribe outside a native runtime", () => {
		simulateNoNativeRuntime();
		renderHook(() => useDownloadListener());
		expect(commandCalls("stt_model_lifecycle_snapshots")).toEqual([]);
		expect(nativeListenerCount(NATIVE_EVENTS.STT_MODEL_LIFECYCLE)).toBe(0);
		expect(nativeListenerCount(NATIVE_EVENTS.STT_MODEL_DOWNLOAD_START)).toBe(0);
	});

	test("hydrates lifecycle snapshots inside the native runtime", async () => {
		mockCommand("stt_model_lifecycle_snapshots", () => [
			lifecycle(1, "downloading") as never,
		]);
		renderHook(() => useDownloadListener());
		await waitFor(() => {
			expect(
				useDownloadStore.getState().quantDownloads["whisper-base@int8"]
					?.progress,
			).toBe(40);
		});
		expect(commandCalls("stt_model_lifecycle_snapshots")).toEqual([[]]);
	});

	test("subscribes to all three model-download channels", () => {
		renderHook(() => useDownloadListener());
		expect(nativeListenerCount(NATIVE_EVENTS.STT_MODEL_DOWNLOAD_START)).toBe(1);
		expect(nativeListenerCount(NATIVE_EVENTS.STT_MODEL_DOWNLOAD_PROGRESS)).toBe(
			1,
		);
		expect(nativeListenerCount(NATIVE_EVENTS.STT_MODEL_DOWNLOAD_COMPLETE)).toBe(
			1,
		);
	});

	test("download start updates the store", () => {
		renderHook(() => useDownloadListener());
		emitNativeEvent(NATIVE_EVENTS.STT_MODEL_DOWNLOAD_START, { model: "tiny" });
		expect(useDownloadStore.getState().isDownloading).toBe(true);
		expect(useDownloadStore.getState().modelName).toBe("tiny");
	});

	test("download progress updates the store", () => {
		renderHook(() => useDownloadListener());
		emitNativeEvent(NATIVE_EVENTS.STT_MODEL_DOWNLOAD_PROGRESS, {
			progress: 0.5,
			model: "tiny",
		});
		expect(useDownloadStore.getState().progress).toBe(50);
	});

	test("download complete clears the download state", () => {
		renderHook(() => useDownloadListener());
		useDownloadStore.getState().setDownloadStart("tiny");
		emitNativeEvent(NATIVE_EVENTS.STT_MODEL_DOWNLOAD_COMPLETE, {
			model: "tiny",
			cancelled: false,
		});
		expect(useDownloadStore.getState().isDownloading).toBe(false);
		expect(useDownloadStore.getState().modelName).toBeNull();
	});

	test("unsubscribes on unmount", async () => {
		const { unmount } = renderHook(() => useDownloadListener());
		unmount();
		await waitFor(() => {
			for (const event of [
				NATIVE_EVENTS.STT_MODEL_LIFECYCLE,
				NATIVE_EVENTS.STT_MODEL_DOWNLOAD_START,
				NATIVE_EVENTS.STT_MODEL_DOWNLOAD_PROGRESS,
				NATIVE_EVENTS.STT_MODEL_DOWNLOAD_COMPLETE,
			]) {
				expect(nativeListenerCount(event)).toBe(0);
			}
		});
	});
});

function lifecycle(
	revision: number,
	phase: "downloading" | "paused" | "ready",
) {
	return {
		modelId: "whisper-base",
		quantization: "int8",
		phase,
		requestId: "request-1",
		revision,
		downloadedBytes: phase === "ready" ? 1000 : 400,
		totalBytes: 1000,
		speedBps: phase === "downloading" ? 25 : 0,
		etaSeconds: 0,
		verificationMs: phase === "ready" ? 12 : null,
		selectedModel: null,
		residentModel: null,
		warm: false,
		error: null,
	};
}

describe("useDownloadListener authoritative per-quant lifecycle", () => {
	test("projects progress, pause, resume, and terminal readiness", () => {
		renderHook(() => useDownloadListener());
		emitNativeEvent(
			NATIVE_EVENTS.STT_MODEL_LIFECYCLE,
			lifecycle(1, "downloading"),
		);
		expect(
			useDownloadStore.getState().quantDownloads["whisper-base@int8"]?.progress,
		).toBe(40);
		emitNativeEvent(NATIVE_EVENTS.STT_MODEL_LIFECYCLE, lifecycle(2, "paused"));
		expect(
			useDownloadStore.getState().quantDownloads["whisper-base@int8"]?.paused,
		).toBe(true);
		emitNativeEvent(
			NATIVE_EVENTS.STT_MODEL_LIFECYCLE,
			lifecycle(3, "downloading"),
		);
		expect(
			useDownloadStore.getState().quantDownloads["whisper-base@int8"]?.paused,
		).toBe(false);
		emitNativeEvent(NATIVE_EVENTS.STT_MODEL_LIFECYCLE, lifecycle(4, "ready"));
		expect(
			useDownloadStore.getState().quantDownloads["whisper-base@int8"],
		).toBeUndefined();
	});

	test("ignores legacy per-quant events", () => {
		renderHook(() => useDownloadListener());
		emitNativeEvent(NATIVE_EVENTS.STT_MODEL_DOWNLOAD_PROGRESS, {
			model: "whisper-base",
			quantization: "int8",
			progress: 0.9,
		});
		expect(
			useDownloadStore.getState().quantDownloads["whisper-base@int8"],
		).toBeUndefined();
	});

	test("legacy whole-model progress remains isolated to the singleton", () => {
		renderHook(() => useDownloadListener());
		emitNativeEvent(NATIVE_EVENTS.STT_MODEL_DOWNLOAD_PROGRESS, {
			model: "tiny",
			progress: 0.4,
		});
		expect(useDownloadStore.getState().progress).toBe(40);
	});
});
