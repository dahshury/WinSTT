use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::winstt::cancel_registry::CancelRegistry;

use super::cloud::{CloudVoiceSettings, ElevenLabsEngine};
use super::local::KokoroLocalEngine;
use super::splitter::{DEFAULT_MAX_SENTENCE_LEN, split_sentences};
use super::types::{
    ChunkSink, LocalTtsConfig, SentenceAudio, SynthesisChunk, TtsEngine, TtsError, TtsResult,
    VoiceInfo, clamp_cloud_speed, clamp_speed_to_range,
};

// ---------------------------------------------------------------------------
// TtsManager — host-facing facade (engine selection, sentence streaming, cancel)
// ---------------------------------------------------------------------------

/// Which source the user picked (`tts.source`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TtsSource {
    Local,
    Cloud,
}

/// Facade the Tauri command layer calls. Owns the active engine, serializes
/// synthesis, and drives sentence-by-sentence reads under one parent request id
/// (gap-free playback). Mirrors `tts_handler.py` (server) + `tts-reader.ts`.
pub struct TtsManager {
    source: TtsSource,
    engine: Arc<dyn TtsEngine>,
    /// Per-request cancel flags (set by a stop gesture / STT override / app exit).
    cancelled: CancelRegistry,
    /// Monotonic request-id counter (the command layer correlates the chunk
    /// stream + cancel by this id).
    next_id: AtomicU64,
}

impl TtsManager {
    pub fn new(source: TtsSource, engine: Arc<dyn TtsEngine>) -> Self {
        Self {
            source,
            engine,
            cancelled: CancelRegistry::new(),
            next_id: AtomicU64::new(1),
        }
    }

    /// A fresh, process-unique request id (`tts-<n>`). The renderer uses it to
    /// correlate the `tts:chunk` stream and to cancel the read.
    pub fn next_request_id(&self) -> String {
        let n = self.next_id.fetch_add(1, Ordering::Relaxed);
        format!("tts-{n}")
    }

    /// Build a manager for the local Kokoro engine.
    pub fn local(config: LocalTtsConfig) -> Self {
        Self::new(TtsSource::Local, Arc::new(KokoroLocalEngine::new(config)))
    }

    /// Build a manager for the cloud ElevenLabs engine.
    pub fn cloud(api_key: String, model_id: String, settings: CloudVoiceSettings) -> Self {
        Self::new(
            TtsSource::Cloud,
            Arc::new(ElevenLabsEngine::new(api_key, model_id, settings)),
        )
    }

    pub fn source(&self) -> TtsSource {
        self.source
    }

    pub fn engine(&self) -> Arc<dyn TtsEngine> {
        self.engine.clone()
    }

    /// Voice catalog for the renderer picker. Local → static 54-voice catalog;
    /// cloud → live `/v2/voices` (host fetches separately, not via this method).
    pub fn list_voices(&self) -> Vec<VoiceInfo> {
        self.engine.list_voices()
    }

    /// Force engine warm-up off the UI thread (download + session create / key
    /// check). Idempotent.
    pub fn warm_up(&self) -> TtsResult<()> {
        self.engine.warm_up()
    }

    /// Mark a request cancelled — polled between sentences in `read_aloud`.
    pub fn cancel(&self, request_id: &str) {
        self.cancelled.cancel(request_id);
    }

    /// Cancel every in-flight read (stop-all gesture / STT force-stop / exit).
    pub fn cancel_all(&self) {
        self.cancelled.cancel_all();
    }

    pub(super) fn is_cancelled(&self, request_id: &str) -> bool {
        // Fail safe: a poisoned lock is treated as cancelled so a stuck read stops.
        self.cancelled.is_cancelled(request_id, true)
    }

    /// Read `text` aloud sentence-by-sentence under ONE `request_id` so the
    /// renderer plays it gap-free. `get_speed` is sampled per sentence (a
    /// mid-read speed change applies to the NEXT sentence; the playing one
    /// finishes at its own speed — re-synthesis, not playbackRate, so pitch
    /// stays natural). Mirrors `runSentenceRead` in tts-reader.ts.
    ///
    /// The LAST emitted chunk is flagged `is_final` (we delay one chunk to know
    /// which is last, mirroring the Python adapter). Returns `Cancelled` if a
    /// stop gesture fired between sentences. Empty / whitespace text → Ok no-op.
    pub fn read_aloud(
        &self,
        request_id: &str,
        text: &str,
        voice: &str,
        lang: &str,
        get_speed: impl Fn() -> f32,
        sink: &dyn ChunkSink,
    ) -> TtsResult<()> {
        self.cancelled.track(request_id);
        let sentences = split_sentences(text, DEFAULT_MAX_SENTENCE_LEN);
        if sentences.is_empty() {
            // Nothing to say — still resolve cleanly so the renderer queue closes.
            self.clear_cancel(request_id);
            return Ok(());
        }

        let mut seq: u64 = 0;
        // Delay-one-chunk buffer so the final chunk can carry is_final = true.
        let mut pending: Option<SynthesisChunk> = None;

        for sentence in &sentences {
            if self.is_cancelled(request_id) || sink.is_cancelled() {
                self.clear_cancel(request_id);
                return Err(TtsError::Cancelled);
            }
            let speed = self.clamp_for_source(get_speed());
            let rendered = self
                .engine
                .synthesize_sentence(sentence, voice, lang, speed)?;
            let chunk = match rendered {
                SentenceAudio::F32le {
                    samples,
                    sample_rate,
                } => {
                    if samples.is_empty() {
                        continue; // silent sentence → skip (no empty chunk)
                    }
                    SynthesisChunk::f32le(samples, sample_rate, seq, false)
                }
                SentenceAudio::Mp3 { bytes } => {
                    if bytes.is_empty() {
                        continue;
                    }
                    SynthesisChunk::mp3(bytes, seq, false)
                }
            };
            // Flush the previously-pending chunk (NOT final — another came after).
            if let Some(prev) = pending.take()
                && !sink.push(prev)
            {
                self.clear_cancel(request_id);
                return Err(TtsError::Cancelled);
            }
            pending = Some(chunk);
            seq += 1;
        }

        // Emit the last chunk with is_final = true.
        if let Some(mut last) = pending.take() {
            last.is_final = true;
            if !sink.push(last) {
                self.clear_cancel(request_id);
                return Err(TtsError::Cancelled);
            }
        }
        self.clear_cancel(request_id);
        Ok(())
    }

    fn clamp_for_source(&self, speed: f32) -> f32 {
        match self.source {
            // Clamp to the ACTIVE local engine's declared range (Supertonic 0.4..1.3,
            // others 0.5..2.0) so each engine's true floor/ceiling is reachable.
            TtsSource::Local => clamp_speed_to_range(speed, self.engine.speed_range()),
            TtsSource::Cloud => clamp_cloud_speed(speed),
        }
    }

    fn clear_cancel(&self, request_id: &str) {
        self.cancelled.clear(request_id);
    }
}

/// Coarse error category for the renderer's failure pill (mirrors WinSTT's
/// `category` field: NETWORK / ENGINE / CLOUD / INPUT).
pub fn tts_error_category(e: &TtsError) -> &'static str {
    match e {
        TtsError::Download(_) | TtsError::Paused => "NETWORK",
        TtsError::Engine(_) => "ENGINE",
        TtsError::Cloud(_) => "CLOUD",
        TtsError::Invalid(_) => "INPUT",
        TtsError::Cancelled => "CANCELLED",
    }
}
