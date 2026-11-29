// Voice-authoring commands for the TTS picker: preparing a cloning reference
// clip, and the two LLM-backed text helpers (voice-design prompt authoring and
// inline paralinguistic tagging).
//
// The LLM half runs on the CONFIGURED post-processing model
// (`settings.llm.dictation.base` — the same provider/model the dictation
// post-processor uses). There is NO master LLM switch in this app: a feature
// runs iff its own `enabled` is true AND a model is configured, which is what
// `post_processing_ready` below asserts. The caller decides whether to offer the
// button; these commands only refuse to run blind.
//
// Unlike the dictation/transform pipeline these are user-driven, single-shot and
// short, so they:
//   * fail LOUD (the caller shows the error) instead of fail-soft returning the
//     input, which for a settings dialog would look like a no-op;
//   * do NOT take `LlmCommandProcessingGuard` — lighting the tray "thinking"
//     indicator for a settings-dialog button would misreport dictation state;
//   * post-process the answer DETERMINISTICALLY. Model output is untrusted: the
//     instruct is clipped to the catalog's character budget at a word boundary,
//     and the tagged text is filtered against the model's own tag vocabulary so
//     an invented `<whisper>` can never reach the synthesizer and be read aloud.

use crate::winstt::sync_ext::MutexExt;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio_util::sync::CancellationToken;

use crate::command_auth;
use crate::winstt::llm;
use crate::winstt::managers::LlmManager;
use crate::winstt::managers::transcode;
use crate::winstt::settings_schema::{LlmFeatureBase, LlmProvider, TtsSource, WinsttSettings};
use crate::winstt::tts::catalog::{
    self, MAX_CLONE_REF_SECS, TagSyntax, VOICE_DESIGN_PROMPT_MAX_CHARS,
};

use super::llm as llm_commands;
use super::llm::conversions as llm_conversions;
use super::llm::conversions::{openrouter_options, to_llm_effort};
use super::settings::read_settings;

/// Voice authoring is a settings-surface affordance; the detached model picker
/// hosts the same TTS rows. Mirrors `TTS_CACHE_MUTATION_ALLOWED_WINDOWS`. Shared
/// with `stt::tts_transcribe_reference`, which gates the same cloning flow's
/// second half — one list, so the two halves can never drift apart.
pub(crate) const TTS_VOICE_ALLOWED_WINDOWS: &[&str] = &["settings", "model-picker"];

mod llm_assist;
mod reference;

pub(crate) use llm_assist::*;
pub use reference::*;

// ── commands: reference clips + saved-voice library ───────────────────────

/// `tts_build_reference` — build ONE cloning reference clip out of N sources.
///
/// Each source is decoded to 24 kHz mono and persisted on its own (so the card can
/// list, drop and re-order the parts), then the parts are welded in the given
/// order — separated by [`REFERENCE_GAP_SECS`] of silence — into the single
/// combined clip that goes in `settings.tts.voice`. The model's cap applies to the
/// CONCATENATION and trims rather than rejects, exactly as the single-clip path
/// does; a one-path call returns that single stored file, and NOTHING is written
/// when the floor rejects the build.
///
/// Sources arrive from the renderer, so each is checked against the caller's
/// asset-protocol scope — or, for a part this command itself stored, against the
/// managed folder, since a rebuild after removing a clip re-submits the survivors
/// and those were never in any dialog's scope.
#[tauri::command(async)]
#[specta::specta]
pub fn tts_build_reference(
    app: AppHandle,
    webview: WebviewWindow,
    paths: Vec<String>,
) -> Result<ReferenceBuild, String> {
    command_auth::authorize_webview(
        &webview,
        "tts",
        "build a voice reference clip",
        TTS_VOICE_ALLOWED_WINDOWS,
        "",
    )?;

    if paths.is_empty() {
        return Err("No audio file was selected".to_string());
    }
    if paths.len() > MAX_REFERENCE_PARTS {
        return Err(format!(
            "A voice can be built from at most {MAX_REFERENCE_PARTS} clips"
        ));
    }

    let dir = reference_voices_dir(&app)?;
    let max_secs = reference_clip_budget(&read_settings(&app));

    let mut pending: Vec<PendingPart> = Vec::with_capacity(paths.len());
    let mut trimmed = false;

    for raw in &paths {
        let source = resolve_reference_source(&webview, raw, &dir)?;
        // Parts are stored at the GLOBAL cap, never at the selected model's.
        //
        // A stored part is shared across every cloning model — the same upload is
        // offered under all of them — and its file name is content-addressed on
        // the SOURCE, not on the budget. Decoding at `max_secs` would therefore
        // let whichever model happened to be selected first decide how much audio
        // the part keeps forever: a take ingested under OmniVoice (5 s) would come
        // back five seconds long under Chatterbox (30 s), and the only way to
        // recover the rest would be to upload the file again — exactly what the
        // shared library exists to avoid. The model's cap is applied to the
        // CONCATENATION below, which is what the engine actually loads.
        let clip = transcode::decode_reference_clip(
            &source.path,
            REFERENCE_CLIP_SAMPLE_RATE,
            MAX_CLONE_REF_SECS,
        )?;
        // A source trimmed on its own way past the GLOBAL cap is a drop the user
        // should hear about even when the concatenation itself lands exactly on it.
        trimmed |= clip.trimmed;
        // A managed source was already normalized AND written by an earlier build.
        // Re-hashing it would write a second, byte-identical copy under a new name
        // on every single edit.
        let stored = if source.managed {
            source.path.clone()
        } else {
            dir.join(stored_clip_name(&source.path))
        };
        pending.push(PendingPart {
            part: ReferencePart {
                stored_path: stored.to_string_lossy().into_owned(),
                name: part_display_name(&source.path, source.managed),
                seconds: clip.seconds(),
            },
            sample_rate: clip.sample_rate,
            samples: clip.samples,
            stored,
            needs_write: !source.managed,
        });
    }

    let rate = f64::from(REFERENCE_CLIP_SAMPLE_RATE);
    let gap_samples = (REFERENCE_GAP_SECS * rate) as usize;
    let max_samples = (REFERENCE_CLIP_SAMPLE_RATE as usize).saturating_mul(max_secs as usize);
    let decoded: Vec<&[f32]> = pending.iter().map(|p| p.samples.as_slice()).collect();
    let (combined, concat_trimmed) = concatenate_parts(&decoded, gap_samples, max_samples);
    trimmed |= concat_trimmed;
    let seconds = combined.len() as f64 / rate;
    // Checked BEFORE anything is written (reject, then save). A part saved ahead of this check would outlive the
    // rejection as an orphan no library row names — and `tts_delete_reference_clips`
    // only ever gets the paths a voice owns, so nothing would ever remove it.
    catalog::reject_short_reference(seconds)?;

    // Accepted — now the new parts land on disk.
    for entry in &pending {
        if !entry.needs_write {
            continue;
        }
        crate::audio_toolkit::audio::save_wav_file_with_spec(
            &entry.stored,
            &entry.samples,
            entry.sample_rate,
            1,
        )
        .map_err(|e| format!("cannot save the reference clip: {e}"))?;
    }

    let stored_paths: Vec<PathBuf> = pending.iter().map(|p| p.stored.clone()).collect();
    // ONE part that the cap did not touch IS the combined clip: writing a
    // byte-identical second file under a combined name would double the folder.
    //
    // The "untouched" half of that condition is load-bearing now that parts are
    // stored at the global cap: a single 20 s part selected under OmniVoice must
    // NOT be handed to the engine whole, and it must not be truncated in place
    // either — the other models still want all twenty seconds. So the trimmed
    // version is written out as its own cap-keyed combined file and the part is
    // left alone.
    let single_untrimmed = matches!(
        pending.as_slice(),
        [only] if only.samples.len() == combined.len()
    );
    let stored_path = if let ([only], true) = (stored_paths.as_slice(), single_untrimmed) {
        only.clone()
    } else {
        let combined_path = dir.join(combined_clip_name(&stored_paths, max_secs));
        crate::audio_toolkit::audio::save_wav_file_with_spec(
            &combined_path,
            &combined,
            REFERENCE_CLIP_SAMPLE_RATE,
            1,
        )
        .map_err(|e| format!("cannot save the reference clip: {e}"))?;
        combined_path
    };

    Ok(ReferenceBuild {
        seconds,
        trimmed,
        stored_path: stored_path.to_string_lossy().into_owned(),
        max_secs,
        parts: pending.into_iter().map(|entry| entry.part).collect(),
    })
}

