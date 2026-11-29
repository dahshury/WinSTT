// Reference:
// server/src/recorder/infrastructure/word_aligner.py (the tiered native + use-our-words strategy),
// onnx-asr/src/onnx_asr/word_timestamps.py (DTW + median filter + alignment heads + word grouping).
//
// WordAligner lazily loads the `onnx-community/whisper-tiny_timestamped` ort session and runs
// cross-attention DTW to produce per-word start/end seconds for history playback (karaoke
// highlight). The session is loaded on the FIRST `align_words` call and kept warm.
//
// Strategy (mirrors the Python WordAligner.align):
//   1. NATIVE — the timestamped tiny Whisper export exposes `cross_attentions.*` outputs, so the
//      engine's `transcribe(return_word_timestamps=true)` yields per-word timings via DTW.
//   2. USE-OUR-WORDS — when a `known_text` is supplied (the history entry's effective transcript),
//      relabel the aligner's TIMED words onto OUR words via a SequenceMatcher-style diff
//      (`word_timestamps::map_timings_to_text`) so the highlighted words are exactly the ones the
//      user sees (zero drift from a second transcription). Empty `known_text` → the aligner's own
//      words are returned verbatim.

use std::sync::Mutex;

use tauri::AppHandle;

use crate::winstt::stt::{self, WordResult, segment_timing};
use crate::winstt::word_timestamps::{self, MappedWord, WordTiming};

/// Share of a transcript's units the aligner's own transcript must agree with before its mapped
/// timings are trusted for file-transcript segments (see [`WordAligner::align_units`]).
const MIN_UNIT_MATCH: f32 = 0.6;

/// Longest plausible duration of the aligner's last word. Cross-attention DTW has nowhere to put the
/// audio after the final token, so that word's window runs on to the end of the clip.
const MAX_FINAL_WORD_S: f64 = 1.0;

/// Multilingual tiny Whisper export exposing `cross_attentions.*` decoder outputs (what the DTW
/// needs). ~40 MB, HF-cached once. Matches `word_aligner.py::DEFAULT_ALIGN_MODEL`.
const DEFAULT_ALIGN_MODEL: &str = "onnx-community/whisper-tiny_timestamped";

/// Lazily-initialized state of the cross-attention DTW engine. `Untried` until first use;
/// `Unavailable` after a load FAILURE so we don't retry-storm on every play (documented degrade =
/// no highlight); `Ready` once a usable engine is loaded.
enum WordAlignerState {
    Untried,
    Unavailable,
    Ready(Box<dyn stt::Transcriber>),
}

pub struct WordAligner {
    app: AppHandle,
    engine: Mutex<WordAlignerState>,
}

impl WordAligner {
    pub fn new(app: &AppHandle) -> Self {
        Self {
            app: app.clone(),
            engine: Mutex::new(WordAlignerState::Untried),
        }
    }

    /// Produce per-word timings for `audio` (mono 16 kHz f32) given the known `text`. Lazily loads
    /// the timestamped whisper export on first call.
    ///
    /// Returns an empty vec when the alignment engine isn't available (the documented degrade:
    /// history playback falls back to no highlight, transcript intact).
    pub fn align_words(&self, audio: &[f32], text: &str) -> Result<Vec<WordResult>, String> {
        let timed = self.timed_words(audio)?;
        // USE-OUR-WORDS: relabel the aligner's timed words onto OUR transcript so the highlight
        // matches the exact words on screen. Empty `known_text` → return the aligner's own words.
        if text.trim().is_empty() {
            return Ok(timed);
        }
        Ok(Self::map_timings_to_known_text(&timed, text))
    }

    /// Measured `(start, end)` seconds for the [`segment_timing::text_units`] units of `text`
    /// (words; single characters for CJK), relative to `audio`. Used to time file transcripts from
    /// engines that expose no alignment of their own.
    ///
    /// Covers every unit, or only a leading run of them when the aligner's own transcript stopped
    /// early (Whisper tends to end at a long pause): the caller then aligns the remaining audio
    /// against the remaining text. `None` when the aligner is unavailable, or when its transcript
    /// agrees with fewer than [`MIN_UNIT_MATCH`] of the covered units — the mapped times would then be
    /// interpolations rather than measurements, and the caller's VAD estimate is the better source.
    pub fn align_units(&self, audio: &[f32], text: &str) -> Option<Vec<(f32, f32)>> {
        if segment_timing::text_units(text).is_empty() {
            return None;
        }
        match self.timed_words(audio) {
            Ok(timed) => Self::units_from_timed_words(&timed, text),
            Err(e) => {
                log::debug!("[word-aligner] unit alignment failed: {e}");
                None
            }
        }
    }

