import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { emit, listen } from "@tauri-apps/api/event";
import { commands } from "@/bindings";
import {
	commandCalls,
	emitNativeEvent,
	emittedEvents,
	emitTauriEvent,
	invokedCommandNames,
	mockCommand,
	mockCommandError,
	mockPluginCommand,
	nativeListenerCount,
	simulateNoNativeRuntime,
} from "@test/native";
import type { CamelToSnake } from "@test/native/commands";
import {
	audioGetDevices,
	autostartGet,
	fetchModelCatalog,
	settingsLoad,
	sttGetParameter,
} from "./ipc-client";
import {
	commandOrDefault,
	hasNativeRuntime,
	ipcOnReady,
	on,
} from "./native-boundary";
import { NATIVE_EVENTS } from "./native-events";

function camelToSnake(name: string): string {
	return name.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`);
}

// Compile-time proof that the type-level map matches the runtime conversion.
const snakeProbe: CamelToSnake<"sttListModelsWithState2x"> =
	"stt_list_models_with_state2x";

afterEach(() => {
	mock.restore();
});

describe("native test harness — generated binding contract", () => {
	test("every generated command invokes its snake_case name with positional args", () => {
		expect(snakeProbe).toBe("stt_list_models_with_state2x");
		const mismatches: string[] = [];
		for (const [key, fn] of Object.entries(commands)) {
			const source = String(fn);
			const call = source.match(/TAURI_INVOKE\("([^"]+)"(?:,\s*\{([^}]*)\})?/);
			const params = source
				.slice(source.indexOf("(") + 1, source.indexOf(")"))
				.split(",")
				.map((part) => part.trim())
				.filter(Boolean);
			const wireKeys = (call?.[2] ?? "")
				.split(",")
				.map((part) => part.trim())
				.filter(Boolean);
			if (
				call?.[1] !== camelToSnake(key) ||
				params.join(",") !== wireKeys.join(",")
			) {
				mismatches.push(key);
			}
		}
		// The harness keys fakes by `CamelToSnake<keyof typeof commands>` and maps
		// the wire args object back to positional args with `Object.values`; both
		// are only sound while this holds for every generated command.
		expect(mismatches).toEqual([]);
		expect(Object.keys(commands).length).toBeGreaterThan(100);
	});

	test("rejects unknown command names at compile time", () => {
		// @ts-expect-error — not a generated command; renames/removals fail typecheck.
		mockCommand("stt:list-models-with-state");
		expect(invokedCommandNames()).toEqual([]);
	});
});

describe("native test harness — commands", () => {
	test("routes a generated binding to its fake with positional args", async () => {
		const fake = mockCommand("ollama_refresh_tags", (model) => ({
			model,
			tags: [],
		}));

		const result = await commands.ollamaRefreshTags("llama3");

		expect(result).toEqual({
			status: "ok",
			data: { model: "llama3", tags: [] },
		});
		expect(fake).toHaveBeenCalledWith("llama3");
		expect(commandCalls("ollama_refresh_tags")).toEqual([["llama3"]]);
	});

	test("mockCommandError produces the binding's Result error branch", async () => {
		mockCommandError("ollama_refresh_tags", "offline");

		expect(await commands.ollamaRefreshTags("llama3")).toEqual({
			status: "error",
			error: "offline",
		});
	});

	test("unmocked commands resolve undefined but are still recorded", async () => {
		expect(await commands.audioListInputDevices()).toBeUndefined();
		expect(commandCalls("audio_list_input_devices")).toEqual([[]]);
	});

	test("plugin commands are faked separately", async () => {
		const { invoke } = await import("@tauri-apps/api/core");
		mockPluginCommand("plugin:os|locale", () => "en-US");
		expect(await invoke<string>("plugin:os|locale")).toBe("en-US");
	});

	test("fakes are cleared between tests", async () => {
		expect(invokedCommandNames()).toEqual([]);
		expect(await commands.ollamaRefreshTags("llama3")).toEqual({
			status: "ok",
			data: undefined as never,
		});
	});
});

describe("native test harness — events", () => {
	test("emitNativeEvent reaches native-boundary listeners until cleanup", () => {
		const received: unknown[] = [];
		const off = on(NATIVE_EVENTS.HOTKEY_PRESSED, (payload) =>
			received.push(payload),
		);

		expect(nativeListenerCount(NATIVE_EVENTS.HOTKEY_PRESSED)).toBe(1);
		expect(emitNativeEvent(NATIVE_EVENTS.HOTKEY_PRESSED, { id: 1 })).toBe(1);
		off();
		emitNativeEvent(NATIVE_EVENTS.HOTKEY_PRESSED, { id: 2 });

		expect(received).toEqual([{ id: 1 }]);
	});

	test("applies the boundary's payload reshaping", async () => {
		const words: unknown[] = [];
		const off = await ipcOnReady(NATIVE_EVENTS.WAKEWORD_DETECTED, (p) =>
			words.push(p),
		);

		expect(emitTauriEvent("wakeword:detected", { keyword: "computer" })).toBe(
			1,
		);
		off();

		expect(words).toEqual([{ word: "computer" }]);
	});

	test("raw listen/unlisten and renderer emits go through the event plugin", async () => {
		const seen: unknown[] = [];
		const unlisten = await listen<string>("updater:check", (event) =>
			seen.push(event.payload),
		);
		await emit("updater:check", "manual");
		await unlisten();
		await emit("updater:check", "ignored");

		expect(seen).toEqual(["manual"]);
		expect(emittedEvents("updater:check").map((e) => e.payload)).toEqual([
			"manual",
			"ignored",
		]);
	});
});

describe("commandOrDefault", () => {
	test("serves the browser-preview fallback without invoking when no runtime", async () => {
		simulateNoNativeRuntime();
		const thunk = mock(() => commands.audioListInputDevices());

		expect(hasNativeRuntime()).toBe(false);
		expect(
			await commandOrDefault<unknown>(
				"audio_list_input_devices",
				thunk,
				"fallback",
			),
		).toBe("fallback");
		expect(thunk).not.toHaveBeenCalled();
	});

	test("ipc-client getters return their preview fallbacks with no runtime", async () => {
		simulateNoNativeRuntime();

		expect((await settingsLoad()).general.recordingMode).toBe("ptt");
		expect(await sttGetParameter("model")).toBeNull();
		expect(await autostartGet()).toBe(false);
		expect(await audioGetDevices()).toEqual([]);
		expect(await fetchModelCatalog()).toEqual([]);
		expect(invokedCommandNames()).toEqual([]);
	});

	test("lazy fallbacks are only evaluated when needed", async () => {
		simulateNoNativeRuntime();
		const fallback = mock(() => 7);

		expect(await commandOrDefault("x", async () => 1, fallback)).toBe(7);
		expect(fallback).toHaveBeenCalledTimes(1);
	});

	test("with a runtime, a throwing command warns and falls back", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => undefined);

		expect(hasNativeRuntime()).toBe(true);
		expect(
			await commandOrDefault(
				"boom",
				() => Promise.reject(new Error("boom")),
				"fallback",
			),
		).toBe("fallback");
		expect(warn).toHaveBeenCalledTimes(1);
	});

	test("with a runtime, an undefined result falls back and a value passes through", async () => {
		const devices = { devices: [], defaultDevice: null } as never;
		mockCommand("audio_list_input_devices", () => devices);

		expect(
			await commandOrDefault("undefined", async () => undefined, "fallback"),
		).toBe("fallback");
		expect(
			await commandOrDefault(
				"audio_list_input_devices",
				() => commands.audioListInputDevices(),
				null,
			),
		).toBe(devices);
	});

	test("the runtime is restored after a no-runtime test", () => {
		expect(hasNativeRuntime()).toBe(true);
	});
});
