import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
	emitNativeEvent,
	type NativeEventName,
	nativeListenerCount,
} from "@test/native";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import { useLlmProcessingStore } from "../model/llm-processing-store";
import { useLlmProcessingFeed } from "./use-llm-processing-feed";

const INITIAL_STATE = useLlmProcessingStore.getInitialState();

const FEED_EVENTS: readonly NativeEventName[] = [
	NATIVE_EVENTS.STT_RECORDING_START,
	NATIVE_EVENTS.LLM_PROCESSING_START,
	NATIVE_EVENTS.LLM_PROCESSING_END,
	NATIVE_EVENTS.LLM_REASONING_DELTA,
	NATIVE_EVENTS.TRANSFORMS_PROCESSING_START,
	NATIVE_EVENTS.TRANSFORMS_PROCESSING_END,
];

function fire(event: NativeEventName, payload?: unknown): void {
	let delivered = 0;
	act(() => {
		delivered = emitNativeEvent(event, payload);
	});
	if (delivered === 0) {
		throw new Error(`no listener registered for ${event}`);
	}
}

beforeEach(() => {
	useLlmProcessingStore.setState({
		isThinking: INITIAL_STATE.isThinking,
		isTransforming: INITIAL_STATE.isTransforming,
		thinkingStartedAt: INITIAL_STATE.thinkingStartedAt,
		thinkingText: INITIAL_STATE.thinkingText,
		transformStartedAt: INITIAL_STATE.transformStartedAt,
	});
});

afterEach(() => {
	useLlmProcessingStore.setState({
		isThinking: INITIAL_STATE.isThinking,
		isTransforming: INITIAL_STATE.isTransforming,
		thinkingStartedAt: INITIAL_STATE.thinkingStartedAt,
		thinkingText: INITIAL_STATE.thinkingText,
		transformStartedAt: INITIAL_STATE.transformStartedAt,
	});
});