    /// The mapping half of [`Self::align_units`]: transfer the aligner's `timed` words onto the
    /// leading units of `text` they cover, or `None` below the [`MIN_UNIT_MATCH`] agreement gate.
    pub fn units_from_timed_words(timed: &[WordResult], text: &str) -> Option<Vec<(f32, f32)>> {
        let units = segment_timing::text_units(text);
        if units.is_empty() || timed.is_empty() {
            return None;
        }
        // Break the aligner's words into the same units (a CJK word into its characters), spreading
        // each word's window evenly across its units. Whisper emits punctuation as words of its own
        // (the final one often stretched to the end of the audio); they time nothing and would hide
        // where its transcript really stopped, so they are dropped.
        let mut timed_units: Vec<WordTiming> = Vec::with_capacity(timed.len());
        for word in timed
            .iter()
            .filter(|w| w.text.chars().any(char::is_alphanumeric))
        {
            let parts = segment_timing::text_units(&word.text);
            let step = (word.end - word.start) / parts.len().max(1) as f32;
            for (k, part) in parts.iter().enumerate() {
                let start = word.start + step * k as f32;
                timed_units.push(WordTiming {
                    word: word.text[part.clone()].to_string(),
                    start: start as f64,
                    end: (start + step) as f64,
                    tokens: Vec::new(),
                });
            }
        }
        if let Some(last) = timed_units.last_mut() {
            last.end = last.end.min(last.start + MAX_FINAL_WORD_S);
        }
        let known: Vec<String> = units.iter().map(|u| text[u.clone()].to_string()).collect();
        let runs = word_timestamps::matched_runs(&timed_units, &known);
        let Some((last_timed, last_known)) = runs.last() else {
            log::debug!("[word-aligner] unit alignment rejected: no unit matched");
            return None;
        };
        // When the aligner's words end with the last agreeing unit, it stopped transcribing there:
        // only that prefix is measured. Otherwise its trailing words time our trailing units.
        let covered = if last_timed.end >= timed_units.len() {
            last_known.end
        } else {
            known.len()
        };
        let matched: usize = runs.iter().map(|(_, b)| b.len()).sum();
        if (matched as f32) < MIN_UNIT_MATCH * covered as f32 {
            log::debug!(
                "[word-aligner] unit alignment rejected: {matched}/{covered} units matched"
            );
            return None;
        }
        Some(
            word_timestamps::map_timings_to_text(&timed_units, &known[..covered])
                .into_iter()
                .map(|m| (m.start as f32, m.end as f32))
                .collect(),
        )
    }

    /// The aligner's own timed words for `audio` (long audio chunked on silence). Empty when the
    /// alignment engine isn't available.
    fn timed_words(&self, audio: &[f32]) -> Result<Vec<WordResult>, String> {
        let mut guard = self.engine.lock().map_err(|_| "word aligner poisoned")?;
        if matches!(*guard, WordAlignerState::Untried) {
            // First touch: attempt the load exactly once and cache the outcome.
            *guard = match self.try_load_engine() {
                Some(engine) => WordAlignerState::Ready(engine),
                None => WordAlignerState::Unavailable,
            };
        }
        let WordAlignerState::Ready(engine) = &mut *guard else {
            // Load failed earlier (or just now) → no highlight, text intact.
            return Ok(Vec::new());
        };

        // NATIVE: transcribe with word timestamps (cross-attention DTW). The timestamped export
        // exposes `cross_attentions.*`, so `transcribe` runs `align_words` internally and fills
        // `words`. Language is left auto (None) — the aligner detects it from the audio.
        let opts = stt::TranscribeOptions {
            return_word_timestamps: true,
            ..Default::default()
        };

        // LONG AUDIO: Whisper truncates every decode to a 30 s mel window, so a single-shot align of
        // a >30 s recording times only the first 30 s and the highlight stalls partway through. Route
        // through the SAME Silero-VAD chunker the long-form final decode uses
        // (`stt::vad_segment::vad_segment_align_words`) — it cuts the recording on silence into
        // ≤28 s chunks, aligns each, and offsets each chunk's word times back into the ORIGINAL
        // (played-back) timeline. Short clips (≤28 s) fall straight through to a single pass, so the
        // common history clip is unchanged. If the segmentation VAD can't be built, degrade to the
        // one-shot align (truncates past 30 s, but the transcript/highlight still work up to there).
        const MAX_ALIGN_CHUNK_S: f32 = 28.0; // headroom under Whisper's 30 s mel wall
        let timed: Vec<WordResult> = if audio.len() > (MAX_ALIGN_CHUNK_S * 16_000.0) as usize {
            match stt::backend::with_segmentation_vad(&self.app, |vad| {
                stt::vad_segment::vad_segment_align_words(
                    &mut **engine,
                    audio,
                    MAX_ALIGN_CHUNK_S,
                    vad,
                    &opts,
                )
            }) {
                Ok(Ok(words)) => words,
                Ok(Err(e)) => return Err(format!("word alignment failed: {e}")),
                Err(e) => {
                    // VAD unavailable → documented degrade: one-shot align of the first window.
                    log::warn!(
                        "[word-aligner] segmentation VAD unavailable ({e}); long-audio highlight truncates past 30 s"
                    );
                    match engine.transcribe(audio, &opts) {
                        Ok(t) => t.words.unwrap_or_default(),
                        Err(e) => return Err(format!("word alignment failed: {e}")),
                    }
                }
            }
        } else {
            match engine.transcribe(audio, &opts) {
                Ok(t) => t.words.unwrap_or_default(),
                Err(e) => return Err(format!("word alignment failed: {e}")),
            }
        };
        Ok(timed)
    }

