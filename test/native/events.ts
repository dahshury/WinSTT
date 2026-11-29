/**
 * Fake for Tauri's event plugin, driven through the same globals the real
 * `@tauri-apps/api/event` uses:
 *
 *   listen(event, handler)
 *     → __TAURI_INTERNALS__.transformCallback(handler)        → callback id
 *     → invoke("plugin:event|listen", { event, target, handler: id }) → event id
 *   unlisten()
 *     → __TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener(event, eventId)
 *     → invoke("plugin:event|unlisten", { event, eventId })
 *   emit(event, payload)  → invoke("plugin:event|emit", { event, payload })
 *
 * The listen invoke registers synchronously, so a listener installed by
 * `native-boundary`'s `on(...)` receives `emitNativeEvent` immediately.
 */
import type { NATIVE_EVENTS } from "@/shared/api/native-events";

/** A renderer-facing event name from `NATIVE_EVENTS`. */
export type NativeEventName =
	(typeof NATIVE_EVENTS)[keyof typeof NATIVE_EVENTS];

type TauriCallback = (payload: unknown) => void;

interface Listener {
	readonly callbackId: number;
	readonly event: string;
}

export interface EmittedEvent {
	readonly event: string;
	readonly payload: unknown;
}

const callbacks = new Map<number, TauriCallback>();
const listeners = new Map<number, Listener>();
const emitted: EmittedEvent[] = [];
let nextCallbackId = 0;
let nextEventId = 0;

export function transformCallback(callback?: TauriCallback): number {
	nextCallbackId += 1;
	if (callback) {
		callbacks.set(nextCallbackId, callback);
	}
	return nextCallbackId;
}

export function unregisterListener(_event: string, eventId: number): void {
	listeners.delete(eventId);
}

function dispatch(event: string, payload: unknown): number {
	let delivered = 0;
	for (const [eventId, listener] of [...listeners]) {
		if (listener.event !== event) {
			continue;
		}
		const callback = callbacks.get(listener.callbackId);
		if (callback) {
			delivered += 1;
			callback({ event, id: eventId, payload });
		}
	}
	return delivered;
}

/** Handle the `plugin:event|*` commands; `undefined` for anything else. */
export function invokeEventPlugin(
	cmd: string,
	args: Record<string, unknown> | undefined,
): Promise<unknown> | undefined {
	const event = String(args?.["event"] ?? "");
	switch (cmd) {
		case "plugin:event|listen": {
			nextEventId += 1;
			listeners.set(nextEventId, {
				callbackId: Number(args?.["handler"]),
				event,
			});
			return Promise.resolve(nextEventId);
		}
		case "plugin:event|unlisten": {
			listeners.delete(Number(args?.["eventId"]));
			return Promise.resolve(undefined);
		}
		case "plugin:event|emit":
		case "plugin:event|emit_to": {
			const payload = args?.["payload"];
			emitted.push({ event, payload });
			dispatch(event, payload);
			return Promise.resolve(undefined);
		}
		default:
			return undefined;
	}
}

/**
 * Deliver a backend event to every renderer listener, as the Rust side's
 * `app.emit(event_names::X, payload)` would. `NATIVE_EVENTS` values ARE the
 * wire names. Returns the number of listeners that received it.
 */
export function emitNativeEvent(
	name: NativeEventName,
	payload?: unknown,
): number {
	return dispatch(name, payload);
}

/** Deliver an event by its raw wire name (e.g. `updater:check`). */
export function emitTauriEvent(event: string, payload?: unknown): number {
	return dispatch(event, payload);
}

/** Live listeners for a `NATIVE_EVENTS` value. */
export function nativeListenerCount(name: NativeEventName): number {
	return tauriListenerCount(name);
}

/** Live listeners for a raw wire event name. */
export function tauriListenerCount(event: string): number {
	let count = 0;
	for (const listener of listeners.values()) {
		if (listener.event === event) {
			count += 1;
		}
	}
	return count;
}

/** Events the renderer emitted through `emit(...)` this test. */
export function emittedEvents(event?: string): readonly EmittedEvent[] {
	return event === undefined
		? emitted
		: emitted.filter((entry) => entry.event === event);
}

export function resetEventFakes(): void {
	callbacks.clear();
	listeners.clear();
	emitted.length = 0;
}
