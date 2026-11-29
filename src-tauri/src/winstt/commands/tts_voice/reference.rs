//! Reference-clip preparation, multi-clip voice building and the saved-voice library
//! (the cloning half of the TTS voice-authoring commands).

use super::*;

// ── reference-clip preparation ───────────────────────────────────────────────

/// Reference clips are normalized to 24 kHz mono, the native rate of most cloning
/// engines here (Chatterbox, OmniVoice, Qwen3-TTS Base), which read the stored file
/// back with no resampling at all. Audio8 (44.1 kHz) resamples through the shared
/// rubato path; storing below 24 kHz would throw away the top octave everywhere.
pub(super) const REFERENCE_CLIP_SAMPLE_RATE: u32 = 24_000;

/// Containers the shared symphonia decoder is built with (see `Cargo.toml`'s
/// symphonia features). Anything else is refused at pick time rather than
/// failing later, mid-sentence, inside the engine.
pub(super) const REFERENCE_CLIP_EXTENSIONS: &[&str] =
    &["wav", "mp3", "m4a", "mp4", "flac", "ogg", "aac"];

/// A 30 s clip cannot plausibly need more than this even as lossless audio; the
/// guard bounds decode work on a renderer-supplied path.
pub(super) const MAX_REFERENCE_FILE_BYTES: u64 = 512 * 1024 * 1024;

/// How many source clips one voice may be built from. A voice is a handful of
/// takes, not a library, and the count is the multiplier on every decode this
/// command performs — so it is bounded here rather than trusted from the
/// renderer.
pub(super) const MAX_REFERENCE_PARTS: usize = 12;

/// Silence welded between consecutive parts of a multi-clip voice. Concatenating
/// two takes with no gap puts a hard splice — a click, and a phoneme boundary
/// that never occurs in speech — into the audio the engine conditions on. A
/// quarter second reads as a breath and costs a fraction of the clip budget.
///
/// `pub` because the capacity meter has to spend it too: the cap below applies to
/// the parts PLUS the gaps between them, so a UI that summed only the parts would
/// promise room that does not exist (worst on a 5 s budget, where three clips lose
/// 10% of it to gaps).
///
/// The renderer HAND-MIRRORS this value at `src/widgets/tts-settings/lib/clone-voice.ts`
/// rather than receiving it: this crate registers no tauri-specta constants, and
/// the per-model caps reach the UI as catalog *fields*, which is a mechanism a bare
/// `const` cannot use. The mirror is not on trust — a parity test parses THIS file
/// and fails if the value here moves without the TypeScript one following.
pub const REFERENCE_GAP_SECS: f64 = 0.25;

/// What the cloning UI needs after a clip is picked or dropped.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceClipInfo {
    /// Length of the STORED clip (already trimmed), seconds.
    pub seconds: f64,
    /// True when the source ran past `max_secs` and its tail was dropped.
    pub trimmed: bool,
    /// The normalized 24 kHz mono WAV the engine loads. Persist THIS in
    /// `settings.tts.voice`, not the user's original file: it survives the
    /// original being moved, and it is the form both engines read fastest.
    pub stored_path: String,
    /// The cap that was applied — echoed so the UI never re-types the number.
    pub max_secs: u32,
}

/// One source clip inside a multi-clip voice, as it was stored.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReferencePart {
    /// The normalized 24 kHz mono WAV this part was persisted as. Re-submitting
    /// exactly this path to `tts_build_reference` rebuilds the voice without the
    /// user's original file — which is how removing one clip from a voice works.
    pub stored_path: String,
    /// Label for the clip row: the source's file stem, with the storage hash
    /// stripped so a rebuilt part still reads as the file the user picked.
    pub name: String,
    /// Length of THIS part alone, seconds. The card sums these against
    /// [`ReferenceBuild::max_secs`] to draw the capacity meter.
    pub seconds: f64,
}

/// What the voice card needs after clips are added, reordered or dropped: the
/// combined clip the engines load, plus the parts it was welded from so the card
/// can list them and hand them back on the next rebuild.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceBuild {
    /// Length of the COMBINED stored clip (already trimmed), seconds.
    pub seconds: f64,
    /// True when the concatenation ran past `max_secs` and its tail was dropped,
    /// or when any single source did.
    pub trimmed: bool,
    /// The combined 24 kHz mono WAV. Persist THIS in `settings.tts.voice` — the
    /// engines take one path and cannot tell a welded clip from a picked one,
    /// which is the whole point: multi-clip lives here, not in the engines.
    pub stored_path: String,
    /// The cap that was applied — echoed so the UI never re-types the number.
    pub max_secs: u32,
    /// The parts, in the order they were welded.
    pub parts: Vec<ReferencePart>,
}

