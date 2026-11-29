import { listen as tauriListen } from "@tauri-apps/api/event";
import type { Result } from "@/bindings";
import { hasTauriRuntime } from "@/shared/lib/tauri-runtime";
import { fileToTauriPath } from "./adapter/drag-drop";
import { NATIVE_EVENTS as IPC } from "./native-events";

export const noop = () => undefined;

const pendingNativeListenerRegistrations = new Set<Promise<unknown>>();

function trackNativeListenerRegistration<T>(
	registration: Promise<T>,
): Promise<T> {
	let tracked: Promise<T>;
	tracked = registration.finally(() => {
		pendingNativeListenerRegistrations.delete(tracked);
	});
	pendingNativeListenerRegistrations.add(tracked);
	return tracked;
}

/**
 * Wait until every listener registration started by the current React effect
 * flush has settled. The deadline is a crash/bridge fallback: renderer startup
 * must never remain wedged behind a listener promise that cannot resolve.
 */
export async function waitForPendingNativeListeners(
	timeoutMs = 2000,
): Promise<boolean> {
	// Let later effects in the same commit start their registrations first.
	await Promise.resolve();
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	const drained = async () => {
		while (pendingNativeListenerRegistrations.size > 0) {
			await Promise.allSettled([...pendingNativeListenerRegistrations]);
			await Promise.resolve();
		}
		return true;
	};
	try {
		return await Promise.race([
			drained(),
			new Promise<false>((resolve) => {
				timeoutId = setTimeout(() => resolve(false), timeoutMs);
			}),
		]);
	} finally {
		if (timeoutId !== undefined) {
			clearTimeout(timeoutId);
		}
	}
}

/**
 * Unwrap a generated command's `Result`: the data on success, otherwise throw
 * the command's error value (usually the backend's `String` error) unchanged.
 */
export function unwrapResult<T, E>(result: Result<T, E>): T {
	if (result.status === "ok") {
		return result.data;
	}
	throw result.error;
}

export type FallbackValue<T> = T | (() => T);

function resolveFallback<T>(fallback: FallbackValue<T>): T {
	return typeof fallback === "function" ? (fallback as () => T)() : fallback;
}

/** True when generated commands and Tauri events are available. */
export function hasNativeRuntime(): boolean {
	return hasTauriRuntime();
}

export function hasSettingsBackend(): boolean {
	return (
		hasTauriRuntime() || (import.meta.env.DEV && typeof window !== "undefined")
	);
}

/**
 * Run a generated command while preserving the renderer's intentional browser
 * preview fallback. Backend failures remain observable instead of looking like
 * a successful empty response.
 */
export async function commandOrDefault<T>(
	label: string,
	thunk: () => Promise<T>,
	fallback: FallbackValue<T>,
): Promise<T> {
	// Browser previews deliberately have no Tauri bridge. Avoid invoking the
	// generated command just to catch the inevitable error: it adds noisy
	// console output and can hide a genuinely unexpected browser failure.
	if (!hasNativeRuntime()) {
		return resolveFallback(fallback);
	}
	try {
		const value = await thunk();
		return value === undefined ? resolveFallback(fallback) : value;
	} catch (error) {
		console.warn(
			`[native] command "${label}" failed — returning fallback:`,
			error,
		);
		return resolveFallback(fallback);
	}
}

type Uint8ArrayBase64Constructor = Uint8ArrayConstructor & {
	fromBase64?: (source: string) => Uint8Array;
};

function decodeBase64ToArrayBuffer(encoded: string): ArrayBuffer {
	const fromBase64 = (Uint8Array as Uint8ArrayBase64Constructor).fromBase64;
	if (typeof fromBase64 === "function") {
		return fromBase64(encoded).buffer as ArrayBuffer;
	}
	const raw = atob(encoded);
	const bytes = new Uint8Array(raw.length);
	for (let index = 0; index < raw.length; index += 1) {
		bytes[index] = raw.charCodeAt(index);
	}
	return bytes.buffer;
}

export function reshapeNativeEvent(channel: string, payload: unknown): unknown {
	if (
		channel === IPC.WAKEWORD_DETECTED &&
		payload !== null &&
		typeof payload === "object"
	) {
		const value = payload as { keyword?: string; word?: string };
		return { word: value.word ?? value.keyword ?? "" };
	}
	if (
		channel !== IPC.TTS_CHUNK ||
		payload === null ||
		typeof payload !== "object" ||
		!("pcm" in payload)
	) {
		return payload;
	}
	const pcm = payload.pcm;
	if (typeof pcm === "string") {
		return { ...payload, pcm: decodeBase64ToArrayBuffer(pcm) };
	}
	if (Array.isArray(pcm)) {
		return { ...payload, pcm: new Uint8Array(pcm).buffer };
	}
	if (ArrayBuffer.isView(pcm)) {
		return {
			...payload,
			pcm: pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength),
		};
	}
	return payload;
}

/** Subscribe directly to a canonical Tauri event and return synchronous cleanup. */
export function on(
	channel: string,
	callback: (...args: unknown[]) => void,
): () => void {
	if (!hasTauriRuntime()) {
		return noop;
	}
	let active = true;
	const pending = trackNativeListenerRegistration(
		tauriListen<unknown>(channel, (event) => {
			if (active) {
				callback(reshapeNativeEvent(channel, event.payload));
			}
		}),
	);
	void pending.catch((error) => {
		console.warn(`[events] failed to listen for "${channel}":`, error);
	});
	return () => {
		active = false;
		void pending.then((unlisten) => unlisten()).catch(() => undefined);
	};
}

export { on as ipcOn };

/**
 * Subscribe to a canonical Tauri event and resolve only after the native
 * listener is installed. Use this for subscribe-before-snapshot handshakes;
 * `ipcOn` intentionally returns synchronous cleanup and therefore cannot expose
 * Tauri's asynchronous listener-registration edge.
 */
export async function ipcOnReady(
	channel: string,
	callback: (...args: unknown[]) => void,
): Promise<() => void> {
	if (!hasTauriRuntime()) {
		return noop;
	}
	return trackNativeListenerRegistration(
		tauriListen<unknown>(channel, (event) => {
			callback(reshapeNativeEvent(channel, event.payload));
		}),
	);
}

export function onTyped<T, V>(
	channel: string,
	extract: (data: T) => V,
	callback: (value: V) => void,
): () => void {
	return on(channel, (data) => callback(extract(data as T)));
}

export function onCast<T>(
	channel: string,
	callback: (value: T) => void,
): () => void {
	return on(channel, (data) => callback(data as T));
}

/** Resolve a dropped DOM File to the path captured by Tauri drag/drop. */
export function getFilePath(file: File): string {
	return fileToTauriPath(file);
}