    /// Relabel the aligner's TIMED words with OUR `known_text` words via the ported
    /// `map_timings_to_text` diff (port of `word_aligner.py::map_timings_to_text`). The result is
    /// exactly `known_text`'s whitespace-split words, in order, with monotonic times.
    fn map_timings_to_known_text(timed: &[WordResult], known_text: &str) -> Vec<WordResult> {
        let known_words: Vec<String> = known_text.split_whitespace().map(str::to_string).collect();
        if known_words.is_empty() {
            return Vec::new();
        }
        // Bridge `WordResult` (f32) → `word_timestamps::WordTiming` (f64, the diff's input shape).
        // Tokens are unused by `map_timings_to_text` (it keys on the normalized word text).
        let timings: Vec<WordTiming> = timed
            .iter()
            .map(|w| WordTiming {
                word: w.text.clone(),
                start: w.start as f64,
                end: w.end as f64,
                tokens: Vec::new(),
            })
            .collect();
        let mapped: Vec<MappedWord> = word_timestamps::map_timings_to_text(&timings, &known_words);
        mapped
            .into_iter()
            .map(|m| WordResult {
                speaker: None,
                text: m.text,
                start: m.start as f32,
                end: m.end as f32,
            })
            .collect()
    }

    /// Build the `onnx-community/whisper-tiny_timestamped` engine on CPU.
    ///
    /// Resolves the export through the unified resolver (cache-first; one network refetch when a
    /// shard is missing) and builds a `WhisperEngine` via `stt::build_engine`. CPU-only: word
    /// timestamps are an opt-in, post-commit feature (Whisper is 30 s-bounded and the encoder
    /// dominates), and CPU sidesteps the DML cross-attention output path. Returns `None` on any
    /// failure (missing model, resolve error, build error) — the caller degrades to no highlight.
    fn try_load_engine(&self) -> Option<Box<dyn stt::Transcriber>> {
        let req = stt::resolver::ResolveRequest {
            model_id: DEFAULT_ALIGN_MODEL.to_string(),
            kind: stt::EngineKind::WhisperHf,
            effective_quant: stt::Quantization::Default,
            local_dir: None,
            // Cache-first; the resolver flips to a single network refetch on a cache miss /
            // incomplete shard (resolver::resolve §6).
            local_files_only: true,
        };

        let resolved = match tauri::async_runtime::block_on(stt::resolver::resolve(&req)) {
            Ok(r) => r,
            Err(e) => {
                log::debug!("[word-aligner] resolve {DEFAULT_ALIGN_MODEL} failed: {e}");
                return None;
            }
        };

        let cfg = stt::EngineConfig {
            model_name: DEFAULT_ALIGN_MODEL.to_string(),
            family: "whisper".to_string(),
            kind: stt::EngineKind::WhisperHf,
            resolved,
            // CPU-only (see fn doc). No GPU fallback entry needed.
            providers: vec![stt::Accelerator::Cpu],
            // Default (fp32) export → no fp16 workaround.
            whisper_fp16_workaround: false,
            language: None,
        };

        match stt::inference::load(cfg) {
            Ok(engine) => {
                // Only keep it if the export actually exposes cross-attention (else the words it
                // returns would always be empty — surface a clean "unavailable" instead).
                if engine.supports_word_timestamps() {
                    Some(engine)
                } else {
                    log::debug!(
                        "[word-aligner] {DEFAULT_ALIGN_MODEL} loaded but exposes no cross_attentions.*; word timestamps unavailable"
                    );
                    None
                }
            }
            Err(e) => {
                // A build failure here usually means a corrupt/incomplete export (the resolver
                // already succeeded). Surface at warn so model corruption is visible at the
                // default log level, not just under verbose debug.
                log::warn!("[word-aligner] build {DEFAULT_ALIGN_MODEL} failed: {e}");
                None
            }
        }
    }

