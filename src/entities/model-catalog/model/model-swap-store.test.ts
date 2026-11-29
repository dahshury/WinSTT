import { afterEach, describe, expect, mock, test } from "bun:test";
import { emitNativeEvent, nativeListenerCount } from "@test/native";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import type {
	ModelSwapKind,
	RuntimeInfoPayload,
} from "@/shared/api/ipc-client";

interface SwapPayload {
	kind: ModelSwapKind;
	name: string;
	requestId?: string;
	revision?: number;
}
interface SwapFailedPayload extends SwapPayload {
	reason: string;
}

// `initModelSwapStore` subscribes through the real ipc-client wrappers; this
// suite drives them by emitting the real `stt:model-swap-*` / runtime-info
// events through the native harness.
// Count `markSwapFailed()` invocations so we can assert the failed-event
// handler stamps the failure BEFORE clearing (the load-bearing ordering the
// source comment calls out — see shared/lib/swap-failure-timing.ts).
let markSwapFailedCalls = 0;
mock.module("@/shared/lib/swap-failure-timing", () => ({
	markSwapFailed: () => {
		markSwapFailedCalls += 1;
	},
	recentSwapFailedAt: () => 0,
	_resetSwapFailureTimingForTests: () => {
		markSwapFailedCalls = 0;
	},
}));

const { useModelSwapStore, initModelSwapStore } = await import(
	"./model-swap-store"
);

function runtimeInfo(
	overrides: Partial<RuntimeInfoPayload>,
): RuntimeInfoPayload {
	return {
		device: "cpu",
		is_gpu: false,
		model: null,
		providers: ["CPUExecutionProvider"],
		realtime_model: null,
		...overrides,
	};
}

function resetStore(): void {
	useModelSwapStore.setState({
		activeMain: null,
		activeRealtime: null,
		fromMain: null,
		fromRealtime: null,
		quantMain: null,
		quantRealtime: null,
		requestMain: null,
		requestRealtime: null,
	});
}

// The zustand store is a singleton across the bun:test process, so leftover
// state would pollute sibling test files (e.g. StatusBar tests that key
// off `activeMain`). Reset after every test to keep the singleton clean.
afterEach(() => {
	resetStore();
	markSwapFailedCalls = 0;
});

describe("useModelSwapStore.setActive / clear", () => {
	test("setActive('main', name) records the main swap without touching realtime", () => {
		resetStore();
		useModelSwapStore.getState().setActive("main", "large-v2");
		const s = useModelSwapStore.getState();
		expect(s.activeMain).toBe("large-v2");
		expect(s.activeRealtime).toBeNull();
		expect(s.isSwapping("main")).toBe(true);
		expect(s.isSwapping("realtime")).toBe(false);
	});

	test("setActive('realtime', name) records the realtime swap without touching main", () => {
		resetStore();
		useModelSwapStore.getState().setActive("realtime", "tiny");
		const s = useModelSwapStore.getState();
		expect(s.activeMain).toBeNull();
		expect(s.activeRealtime).toBe("tiny");
		expect(s.isSwapping("realtime")).toBe(true);
	});

	test("clear only clears the matching kind", () => {
		resetStore();
		useModelSwapStore.getState().setActive("main", "large-v2");
		useModelSwapStore.getState().setActive("realtime", "tiny");
		useModelSwapStore.getState().clear("main");
		const s = useModelSwapStore.getState();
		expect(s.activeMain).toBeNull();
		expect(s.activeRealtime).toBe("tiny");
	});

	test("beginSwap('main') records from→to on the main slot only", () => {
		resetStore();
		useModelSwapStore.getState().beginSwap("main", "tiny", "large-v2");
		const s = useModelSwapStore.getState();
		expect(s.activeMain).toBe("large-v2");
		expect(s.fromMain).toBe("tiny");
		// Realtime slot remains untouched.
		expect(s.activeRealtime).toBeNull();
		expect(s.fromRealtime).toBeNull();
		expect(s.isSwapping("main")).toBe(true);
		expect(s.isSwapping("realtime")).toBe(false);
	});

	test("beginSwap('realtime') records from→to on the realtime slot only", () => {
		resetStore();
		useModelSwapStore.getState().beginSwap("realtime", "small", "base");
		const s = useModelSwapStore.getState();
		expect(s.activeRealtime).toBe("base");
		expect(s.fromRealtime).toBe("small");
		// Main slot remains untouched.
		expect(s.activeMain).toBeNull();
		expect(s.fromMain).toBeNull();
		expect(s.isSwapping("realtime")).toBe(true);
	});

	test("clear('realtime') wipes both the active and from fields on the realtime slot", () => {
		resetStore();
		useModelSwapStore.getState().beginSwap("realtime", "tiny", "base");
		useModelSwapStore.getState().clear("realtime");
		const s = useModelSwapStore.getState();
		expect(s.activeRealtime).toBeNull();
		expect(s.fromRealtime).toBeNull();
	});

	test("clear('main') wipes both the active and from fields on the main slot", () => {
		resetStore();
		useModelSwapStore.getState().beginSwap("main", "tiny", "large-v2");
		useModelSwapStore.getState().clear("main");
		const s = useModelSwapStore.getState();
		expect(s.activeMain).toBeNull();
		expect(s.fromMain).toBeNull();
	});

	test("beginSwap records the precision transition on the matching slot", () => {
		resetStore();
		useModelSwapStore
			.getState()
			.beginSwap("main", "tiny", "tiny", { from: "", to: "int8" });
		let s = useModelSwapStore.getState();
		expect(s.quantMain).toEqual({ from: "", to: "int8" });
		// Realtime slot untouched.
		expect(s.quantRealtime).toBeNull();
		// clear wipes the precision transition too.
		useModelSwapStore.getState().clear("main");
		s = useModelSwapStore.getState();
		expect(s.quantMain).toBeNull();
	});

	test("beginSwap without a precision arg leaves the quant slot null", () => {
		resetStore();
		useModelSwapStore.getState().beginSwap("realtime", "small", "base");
		expect(useModelSwapStore.getState().quantRealtime).toBeNull();
	});
});

