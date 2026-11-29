import { afterEach, describe, expect, test } from "bun:test";
import { emitNativeEvent } from "@test/native";
import type { TtsInstallStatusPayload } from "@/shared/api/ipc-client";
import { NATIVE_EVENTS } from "@/shared/api/native-events";

// `initTtsSwapStore` subscribes through the real ipc-client wrappers; this
// suite drives them with the real `tts:install-*` events.
const {
	useTtsSwapStore,
	initTtsSwapStore,
	_setTtsSwapStaleMsForTests,
	_resetTtsSwapForTests,
} = await import("./tts-swap-store");

function emitStatus(phase: TtsInstallStatusPayload["phase"]): void {
	emitNativeEvent(NATIVE_EVENTS.TTS_INSTALL_STATUS, { phase });
}

function emitFailed(): void {
	emitNativeEvent(NATIVE_EVENTS.TTS_INSTALL_FAILED, {});
}

const SWAP = {
	fromModelId: "qwen3-tts",
	toModelId: "qwen3-tts",
	fromQuant: "int4",
	toQuant: "fp16",
} as const;

afterEach(() => {
	useTtsSwapStore.getState().clear();
	_resetTtsSwapForTests();
});

describe("useTtsSwapStore", () => {
	test("begin opens the transition; clear closes it", () => {
		useTtsSwapStore.getState().begin({ ...SWAP });
		expect(useTtsSwapStore.getState().active).toEqual({ ...SWAP });
		useTtsSwapStore.getState().clear();
		expect(useTtsSwapStore.getState().active).toBeNull();
	});

	test("install-status 'ready' clears an open swap", () => {
		const dispose = initTtsSwapStore();
		useTtsSwapStore.getState().begin({ ...SWAP });
		emitStatus("ready");
		expect(useTtsSwapStore.getState().active).toBeNull();
		dispose();
	});

	test("install-status 'model' confirms so the self-heal can't strand it", async () => {
		_setTtsSwapStaleMsForTests(20);
		const dispose = initTtsSwapStore();
		useTtsSwapStore.getState().begin({ ...SWAP });
		emitStatus("model"); // confirm — cancels the self-heal timer
		await new Promise((r) => setTimeout(r, 40));
		// Still open: a confirmed swap waits for ready/failed, however long.
		expect(useTtsSwapStore.getState().active).not.toBeNull();
		emitStatus("ready");
		expect(useTtsSwapStore.getState().active).toBeNull();
		dispose();
	});

	test("an unconfirmed swap self-heals after the stale window", async () => {
		_setTtsSwapStaleMsForTests(15);
		useTtsSwapStore.getState().begin({ ...SWAP });
		await new Promise((r) => setTimeout(r, 35));
		expect(useTtsSwapStore.getState().active).toBeNull();
	});

	test("install-failed clears an open swap", () => {
		const dispose = initTtsSwapStore();
		useTtsSwapStore.getState().begin({ ...SWAP });
		emitFailed();
		expect(useTtsSwapStore.getState().active).toBeNull();
		dispose();
	});

	test("lifecycle pushes are ignored when no swap is open", () => {
		const dispose = initTtsSwapStore();
		emitStatus("ready");
		emitFailed();
		expect(useTtsSwapStore.getState().active).toBeNull();
		dispose();
	});
});
