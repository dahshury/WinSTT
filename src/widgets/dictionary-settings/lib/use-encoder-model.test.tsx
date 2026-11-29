import { describe, expect, mock, spyOn, test } from "bun:test";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
	emitNativeEvent,
	invokedCommandNames,
	mockCommand,
	simulateNoNativeRuntime,
} from "@test/native";
import type { EncoderDownloadStatus } from "@/bindings";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import { useEncoderModel } from "./use-encoder-model";

const ABSENT_STATUS: EncoderDownloadStatus = {
	downloadedBytes: 0,
	error: null,
	progress: 0,
	speedBps: 0,
	state: "absent",
	totalBytes: 0,
};

describe("useEncoderModel", () => {
	test("does not touch native APIs without a native runtime", async () => {
		simulateNoNativeRuntime();
		const errors = spyOn(console, "error").mockImplementation(() => undefined);

		try {
			const { result } = renderHook(() => useEncoderModel());
			await act(async () => {
				await Promise.resolve();
			});
			expect(result.current.state).toBe("absent");
			expect(result.current.error).toBeNull();
			expect(errors).not.toHaveBeenCalled();
			expect(invokedCommandNames()).toEqual([]);
		} finally {
			errors.mockRestore();
		}
	});

	test("surfaces command and native model-load failures", async () => {
		mockCommand("encoder_dict_status", () => ABSENT_STATUS);
		mockCommand("encoder_dict_download_start", () => {
			throw new Error("network unavailable");
		});
		const errors = spyOn(console, "error").mockImplementation(
			mock(() => undefined),
		);

		try {
			const { result } = renderHook(() => useEncoderModel());
			await waitFor(() => expect(result.current.state).toBe("absent"));
			act(() => result.current.start());
			await waitFor(() =>
				expect(result.current.error).toBe("network unavailable"),
			);

			act(() => {
				emitNativeEvent(NATIVE_EVENTS.ENCODER_DICT_MODEL_ERROR, {
					error: "model failed to load",
				});
			});
			expect(result.current.error).toBe("model failed to load");
		} finally {
			errors.mockRestore();
		}
	});
});
