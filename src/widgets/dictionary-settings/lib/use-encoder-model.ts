import { useEffect, useState } from "react";
import type { EncoderDownloadStatus } from "@/bindings";
import {
	encoderDictDownloadCancel,
	encoderDictDownloadPause,
	encoderDictDownloadResume,
	encoderDictDownloadStart,
	encoderDictPreload,
	encoderDictRemove,
	encoderDictStatus,
	encoderDictUnload,
} from "@/shared/api/ipc-client";
import { hasNativeRuntime, ipcOnReady } from "@/shared/api/native-boundary";
import { NATIVE_EVENTS as IPC } from "@/shared/api/native-events";
import { errorText } from "@/shared/lib/errors";

/**
 * State + controls for the on-device encoder dictionary model (the non-LLM fallback).
 *
 * The model downloads via a managed backend flow (start/pause/resume/cancel). This hook subscribes
 * before taking its status snapshot, so leaving and returning to Vocabulary cannot overwrite a
 * newer progress event with stale mount-time state.
 */
export type EncoderModelState =
	| "loading"
	| "absent"
	| "downloading"
	| "paused"
	| "present";

type StatusPayload = EncoderDownloadStatus;

interface CompletePayload {
	present: boolean;
	cancelled: boolean;
	error?: string | null;
}

interface ModelErrorPayload {
	error: string;
}

export interface EncoderModel {
	downloadedBytes: number;
	error: string | null;
	progress: number; // 0..1
	speedBps: number;
	state: EncoderModelState;
	totalBytes: number;
	cancel: () => void;
	pause: () => void;
	/** Load + warm the model in the background so the first dictation is fast (no-op if not present). */
	preload: () => void;
	/** Delete the model from disk (and any in-flight transfer). */
	remove: () => void;
	resume: () => void;
	start: () => void;
	/** Drop the loaded model from memory (keeps files on disk). */
	unload: () => void;
}

type EncoderModelSnapshot = Omit<
	EncoderModel,
	"start" | "pause" | "resume" | "cancel" | "remove" | "preload" | "unload"
>;

const INITIAL: EncoderModelSnapshot = {
	state: "loading",
	error: null,
	progress: 0,
	downloadedBytes: 0,
	totalBytes: 0,
	speedBps: 0,
};

const BROWSER_FALLBACK: EncoderModelSnapshot = {
	...INITIAL,
	state: "absent",
};

function normalizeEncoderState(
	state: StatusPayload["state"],
): EncoderModelState {
	switch (state) {
		case "absent":
		case "downloading":
		case "paused":
		case "present":
			return state;
		default:
			console.warn("[encoder-dict] unknown status state:", state);
			return "absent";
	}
}

function applyStatus(payload: StatusPayload): EncoderModelSnapshot {
	return {
		state: normalizeEncoderState(payload.state),
		error: payload.error,
		progress: payload.progress,
		downloadedBytes: payload.downloadedBytes,
		totalBytes: payload.totalBytes,
		speedBps: payload.speedBps ?? 0,
	};
}

export function useEncoderModel(): EncoderModel {
	const [snapshot, setSnapshot] = useState<EncoderModelSnapshot>(() =>
		hasNativeRuntime() ? INITIAL : BROWSER_FALLBACK,
	);

	const reconcileFromBackend = (surfacedError?: string) => {
		if (!hasNativeRuntime()) {
			return;
		}
		void encoderDictStatus()
			.then((status) => {
				const next = applyStatus(status);
				setSnapshot({ ...next, error: surfacedError ?? next.error });
			})
			.catch((error) => {
				const message = surfacedError ?? errorText(error);
				console.error("[encoder-dict] status reconcile failed:", error);
				setSnapshot((previous) => ({ ...previous, error: message }));
			});
	};

	useEffect(() => {
		if (!hasNativeRuntime()) {
			return;
		}

		let active = true;
		let eventRevision = 0;
		const cleanups: Array<() => void> = [];
		const register = async <T>(
			channel: string,
			handle: (payload: T) => void,
		) => {
			const cleanup = await ipcOnReady(channel, (payload) => {
				if (!active) {
					return;
				}
				eventRevision += 1;
				handle(payload as T);
			});
			if (active) {
				cleanups.push(cleanup);
			} else {
				cleanup();
			}
		};

		void (async () => {
			try {
				await Promise.all([
					register<StatusPayload>(
						IPC.ENCODER_DICT_DOWNLOAD_PROGRESS,
						(payload) => setSnapshot(applyStatus(payload)),
					),
					register<CompletePayload>(
						IPC.ENCODER_DICT_DOWNLOAD_COMPLETE,
						(payload) => {
							if (payload.error) {
								setSnapshot((previous) => ({
									...previous,
									error: payload.error ?? null,
								}));
								reconcileFromBackend(payload.error);
								return;
							}
							setSnapshot(
								payload.present
									? {
											state: "present",
											error: null,
											progress: 1,
											downloadedBytes: 0,
											totalBytes: 0,
											speedBps: 0,
										}
									: BROWSER_FALLBACK,
							);
						},
					),
					register<ModelErrorPayload>(IPC.ENCODER_DICT_MODEL_ERROR, (payload) =>
						setSnapshot((previous) => ({
							...previous,
							error: payload.error,
						})),
					),
				]);
				const revisionBeforeSnapshot = eventRevision;
				const status = await encoderDictStatus();
				if (active && eventRevision === revisionBeforeSnapshot) {
					setSnapshot(applyStatus(status));
				}
			} catch (error) {
				if (active) {
					const message = errorText(error);
					console.error("[encoder-dict] lifecycle setup failed:", error);
					setSnapshot((previous) => ({
						...previous,
						state: previous.state === "loading" ? "absent" : previous.state,
						error: message,
					}));
				}
			}
		})();

		return () => {
			active = false;
			for (const cleanup of cleanups) {
				cleanup();
			}
		};
	}, []);

	const runAction = (
		label: string,
		command: () => Promise<null>,
		optimistic?: EncoderModelSnapshot,
	) => {
		if (!hasNativeRuntime()) {
			return;
		}
		if (optimistic) {
			setSnapshot(optimistic);
		} else {
			setSnapshot((previous) => ({ ...previous, error: null }));
		}
		void command().catch((error) => {
			const message = errorText(error);
			console.error(`[encoder-dict] ${label} failed:`, error);
			reconcileFromBackend(message);
		});
	};

	const start = () =>
		runAction("download start", encoderDictDownloadStart, {
			...snapshot,
			state: "downloading",
			error: null,
		});
	const pause = () =>
		runAction("download pause", encoderDictDownloadPause, {
			...snapshot,
			state: "paused",
			error: null,
		});
	const resume = () =>
		runAction("download resume", encoderDictDownloadResume, {
			...snapshot,
			state: "downloading",
			error: null,
		});
	const cancel = () => runAction("download cancel", encoderDictDownloadCancel);
	const preload = () => runAction("preload", encoderDictPreload);
	const unload = () => runAction("unload", encoderDictUnload);
	const remove = () => runAction("remove", encoderDictRemove, BROWSER_FALLBACK);

	return {
		...snapshot,
		start,
		pause,
		resume,
		cancel,
		remove,
		preload,
		unload,
	};
}