/// `tts_delete_reference_clips` — remove stored clips from disk when the voice
/// that owned them is deleted. Nothing else ever did, so the folder only grew.
///
/// Deliberately total: only paths that resolve INSIDE the managed folder are
/// touched, anything else is logged and skipped rather than raised, and a path
/// that is already gone is a success. Deleting a voice is a UI action that must
/// not half-fail — the record is going away either way, and an error the renderer
/// has to handle would only strand it.
#[tauri::command(async)]
#[specta::specta]
pub fn tts_delete_reference_clips(
    app: AppHandle,
    webview: WebviewWindow,
    paths: Vec<String>,
) -> Result<(), String> {
    command_auth::authorize_webview(
        &webview,
        "tts",
        "delete voice reference clips",
        TTS_VOICE_ALLOWED_WINDOWS,
        "",
    )?;

    // Not `reference_voices_dir`: deleting must never CREATE the folder. A missing
    // folder simply confines nothing, so every path is skipped.
    let root = crate::portable::app_data_dir(&app)
        .map_err(|e| format!("cannot resolve the app data dir: {e}"))?
        .join("tts")
        .join("reference-voices");

    for raw in &paths {
        let path = Path::new(raw.trim());
        let Some(resolved) = canonical_path_inside_dir(path, &root) else {
            // A path that does not exist is the idempotent case (the UI retried, or
            // two voices shared a clip and the first delete won) — silent. A path
            // that DOES exist outside the folder is a refusal worth seeing.
            if path.exists() {
                log::warn!("[tts] refused to delete a clip outside the managed voice folder");
            }
            continue;
        };
        match std::fs::remove_file(&resolved) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => log::warn!(
                "[tts] cannot delete reference clip {}: {e}",
                resolved.display()
            ),
        }
    }
    Ok(())
}

/// `tts_read_voice_library` — the persisted named voices.
///
/// Total by construction: no file (first run), an unreadable file, or JSON this
/// build cannot parse all return an EMPTY library rather than an error. The
/// renderer falls back to its localStorage mirror in that case, and a hard
/// failure here would break the whole voice row over a file the user never
/// edited.
#[tauri::command(async)]
#[specta::specta]
pub fn tts_read_voice_library(
    app: AppHandle,
    webview: WebviewWindow,
) -> Result<StoredVoiceLibrary, String> {
    command_auth::authorize_webview(
        &webview,
        "tts",
        "read the saved voice library",
        TTS_VOICE_ALLOWED_WINDOWS,
        "",
    )?;

    // Not `reference_voices_dir`: merely READING the library must not create the
    // folder — that would leave an empty directory behind on every launch of an
    // install that never cloned a voice.
    let dir = crate::portable::app_data_dir(&app)
        .map_err(|e| format!("cannot resolve the app data dir: {e}"))?
        .join("tts")
        .join("reference-voices");
    let path = voice_library_path(&dir);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Ok(StoredVoiceLibrary::default());
    };
    match serde_json::from_str::<StoredVoiceLibrary>(&raw) {
        Ok(library) => Ok(library),
        Err(err) => {
            log::warn!("[tts] the saved voice library could not be parsed: {err}");
            Ok(StoredVoiceLibrary::default())
        }
    }
}