pub(super) fn has_supported_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            REFERENCE_CLIP_EXTENSIONS
                .iter()
                .any(|allowed| ext.eq_ignore_ascii_case(allowed))
        })
}

/// FNV-1a. Stable across runs and builds (unlike `DefaultHasher`), which is what
/// makes re-picking the same file resolve to the same stored clip instead of
/// growing a new copy every time.
pub(super) fn stable_hash(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// `<stem>-<hash>.wav`, where the hash covers the source path + its mtime + its
/// size: same file re-picked → same stored clip (so Chatterbox's `(path, mtime)`
/// conditioning cache still hits), edited file → a new one.
pub(super) fn stored_clip_name(source: &Path) -> String {
    let stem: String = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("voice")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(32)
        .collect();
    let stem = if stem.is_empty() {
        "voice".to_string()
    } else {
        stem
    };
    let mut key = source.to_string_lossy().into_owned();
    if let Ok(meta) = std::fs::metadata(source) {
        key.push('|');
        key.push_str(&meta.len().to_string());
        if let Ok(modified) = meta.modified()
            && let Ok(since) = modified.duration_since(std::time::UNIX_EPOCH)
        {
            key.push('|');
            key.push_str(&since.as_millis().to_string());
        }
    }
    format!("{stem}-{:016x}.wav", stable_hash(key.as_bytes()))
}

/// The clip cap for the model the user has selected. Falls back to the catalog
/// constant when the selection does not clone — the picker lets a clip be
/// prepared before the cloning model is switched to, and a `0` there would mean
/// "no cap" rather than "not applicable".
///
/// Shared with `stt::tts_transcribe_reference`: the cap must be derived ONCE,
/// here, or the two halves of the cloning flow measure the clip against two
/// different numbers.
pub(crate) fn reference_clip_budget(settings: &WinsttSettings) -> u32 {
    catalog::find(&settings.tts.model)
        .map(|m| m.max_ref_clip_secs)
        .filter(|max| *max > 0)
        .unwrap_or(MAX_CLONE_REF_SECS)
}

// ── multi-clip voices ────────────────────────────────────────────────────────
//
// A voice is N takes welded into ONE clip. The seam is deliberately narrow:
// everything multi-clip happens here, and what leaves is a single path in the
// same shape a single stored clip has always had, so the engines
// (audio8 `ensure_reference`, qwen3-tts base, omnivoice, chatterbox) cannot tell the
// difference and need no change.

/// The managed folder every stored reference clip lives in, created on demand.
/// The ONE place this path is spelled out — `stt::tts_transcribe_reference`
/// confines to the same folder and would silently stop accepting clips if the two
/// ever disagreed.
pub(super) fn reference_voices_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::portable::app_data_dir(app)
        .map_err(|e| format!("cannot resolve the app data dir: {e}"))?
        .join("tts")
        .join("reference-voices");
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create the voice folder: {e}"))?;
    Ok(dir)
}

/// Canonicalize `path` and keep it only when it really resolves INSIDE `root`.
///
/// Canonicalizing BOTH sides is what makes the containment check robust: a raw
/// `<root>/../elsewhere.wav` passes a string-prefix test, and only resolution
/// catches it (same for symlinks and `.` segments). A path that does not exist
/// cannot be canonicalized and is therefore never confined — callers treat that
/// as "not ours". Mirrors `stt::canonical_path_inside_dir`, which gates the other
/// half of this same cloning flow.
pub(super) fn canonical_path_inside_dir(path: &Path, root: &Path) -> Option<PathBuf> {
    let root = root.canonicalize().ok()?;
    let resolved = path.canonicalize().ok()?;
    resolved.starts_with(&root).then_some(resolved)
}

/// One renderer-supplied source, checked and resolved.
pub(super) struct ResolvedSource {
    pub(super) path: PathBuf,
    /// True when the path already lives in the managed folder. Those come from an
    /// earlier build of this same voice (removing one clip re-submits the others),
    /// have no asset-protocol scope entry because the user never picked them, and
    /// are already normalized — so they are neither scope-checked nor re-stored.
    pub(super) managed: bool,
}