function emitStarted(payload: SwapPayload): void {
	emitNativeEvent(NATIVE_EVENTS.STT_MODEL_SWAP_STARTED, payload);
}

function emitCompleted(payload: SwapPayload): void {
	emitNativeEvent(NATIVE_EVENTS.STT_MODEL_SWAP_COMPLETED, payload);
}

function emitFailed(payload: SwapFailedPayload): void {
	emitNativeEvent(NATIVE_EVENTS.STT_MODEL_SWAP_FAILED, payload);
}

function emitRuntime(info: RuntimeInfoPayload | null): void {
	emitNativeEvent(NATIVE_EVENTS.STT_RUNTIME_INFO, info);
}

function swapListenerCounts(): number[] {
	return [
		nativeListenerCount(NATIVE_EVENTS.STT_MODEL_SWAP_STARTED),
		nativeListenerCount(NATIVE_EVENTS.STT_MODEL_SWAP_COMPLETED),
		nativeListenerCount(NATIVE_EVENTS.STT_MODEL_SWAP_FAILED),
	];
}

async function flushUnlisten(): Promise<void> {
	await new Promise((r) => setTimeout(r, 0));
}

describe("initModelSwapStore", () => {
	test("started → completed flips active flag on and back off", async () => {
		resetStore();
		const unsub = initModelSwapStore();
		expect(swapListenerCounts()).toEqual([1, 1, 1]);

		emitStarted({ kind: "main", name: "large-v2" });
		expect(useModelSwapStore.getState().activeMain).toBe("large-v2");

		emitCompleted({ kind: "main", name: "large-v2" });
		expect(useModelSwapStore.getState().activeMain).toBeNull();

		unsub();
		await flushUnlisten();
		expect(swapListenerCounts()).toEqual([0, 0, 0]);
	});

	test("failed event also clears the active flag (swap aborts but UI must unstick)", () => {
		resetStore();
		const unsub = initModelSwapStore();
		emitStarted({ kind: "realtime", name: "base" });
		expect(useModelSwapStore.getState().activeRealtime).toBe("base");

		emitFailed({ kind: "realtime", name: "base", reason: "boom" });
		expect(useModelSwapStore.getState().activeRealtime).toBeNull();
		unsub();
	});

	test("main and realtime swaps are tracked independently", () => {
		resetStore();
		const unsub = initModelSwapStore();
		emitStarted({ kind: "main", name: "large-v2" });
		emitStarted({ kind: "realtime", name: "tiny" });
		expect(useModelSwapStore.getState().activeMain).toBe("large-v2");
		expect(useModelSwapStore.getState().activeRealtime).toBe("tiny");

		emitCompleted({ kind: "realtime", name: "tiny" });
		expect(useModelSwapStore.getState().activeMain).toBe("large-v2");
		expect(useModelSwapStore.getState().activeRealtime).toBeNull();
		unsub();
	});

	test("registers and tears down the runtime-info subscription", async () => {
		resetStore();
		const unsub = initModelSwapStore();
		expect(nativeListenerCount(NATIVE_EVENTS.STT_RUNTIME_INFO)).toBe(1);
		unsub();
		await flushUnlisten();
		expect(nativeListenerCount(NATIVE_EVENTS.STT_RUNTIME_INFO)).toBe(0);
	});

	test("failed event stamps the swap-failure timestamp before clearing", () => {
		resetStore();
		const unsub = initModelSwapStore();
		emitStarted({ kind: "main", name: "large-v2" });
		expect(markSwapFailedCalls).toBe(0);

		emitFailed({ kind: "main", name: "large-v2", reason: "boom" });
		expect(markSwapFailedCalls).toBe(1);
		expect(useModelSwapStore.getState().activeMain).toBeNull();
		unsub();
	});

	test("older correlated terminals cannot clear a newer optimistic target", () => {
		resetStore();
		const unsub = initModelSwapStore();
		useModelSwapStore.getState().beginSwap("main", "A", "C", null, "request-C");
		emitStarted({
			kind: "main",
			name: "B",
			requestId: "request-B",
			revision: 2,
		});
		expect(useModelSwapStore.getState().activeMain).toBe("C");

		emitCompleted({
			kind: "main",
			name: "B",
			requestId: "request-B",
			revision: 2,
		});
		expect(useModelSwapStore.getState().activeMain).toBe("C");
		expect(useModelSwapStore.getState().requestMain).toBe("request-C");

		emitFailed({
			kind: "main",
			name: "B",
			requestId: "request-B",
			reason: "superseded",
		});
		expect(useModelSwapStore.getState().activeMain).toBe("C");
		expect(markSwapFailedCalls).toBe(0);
		unsub();
	});

	test("uncorrelated runtime info cannot clear a correlated same-target request", () => {
		resetStore();
		const unsub = initModelSwapStore();
		useModelSwapStore
			.getState()
			.beginSwap("main", "A", "B", null, "request-new-B");

		emitRuntime(runtimeInfo({ model: "B" }));

		expect(useModelSwapStore.getState().activeMain).toBe("B");
		expect(useModelSwapStore.getState().requestMain).toBe("request-new-B");
		unsub();
	});
});

