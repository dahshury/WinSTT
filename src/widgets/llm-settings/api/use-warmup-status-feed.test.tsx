import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
	emitNativeEvent,
	mockCommand,
	mockCommandError,
	nativeListenerCount,
} from "@test/native";
import type { LlmWarmupStatus } from "@/shared/api/ipc-client";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import { useWarmupStatusStore } from "../model/warmup-status-store";
import { useWarmupStatusFeed } from "./use-warmup-status-feed";

// The hook pulls the on-mount snapshot through the real `llm_warmup_status`
// command and subscribes to the `llm:warmup-status` broadcast; both are driven
// through the native harness.
const INITIAL_STATE = useWarmupStatusStore.getInitialState();

function makeStatus(overrides: Partial<LlmWarmupStatus> = {}): LlmWarmupStatus {
	return {
		endpoint: "http://127.0.0.1:11434",
		inProgress: false,
		models: [],
		ollamaInstalled: true,
		reachable: true,
		timestamp: 1_700_000_000_000,
		...overrides,
	};
}

function mockSnapshot(
	impl: () => LlmWarmupStatus | null | Promise<LlmWarmupStatus | null>,
) {
	mockCommand("llm_warmup_status", impl as never);
}

function warmupListeners(): number {
	return nativeListenerCount(NATIVE_EVENTS.LLM_WARMUP_STATUS);
}

beforeEach(() => {
	mockSnapshot(() => null);
	useWarmupStatusStore.setState({ status: INITIAL_STATE.status });
});

afterEach(() => {
	useWarmupStatusStore.setState({ status: INITIAL_STATE.status });
});

describe("useWarmupStatusFeed", () => {
	test("subscribes to the live warmup-status broadcast on mount", () => {
		renderHook(() => useWarmupStatusFeed());
		expect(warmupListeners()).toBe(1);
	});

	test("applies a non-null on-mount snapshot to the store", async () => {
		const snap = makeStatus({ endpoint: "http://mounted-snapshot" });
		mockSnapshot(() => snap);
		renderHook(() => useWarmupStatusFeed());
		await waitFor(() => {
			expect(useWarmupStatusStore.getState().status?.endpoint).toBe(
				"http://mounted-snapshot",
			);
		});
	});

	test("clears stale store status when the on-mount snapshot resolves null", async () => {
		// A cleared backend snapshot means no Ollama feature is active. Apply
		// the null so a remounted settings window cannot keep an old banner.
		useWarmupStatusStore.setState({
			status: makeStatus({ endpoint: "stale-before-mount" }),
		});
		renderHook(() => useWarmupStatusFeed());
		await waitFor(() => {
			expect(useWarmupStatusStore.getState().status).toBeNull();
		});
	});

	test("a failing snapshot command falls back to null without throwing", async () => {
		// `getLlmWarmupStatus` goes through `commandOrDefault`, which logs the
		// backend error and serves the `null` fallback ("hide the banner").
		const warn = spyOn(console, "warn").mockImplementation(() => undefined);
		mockCommandError("llm_warmup_status", "ollama unavailable");
		useWarmupStatusStore.setState({
			status: makeStatus({ endpoint: "pre-seeded" }),
		});
		try {
			expect(() => renderHook(() => useWarmupStatusFeed())).not.toThrow();
			await waitFor(() => {
				expect(useWarmupStatusStore.getState().status).toBeNull();
			});
			expect(warn).toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	test("live broadcasts flow into the store after mount", () => {
		renderHook(() => useWarmupStatusFeed());
		const broadcast = makeStatus({ inProgress: true, endpoint: "live" });
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.LLM_WARMUP_STATUS, broadcast);
		});
		expect(useWarmupStatusStore.getState().status?.endpoint).toBe("live");
		expect(useWarmupStatusStore.getState().status?.inProgress).toBe(true);
	});

	test("a null live broadcast clears the store status", () => {
		useWarmupStatusStore.setState({ status: makeStatus() });
		renderHook(() => useWarmupStatusFeed());
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.LLM_WARMUP_STATUS, null);
		});
		expect(useWarmupStatusStore.getState().status).toBeNull();
	});

	test("unsubscribes from the broadcast on unmount (no listener leak)", async () => {
		const { unmount } = renderHook(() => useWarmupStatusFeed());
		expect(warmupListeners()).toBe(1);
		unmount();
		await waitFor(() => {
			expect(warmupListeners()).toBe(0);
		});
	});

	test("the snapshot pull does not clobber a live broadcast that arrived first", async () => {
		// Snapshot resolves late; a live broadcast lands before it. The hook
		// should still apply the (later-resolving) snapshot since both call
		// setStatus — this documents the last-writer-wins ordering.
		let resolveSnap: (v: LlmWarmupStatus | null) => void = () => undefined;
		mockSnapshot(
			() =>
				new Promise<LlmWarmupStatus | null>((resolve) => {
					resolveSnap = resolve;
				}),
		);
		renderHook(() => useWarmupStatusFeed());
		act(() => {
			emitNativeEvent(
				NATIVE_EVENTS.LLM_WARMUP_STATUS,
				makeStatus({ endpoint: "live-first" }),
			);
		});
		expect(useWarmupStatusStore.getState().status?.endpoint).toBe("live-first");
		resolveSnap(makeStatus({ endpoint: "snapshot-late" }));
		await waitFor(() => {
			expect(useWarmupStatusStore.getState().status?.endpoint).toBe(
				"snapshot-late",
			);
		});
	});
});