/// Extension → ACCESS → size, in that order, for one source path.
///
/// Access is either half of the rule: a path the caller's asset-protocol scope
/// allows (Tauri adds dialog picks and drag-drops to it), or a path inside the
/// managed folder. It is checked BEFORE any `metadata` call because the error is
/// reported to the renderer verbatim — probing first would turn this command into
/// an existence/size oracle for arbitrary paths.
pub(super) fn resolve_reference_source(
    webview: &WebviewWindow,
    raw: &str,
    managed_root: &Path,
) -> Result<ResolvedSource, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("No audio file was selected".to_string());
    }
    let source = PathBuf::from(raw);
    if !has_supported_extension(&source) {
        return Err(format!(
            "Unsupported audio format — use one of: {}",
            REFERENCE_CLIP_EXTENSIONS.join(", ")
        ));
    }
    let (source, managed) = match canonical_path_inside_dir(&source, managed_root) {
        Some(resolved) => (resolved, true),
        None => {
            let resolved = source.canonicalize().unwrap_or(source);
            if !webview.asset_protocol_scope().is_allowed(&resolved) {
                log::warn!(
                    "[tts] blocked reference clip outside the caller's file scope: {}",
                    resolved.display()
                );
                return Err("That file is not accessible to this window".to_string());
            }
            (resolved, false)
        }
    };
    let meta = std::fs::metadata(&source).map_err(|e| format!("cannot read that file: {e}"))?;
    if !meta.is_file() {
        return Err("That path is not a file".to_string());
    }
    if meta.len() > MAX_REFERENCE_FILE_BYTES {
        return Err("That audio file is too large".to_string());
    }
    Ok(ResolvedSource {
        path: source,
        managed,
    })
}

/// The label the voice card shows for a part. A managed path carries the
/// `-<16 hex>` suffix [`stored_clip_name`] appended, which is noise to the user,
/// so it is stripped back to the stem they picked.
pub(super) fn part_display_name(source: &Path, managed: bool) -> String {
    let stem = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("voice");
    if !managed {
        return stem.to_string();
    }
    match stem.rsplit_once('-') {
        Some((head, hash))
            if !head.is_empty()
                && hash.len() == 16
                && hash.chars().all(|c| c.is_ascii_hexdigit()) =>
        {
            head.to_string()
        }
        _ => stem.to_string(),
    }
}

/// Append `samples`, stopping at `max_samples` and reporting the drop. TRIM, never
/// reject — the same policy the single-clip path applies, because a user who
/// added one take too many wants the voice built, not an error.
pub(super) fn append_capped(
    out: &mut Vec<f32>,
    samples: &[f32],
    max_samples: usize,
    trimmed: &mut bool,
) {
    let room = max_samples.saturating_sub(out.len());
    if samples.len() > room {
        *trimmed = true;
    }
    out.extend_from_slice(&samples[..room.min(samples.len())]);
}

/// Weld the decoded parts into ONE buffer: `gap_samples` of silence BETWEEN
/// consecutive parts (never before the first or after the last — leading silence
/// shifts every engine's onset, trailing silence is dead budget), truncated to
/// `max_samples`. Returns the buffer and whether anything was dropped.
pub(super) fn concatenate_parts<S: AsRef<[f32]>>(
    parts: &[S],
    gap_samples: usize,
    max_samples: usize,
) -> (Vec<f32>, bool) {
    let mut out: Vec<f32> = Vec::new();
    let mut trimmed = false;
    let gap = vec![0.0_f32; gap_samples];
    for (index, part) in parts.iter().enumerate() {
        if index > 0 && !gap.is_empty() {
            append_capped(&mut out, &gap, max_samples, &mut trimmed);
        }
        append_capped(&mut out, part.as_ref(), max_samples, &mut trimmed);
    }
    (out, trimmed)
}

