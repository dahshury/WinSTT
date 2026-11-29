/**
 * Test harness for the real native boundary (`@/bindings` commands + Tauri
 * events). Installed and reset around every test by `test/preload.ts`.
 *
 * ```ts
 * import { mockCommand, emitNativeEvent, commandCalls } from "@test/native";
 * import { NATIVE_EVENTS } from "@/shared/api/native-events";
 *
 * mockCommand("stt_list_models", () => [model]);          // typed by @/bindings
 * mockCommandError("stt_set_model", "busy");              // Result Err branch
 * emitNativeEvent(NATIVE_EVENTS.HOTKEY_PRESSED, payload); // to live listeners
 * expect(commandCalls("stt_set_model")).toEqual([["base"]]);
 * simulateNoNativeRuntime();                              // browser preview
 * ```
 */
import { invokeCommand, resetCommandFakes } from "./commands";
import {
	invokeEventPlugin,
	resetEventFakes,
	transformCallback,
	unregisterListener,
} from "./events";

export {
	type CommandArgs,
	type CommandImpl,
	type CommandName,
	type CommandReturn,
	commandCalls,
	invocationLog,
	invokedCommandNames,
	mockCommand,
	mockCommandError,
	mockPluginCommand,
} from "./commands";
export {
	emitNativeEvent,
	emittedEvents,
	emitTauriEvent,
	type NativeEventName,
	nativeListenerCount,
	tauriListenerCount,
} from "./events";

interface TauriTestGlobals {
	__TAURI_EVENT_PLUGIN_INTERNALS__?: {
		unregisterListener: (event: string, eventId: number) => void;
	};
	__TAURI_INTERNALS__?: {
		metadata: {
			currentWebview: { label: string; windowLabel: string };
			currentWindow: { label: string };
		};
		invoke: (
			cmd: string,
			args?: Record<string, unknown>,
			options?: unknown,
		) => Promise<unknown>;
		transformCallback: (
			callback?: (payload: unknown) => void,
			once?: boolean,
		) => number;
	};
}

function globals(): TauriTestGlobals {
	return window as unknown as TauriTestGlobals;
}

function invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
	return invokeEventPlugin(cmd, args) ?? invokeCommand(cmd, args);
}

/** Install fresh Tauri globals backed by the fakes. Called by the preload. */
export function installNativeHarness(): void {
	resetCommandFakes();
	resetEventFakes();
	globals().__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener };
	globals().__TAURI_INTERNALS__ = {
		// `getCurrentWindow()` / `getCurrentWebview()` read the injected labels.
		metadata: {
			currentWebview: { label: "main", windowLabel: "main" },
			currentWindow: { label: "main" },
		},
		invoke,
		transformCallback,
	};
}

/**
 * Remove the Tauri globals for the rest of this test, as in a plain browser
 * preview: `hasNativeRuntime()` is false and `commandOrDefault` serves its
 * fallback without invoking. Restored by the preload after the test.
 */
export function simulateNoNativeRuntime(): void {
	Reflect.deleteProperty(globals(), "__TAURI_INTERNALS__");
	Reflect.deleteProperty(globals(), "__TAURI_EVENT_PLUGIN_INTERNALS__");
}