/// `tts_write_voice_library` — replace the persisted named voices.
///
/// Whole-list writes, like the renderer's localStorage mirror: the list is short
/// and every mutation already produces the complete next state, so a partial
/// update API would only add a way for the two records to disagree.
///
/// Written to a temp file and renamed, so a crash mid-write leaves the previous
/// library intact instead of a truncated file the next launch would read as an
/// empty one.
#[tauri::command(async)]
#[specta::specta]
pub fn tts_write_voice_library(
    app: AppHandle,
    webview: WebviewWindow,
    library: StoredVoiceLibrary,
) -> Result<(), String> {
    command_auth::authorize_webview(
        &webview,
        "tts",
        "save the voice library",
        TTS_VOICE_ALLOWED_WINDOWS,
        "",
    )?;

    if library.voices.len() > MAX_LIBRARY_VOICES {
        return Err(format!(
            "A voice library holds at most {MAX_LIBRARY_VOICES} voices"
        ));
    }

    // This command runs off the main thread, so two saves can overlap; they share one
    // temp path, so serialize the write+rename (the main thread used to do that for us).
    static VOICE_LIBRARY_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _write_guard = VOICE_LIBRARY_WRITE.lock_recover();

    let dir = reference_voices_dir(&app)?;
    let path = voice_library_path(&dir);
    let json = serde_json::to_string_pretty(&library)
        .map_err(|e| format!("cannot serialize the voice library: {e}"))?;
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, json).map_err(|e| format!("cannot save the voice library: {e}"))?;
    std::fs::rename(&temp, &path).map_err(|e| {
        // Leaving the temp file behind would have the next write fail the same
        // way forever, so it goes even on the unhappy path.
        let _ = std::fs::remove_file(&temp);
        format!("cannot save the voice library: {e}")
    })
}

// ── commands: LLM voice authoring ─────────────────────────────────────────

/// `tts_generate_voice_design_prompt` — turn a loose character description ("a
/// Batman-like voice") into a voice-design instruct ("A deep, gravelly
/// middle-aged American man speaking in a low, controlled, menacing
/// near-whisper."), using the configured post-processing LLM.
///
/// The answer is sanitized to one line and hard-clipped to the selected model's
/// `voiceDesignMaxChars` at a word boundary — the instructed limit in the prompt
/// is a hint, this is the guarantee.
#[tauri::command]
#[specta::specta]
pub async fn tts_generate_voice_design_prompt(
    app: AppHandle,
    webview: WebviewWindow,
    llm_manager: State<'_, Arc<LlmManager>>,
    description: String,
) -> Result<String, String> {
    command_auth::authorize_webview(
        &webview,
        "tts",
        "generate a voice-design prompt",
        TTS_VOICE_ALLOWED_WINDOWS,
        "",
    )?;
    let description = validated_input(&description, "Describe the voice first")?;

    let settings = read_settings(&app);
    post_processing_ready(&settings)?;
    let budget = voice_design_budget(&settings);

    let mgr = llm_manager.inner().clone();
    let answer = run_voice_llm(
        &settings,
        &settings.llm.dictation.base,
        &mgr,
        VOICE_DESIGN_SYSTEM_PROMPT,
        &voice_design_user_prompt(&description, budget),
    )
    .await?;
    let prompt = clip_to_chars(&sanitize_single_line(&answer), budget);
    if prompt.is_empty() {
        return Err("The model returned an empty voice description".to_string());
    }
    Ok(prompt)
}

/// The ONE refusal every containment failure below collapses to. A verbatim
/// `std::io::Error` would make this command an existence/permission oracle for
/// arbitrary absolute paths, so missing / unreadable / outside-the-folder must be
/// indistinguishable to the caller (same rationale as `tts_build_reference`).
const REFERENCE_CLIP_DENIED: &str = "That file is not accessible to this window";

/// True when `path` resolves to a real entry strictly inside `root`. Both sides are
/// canonicalized, so the Windows `\\?\` verbatim prefix is symmetric and `..` or a
/// UNC path cannot escape; `starts_with` compares whole components, so a sibling
/// `reference-voices-evil` is not a match. Mirrors
/// `sound::canonical_existing_path_inside_dir`.
fn canonical_path_inside_dir(path: &Path, root: &Path) -> Option<PathBuf> {
    let root = root.canonicalize().ok()?;
    let resolved = path.canonicalize().ok()?;
    resolved.starts_with(&root).then_some(resolved)
}

