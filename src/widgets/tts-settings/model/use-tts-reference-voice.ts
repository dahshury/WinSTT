import { useEffect, useRef, useState } from "react";
import type { useTranslations } from "use-intl";
import type { VoiceCatalogPayload } from "@/bindings";
import { useSettingsStore } from "@/entities/setting";
import {
	dialogOpenFiles,
	ttsBuildReference,
	ttsDeleteReferenceClips,
	ttsTranscribeReference,
} from "@/shared/api/ipc-client";
import type { AppSettingsOutput } from "@/shared/config/settings-schema";
import {
	CLONE_CLIP_EXTENSIONS,
	MAX_VOICE_CLIPS,
	needsReferenceTranscript,
} from "../lib/clone-voice";
import {
	referencedClipPaths,
	type SavedVoice,
	type SavedVoiceClip,
	type SavedVoiceValue,
	supersededClipPaths,
	useVoiceLibraryStore,
	voiceNeedsRebuild,
} from "./voice-library";

type TtsSettings = AppSettingsOutput["tts"];

interface TtsReferenceVoiceInput {
	catalog: VoiceCatalogPayload;
	enabled: boolean;
	isCloningModel: boolean;
	isVoiceDesignModel: boolean;
	maxRefClipSecs: number;
	model: string;
	needsRefText: boolean;
	t: ReturnType<typeof useTranslations<"tts">>;
	tts: TtsSettings | undefined;
	update: (patch: Partial<TtsSettings>) => void;
	voice: string;
	voiceIsClipPath: boolean;
}

/** Backend `Result` errors arrive as their message string; quote those. */
function cloneFailureText(error: unknown, fallback: string): string {
	return typeof error === "string" ? error : fallback;
}

/**
 * Unlink the files a successful weld left behind.
 *
 * Every clip added to or removed from a voice produces a NEW combined WAV under a
 * new content-addressed name, and a removed part stops being named at all — so
 * without this the managed folder grew on every single edit, and only DELETING a
 * whole voice ever swept anything.
 *
 * The library is read at call time and the voice's post-rebuild state is added to
 * it, because both still have a claim: two voices genuinely can share a part file
 * (stored names are content-addressed), and the live voice may have no library row
 * at all. Fire-and-forget, like the discard path: the command is total (it skips
 * what it cannot confine and treats an already-missing file as success), so there
 * is nothing to recover from and nothing worth blocking the UI on.
 */
function sweepSupersededClips(
	previous: readonly string[],
	next: SavedVoiceValue,
): void {
	const paths = supersededClipPaths({
		previous,
		retained: [...useVoiceLibraryStore.getState().voices, next],
	});
	if (paths.length > 0) {
		void ttsDeleteReferenceClips(paths).catch(() => undefined);
	}
}

/**
 * The cloning reference-clip + saved-voice-library half of the TTS model
 * section: clip welding (drop / browse / remove), the reference-transcript
 * effect, the per-model re-weld, and the library adopt / overwrite / discard
 * actions. Split out of `useTtsModelSection`, which spreads its result into the
 * section's flat return shape.
 */