describe("useLlmProcessingFeed", () => {
	test("subscribes to LLM, transform, and recording events on mount", () => {
		renderHook(() => useLlmProcessingFeed());
		for (const event of FEED_EVENTS) {
			expect(nativeListenerCount(event)).toBe(1);
		}
	});

	test("processing-start clears stale thinking text and flips isThinking on", () => {
		// Seed a stale thinking buffer from a prior utterance.
		useLlmProcessingStore.setState({
			thinkingText: "stale reasoning",
			isThinking: false,
		});
		renderHook(() => useLlmProcessingFeed());
		fire(NATIVE_EVENTS.LLM_PROCESSING_START);
		const state = useLlmProcessingStore.getState();
		expect(state.isThinking).toBe(true);
		// clearThinking() ran before setThinking(true), so the stale text is gone.
		expect(state.thinkingText).toBe("");
	});

	test("reasoning-delta accumulates streamed thinking text in order", () => {
		renderHook(() => useLlmProcessingFeed());
		fire(NATIVE_EVENTS.LLM_PROCESSING_START);
		fire(NATIVE_EVENTS.LLM_REASONING_DELTA, { delta: "Hel" });
		fire(NATIVE_EVENTS.LLM_REASONING_DELTA, { delta: "lo " });
		fire(NATIVE_EVENTS.LLM_REASONING_DELTA, { delta: "world" });
		expect(useLlmProcessingStore.getState().thinkingText).toBe("Hello world");
	});

	test("reasoning-delta with an empty delta is a no-op (store unchanged)", () => {
		renderHook(() => useLlmProcessingFeed());
		fire(NATIVE_EVENTS.LLM_REASONING_DELTA, { delta: "abc" });
		fire(NATIVE_EVENTS.LLM_REASONING_DELTA, { delta: "" });
		expect(useLlmProcessingStore.getState().thinkingText).toBe("abc");
	});

	test("processing-end flips isThinking off and clears the thinking buffer", () => {
		renderHook(() => useLlmProcessingFeed());
		fire(NATIVE_EVENTS.LLM_PROCESSING_START);
		fire(NATIVE_EVENTS.LLM_REASONING_DELTA, { delta: "thinking..." });
		expect(useLlmProcessingStore.getState().isThinking).toBe(true);

		fire(NATIVE_EVENTS.LLM_PROCESSING_END);
		const state = useLlmProcessingStore.getState();
		expect(state.isThinking).toBe(false);
		expect(state.thinkingText).toBe("");
		expect(state.thinkingStartedAt).toBeNull();
	});

	test("transform-processing-start clears stale thinking text and flips transform state on", () => {
		useLlmProcessingStore.setState({
			thinkingText: "stale transform reasoning",
			isThinking: true,
			isTransforming: false,
		});
		renderHook(() => useLlmProcessingFeed());
		fire(NATIVE_EVENTS.TRANSFORMS_PROCESSING_START);
		const state = useLlmProcessingStore.getState();
		expect(state.isThinking).toBe(false);
		expect(state.isTransforming).toBe(true);
		expect(state.transformStartedAt).not.toBeNull();
		expect(state.thinkingText).toBe("");
	});

	test("reasoning-delta accumulates while transform processing is active", () => {
		renderHook(() => useLlmProcessingFeed());
		fire(NATIVE_EVENTS.TRANSFORMS_PROCESSING_START);
		fire(NATIVE_EVENTS.LLM_REASONING_DELTA, { delta: "Re" });
		fire(NATIVE_EVENTS.LLM_REASONING_DELTA, { delta: "writing" });
		expect(useLlmProcessingStore.getState().thinkingText).toBe("Rewriting");
	});

	test("transform-processing-end flips transform state off and clears thinking", () => {
		renderHook(() => useLlmProcessingFeed());
		fire(NATIVE_EVENTS.TRANSFORMS_PROCESSING_START);
		useLlmProcessingStore.setState({ isThinking: true, thinkingStartedAt: 50 });
		fire(NATIVE_EVENTS.LLM_REASONING_DELTA, { delta: "thinking..." });
		expect(useLlmProcessingStore.getState().isTransforming).toBe(true);

		fire(NATIVE_EVENTS.TRANSFORMS_PROCESSING_END);
		const state = useLlmProcessingStore.getState();
		expect(state.isThinking).toBe(false);
		expect(state.thinkingStartedAt).toBeNull();
		expect(state.isTransforming).toBe(false);
		expect(state.transformStartedAt).toBeNull();
		expect(state.thinkingText).toBe("");
	});

	test("recording-start resets a leaked thinking state from a prior utterance", () => {
		// Simulate a stuck thinking state (overlay never got its END event).
		useLlmProcessingStore.setState({
			isThinking: true,
			isTransforming: true,
			thinkingText: "leaked",
			transformStartedAt: 100,
		});
		renderHook(() => useLlmProcessingFeed());
		fire(NATIVE_EVENTS.STT_RECORDING_START);
		const state = useLlmProcessingStore.getState();
		expect(state.isThinking).toBe(false);
		expect(state.isTransforming).toBe(false);
		expect(state.transformStartedAt).toBeNull();
		expect(state.thinkingText).toBe("");
	});

	test("unsubscribes every event on unmount (no listener leak)", async () => {
		const { unmount } = renderHook(() => useLlmProcessingFeed());
		unmount();
		await waitFor(() => {
			for (const event of FEED_EVENTS) {
				expect(nativeListenerCount(event)).toBe(0);
			}
		});
	});

	test("events after unmount no longer mutate the store (cleanup is effective)", () => {
		const { unmount } = renderHook(() => useLlmProcessingFeed());
		unmount();
		// Even before the async unlisten settles, the boundary's cleanup guard
		// stops delivery, so a late backend event cannot flip the store.
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.LLM_PROCESSING_START);
		});
		expect(useLlmProcessingStore.getState().isThinking).toBe(false);
	});
});