/// `tts_transcribe_reference` — transcribe a cloning reference clip with the currently-loaded STT
/// model, to auto-fill the reference transcript (editable afterwards) for cloning models that need
/// it (e.g. Qwen3-TTS Base). Decodes via the shared symphonia path (wav/mp3/flac/… → 16 kHz mono).
///
/// It does NOT re-validate the clip's length. The only path it accepts is the managed
/// `tts/reference-voices` folder, which nothing but `tts_build_reference` writes into, and
/// that command already hard-trims every clip to the selected model's cap — it is the single
/// authority on that number. Re-measuring here compared two DIFFERENT measurements of the same
/// audio: a trimmed clip is stored at exactly `cap` seconds @ 24 kHz, and re-decoding it to 16 kHz
/// appends up to one frame of resampler zero-pad, so every trimmed clip measured ~`cap + 0.06 s`
/// and was refused with the self-contradictory "Reference clip is 30s — please use one under 30s.",
/// leaving the engine to clone with an empty transcript. The decode is bounded by TRUNCATING at the cap
/// instead, which can never refuse a clip the preparer just accepted.
#[tauri::command(async)]
#[specta::specta]
pub fn tts_transcribe_reference(
    app: AppHandle,
    webview: tauri::WebviewWindow,
    transcription: tauri::State<
        '_,
        std::sync::Arc<crate::managers::transcription::TranscriptionManager>,
    >,
    path: String,
) -> Result<String, String> {
    command_auth::authorize_webview(
        &webview,
        "tts",
        "transcribe a voice reference clip",
        TTS_VOICE_ALLOWED_WINDOWS,
        "",
    )?;

    // Confine to the managed clip folder `tts_build_reference` writes into —
    // the only place the legitimate caller's `storedPath` can live, and it always
    // exists by the time we get here because that command created it. Resolve the
    // folder BEFORE touching the file, and never report which step failed: this
    // command returns the transcript itself, so an unconfined path would read out
    // the contents of any media the user can open.
    let root = crate::portable::app_data_dir(&app)
        .map_err(|_| REFERENCE_CLIP_DENIED.to_string())?
        .join("tts")
        .join("reference-voices");
    let Some(source) = canonical_path_inside_dir(Path::new(path.trim()), &root) else {
        log::warn!("[tts] blocked reference transcription outside the managed clip folder");
        return Err(REFERENCE_CLIP_DENIED.to_string());
    };

    // One second of headroom over the cap: the preparer stores a trimmed clip at
    // EXACTLY the cap, and this second resample appends a frame of zero-pad, so a
    // budget of exactly the cap would cut real audio off the end of every trimmed
    // clip. Truncating (never erroring) keeps the decode bounded for a clip that
    // somehow predates the cap without ever refusing to transcribe it.
    let budget = reference_clip_budget(&read_settings(&app)).saturating_add(1);
    let clip = crate::winstt::managers::transcode::decode_reference_clip(
        &source,
        crate::winstt::managers::transcode::TARGET_SAMPLE_RATE as u32,
        budget,
    )
    .map_err(|e| {
        log::debug!("[tts] reference decode failed: {e}");
        "That reference clip could not be decoded".to_string()
    })?;
    crate::winstt::tts::catalog::reject_short_reference(clip.seconds())?;
    transcription
        .transcribe(&clip.samples)
        .map_err(|e| format!("transcribe reference: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reference_transcription_authorization_matches_the_clip_preparer() {
        // Both halves of the cloning flow read the SAME list, so this pins that they
        // stay in step: whoever may prepare a reference clip may transcribe it, and
        // nobody else. The blocked labels are the low-privilege windows that would
        // otherwise get a read primitive over the managed clip folder.
        command_auth::assert_label_rules(
            &["settings", "model-picker"],
            &[
                "main",
                "overlay",
                "tray-menu",
                "tray-indicator",
                "history",
                "onboarding",
                "context-playground",
            ],
            |caller| command_auth::label_in(caller, TTS_VOICE_ALLOWED_WINDOWS),
        );
    }

    fn allowed() -> Vec<String> {
        normalize_allowed_tags(&["laugh".to_string(), "<sigh>".to_string()])
    }

    // ── voice-design clipping ────────────────────────────────────────────────

    #[test]
    fn short_prompts_pass_through_untouched() {
        assert_eq!(clip_to_chars("A warm narrator.", 300), "A warm narrator.");
    }

    #[test]
    fn overshooting_prompts_are_clipped_at_a_word_boundary() {
        let text = "A deep gravelly middle-aged American man speaking in a low controlled menacing near-whisper";
        let clipped = clip_to_chars(text, 30);
        assert!(clipped.chars().count() <= 30, "cap is the invariant");
        assert!(
            text.starts_with(&clipped),
            "clipping only removes a suffix: {clipped:?}"
        );
        // The cut lands between words, never inside one.
        let next = text[clipped.len()..].chars().next().expect("more text");
        assert!(
            next.is_whitespace(),
            "cut mid-word before {next:?}: {clipped:?}"
        );
    }

    #[test]
    fn a_single_word_longer_than_the_budget_still_respects_the_cap() {
        let clipped = clip_to_chars("Supercalifragilisticexpialidocious", 10);
        assert_eq!(clipped.chars().count(), 10);
    }

    #[test]
    fn clipping_is_char_safe_on_multibyte_text() {
        let clipped = clip_to_chars("ünïcödé prömpt wíth áccents", 12);
        assert!(clipped.chars().count() <= 12);
        assert!(clipped.starts_with("ünïcödé"));
    }

    /// The budget is counted in CHARS but sliced in BYTES, so every cut point
    /// has to land on a char boundary or this panics. Arabic exercises the
    /// 2-byte path with spaces to fall back to; CJK the 3-byte path with NO
    /// whitespace anywhere, where the word-boundary search finds nothing and the
    /// cap has to hold on its own.
    #[test]
    fn clipping_never_splits_a_multibyte_char_in_scripts_without_spaces() {
        let arabic = "صوت رجل عربي عميق وهادئ ومتزن في نبرته";
        for budget in 1..=arabic.chars().count() + 2 {
            let clipped = clip_to_chars(arabic, budget);
            assert!(clipped.chars().count() <= budget, "{budget}: {clipped:?}");
            assert!(arabic.starts_with(clipped.trim_end()), "{clipped:?}");
        }

        let chinese = "一位低沉沙哑的中年男性用缓慢而克制的语气说话";
        for budget in 1..=chinese.chars().count() + 2 {
            let clipped = clip_to_chars(chinese, budget);
            assert!(clipped.chars().count() <= budget, "{budget}: {clipped:?}");
            assert!(chinese.starts_with(&clipped), "{clipped:?}");
        }
    }

    /// Same byte-vs-char hazard on the tag filter, which read-aloud runs over
    /// whatever the user selected.
    #[test]
    fn tag_filtering_is_char_safe_on_multibyte_text() {
        let out = strip_unknown_tags(
            "مرحبا <laugh> يا صديقي <whisper> كيف حالك",
            "مرحبا يا صديقي كيف حالك",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "مرحبا <laugh> يا صديقي كيف حالك");
        let out = strip_unknown_tags(
            "你好 <laugh> 朋友 <whisper>",
            "你好 朋友",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "你好 <laugh> 朋友");
    }

    #[test]
    fn clipping_drops_the_dangling_separator_it_cut_on() {
        assert_eq!(clip_to_chars("a deep, gravelly voice", 8), "a deep");
    }

    #[test]
    fn fences_quotes_and_line_breaks_are_stripped_from_the_instruct() {
        assert_eq!(
            sanitize_single_line("```text\n\"a warm  narrator\"\n```"),
            "a warm narrator"
        );
        // A model wrapping ONE sentence across two lines must not be truncated:
        // the preamble pass drops leading announcement lines, never picks a line.
        assert_eq!(sanitize_single_line("  a calm\n voice  "), "a calm voice");
    }

    /// Small local models answer with an announcement line before the instruct.
    /// Welding it on spends the character budget on junk and steers synthesis
    /// with it, so the leading line has to go.
    #[test]
    fn an_announcement_line_is_dropped_rather_than_welded_onto_the_instruct() {
        assert_eq!(
            sanitize_single_line(
                "Sure! Here's the voice-design instruction:\nA deep, gravelly middle-aged American man."
            ),
            "A deep, gravelly middle-aged American man."
        );
        // No colon, just the stock acknowledgement opener.
        assert_eq!(
            sanitize_single_line("Of course.\n\nA bright, youthful narrator."),
            "A bright, youthful narrator."
        );
        // Quotes around the instruct survive the preamble strip and are removed.
        assert_eq!(
            sanitize_single_line("Here is the instruction:\n\"A warm narrator.\""),
            "A warm narrator."
        );
    }

    /// An answer that is ONLY a preamble must not sanitize to nothing — the
    /// caller would report "the model returned an empty voice description" for
    /// text it could have used.
    #[test]
    fn an_answer_that_is_only_a_preamble_is_kept_whole() {
        assert_eq!(
            sanitize_single_line("Sure, a deep and gravelly voice."),
            "Sure, a deep and gravelly voice."
        );
    }

    // ── tag validation ───────────────────────────────────────────────────────

    #[test]
    fn allowed_tags_survive_and_invented_ones_are_dropped() {
        let out = strip_unknown_tags(
            "hi <laugh> there <whisper> friend <sigh>",
            "hi there friend",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "hi <laugh> there friend <sigh>");
    }

    #[test]
    fn the_wrong_delimiter_style_never_survives() {
        // Square-bracket tags requested: angle-bracket ones the model reached for
        // are dropped rather than read aloud.
        let out = strip_unknown_tags(
            "hi <laugh> there [laugh]",
            "hi there",
            TagSyntax::Square,
            &allowed(),
        );
        assert_eq!(out, "hi there [laugh]");
        // …and symmetrically.
        let out = strip_unknown_tags(
            "hi [laugh] there <laugh>",
            "hi there",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "hi there <laugh>");
    }

    /// The gap the wrong-delimiter test above does NOT cover: an INVENTED name in
    /// the other syntax. `[laughs]` is the dominant convention in training
    /// corpora, so it is the likeliest wrong answer to a request for `<laugh>` —
    /// and matching neither the vocabulary nor the engine's delimiters, it used to
    /// slip through both the filter and the "only added tags" guard and be read
    /// out loud as a word.
    #[test]
    fn an_invented_tag_in_the_other_syntax_is_dropped_too() {
        let out = strip_unknown_tags(
            "Hi [laughs] there, friend.",
            "Hi there, friend.",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "Hi there, friend.");

        // Chatterbox Turbo is on square brackets, so the mirror case is an
        // invented angle-bracket run.
        let out = strip_unknown_tags(
            "Hi <whisper> there, friend.",
            "Hi there, friend.",
            TagSyntax::Square,
            &allowed(),
        );
        assert_eq!(out, "Hi there, friend.");
    }

    /// Provenance, not shape: the SAME string is deleted when the model invented
    /// it and preserved when the user wrote it.
    #[test]
    fn an_authored_run_survives_the_filter_that_deletes_an_invented_one() {
        let authored = strip_unknown_tags(
            "the report [sic] was late",
            "the report [sic] was late",
            TagSyntax::Square,
            &allowed(),
        );
        assert_eq!(authored, "the report [sic] was late");

        let invented = strip_unknown_tags(
            "the report [sic] was late",
            "the report was late",
            TagSyntax::Square,
            &allowed(),
        );
        assert_eq!(invented, "the report was late");
    }

    /// A model that DUPLICATES one of the user's own runs loses only the copy.
    #[test]
    fn a_duplicated_authored_run_loses_only_the_copy() {
        let out = strip_unknown_tags(
            "see [1] and [1] and [1]",
            "see [1] and [1]",
            TagSyntax::Square,
            &allowed(),
        );
        assert_eq!(out, "see [1] and [1] and");
    }

    #[test]
    fn bracketed_prose_that_is_not_a_tag_is_left_alone() {
        // `[sic]` is the user's own copy, not a tag artifact, and the engine is
        // on angle brackets here.
        let out = strip_unknown_tags(
            "the report [sic] was late",
            "the report [sic] was late",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "the report [sic] was late");
    }

    #[test]
    fn unterminated_and_empty_runs_do_not_panic_or_eat_text() {
        assert_eq!(
            strip_unknown_tags(
                "hi <laugh there",
                "hi <laugh there",
                TagSyntax::Angle,
                &allowed()
            ),
            "hi <laugh there"
        );
        assert_eq!(
            strip_unknown_tags("hi <> there", "hi there", TagSyntax::Angle, &allowed()),
            "hi there"
        );
    }

    /// Read-aloud runs this filter over ARBITRARY selected text, where `<` and
    /// `[` are ordinary prose. A run that is not one bare word can never be an
    /// invented tag, so deleting it would silently eat words the user asked to
    /// hear — and `comparable_words` would not notice, because it discards
    /// bracketed spans on both sides.
    #[test]
    fn bracketed_prose_in_the_engines_own_syntax_is_not_eaten() {
        let out = strip_unknown_tags(
            "mail me at <john@example.com> tomorrow",
            "mail me at <john@example.com> tomorrow",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "mail me at <john@example.com> tomorrow");

        let out = strip_unknown_tags(
            "if x < 10 and y > 2 then stop",
            "if x < 10 and y > 2 then stop",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "if x < 10 and y > 2 then stop");

        let out = strip_unknown_tags(
            "the note [see fig. 3] applies",
            "the note [see fig. 3] applies",
            TagSyntax::Square,
            &allowed(),
        );
        assert_eq!(out, "the note [see fig. 3] applies");

        // …and a genuinely invented one-word tag is still dropped.
        assert_eq!(
            strip_unknown_tags(
                "hi <whisper> there",
                "hi there",
                TagSyntax::Angle,
                &allowed()
            ),
            "hi there"
        );
    }

    /// The reported hole this pairs with: a ONE-WORD bracketed run in the
    /// engine's OWN delimiters is indistinguishable from an invented tag by
    /// shape, so it used to be deleted from the spoken text unconditionally —
    /// silently eating a word the user asked to hear, with `comparable_words`
    /// blind to the loss. Square syntax (chatterbox-turbo) is where it bit
    /// hardest: citation markers and `[sic]` are exactly this shape.
    #[test]
    fn single_word_prose_in_the_engines_own_syntax_survives() {
        for (text, syntax) in [
            ("Hello <name>, welcome aboard.", TagSyntax::Angle),
            ("Use the <div> element here.", TagSyntax::Angle),
            ("the report [sic] was late", TagSyntax::Square),
            ("see [1] for details", TagSyntax::Square),
            ("Dear [customer], your order shipped.", TagSyntax::Square),
        ] {
            // The model returned the text untouched — nothing may be lost.
            assert_eq!(
                strip_unknown_tags(text, text, syntax, &allowed()),
                text,
                "{text:?} under {syntax:?}"
            );
        }
    }

    /// The "only added tags" guard must not go blind past a lone `<`: if the
    /// bracket swallowed the remainder on both sides, a rewritten tail would
    /// compare equal and reach the synthesizer.
    #[test]
    fn a_rewrite_after_a_lone_bracket_is_still_caught() {
        assert_ne!(
            comparable_words("if x < 10 then stop"),
            comparable_words("if x < 10 then continue"),
        );
        // Adding a tag beside prose brackets still compares equal.
        assert_eq!(
            comparable_words("mail me at <john@example.com> now"),
            comparable_words("mail me at <john@example.com> <laugh> now"),
        );
    }

    #[test]
    fn kept_tags_are_re_emitted_canonically() {
        // Sloppy casing/spacing would not match the engine's token, so a kept run
        // is rewritten rather than passed through.
        let out = strip_unknown_tags(
            "hi < Laugh > there",
            "hi there",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "hi <laugh> there");
    }

    #[test]
    fn removing_a_tag_tidies_the_whitespace_it_leaves() {
        let out = strip_unknown_tags(
            "well <gasp> , then",
            "well, then",
            TagSyntax::Angle,
            &allowed(),
        );
        assert_eq!(out, "well, then");
    }

    #[test]
    fn the_vocabulary_prompt_uses_the_models_own_delimiters() {
        let prompt = tag_system_prompt(TagSyntax::Square, &allowed());
        assert!(prompt.contains("[laugh] [sigh]"), "{prompt}");
        let prompt = tag_system_prompt(TagSyntax::Angle, &allowed());
        assert!(prompt.contains("<laugh> <sigh>"), "{prompt}");
    }

    #[test]
    fn allowed_tags_are_normalized_to_bare_lowercase_names() {
        let normalized = normalize_allowed_tags(&[
            " [Laugh] ".to_string(),
            "<laugh>".to_string(),
            "  ".to_string(),
            "sigh".to_string(),
        ]);
        assert_eq!(normalized, vec!["laugh".to_string(), "sigh".to_string()]);
    }

    #[test]
    fn word_preservation_ignores_tags_but_catches_a_rewrite() {
        assert_eq!(
            comparable_words("Hi <laugh> there, friend!"),
            comparable_words("Hi there friend")
        );
        assert_ne!(
            comparable_words("Hi there, friend!"),
            comparable_words("Greetings there, friend!")
        );
    }

    // ── the read-aloud vocabulary lookup ─────────────────────────────────────

    #[test]
    fn the_read_aloud_vocabulary_comes_from_the_selected_models_own_row() {
        let mut settings = WinsttSettings::default();
        // Maya1 and Chatterbox Turbo are the only two shipped rows with a
        // vocabulary, and they do NOT share a syntax — this is exactly the pair a
        // hardcoded delimiter would break.
        settings.tts.model = "maya1-3b".to_string();
        let (syntax, tags) = selected_tag_vocabulary(&settings).expect("maya1 has tags");
        assert_eq!(syntax, TagSyntax::Angle);
        assert!(tags.contains(&"laugh".to_string()), "{tags:?}");

        settings.tts.model = "chatterbox-turbo".to_string();
        let (syntax, tags) = selected_tag_vocabulary(&settings).expect("turbo has tags");
        assert_eq!(syntax, TagSyntax::Square);
        assert!(tags.contains(&"cough".to_string()), "{tags:?}");
    }

    #[test]
    fn a_model_without_a_vocabulary_yields_nothing_to_annotate_with() {
        let mut settings = WinsttSettings::default();
        settings.tts.model = "kokoro-82m".to_string();
        assert!(selected_tag_vocabulary(&settings).is_none());
        // Settings are user-editable JSON, so an unknown id is a normal input.
        settings.tts.model = "not-a-model".to_string();
        assert!(selected_tag_vocabulary(&settings).is_none());
    }

    // ── availability gate ────────────────────────────────────────────────────

    #[test]
    fn availability_requires_both_the_toggle_and_a_model() {
        let mut settings = WinsttSettings::default();
        settings.llm.dictation.base.provider = LlmProvider::Ollama;
        settings.llm.dictation.enabled = false;
        settings.llm.dictation.base.model = "qwen3:4b".to_string();
        assert!(
            post_processing_ready(&settings).is_err(),
            "a configured model without the toggle is not ready"
        );

        settings.llm.dictation.enabled = true;
        settings.llm.dictation.base.model = String::new();
        assert!(
            post_processing_ready(&settings).is_err(),
            "the toggle without a model is not ready"
        );

        settings.llm.dictation.base.model = "qwen3:4b".to_string();
        assert!(post_processing_ready(&settings).is_ok());
    }

    #[test]
    fn openrouter_needs_both_a_key_and_a_model() {
        let mut settings = WinsttSettings::default();
        settings.llm.dictation.enabled = true;
        settings.llm.dictation.base.provider = LlmProvider::Openrouter;
        settings.llm.openrouter_api_key = "sk-test".to_string();
        assert!(
            post_processing_ready(&settings).is_err(),
            "a key alone must not fall through to openrouter/auto"
        );
        settings.llm.dictation.base.openrouter_model = "openai/gpt-4o-mini".to_string();
        assert!(post_processing_ready(&settings).is_ok());
    }

    #[test]
    fn apple_intelligence_needs_no_model_id() {
        let mut settings = WinsttSettings::default();
        settings.llm.dictation.enabled = true;
        settings.llm.dictation.base.provider = LlmProvider::AppleIntelligence;
        settings.llm.dictation.base.model.clear();
        assert!(post_processing_ready(&settings).is_ok());
    }

    // ── reference clips ──────────────────────────────────────────────────────

    #[test]
    fn the_clip_cap_follows_the_selected_model_and_never_reads_as_uncapped() {
        let mut settings = WinsttSettings::default();
        settings.tts.model = "qwen3-tts-0.6b-base".to_string();
        assert_eq!(reference_clip_budget(&settings), MAX_CLONE_REF_SECS);
        // A non-cloning selection must not resolve to the row's `0` (= no cap).
        settings.tts.model = "kokoro-82m".to_string();
        assert_eq!(reference_clip_budget(&settings), MAX_CLONE_REF_SECS);
        settings.tts.model = "not-a-model".to_string();
        assert_eq!(reference_clip_budget(&settings), MAX_CLONE_REF_SECS);
    }

    #[test]
    fn the_voice_design_budget_follows_the_selected_model() {
        let mut settings = WinsttSettings::default();
        settings.tts.model = "qwen3-tts-1.7b-voicedesign".to_string();
        assert_eq!(
            voice_design_budget(&settings),
            VOICE_DESIGN_PROMPT_MAX_CHARS as usize
        );
        settings.tts.model = "kokoro-82m".to_string();
        assert_eq!(
            voice_design_budget(&settings),
            VOICE_DESIGN_PROMPT_MAX_CHARS as usize
        );
    }

    #[test]
    fn only_decodable_containers_are_accepted() {
        assert!(has_supported_extension(Path::new("voice.WAV")));
        assert!(has_supported_extension(Path::new("voice.mp3")));
        assert!(!has_supported_extension(Path::new("voice.txt")));
        assert!(!has_supported_extension(Path::new("voice")));
    }

    // ── read-aloud modifiers ─────────────────────────────────────────────────

    fn settings_with_read_aloud(
        presets: Vec<crate::winstt::settings_schema::PresetEntry>,
        customs: Vec<crate::winstt::settings_schema::CustomModifier>,
    ) -> WinsttSettings {
        let mut settings = WinsttSettings::default();
        settings.llm.read_aloud.presets = presets;
        settings.llm.read_aloud.custom_modifiers = customs;
        settings
    }

    fn settings_preset(
        key: crate::winstt::settings_schema::PresetKey,
    ) -> crate::winstt::settings_schema::PresetEntry {
        crate::winstt::settings_schema::PresetEntry {
            key,
            level: None,
            target_lang: None,
        }
    }

    fn settings_custom(
        enabled: bool,
        prompt: &str,
    ) -> crate::winstt::settings_schema::CustomModifier {
        crate::winstt::settings_schema::CustomModifier {
            id: "m1".to_string(),
            name: "Shout".to_string(),
            prompt: prompt.to_string(),
            enabled,
            levels_enabled: false,
            level: None,
        }
    }

    /// The default read-aloud list is `[neutral]`, i.e. "no operation". A read
    /// must NOT pay for an LLM round-trip before its first word just to be told
    /// nothing was requested.
    #[test]
    fn the_default_preset_list_is_not_an_active_operation() {
        let settings = WinsttSettings::default();
        assert!(!has_active_read_aloud_operation(&read_aloud_presets(
            &settings
        )));
    }

    #[test]
    fn a_builtin_modifier_counts_as_an_active_operation() {
        let settings = settings_with_read_aloud(
            vec![
                settings_preset(crate::winstt::settings_schema::PresetKey::Neutral),
                settings_preset(crate::winstt::settings_schema::PresetKey::Summarize),
            ],
            Vec::new(),
        );
        assert!(has_active_read_aloud_operation(&read_aloud_presets(
            &settings
        )));
    }

    /// A custom modifier the user has toggled OFF is still persisted (so its
    /// authored prompt survives), but must not drag a round-trip into the read.
    #[test]
    fn a_disabled_custom_modifier_is_not_an_active_operation() {
        let settings =
            settings_with_read_aloud(Vec::new(), vec![settings_custom(false, "Shout it")]);
        assert!(!has_active_read_aloud_operation(&read_aloud_presets(
            &settings
        )));
    }

    #[test]
    fn an_enabled_custom_modifier_is_an_active_operation() {
        let settings =
            settings_with_read_aloud(Vec::new(), vec![settings_custom(true, "Shout it")]);
        assert!(has_active_read_aloud_operation(&read_aloud_presets(
            &settings
        )));
    }

    /// Read-aloud modifiers are a SEPARATE list from the dictation ones: filling
    /// dictation's must not make the read-aloud pass believe it has work.
    #[test]
    fn dictation_modifiers_do_not_leak_into_the_read_aloud_pass() {
        let mut settings = WinsttSettings::default();
        settings.llm.dictation.presets = vec![settings_preset(
            crate::winstt::settings_schema::PresetKey::Summarize,
        )];
        assert!(!has_active_read_aloud_operation(&read_aloud_presets(
            &settings
        )));
    }

    // ── multi-clip voices ────────────────────────────────────────────────────

    #[test]
    fn a_concatenation_is_the_parts_plus_one_gap_between_each() {
        let parts = vec![vec![0.5_f32; 100], vec![0.25_f32; 60], vec![0.75_f32; 40]];
        let (combined, trimmed) = concatenate_parts(&parts, 10, usize::MAX);

        assert_eq!(combined.len(), 100 + 60 + 40 + 2 * 10);
        assert!(!trimmed);
        // No gap before the first part (it would shift every engine's onset) or
        // after the last (dead budget).
        assert!((combined[0] - 0.5).abs() < f32::EPSILON);
        assert!((combined[combined.len() - 1] - 0.75).abs() < f32::EPSILON);
        assert!(combined[100..110].iter().all(|s| *s == 0.0), "seam silence");
    }

    /// The single-clip path must survive unchanged inside the multi-clip one: one
    /// source is welded with no gap at all, so a one-path build is byte-identical
    /// to what a single-part build stores.
    #[test]
    fn a_single_part_is_welded_with_no_gap_at_all() {
        let (combined, trimmed) = concatenate_parts(&[vec![1.0_f32; 24]], 6_000, usize::MAX);
        assert_eq!(combined, vec![1.0_f32; 24]);
        assert!(!trimmed);
    }

    #[test]
    fn the_cap_truncates_the_concatenation_rather_than_rejecting_it() {
        let parts = vec![vec![1.0_f32; 100], vec![2.0_f32; 100]];
        let (combined, trimmed) = concatenate_parts(&parts, 10, 150);

        assert_eq!(combined.len(), 150, "the cap is the invariant");
        assert!(trimmed, "dropping the tail must be reported");
        // Truncation only ever removes a suffix.
        assert!(
            combined[..100]
                .iter()
                .all(|s| (*s - 1.0).abs() < f32::EPSILON)
        );
    }

    /// The floor is the one thing that DOES reject: welding two fragments that are
    /// still under a second between them cannot be silently accepted, or the
    /// engine clones from noise.
    #[test]
    fn a_total_under_the_floor_is_refused() {
        let rate = f64::from(REFERENCE_CLIP_SAMPLE_RATE);
        let gap = (REFERENCE_GAP_SECS * rate) as usize;
        let scraps = vec![vec![0.1_f32; 2_000], vec![0.1_f32; 2_000]];
        let (combined, _) = concatenate_parts(&scraps, gap, usize::MAX);
        assert!(
            catalog::reject_short_reference(combined.len() as f64 / rate).is_err(),
            "0.4 s of audio is below MIN_CLONE_REF_SECS"
        );

        let takes = vec![vec![0.1_f32; 24_000], vec![0.1_f32; 24_000]];
        let (combined, _) = concatenate_parts(&takes, gap, usize::MAX);
        assert!(catalog::reject_short_reference(combined.len() as f64 / rate).is_ok());
    }

    #[test]
    fn the_combined_name_is_stable_per_ordered_set() {
        let one = PathBuf::from("C:/voices/one-0000000000000001.wav");
        let two = PathBuf::from("C:/voices/two-0000000000000002.wav");
        let pair = [one.clone(), two.clone()];

        assert_eq!(combined_clip_name(&pair, 30), combined_clip_name(&pair, 30));
        // The same takes in the other order are DIFFERENT audio.
        assert_ne!(
            combined_clip_name(&pair, 30),
            combined_clip_name(&[two, one.clone()], 30)
        );
        assert_ne!(
            combined_clip_name(&pair, 30),
            combined_clip_name(&[one], 30)
        );
        assert!(combined_clip_name(&pair, 30).ends_with(".wav"));
    }

    /// One voice is offered under every cloning engine, and their budgets differ
    /// six-fold. The same parts welded for 30 s and for 5 s are DIFFERENT audio,
    /// so they must not land on the same file — otherwise whichever model was
    /// selected last silently rewrites the clip the other one is using.
    #[test]
    fn the_combined_name_separates_two_budgets() {
        let parts = [PathBuf::from("C:/voices/one-0000000000000001.wav")];

        assert_ne!(
            combined_clip_name(&parts, catalog::MAX_CLONE_REF_SECS),
            combined_clip_name(&parts, catalog::OMNIVOICE_MAX_CLONE_REF_SECS)
        );
    }

    /// The access rule's second half. A raw string test would accept
    /// `<root>/../elsewhere.wav`, which is exactly the path a renderer would send
    /// to make this command decode — or delete — a file outside the folder.
    #[test]
    fn only_paths_that_resolve_inside_the_managed_folder_are_accepted() {
        let base = tempfile::tempdir().expect("temp dir");
        let root = base.path().join("reference-voices");
        std::fs::create_dir_all(&root).expect("managed folder");
        let inside = root.join("clip.wav");
        std::fs::write(&inside, b"x").expect("inside");
        let outside = base.path().join("outside.wav");
        std::fs::write(&outside, b"x").expect("outside");

        assert!(canonical_path_inside_dir(&inside, &root).is_some());
        assert!(canonical_path_inside_dir(&outside, &root).is_none());

        let traversal = root.join("..").join("outside.wav");
        assert!(
            traversal.starts_with(&root),
            "the unresolved path looks contained — only canonicalizing catches it"
        );
        assert!(canonical_path_inside_dir(&traversal, &root).is_none());

        // A path that does not exist is never confined, which is what makes
        // deleting it a no-op rather than an error.
        assert!(canonical_path_inside_dir(&root.join("gone.wav"), &root).is_none());
    }

    #[test]
    fn a_rebuilt_parts_label_reads_as_the_file_the_user_picked() {
        assert_eq!(
            part_display_name(Path::new("C:/voices/take_one-0123456789abcdef.wav"), true),
            "take_one"
        );
        // Not a storage hash: the stem is shown whole.
        assert_eq!(
            part_display_name(Path::new("C:/clips/take-two.mp3"), false),
            "take-two"
        );
        assert_eq!(
            part_display_name(Path::new("C:/clips/take-two-0123456789abcdef.wav"), false),
            "take-two-0123456789abcdef",
            "an unmanaged path keeps its stem verbatim"
        );
    }

    #[test]
    fn stored_clip_names_are_stable_per_source_and_filesystem_safe() {
        let a = stored_clip_name(Path::new("C:/clips/My Voice (take 2).mp3"));
        assert_eq!(
            a,
            stored_clip_name(Path::new("C:/clips/My Voice (take 2).mp3"))
        );
        assert_ne!(a, stored_clip_name(Path::new("C:/clips/other.mp3")));
        assert!(a.ends_with(".wav"));
        assert!(
            a.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.'),
            "{a}"
        );
    }
}