describe("initModelSwapStore — runtime_info restart-based completion", () => {
	test("null runtime info is ignored and leaves in-flight swaps untouched", () => {
		resetStore();
		const unsub = initModelSwapStore();
		emitStarted({ kind: "main", name: "large-v2" });
		emitStarted({ kind: "realtime", name: "tiny" });

		emitRuntime(null);
		expect(useModelSwapStore.getState().activeMain).toBe("large-v2");
		expect(useModelSwapStore.getState().activeRealtime).toBe("tiny");
		unsub();
	});

	test("matching main model clears the main swap (restart-based completion)", () => {
		resetStore();
		const unsub = initModelSwapStore();
		emitStarted({ kind: "main", name: "large-v2" });

		emitRuntime(runtimeInfo({ model: "large-v2" }));
		expect(useModelSwapStore.getState().activeMain).toBeNull();
		unsub();
	});

	test("matching realtime model clears the realtime swap (restart-based completion)", () => {
		resetStore();
		const unsub = initModelSwapStore();
		emitStarted({ kind: "realtime", name: "tiny" });

		emitRuntime(runtimeInfo({ realtime_model: "tiny" }));
		expect(useModelSwapStore.getState().activeRealtime).toBeNull();
		unsub();
	});

	test("mismatched runtime model keeps the spinner up (no premature clear)", () => {
		resetStore();
		const unsub = initModelSwapStore();
		emitStarted({ kind: "main", name: "large-v2" });

		// Server still reporting the OLD model — swap not done yet.
		emitRuntime(runtimeInfo({ model: "tiny" }));
		expect(useModelSwapStore.getState().activeMain).toBe("large-v2");
		unsub();
	});

	test("no active main swap: runtime info never spuriously clears", () => {
		resetStore();
		const unsub = initModelSwapStore();
		// activeMain is null; the `state.activeMain !== null` guard must short
		// out so a stray runtime_info with model === null does not "clear" it.
		emitRuntime(runtimeInfo({ model: null }));
		expect(useModelSwapStore.getState().activeMain).toBeNull();
		expect(useModelSwapStore.getState().activeRealtime).toBeNull();
		unsub();
	});

	test("clears both kinds at once when runtime info matches both targets", () => {
		resetStore();
		const unsub = initModelSwapStore();
		emitStarted({ kind: "main", name: "large-v2" });
		emitStarted({ kind: "realtime", name: "tiny" });

		emitRuntime(runtimeInfo({ model: "large-v2", realtime_model: "tiny" }));
		expect(useModelSwapStore.getState().activeMain).toBeNull();
		expect(useModelSwapStore.getState().activeRealtime).toBeNull();
		unsub();
	});

	test("clears only the matching kind, leaving the non-matching swap in flight", () => {
		resetStore();
		const unsub = initModelSwapStore();
		emitStarted({ kind: "main", name: "large-v2" });
		emitStarted({ kind: "realtime", name: "tiny" });

		// Only the main target matches the freshly-reported model.
		emitRuntime(runtimeInfo({ model: "large-v2", realtime_model: "base" }));
		expect(useModelSwapStore.getState().activeMain).toBeNull();
		expect(useModelSwapStore.getState().activeRealtime).toBe("tiny");
		unsub();
	});
});