/// `voice-<hash>.wav`, hashed over the ORDERED part paths AND the cap they were
/// welded under.
///
/// Same clips in the same order at the same cap → same combined file, so
/// rebuilding a voice overwrites its clip instead of growing a new one on every
/// edit (and Chatterbox's `(path, mtime)` conditioning cache still keys the same
/// way). A different set — or the same set REORDERED, which is different audio —
/// lands on a different name, so the old combined clip is never mistaken for the
/// new one.
///
/// `max_secs` is part of the key because ONE voice is now shared across models
/// with different budgets: the same parts welded for Chatterbox (30 s) and for
/// OmniVoice (5 s) are DIFFERENT audio, and without the cap in the name the
/// second build would silently overwrite the first — leaving the 30 s model
/// cloning from five seconds it never asked for.
pub(super) fn combined_clip_name(parts: &[PathBuf], max_secs: u32) -> String {
    let mut key = String::new();
    for part in parts {
        key.push_str(&part.to_string_lossy());
        key.push('|');
    }
    key.push_str(&max_secs.to_string());
    format!("voice-{:016x}.wav", stable_hash(key.as_bytes()))
}

/// One decoded source, held in memory until the whole build is known to be
/// acceptable.
///
/// Nothing is written while these are collected: the floor is checked against the
/// finished concatenation, and a build the floor rejects must leave no file
/// behind — an orphan part would be named by no library row, so nothing (not even
/// `tts_delete_reference_clips`, which only ever receives a voice's own paths)
/// could ever remove it.
pub(super) struct PendingPart {
    /// What the renderer is told about this part once the build is accepted.
    pub(super) part: ReferencePart,
    /// False for a part that already lives in the managed folder — an earlier
    /// build normalized and wrote it, and a rebuild re-submits it unchanged.
    pub(super) needs_write: bool,
    pub(super) sample_rate: u32,
    pub(super) samples: Vec<f32>,
    /// Where this part lives (or will live) in the managed folder.
    pub(super) stored: PathBuf,
}

// ── the saved-voice library ──────────────────────────────────────────────────
//
// A named voice is a USER ARTIFACT, not a cache: the clips were recorded or
// picked by hand and the transcript may have been corrected by hand. It
// therefore lives on disk next to the audio it names, in the same managed
// folder, so the two are backed up, wiped and reported as ONE thing.
//
// The renderer keeps a localStorage mirror for a synchronous first paint and for
// cross-window `storage` events, but THIS file is the record that survives a
// cleared web store — which is what "close the app and open it again and the
// voices are still there" actually requires.

/// One source clip inside a stored voice — the ingest history that makes a
/// rebuild possible after one of the parts is dropped.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StoredVoiceClip {
    /// Display label, normally the source file's stem.
    pub name: String,
    /// Absolute path to the normalized part in the managed folder.
    pub path: String,
    /// Length of THIS part alone, seconds; `0` = never measured.
    pub seconds: f64,
}

/// One named voice, exactly as the renderer's library holds it.
///
/// Deliberately a DUMB record: the backend stores and returns it without
/// interpreting `kind` or resolving any path. The renderer owns the schema (it
/// re-validates with zod on the way in), and a field it adds later round-trips
/// through here as long as this struct carries it.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StoredVoice {
    pub id: String,
    pub name: String,
    /// `"clip"` (a reference-clip voice) or `"design"` (a written prompt).
    pub kind: String,
    /// The combined clip path, or the design prompt.
    pub value: String,
    /// Transcript of the reference clip, for the engines whose cloning needs one.
    /// Persisted HERE rather than only in `settings.tts.clone_ref_text`, which
    /// holds the transcript of whichever voice is live right now — one field
    /// cannot remember the transcripts of ten voices.
    pub ref_text: String,
    /// Total length of `value`, seconds; `0` = unknown.
    pub seconds: f64,
    /// Which model cap `value` was welded under. A voice is shared across models
    /// with different budgets, so this is what tells the renderer whether the
    /// cached combined clip still suits the selected model or has to be rebuilt
    /// from `clips` — see `combined_clip_name`.
    pub max_secs: u32,
    pub clips: Vec<StoredVoiceClip>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StoredVoiceLibrary {
    pub version: u32,
    pub voices: Vec<StoredVoice>,
}

/// A voice is a handful of takes and a name; a library of them is a personal
/// list, not a dataset. The bound exists so a corrupt or hostile renderer cannot
/// ask this command to write an unbounded file into app data.
pub(super) const MAX_LIBRARY_VOICES: usize = 500;

/// Where the library lives — INSIDE the clip folder, so the record and the audio
/// it names share one lifetime: backing up, reporting or removing the voices
/// folder can never take one without the other.
pub(super) fn voice_library_path(dir: &Path) -> PathBuf {
    dir.join("library.json")
}