export function useTtsReferenceVoice({
	catalog,
	enabled,
	isCloningModel,
	isVoiceDesignModel,
	maxRefClipSecs,
	model,
	needsRefText,
	t,
	tts,
	update,
	voice,
	voiceIsClipPath,
}: TtsReferenceVoiceInput) {
	// Cloning reference-clip state. The clip PATH is persisted (overloaded into
	// `settings.tts.voice`) and `cloneRefText` alongside it; everything here is
	// the transient feedback that path can't carry — busy, the last failure, and
	// what the backend reported about the clip it just stored.
	const [cloneBusy, setCloneBusy] = useState(false);
	const [cloneError, setCloneError] = useState<string | null>(null);
	// Keyed by clip path so the report is never attributed to a different clip:
	// selecting a saved voice or clearing the clip drops it automatically.
	const [clipReport, setClipReport] = useState<{
		/** The cap the backend ACTUALLY applied, so the trim notice quotes the
		 *  number that did the cutting rather than a second copy of it. `0` for a
		 *  clip restored from the library, which was never re-trimmed. */
		maxSecs: number;
		/** The individual sources welded into `path`, in ingest order — what the
		 *  card lists, and what a rebuild re-submits after one is dropped. A
		 *  single-clip voice has exactly one part whose path IS `path`. */
		parts: SavedVoiceClip[];
		path: string;
		seconds: number;
		trimmed: boolean;
	} | null>(null);
	const cloneRefText = tts?.cloneRefText ?? "";
	const handleCloneRefTextChange = (nextText: string): void => {
		update({ cloneRefText: nextText });
	};

	// ── Cloning reference clips ───────────────────────────────────────────
	// ONE commit path shared by the drop target, the browse button and the
	// per-clip remove: every edit re-states the voice's whole ordered clip list
	// and the backend welds it into a single combined file. Removing a clip is
	// therefore a rebuild from the survivors, not a subtraction — a combined WAV
	// cannot be un-concatenated.
	//
	// The renderer never persists the user's original files: the backend decodes
	// whatever containers it was handed, resamples, TRIMS to the model's cap, and
	// writes normalized WAVs under app data — the combined path is what goes into
	// settings, so the voice survives the sources being moved or deleted.
	//
	// The clip path the transcript effect below has already run for, so one
	// failure cannot become a retry loop.
	const transcribedClipRef = useRef("");
	const rebuildReferenceClips = async (
		paths: readonly string[],
	): Promise<void> => {
		setCloneError(null);
		// Refused before decoding a dozen files the backend is going to reject
		// anyway. THE single choke point for the part count: every edit (drop,
		// browse, removal) funnels through here.
		if (paths.length > MAX_VOICE_CLIPS) {
			setCloneError(t("voiceTooManyClips", { count: MAX_VOICE_CLIPS }));
			return;
		}
		// Everything the voice owns RIGHT NOW — its combined clip and its parts.
		// Read before the weld, because the weld is what makes some of it garbage:
		// a new combined file supersedes the old one, and a part dropped from the
		// list stops being named by anything.
		const superseded = [...referencedClipPaths([liveSavedVoice])];
		setCloneBusy(true);
		try {
			const built = await ttsBuildReference([...paths]);
			const { maxSecs, parts, seconds, storedPath, trimmed } = built;
			const clips: SavedVoiceClip[] = parts.map((part) => ({
				name: part.name,
				path: part.storedPath,
				seconds: part.seconds,
			}));
			setClipReport({
				maxSecs,
				parts: clips,
				path: storedPath,
				seconds,
				trimmed,
			});
			sweepSupersededClips(superseded, {
				clips,
				kind: "clip",
				maxSecs,
				refText: "",
				seconds,
				value: storedPath,
			});
			// New audio ⇒ the previous transcript described a different clip, so it
			// is dropped and re-derived by the effect below (for the engines that
			// need one). Re-arming the ref also lets re-picking the SAME file retry
			// a transcription that failed last time — and covers the rebuild that
			// lands on the same combined path after a no-op edit.
			transcribedClipRef.current = "";
			update({ voice: storedPath, cloneRefText: "" });
		} catch (error) {
			// A string is the backend's own error prose. Anything else means the
			// invoke itself rejected (no native runtime, or the command panicked)
			// — there is no backend prose to quote, so the field says the one
			// honest thing it knows.
			setCloneError(cloneFailureText(error, t("voiceBuildFailed")));
		} finally {
			setCloneBusy(false);
		}
	};

	// The reference transcript is a property of the CLIP, not of the gesture that
	// adopted it. A clip can also arrive from a model switch (dropped under a
	// clip-only cloner, then Qwen3-TTS Base is selected) or from a library entry saved
	// under an engine that needed no transcript — both would otherwise leave the engine
	// cloning against an EMPTY reference transcript, which is exactly the
	// text/reference misalignment (or weaker no-transcript clone) the transcript exists
	// to prevent.
	//
	// The STORED clip is transcribed, never the user's original file: the text
	// must describe exactly the audio the engine will hear, and the stored clip is
	// the trimmed, normalized one.
	useEffect(() => {
		if (
			!needsReferenceTranscript({
				busy: cloneBusy,
				cloneRefText,
				needsRefText,
				ttsEnabled: enabled,
				voice,
			})
		) {
			return;
		}
		// One attempt per clip: a failed transcription (or a field the user then
		// cleared by hand) must not spin in a retry loop.
		if (transcribedClipRef.current === voice) {
			return;
		}
		transcribedClipRef.current = voice;
		const clipPath = voice;
		setCloneBusy(true);
		void (async () => {
			try {
				const transcript = await ttsTranscribeReference(clipPath).then(
					(text) => ({ text }),
					(error: unknown) => {
						// Only the backend's own error prose is quotable; a rejected
						// invoke keeps propagating as before.
						if (typeof error !== "string") {
							throw error;
						}
						return { error };
					},
				);
				// The clip may have been replaced while the STT model ran; a
				// transcript of the previous clip is worse than none at all.
				if (useSettingsStore.getState().settings.tts.voice !== clipPath) {
					return;
				}
				if ("error" in transcript) {
					// The clip itself is fine — keep it and let the user type the
					// transcript rather than throwing the accepted audio away.
					setCloneError(transcript.error);
					return;
				}
				update({ cloneRefText: transcript.text.trim() });
			} finally {
				setCloneBusy(false);
			}
		})();
	}, [cloneBusy, cloneRefText, enabled, needsRefText, update, voice]);

	/** Commit an explicit clip list (drop target, or a removal's survivors). */
	const handleSetReferenceClips = (paths: readonly string[]): void => {
		void rebuildReferenceClips(paths);
	};

	/** Browse for more audio and APPEND it — a voice grows by adding clips, so
	 *  the caller hands over what it already has and the picker extends it. */
	const handleBrowseReferenceClips = (existing: readonly string[]): void => {
		void (async () => {
			const picked = await dialogOpenFiles([
				{ name: "Audio", extensions: [...CLONE_CLIP_EXTENSIONS] },
			]);
			if (picked.length === 0) {
				return;
			}
			await rebuildReferenceClips([...existing, ...picked]);
		})();
	};

	/** Drop the voice's audio and fall back to the engine's own first preset
	 *  voice (or, on a voice-design row, to its built-in voice). */
	const clearLiveVoice = (): void => {
		setCloneError(null);
		setClipReport(null);
		update(
			isVoiceDesignModel
				? { voice: "" }
				: { voice: catalog.voices[0]?.id ?? "", cloneRefText: "" },
		);
	};

	// ── Saved-voice library ───────────────────────────────────────────────
	const savedVoices = useVoiceLibraryStore((s) => s.voices);
	// What the library would capture right now. Only the CLIP path counts as a
	// clip: the report's seconds ride along when they describe this exact clip,
	// so a name saved today still shows its duration tomorrow.
	const clipReportMatches = clipReport?.path === voice;
	const referenceClip = {
		path: voiceIsClipPath ? voice : "",
		seconds: clipReportMatches ? clipReport.seconds : 0,
		trimmed: clipReportMatches && clipReport.trimmed,
	};
	// Prefer the cap the backend reported for THIS clip; fall back to the catalog
	// row (which is where that number came from) for the empty-state hint.
	const effectiveMaxRefSecs =
		(clipReportMatches ? clipReport.maxSecs : 0) || maxRefClipSecs;
	// The parts behind the live clip: the backend's report for this exact path when
	// there is one, and otherwise the library row that stores the same combined
	// clip — the only place the real part list survives a restart, since
	// `settings.tts.voice` is a single path by design.
	//
	// The row lookup is not a guess and not a duplicate of `VoiceField`'s: the
	// parts are what a voice can be RE-WELDED from, and re-welding is how one
	// upload serves models with different reference budgets. Without it a voice
	// restored on launch would be stuck at whatever length it was last built for.
	const storedLiveVoice =
		referenceClip.path.length > 0
			? (savedVoices.find(
					(entry) =>
						entry.kind === "clip" && entry.value === referenceClip.path,
				) ?? null)
			: null;
	const liveClips: SavedVoiceClip[] = clipReportMatches
		? clipReport.parts
		: (storedLiveVoice?.clips ?? []);
	// Which budget the live combined clip was welded under. `0` = unknown, which
	// asks for one rebuild rather than assuming the clip suits this model.
	const liveMaxSecs = clipReportMatches
		? clipReport.maxSecs
		: (storedLiveVoice?.maxSecs ?? 0);
	const liveSavedVoice: SavedVoiceValue = isVoiceDesignModel
		? {
				clips: [],
				kind: "design",
				maxSecs: 0,
				value: voice,
				refText: "",
				seconds: 0,
			}
		: {
				clips: liveClips,
				kind: "clip",
				maxSecs: liveMaxSecs,
				value: referenceClip.path,
				refText: needsRefText ? cloneRefText : "",
				seconds: referenceClip.seconds,
			};

	/**
	 * Delete a voice for good: its stored clips leave the disk, its library row
	 * (if it has one) leaves the list, and the live settings are cleared when the
	 * voice being deleted is the one currently in effect.
	 *
	 * Until this existed nothing ever removed a reference clip — the managed
	 * folder only grew, and deleting the clip left the library row behind
	 * offering to restore audio that was gone.
	 *
	 * `entry` is `null` when the live voice was never named, which is exactly the
	 * "removed the last clip of an unsaved voice" case: there is nothing to
	 * unlist, and the live settings are unconditionally what is being discarded.
	 *
	 * Only the files NOTHING else still names are unlinked. Stored clip names are
	 * content-addressed, so two voices built from the same take share one managed
	 * file (and a single-part voice's combined clip IS that part) — deleting the
	 * first voice must not pull the audio out from under the second.
	 */
	const discardVoice = (input: {
		entry: SavedVoice | null;
		/** Every stored file the voice owns — its parts AND its combined clip. */
		paths: readonly string[];
	}): void => {
		// Unlist FIRST, so the survivor scan below cannot count the row being
		// deleted as a reason to keep its own files alive.
		if (input.entry) {
			useVoiceLibraryStore.getState().removeVoice(input.entry.id);
		}
		// Read the live value at call time: the row being deleted may not be the one
		// in effect, and a stale render-scope copy would clear the wrong voice.
		const liveValue = useSettingsStore.getState().settings.tts.voice;
		const discardingLive =
			input.entry === null || input.entry.value === liveValue;
		const retained = referencedClipPaths(
			useVoiceLibraryStore.getState().voices,
		);
		if (!discardingLive) {
			// The voice still in effect keeps its audio even when the deleted row
			// listed the same parts — it may not even have a library row yet (a clip
			// added to a restored voice moves the live value off that row).
			for (const path of referencedClipPaths([liveSavedVoice])) {
				retained.add(path);
			}
		}
		const paths = input.paths
			.map((path) => path.trim())
			.filter((path) => path.length > 0 && !retained.has(path));
		if (paths.length > 0) {
			// Fire-and-forget: the record is going away either way, and the command
			// is deliberately total (it skips what it cannot confine and treats an
			// already-missing file as success), so there is nothing to recover from.
			void ttsDeleteReferenceClips([...new Set(paths)]).catch(() => undefined);
		}
		if (discardingLive) {
			clearLiveVoice();
		}
	};

	/** Adopt a voice's cached combined clip as-is. */
	const adoptVoiceAsStored = (entry: SavedVoiceValue): void => {
		setClipReport(
			entry.value
				? {
						maxSecs: entry.maxSecs,
						parts: entry.clips,
						path: entry.value,
						seconds: entry.seconds,
						trimmed: false,
					}
				: null,
		);
		update({ voice: entry.value, cloneRefText: entry.refText });
	};

	/**
	 * Re-weld a voice's stored parts for the SELECTED model's reference budget.
	 *
	 * This is what makes one upload serve every cloning engine. The parts live on
	 * disk at the widest budget; only the combined clip is model-specific, and the
	 * engines' budgets differ six-fold (OmniVoice 5 s, everything else 30 s). So a
	 * voice cloned under Chatterbox is offered under OmniVoice too — it is simply
	 * welded again from audio that is already there, instead of the user being
	 * asked for the same recordings a second time.
	 *
	 * The library row is updated in place with the clip that now exists, so the
	 * voice does not read as "modified" purely because a different model is
	 * selected — nothing about what the user authored has changed.
	 *
	 * A failed re-weld falls back to the cached clip rather than leaving the voice
	 * unselectable: audio trimmed for the wrong budget still speaks, and the error
	 * is surfaced on the card.
	 */
	const reweldVoiceForModel = async (entry: SavedVoiceValue): Promise<void> => {
		// The cached combined clip this re-weld replaces. Its PARTS are the build's
		// own input and come back in the report, so they are never candidates; only
		// the old cap-keyed combination can be left stranded.
		const superseded = [...referencedClipPaths([entry])];
		setCloneBusy(true);
		try {
			const built = await ttsBuildReference(
				entry.clips.map((part) => part.path),
			);
			const { maxSecs, parts, seconds, storedPath, trimmed } = built;
			const clips: SavedVoiceClip[] = parts.map((part) => ({
				name: part.name,
				path: part.storedPath,
				seconds: part.seconds,
			}));
			setClipReport({
				maxSecs,
				parts: clips,
				path: storedPath,
				seconds,
				trimmed,
			});
			update({ voice: storedPath, cloneRefText: entry.refText });
			// Read at call time: the re-weld is async and the row may have been
			// renamed, reordered or deleted while the backend worked.
			const library = useVoiceLibraryStore.getState();
			const row = library.voices.find(
				(saved) => saved.kind === "clip" && saved.value === entry.value,
			);
			const next: SavedVoiceValue = {
				clips,
				kind: "clip",
				maxSecs,
				refText: entry.refText,
				seconds,
				value: storedPath,
			};
			if (row) {
				library.updateVoice(row.id, next);
			}
			// AFTER the row is re-pointed, never before: while it still names the old
			// combined clip, that clip is legitimately referenced and must survive.
			sweepSupersededClips(superseded, next);
		} catch (error) {
			setCloneError(cloneFailureText(error, t("voiceBuildFailed")));
			adoptVoiceAsStored(entry);
		} finally {
			setCloneBusy(false);
		}
	};

	/** Restore a named voice into the live settings. The saved `seconds` and
	 *  `clips` are re-adopted as a report so the card keeps showing the voice's
	 *  duration and its parts; neither is re-derived, which would mean decoding
	 *  the audio again — unless this model's reference budget differs from the one
	 *  the clip was welded for, in which case re-welding is exactly the point. */
	const applySavedVoice = (entry: SavedVoiceValue): void => {
		setCloneError(null);
		// The live voice is about to be replaced, so whatever it owned that no saved
		// row — nor the entry being adopted — still names is now garbage. The common
		// case is an UNSAVED rebuild: its combined clip was only ever referenced by
		// the live settings, and reverting is precisely the act that abandons it.
		// A live voice that does have a row keeps everything, because the row names it.
		const superseded = [...referencedClipPaths([liveSavedVoice])];
		if (entry.kind === "design") {
			setClipReport(null);
			update({ voice: entry.value });
			sweepSupersededClips(superseded, entry);
			return;
		}
		if (voiceNeedsRebuild(entry, maxRefClipSecs)) {
			// Re-welding does its own, more precise sweep once the new clip exists.
			void reweldVoiceForModel(entry);
			return;
		}
		adoptVoiceAsStored(entry);
		sweepSupersededClips(superseded, entry);
	};

	/**
	 * Overwrite a saved row with the live voice (the dirty row's Save action).
	 *
	 * That row was the only thing still keeping its previous combined clip alive —
	 * a rebuild deliberately leaves the old file alone precisely BECAUSE the row
	 * still names it — so re-pointing the row is what finally strands it. Without
	 * this the folder gained one orphaned WAV per edit of a saved voice.
	 *
	 * Sweep AFTER the write, never before: while the row still names the old clip
	 * it is legitimately referenced and must survive.
	 */
	const overwriteSavedVoice = (id: string, next: SavedVoiceValue): void => {
		const library = useVoiceLibraryStore.getState();
		const superseded = [
			...referencedClipPaths(library.voices.filter((saved) => saved.id === id)),
		];
		library.updateVoice(id, next);
		sweepSupersededClips(superseded, next);
	};

	// A model switch changes the reference budget under a voice that is already in
	// effect — nobody re-picked it, so nothing above runs. Without this, selecting
	// OmniVoice while a 30 s voice is live hands its refinement step six times the
	// reference frames it was measured for, and switching back leaves the 30 s
	// engine cloning from the five seconds OmniVoice cut it down to.
	//
	// Guarded on (model, clip) so a re-weld cannot re-trigger itself: the rebuild
	// changes `voice`, which re-runs this effect against a clip that now matches.
	const reweldGuardRef = useRef("");
	useEffect(() => {
		if (!(isCloningModel && voiceIsClipPath) || cloneBusy) {
			return;
		}
		if (!voiceNeedsRebuild(liveSavedVoice, maxRefClipSecs)) {
			return;
		}
		const guard = `${model}|${voice}|${maxRefClipSecs}`;
		if (reweldGuardRef.current === guard) {
			return;
		}
		reweldGuardRef.current = guard;
		void reweldVoiceForModel(liveSavedVoice);
	}, [
		cloneBusy,
		isCloningModel,
		liveSavedVoice,
		maxRefClipSecs,
		model,
		voice,
		voiceIsClipPath,
	]);

	return {
		applySavedVoice,
		clearClipReport: () => setClipReport(null),
		cloneBusy,
		cloneError,
		cloneRefText,
		discardVoice,
		effectiveMaxRefSecs,
		handleBrowseReferenceClips,
		handleCloneRefTextChange,
		handleSetReferenceClips,
		liveSavedVoice,
		overwriteSavedVoice,
		referenceClip,
	};
}
