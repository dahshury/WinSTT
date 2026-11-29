import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderHook, waitFor } from "@testing-library/react";
import { emitNativeEvent, nativeListenerCount } from "@test/native";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import { useFileTranscriptionStore } from "./file-transcription-store";
import { useFileTranscriptionListener } from "./use-file-transcription-listener";

beforeEach(() => {
	useFileTranscriptionStore.getState().reset();
});

afterEach(() => {
	useFileTranscriptionStore.getState().reset();
});

describe("useFileTranscriptionListener", () => {
	test("subscribes to all three queue events", () => {
		renderHook(() => useFileTranscriptionListener());
		expect(nativeListenerCount(NATIVE_EVENTS.FILE_QUEUE_UPDATE)).toBe(1);
		expect(nativeListenerCount(NATIVE_EVENTS.FILE_QUEUE_PROGRESS)).toBe(1);
		expect(nativeListenerCount(NATIVE_EVENTS.FILE_QUEUE_ACTIVE)).toBe(1);
	});

	test("queue-update replaces the items", () => {
		renderHook(() => useFileTranscriptionListener());
		emitNativeEvent(NATIVE_EVENTS.FILE_QUEUE_UPDATE, {
			items: [
				{
					id: "a",
					fileName: "a.wav",
					status: "queued",
					progress: 0,
					stage: "queued",
					message: "",
				},
			],
		});
		expect(useFileTranscriptionStore.getState().items.map((i) => i.id)).toEqual(
			["a"],
		);
	});

	test("queue-progress patches the matching row's progress", () => {
		renderHook(() => useFileTranscriptionListener());
		emitNativeEvent(NATIVE_EVENTS.FILE_QUEUE_UPDATE, {
			items: [
				{
					id: "a",
					fileName: "a.wav",
					status: "transcribing",
					progress: 0,
					stage: "transcribing",
					message: "",
				},
			],
		});
		emitNativeEvent(NATIVE_EVENTS.FILE_QUEUE_PROGRESS, {
			id: "a",
			progress: 0.5,
			stage: "transcribing",
		});
		expect(useFileTranscriptionStore.getState().items[0]?.progress).toBe(0.5);
	});

	test("queue-active updates the cross-window busy flag", () => {
		renderHook(() => useFileTranscriptionListener());
		emitNativeEvent(NATIVE_EVENTS.FILE_QUEUE_ACTIVE, { active: true });
		expect(useFileTranscriptionStore.getState().queueActive).toBe(true);
	});

	test("unsubscribes all events on unmount", async () => {
		const { unmount } = renderHook(() => useFileTranscriptionListener());
		unmount();
		await waitFor(() => {
			expect(nativeListenerCount(NATIVE_EVENTS.FILE_QUEUE_UPDATE)).toBe(0);
			expect(nativeListenerCount(NATIVE_EVENTS.FILE_QUEUE_PROGRESS)).toBe(0);
			expect(nativeListenerCount(NATIVE_EVENTS.FILE_QUEUE_ACTIVE)).toBe(0);
		});
	});
});
