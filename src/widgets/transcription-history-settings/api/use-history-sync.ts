import { useEffect, useRef } from "react";
import { useSettingsStore } from "@/entities/setting";
import {
	fetchTranscriptionHistory,
	fetchTransformHistory,
	fetchTtsHistory,
	onTranscriptionHistoryAdded,
	onTranscriptionHistoryDeleted,
	onSettingsChangedSnapshot,
	onTransformHistoryAdded,
	onTransformHistoryDeleted,
	onTtsHistoryAdded,
	onTtsHistoryDeleted,
} from "@/shared/api/ipc-client";
import { useTranscriptionHistoryStore } from "../model/history-store";
import { prewarmHistoryStats } from "./use-history-stats";

type IdleHandle = { cancel: () => void };

function onIdle(run: () => void): IdleHandle {
	if (typeof window.requestIdleCallback === "function") {
		const id = window.requestIdleCallback(run, { timeout: 1000 });
		return { cancel: () => window.cancelIdleCallback?.(id) };
	}
	const id = window.setTimeout(run, 50);
	return { cancel: () => window.clearTimeout(id) };
}

/**
 * Keep the History tab's off-thread stats warm: whenever the hydrated history
 * changes, compute the unfiltered bundle on idle so the tab's first frame has
 * real numbers. A store subscription (not a selector) so this never re-renders
 * the settings root.
 */
function useHistoryStatsPrewarm(): void {
	useEffect(() => {
		let pending: IdleHandle | null = null;
		const schedule = (
			state: ReturnType<typeof useTranscriptionHistoryStore.getState>,
		) => {
			if (!state.isLoaded) {
				return;
			}
			pending?.cancel();
			const { entries } = state;
			pending = onIdle(() => {
				pending = null;
				prewarmHistoryStats(entries);
			});
		};
		schedule(useTranscriptionHistoryStore.getState());
		const unsubscribe = useTranscriptionHistoryStore.subscribe(
			(state, prev) => {
				if (
					state.entries !== prev.entries ||
					state.isLoaded !== prev.isLoaded
				) {
					schedule(state);
				}
			},
		);
		return () => {
			pending?.cancel();
			unsubscribe();
		};
	}, []);
}

export function useTranscriptionHistorySync(): void {
	useHistoryStatsPrewarm();
	const setAll = useTranscriptionHistoryStore((s) => s.setAll);
	const addEntry = useTranscriptionHistoryStore((s) => s.addEntry);
	const removeEntry = useTranscriptionHistoryStore((s) => s.removeEntry);
	const setTransformAll = useTranscriptionHistoryStore(
		(s) => s.setTransformAll,
	);
	const addTransformEntry = useTranscriptionHistoryStore(
		(s) => s.addTransformEntry,
	);
	const removeTransformEntry = useTranscriptionHistoryStore(
		(s) => s.removeTransformEntry,
	);
	const setTtsAll = useTranscriptionHistoryStore((s) => s.setTtsAll);
	const addTtsEntry = useTranscriptionHistoryStore((s) => s.addTtsEntry);
	const removeTtsEntry = useTranscriptionHistoryStore((s) => s.removeTtsEntry);
	const historyEnabled = useSettingsStore(
		(s) => s.settings.general?.historyEnabled ?? true,
	);
	const retentionSnapshotRef = useRef({
		historyMaxEntries:
			useSettingsStore.getState().settings.general?.historyMaxEntries,
		recordingRetention:
			useSettingsStore.getState().settings.general?.recordingRetention,
	});

	useEffect(() => {
		// History master switch off: drop the in-memory copies (no data exposure
		// in the renderer) and skip fetch + live subscriptions entirely. Loaded
		// flags reset to false so flipping the switch back on re-hydrates below.
		if (!historyEnabled) {
			useTranscriptionHistoryStore.setState({
				entries: [],
				isLoaded: false,
				transformEntries: [],
				transformsLoaded: false,
				ttsEntries: [],
				ttsLoaded: false,
			});
			return;
		}
		let cancelled = false;
		// Fetch ONCE per window. This hook is mounted at the settings-window root
		// (SettingsBootstrap), so it stays alive across tab switches and the live
		// added/deleted subscriptions below keep the store current. Re-fetching on
		// every History-tab remount was the root of the "stats rebuild slowly each
		// visit" lag: `setAll` swaps in a brand-new array, which busts every
		// reference-keyed stats cache and forces a full recompute. Guarding on the
		// already-hydrated flags keeps the array identity stable so revisits hit
		// the warm caches instead.
		const { isLoaded, transformsLoaded, ttsLoaded } =
			useTranscriptionHistoryStore.getState();
		if (!isLoaded) {
			fetchTranscriptionHistory().then((entries) => {
				if (!cancelled) {
					setAll(entries);
				}
			});
		}
		if (!transformsLoaded) {
			fetchTransformHistory().then((entries) => {
				if (!cancelled) {
					setTransformAll(entries);
				}
			});
		}
		if (!ttsLoaded) {
			fetchTtsHistory().then((entries) => {
				if (!cancelled) {
					setTtsAll(entries);
				}
			});
		}
		const unsubAdded = onTranscriptionHistoryAdded((entry) => {
			addEntry(entry);
		});
		const unsubDeleted = onTranscriptionHistoryDeleted((payload) => {
			removeEntry(payload.id);
		});
		const unsubTransformAdded = onTransformHistoryAdded((entry) => {
			addTransformEntry(entry);
		});
		const unsubTransformDeleted = onTransformHistoryDeleted((payload) => {
			removeTransformEntry(payload.id);
		});
		const unsubTtsAdded = onTtsHistoryAdded((entry) => {
			addTtsEntry(entry);
		});
		const unsubTtsDeleted = onTtsHistoryDeleted((payload) => {
			removeTtsEntry(payload.id);
		});
		const unsubSettingsChanged = onSettingsChangedSnapshot(({ settings }) => {
			const nextRetention = {
				historyMaxEntries: settings.general.historyMaxEntries,
				recordingRetention: settings.general.recordingRetention,
			};
			const retentionChanged =
				retentionSnapshotRef.current.historyMaxEntries !==
					nextRetention.historyMaxEntries ||
				retentionSnapshotRef.current.recordingRetention !==
					nextRetention.recordingRetention;
			retentionSnapshotRef.current = nextRetention;
			if (!(retentionChanged && settings.general.historyEnabled)) {
				return;
			}

			// The backend emits settings:changed only after applying retention
			// cleanup. Refresh all three collections so rows removed directly by
			// that cleanup disappear in this and every other settings window.
			void Promise.all([
				fetchTranscriptionHistory(),
				fetchTransformHistory(),
				fetchTtsHistory(),
			]).then(([entries, transforms, tts]) => {
				if (!cancelled) {
					setAll(entries);
					setTransformAll(transforms);
					setTtsAll(tts);
				}
			});
		});
		return () => {
			cancelled = true;
			unsubAdded();
			unsubDeleted();
			unsubTransformAdded();
			unsubTransformDeleted();
			unsubTtsAdded();
			unsubTtsDeleted();
			unsubSettingsChanged();
		};
	}, [
		historyEnabled,
		setAll,
		addEntry,
		removeEntry,
		setTransformAll,
		addTransformEntry,
		removeTransformEntry,
		setTtsAll,
		addTtsEntry,
		removeTtsEntry,
	]);
}