    pub fn app(&self) -> &AppHandle {
        &self.app
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn map_known_text_transfers_equal_words() {
        // "test that" timed → known "test this": "test" keeps its window, "this" inherits "that"'s.
        let timed = vec![
            WordResult {
                speaker: None,
                text: "test".into(),
                start: 0.0,
                end: 0.5,
            },
            WordResult {
                speaker: None,
                text: "that".into(),
                start: 0.5,
                end: 1.0,
            },
        ];
        let mapped = WordAligner::map_timings_to_known_text(&timed, "test this");
        assert_eq!(mapped.len(), 2);
        assert_eq!(mapped[0].text, "test");
        assert!((mapped[0].start - 0.0).abs() < 1e-6);
        assert!((mapped[0].end - 0.5).abs() < 1e-6);
        assert_eq!(mapped[1].text, "this");
        // monotonic.
        assert!(mapped[1].start >= mapped[0].end - 1e-6);
    }

    #[test]
    fn map_known_text_empty_known_is_empty() {
        let timed = vec![WordResult {
            speaker: None,
            text: "a".into(),
            start: 0.0,
            end: 0.1,
        }];
        assert!(WordAligner::map_timings_to_known_text(&timed, "   ").is_empty());
    }

    #[test]
    fn map_known_text_no_timings_zeroes() {
        // No aligner output → known words at t=0 (honest, monotonic).
        let mapped = WordAligner::map_timings_to_known_text(&[], "hello world");
        assert_eq!(mapped.len(), 2);
        assert!(mapped.iter().all(|w| w.start == 0.0 && w.end == 0.0));
        assert_eq!(mapped[0].text, "hello");
        assert_eq!(mapped[1].text, "world");
    }

    fn words(spec: &[(&str, f32, f32)]) -> Vec<WordResult> {
        spec.iter()
            .map(|&(text, start, end)| WordResult {
                speaker: None,
                text: text.into(),
                start,
                end,
            })
            .collect()
    }

    #[test]
    fn an_aligner_that_stops_early_measures_only_the_units_it_reached() {
        // Whisper ended at the pause after "you": the trailing sentence stays for another pass.
        let timed = words(&[("Thank", 1.0, 1.3), ("you.", 1.3, 1.6)]);
        let units = WordAligner::units_from_timed_words(&timed, "Thank you. Come in town.");
        assert_eq!(units, Some(vec![(1.0, 1.3), (1.3, 1.6)]));
    }

    #[test]
    fn punctuation_words_do_not_hide_where_the_aligner_stopped() {
        // Whisper's own "." stretched to 21 s must not count as coverage of the trailing text.
        let timed = words(&[
            ("Yes", 0.0, 0.4),
            (",", 0.4, 0.9),
            ("budget", 1.0, 1.5),
            (".", 1.5, 2.0),
            ("Thank", 3.0, 3.2),
            ("you", 3.2, 3.5),
            (".", 3.5, 21.0),
        ]);
        let units =
            WordAligner::units_from_timed_words(&timed, "Yes, budget. Thank you. Come in town.");
        assert_eq!(
            units,
            Some(vec![(0.0, 0.4), (1.0, 1.5), (3.0, 3.2), (3.2, 3.5)])
        );
        // The last word itself stretched to the end of the clip is cut back.
        let timed = words(&[("Thank", 3.0, 3.2), ("you", 3.2, 21.0)]);
        assert_eq!(
            WordAligner::units_from_timed_words(&timed, "Thank you. Come in."),
            Some(vec![(3.0, 3.2), (3.2, 4.2)])
        );
    }

    #[test]
    fn trailing_aligner_words_time_the_trailing_units() {
        // The aligner kept going ("town" misheard as "down"), so every unit is covered.
        let timed = words(&[("come", 0.0, 0.3), ("in", 0.3, 0.5), ("down", 0.5, 0.9)]);
        let units = WordAligner::units_from_timed_words(&timed, "Come in town.").unwrap();
        assert_eq!(units.len(), 3);
        assert_eq!(units[2], (0.5, 0.9));
    }

    #[test]
    fn a_disagreeing_aligner_is_rejected() {
        let timed = words(&[
            ("hello", 0.0, 0.3),
            ("there", 0.3, 0.6),
            ("friend", 0.6, 0.9),
        ]);
        assert_eq!(
            WordAligner::units_from_timed_words(&timed, "Hello world again today."),
            None
        );
    }
}
