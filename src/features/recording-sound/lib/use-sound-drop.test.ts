import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import { emitTauriEvent } from "@test/native";
import { wireDragDrop } from "@/shared/api/adapter/drag-drop";
import { useSoundDrop } from "./use-sound-drop";

// happy-dom has no Web Audio API; useSoundDrop decodes the dropped file to
// measure its duration. Install a controllable fake AudioContext. The native
// path lookup is the real one: Tauri announces the dragged paths on
// `tauri://drag-enter` before the DOM drop, keyed by file name.

/** Announce a native drag the way the Tauri webview does. */
async function announceNativeDrag(paths: string[]): Promise<void> {
	await wireDragDrop();
	emitTauriEvent("tauri://drag-enter", { paths, position: { x: 0, y: 0 } });
}

const OriginalAudioContext = (globalThis as { AudioContext?: unknown })
	.AudioContext;

let decodeDuration = 1;
let decodeShouldThrow = false;

class FakeAudioContext {
	close(): Promise<void> {
		return Promise.resolve();
	}
	decodeAudioData(): Promise<AudioBuffer> {
		if (decodeShouldThrow) {
			return Promise.reject(new Error("unreadable"));
		}
		return Promise.resolve({ duration: decodeDuration } as AudioBuffer);
	}
}

function makeFile(name: string): File {
	const f = new File([new Uint8Array([0, 1, 2])], name, { type: "audio/wav" });
	// happy-dom's File.arrayBuffer is reliable; nothing to patch.
	return f;
}

function dropEvent(file: File | null): React.DragEvent<HTMLElement> {
	let defaultPrevented = false;
	return {
		preventDefault: () => {
			defaultPrevented = true;
		},
		get defaultPrevented() {
			return defaultPrevented;
		},
		dataTransfer: { files: file ? [file] : [] },
	} as unknown as React.DragEvent<HTMLElement>;
}

const t = ((key: string, values?: Record<string, unknown>) =>
	values ? `${key}:${JSON.stringify(values)}` : key) as unknown as Parameters<
	typeof useSoundDrop
>[0]["t"];

beforeEach(() => {
	decodeDuration = 1;
	decodeShouldThrow = false;
	(globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
});

afterEach(() => {
	(globalThis as { AudioContext?: unknown }).AudioContext =
		OriginalAudioContext;
});

describe("useSoundDrop", () => {
	test("dragOver/dragLeave toggle the drag state and onDragOver prevents default", () => {
		const { result } = renderHook(() =>
			useSoundDrop({ onAdd: async () => undefined, t }),
		);
		const ev = dropEvent(null);
		act(() => result.current.handlers.onDragOver(ev));
		expect(result.current.dragOver).toBe(true);
		expect(ev.defaultPrevented).toBe(true);
		act(() => result.current.handlers.onDragLeave());
		expect(result.current.dragOver).toBe(false);
	});

	test("no file dropped → silently ignored, no error, onAdd not called", async () => {
		let added = false;
		const { result } = renderHook(() =>
			useSoundDrop({
				onAdd: async () => {
					added = true;
				},
				t,
			}),
		);
		await act(async () => {
			await result.current.handlers.onDrop(dropEvent(null));
		});
		expect(added).toBe(false);
		expect(result.current.dropError).toBe("");
	});

	test("rejects unsupported extension with soundFileDropError", async () => {
		const { result } = renderHook(() =>
			useSoundDrop({ onAdd: async () => undefined, t }),
		);
		await act(async () => {
			await result.current.handlers.onDrop(dropEvent(makeFile("voice.ogg")));
		});
		expect(result.current.dropError).toBe("soundFileDropError");
	});

	test("rejects files longer than the max duration", async () => {
		decodeDuration = 9;
		const { result } = renderHook(() =>
			useSoundDrop({ onAdd: async () => undefined, t }),
		);
		await act(async () => {
			await result.current.handlers.onDrop(dropEvent(makeFile("long.mp3")));
		});
		expect(result.current.dropError).toContain("soundFileTooLong");
	});

	test("reports unreadable audio when decoding throws", async () => {
		decodeShouldThrow = true;
		const { result } = renderHook(() =>
			useSoundDrop({ onAdd: async () => undefined, t }),
		);
		await act(async () => {
			await result.current.handlers.onDrop(dropEvent(makeFile("broken.wav")));
		});
		expect(result.current.dropError).toBe("soundFileUnreadable");
	});

	test("reports unreadable when the native path cannot be resolved", async () => {
		// No native drag announced a path for "ok.wav".
		const { result } = renderHook(() =>
			useSoundDrop({ onAdd: async () => undefined, t }),
		);
		await act(async () => {
			await result.current.handlers.onDrop(dropEvent(makeFile("ok.wav")));
		});
		expect(result.current.dropError).toBe("soundFileUnreadable");
	});

	test("valid drop calls onAdd with the native path and extension-stripped name", async () => {
		await announceNativeDrag(["/native/My Clip.wav"]);
		const calls: [string, string | undefined][] = [];
		const { result } = renderHook(() =>
			useSoundDrop({
				onAdd: async (p, n) => {
					calls.push([p, n]);
				},
				t,
			}),
		);
		await act(async () => {
			await result.current.handlers.onDrop(dropEvent(makeFile("My Clip.wav")));
		});
		expect(calls).toEqual([["/native/My Clip.wav", "My Clip"]]);
		expect(result.current.dropError).toBe("");
	});

	test("resetError clears a previous error", async () => {
		const { result } = renderHook(() =>
			useSoundDrop({ onAdd: async () => undefined, t }),
		);
		await act(async () => {
			await result.current.handlers.onDrop(dropEvent(makeFile("x.ogg")));
		});
		expect(result.current.dropError).not.toBe("");
		act(() => result.current.resetError());
		expect(result.current.dropError).toBe("");
	});
});
