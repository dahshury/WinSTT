// Unified ort-ONNX STT engine: the public `Transcriber` trait, the family/engine taxonomy, and
// the per-family engines. A Rust re-port of onnx-asr onto raw `ort` 2.x. Reference: the onnx-asr
// fork (<onnx-asr>/src/onnx_asr/) and the WinSTT server
// (server/src/recorder/infrastructure/{onnxasr_transcriber,device,bootstrap}.py).
//
// Load-bearing invariants:
//   * Silero VAD is CPU-only (CUDA/DML deadlock) — enforced in the VAD slice, not here.
//   * Several families' graphs crash on DirectML → forced to the CPU EP. The list is per-engine
//     and empirically measured (see `EngineKind::is_dml_incompatible`), NOT a blanket family ban.
//   * Canary / Cohere's `<|startofcontext|>` prompt slot is UNTRAINED → never inject an initial-
//     prompt bias for those families (`EngineKind::supports_initial_prompt`).
//   * `panic = "unwind"` stays load-bearing — `transcribe()` is wrapped in `catch_unwind` by the
//     caller (transcription_coordinator); engines must be panic-safe, the coordinator catches.

use std::path::PathBuf;

// ── engine submodules ──
/// WinSTT-owned STT backend trait: the boundary the legacy pipeline core
/// (`crate::managers::transcription`) calls into for every WinSTT-specific load/decode/cloud step,
/// so the core stops reaching sideways into `crate::winstt::*` (restores the one-way dep edge).
pub mod backend;
/// On-disk HF-cache probe (per-model per-quant cached/partial/not_cached) for the picker badges.
pub mod cache_probe;
/// Offline graceful-degradation helpers (local-model fallback + pipeline-unavailable event).
pub mod fallback;
/// Non-Whisper families: CTC (SenseVoice/GigaAM/Dolphin/Kaldi), RNNT/TDT (Parakeet/zipformer), AED (Canary/Cohere).
pub mod families;
/// Rule-based post-STT formatting that is deterministic and model-capability gated.
mod formatting;
/// In-file fp16 decoder protobuf repair (prost) + external-data refetch detection.
pub mod fp16_patch;
/// Embedded GigaAM v3 analysis window [320] + 64-mel filterbank [161,64] (from onnx_asr fbanks.npz).
pub mod gigaam_v3_consts;
/// Supervised out-of-process inference used by the desktop and headless app.
pub mod inference;
/// Log-mel feature extraction (Slaney 80/128-mel) shared by Whisper-family engines.
pub mod mel;
/// Moonshine ONNX engine (raw-audio encoder + 3-graph decoder KV-cache, SentencePiece tokenizer).
pub mod moonshine;
/// Moonshine v2 streaming engine (5-graph frontend/encoder/adapter/cross-KV/decoder, native stream).
pub mod moonshine_streaming;
pub mod nemotron;
pub mod prompting;
/// HF snapshot resolver + download + sharded-data completeness + per-quant cache.
pub mod resolver;
/// Sentence-sized file-transcript segments for engines without native segment timestamps.
pub(crate) mod segment_timing;
/// Startup reconciliation of the persisted STT selection against the weights actually on disk
/// (auto-switch to an installed model, or re-run first-run setup when nothing is installed).
pub mod startup_recovery;
/// Unlimited-length FINAL decode via Silero-VAD segmentation (beats Whisper's 30 s window etc.).
pub mod vad_segment;
/// Whisper / lite-whisper / distil-whisper ONNX engine (encoder + merged-decoder KV-cache).
pub mod whisper;
/// Hand-rolled Whisper BPE/byte tokenizer + special-token table + segment parser.
pub mod whisper_tokenizer;

pub use backend::{BackendRoute, ResolvedSpec, SttBackend, WinsttSttBackend};
pub use whisper::WhisperEngine;

// ---------------------------------------------------------------------------
// Result / error types
// ---------------------------------------------------------------------------

/// Errors surfaced by the unified STT engine. Mirrors the Python
/// `TranscriptionError` taxonomy plus the resolver / load failure modes that
/// `onnxasr_transcriber._load_model_with_fp16_repair` recovers from.
#[derive(Debug, thiserror::Error)]
pub enum SttError {
    /// HF snapshot / local-dir resolution failed (missing file, bad repo id,
    /// or an incomplete `.onnx_data` shard set). Carries whether a refetch was
    /// already attempted so the caller doesn't loop.
    #[error("model resolve failed: {0}")]
    Resolve(String),

    /// An `ort` session failed to create. The fp16-Whisper subgraph defect and
    /// the missing-external-data cases are detected here and routed to the
    /// in-place patch / refetch recovery (see 03_stt_engine.md §6.1, §6.5).
    #[error("session create failed: {0}")]
    SessionCreate(String),

    /// Inference (encode/decode) raised. DirectML reshape-kernel crashes on the
    /// DML-incompatible families surface here when the CPU override was missed.
    #[error("inference failed: {0}")]
    Inference(String),

    /// Whisper greedy decode hit the 448-token cap without EOS and collapsed to a
    /// repeated-token wall. This is not usable text; callers should treat it as
    /// a failed decode rather than pasting it.
    #[error("degenerate Whisper decode: {0}")]
    DegenerateDecode(String),

    /// Tokenizer parse / decode failure (vocab.json, tokenizer.json, tokens.txt,
    /// or ONNX `custom_metadata_map` CMVN vectors).
    #[error("tokenizer error: {0}")]
    Tokenizer(String),

    /// The requested capability isn't supported by the resolved engine
    /// (e.g. word timestamps on a non-cross-attention export, streaming on a
    /// batch-only model).
    #[error("unsupported: {0}")]
    Unsupported(&'static str),
}

pub type SttResult<T> = Result<T, SttError>;

// ── split-out concern submodules ──
// foo.rs->foo/ directory split (mechanical, behavior-preserving). Each holds a self-contained
// cluster that was inline here; the flat re-exports below preserve every `crate::winstt::stt::X`
// path and sibling `super::X` reference EXACTLY. Leaf dependency order: device <- engine_kind <-
// quant_resolve.
/// Quantization + Accelerator types, EP resolution, and the shared ORT session/provider helpers.
mod device;
/// The EngineKind decode-archetype taxonomy enum and its capability/provider-routing policy methods.
mod engine_kind;
/// Pure quant/fit/device-routing decision helpers (+ deterministic CTC/thread/vocab) with tests.
mod quant_resolve;

pub use device::{Accelerator, Quantization, providers_for_accelerator, resolve_accelerator};
pub use engine_kind::EngineKind;
pub use quant_resolve::{
    cohere_export_dml_safe, ctc_greedy_collapse, fit_aware_auto_quant, onnx_graph_contains_op,
    override_dml_to_cpu_for_kind, pick_intra_op_threads, resolve_quantization_auto,
    runtime_footprint_bytes, vocab_is_uppercase,
};
// Crate-internal session/provider helpers — keep `pub(crate)` (NOT `pub`) to avoid widening the
// public API surface (used by whisper.rs / moonshine.rs / families.rs via `super::`).
pub(crate) use device::{
    configure_session, kv_sort_key, num_cpus_best_effort, physical_cores_best_effort,
    provider_label,
};

// Additional `EngineKind` capability methods live here (rather than in `engine_kind.rs`) so the
// long-form segmentation cap stays with the code that consumes it; `EngineKind` is re-exported
// above, so `kind.max_chunk_seconds()` resolves identically to the sibling capability methods.
impl EngineKind {
    /// Longest audio (seconds) this engine may decode in ONE `transcribe` call before the
    /// VAD-segmenter must hard-split it. The segmenter caps every chunk at this value so no chunk
    /// hits the engine's decode wall (where text past the wall is silently dropped — the exact
    /// failure the segmenter exists to prevent).
    ///
    /// Default 28.0 s: headroom under Whisper's 30 s mel window (`mel.rs`
    /// `audio.len().min(N_SAMPLES)`) and comfortably inside the AED decoders' ~1024-token budgets.
    ///
    /// Moonshine overrides to 14.0 s. Its greedy decode is capped at `MAX_LENGTH = 448` tokens
    /// (`moonshine.rs`) — a HARD runaway guard: once the running sequence reaches 448 the loop
    /// stops and any remaining speech is dropped. Budget = 448 − 1 bos − 1 eos = 446 content
    /// tokens. To keep a decode well clear of that ceiling (never approaching it mid-chunk), plan
    /// against a conservative ~30 tokens/s — fast dictation (~3.5 words/s) with the SentencePiece
    /// byte-fallback tokenizer fragmenting numerals, proper nouns, and any out-of-vocab/non-English
    /// runs into many single-byte pieces. 446 / 30 ≈ 14.9 s → cap at 14.0 s. The decoder position
    /// window (`max_position_embeddings = 512`) is never the binding limit here since 448 < 512.
    ///
    /// Audio8-ASR overrides to 24.0 s. Its static KV cache is a HARD `max_total_len = 512`
    /// positions shared by the prompt AND the generated text, and the prompt grows with the audio:
    /// the adapter emits one audio token per 4 merged mel frames, i.e. `⌊(⌊16000·T/160⌋+1)/2/4⌋`
    /// ≈ 12.5 tokens per second, plus ~10 scaffold tokens. At 28 s that is ~360 prompt positions,
    /// leaving only ~150 for the transcript — under the ~140 tokens a dense 28 s Chinese utterance
    /// needs (~5 chars/s, ~1 token/char), so a fast speaker could run the cache dry mid-sentence.
    /// 24 s puts the prompt at ~310 and the generation budget at ~200 tokens, comfortably clear of
    /// both the CJK and the English (~3.5 words/s) worst case.
    pub fn max_chunk_seconds(&self) -> f32 {
        match self {
            EngineKind::NemotronTranscribe => 3600.0,
            EngineKind::Moonshine => 14.0,
            EngineKind::Audio8Asr => 24.0,
            // Native streaming with a constant-memory rolling cache: a file decodes as ONE stream
            // (VAD segmentation would only throw away cross-sentence context). The cap merely
            // bounds a single `transcribe` call's PCM copy.
            EngineKind::Audio8Infinite => 3600.0,
            _ => 28.0,
        }
    }
}

// ---------------------------------------------------------------------------
// Inputs / outputs
// ---------------------------------------------------------------------------

/// Per-call decode options. All optional; defaults reproduce the Python
/// `recognize()` default behavior (greedy, no timestamps, model auto-detects
/// language when multilingual). Fields the resolved engine doesn't honor are
/// silently ignored (Moonshine ignores `language`; Cohere ignores
/// `initial_prompt_text`; etc.).
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct TranscribeOptions {
    /// Instruction for explicitly instruction-trained audio models. This is
    /// deliberately separate from recognition/context bias in initial_prompt_text.
    #[serde(default)]
    pub asr_instruction: Option<String>,
    /// File-only speaker alignment; never inferred by a text cleanup model.
    #[serde(default)]
    pub diarization: bool,
    /// Whisper/NeMo/SenseVoice language hint (`"en"`, `"ru"`, `""` = auto).
    pub language: Option<String>,
    /// Candidate language hints used when `language` is None. Empty means unconstrained auto.
    pub language_candidates: Vec<String>,
    /// Translate the source instead of transcribing it (Whisper prompt mutation /
    /// Canary target-language token). See `translate_target_language`.
    pub translate: bool,
    /// Output language for the translation when `translate` is set. `None`/empty
    /// falls back to English. Whisper can only ever emit English (`<|translate|>`
    /// is English-only), so it ignores a non-English target; NeMo Canary honors
    /// the concrete `<|lang|>` target token and translates any→any.
    pub translate_target_language: Option<String>,
    /// Decoder-bias text — Whisper-only (`supports_initial_prompt`). NEVER set
    /// for Canary/Cohere. Must be sanitized upstream (see context slice).
    pub initial_prompt_text: Option<String>,
    /// Emit `<|t|>` segment timestamps (Whisper) — drops `<|notimestamps|>`.
    pub return_timestamps: bool,
    /// Emit per-word timings via cross-attention DTW (Whisper `*_timestamped`).
    pub return_word_timestamps: bool,
    /// Greedy when 1 (default). Whisper-only beam (`_winstt_beam_size`).
    pub beam_size: u32,
}

/// One word with start/end seconds (cross-attention DTW result).
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct WordResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    pub text: String,
    pub start: f32,
    pub end: f32,
}

/// One `(start_s, end_s, text)` Whisper segment.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Segment {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    pub start: f32,
    pub end: f32,
    pub text: String,
}

/// Full transcription result. Mirrors `TimestampedResult` from `asr.py`.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Transcription {
    pub text: String,
    pub segments: Option<Vec<Segment>>,
    pub words: Option<Vec<WordResult>>,
}

/// One native-streaming update from a cache-aware engine.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct NativeStreamUpdate {
    pub text: String,
    pub is_final: bool,
}

impl NativeStreamUpdate {
    pub fn interim(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            is_final: false,
        }
    }
}

// ---------------------------------------------------------------------------
// The core trait
// ---------------------------------------------------------------------------

/// Unified speech-to-text engine. Every family-specific struct implements this.
///
/// Contract:
/// * `transcribe` takes mono 16 kHz f32 PCM in `[-1, 1]`. Peak-normalize to 0.95
///   happens in the CALLER (`transcription_coordinator`), NOT here — mirroring
///   the single `_peak_normalize` chokepoint in Python. Engines receive
///   already-conditioned audio and must NOT add denoising / pre-emphasis / dither
///   (see memory `project_stt_premodel_conditioning_policy`).
/// * Implementations must be `Send` (loaded engine lives behind a `Mutex` in the
///   coordinator) but need NOT be `Sync` (single inference at a time, guarded by
///   `_infer_lock`).
/// * Engines must be panic-tolerant in the sense that internal allocation failures
///   should return `SttError` where feasible, but the COORDINATOR owns the
///   `catch_unwind` boundary (load-bearing `panic = "unwind"`), so a hard ORT
///   panic is acceptable and recovered upstream.
pub trait Transcriber: Send {
    /// Which decode archetype this engine is (for capability routing / logging).
    fn kind(&self) -> EngineKind;

    /// The HF repo id / alias this engine was loaded from (for cache + logs).
    fn model_name(&self) -> &str;

    /// True once all ORT sessions are created and the tokenizer is parsed.
    fn is_ready(&self) -> bool;

    /// ORT EPs actually active on the primary session (post-fallback). Lets the
    /// coordinator report whether the GPU path engaged.
    fn active_providers(&self) -> &[String];

    /// True iff this loaded export exposes `cross_attentions.*` decoder outputs
    /// (confirmed at load, not just from `EngineKind`).
    fn supports_word_timestamps(&self) -> bool {
        false
    }

    /// Transcribe one utterance. `audio` is mono 16 kHz f32 PCM.
    fn transcribe(&mut self, audio: &[f32], opts: &TranscribeOptions) -> SttResult<Transcription>;

    /// Run a best-effort dummy inference to initialize provider kernels/caches.
    /// Engines can override this when full transcription on synthetic silence is
    /// a poor health check.
    fn warmup(&mut self, audio: &[f32], opts: &TranscribeOptions) -> SttResult<()> {
        self.transcribe(audio, opts).map(|_| ())
    }

    // ── Native-streaming hooks (default = batch-only no-ops) ──────────────────────────────
    // A cache-aware engine (T-One, streaming FastConformer/Zipformer) carries encoder/predictor
    // state across chunks, so the realtime worker can feed only the NEW samples each tick via
    // `stream_accept` instead of re-decoding a growing window. Batch-only engines keep the default
    // window-redecode path. The engine owns chunk buffering/alignment internally.

    /// True iff this engine implements the streaming hooks below (carries cross-chunk state).
    fn supports_native_streaming(&self) -> bool {
        false
    }

    /// Feed the next 16 kHz PCM chunk, advance cached state, return the incremental text so far.
    /// Only valid when `supports_native_streaming()`; default errors.
    fn stream_accept(&mut self, _pcm: &[f32]) -> SttResult<NativeStreamUpdate> {
        Err(SttError::Unsupported(
            "stream_accept on a batch-only engine",
        ))
    }

    /// Flush the streaming tail (drain right-context) and return the final text. Default empty.
    fn stream_finalize(&mut self) -> SttResult<String> {
        Ok(String::new())
    }

    /// Zero all carried streaming state for a new utterance. Default no-op.
    fn stream_reset(&mut self) {}

    /// Release every ORT session (idempotent). Mirrors `BaseAsr.close()` —
    /// nulls sessions + forces drop so the C++ destructors fire before any
    /// subsequent model load on Windows (avoids the DLL-unload race). Rust's
    /// `Drop` handles most of this, but an explicit hook lets the coordinator
    /// unload-before-load during a model swap.
    fn shutdown(&mut self) {}
}

// ---------------------------------------------------------------------------
// Engine construction surface (resolver → load)
// ---------------------------------------------------------------------------

/// Resolved file set for ONE model at ONE quantization. Produced by the resolver
/// (03_stt_engine.md §2). Keys are the logical names each engine's loader looks
/// up (`encoder`, `decoder`, `vocab`, `tokenizer`, `model`, `joiner`, …).
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct ResolvedModel {
    pub files: std::collections::BTreeMap<String, PathBuf>,
    /// The quantization that was actually resolved on disk (after int8-preferred
    /// / DML fallback resolution). The picker badge must check THIS, not the raw
    /// requested quant (memory `project_effective_quantization_bridge`).
    pub effective_quantization: Quantization,
}

/// Everything an engine needs to build its ORT sessions.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct EngineConfig {
    pub model_name: String,
    pub family: String,
    pub kind: EngineKind,
    pub resolved: ResolvedModel,
    /// Final provider list AFTER `resolve_accelerator` + the DML-incompatible
    /// override. `[CPUExecutionProvider]` for the forced-CPU families.
    pub providers: Vec<Accelerator>,
    /// Whether this load needs the Whisper fp16 `ORT_ENABLE_EXTENDED` downgrade
    /// (gated on the whisper family AND fp16 — see 03_stt_engine.md §6.2).
    pub whisper_fp16_workaround: bool,
    /// Load-time language selection for prompt-based streaming models
    /// (`EncDecRNNTBPEModelWithPrompt` / Nemotron-3.5): the engine maps it to the encoder's
    /// `prompt_index` via the model's `prompt_dictionary` metadata. `None` = whole-utterance
    /// auto-detect (`auto_prompt_id`). Ignored by every other engine (they take language
    /// per-transcribe via `TranscribeOptions`).
    pub language: Option<String>,
}

/// Factory: build the right `Transcriber` for a resolved model. Dispatch table in
/// 03_stt_engine.md §3. The Whisper-family arm (`WhisperHf`, covering whisper /
/// lite-whisper / distil-whisper / breeze) is implemented; the remaining family
/// engines (Moonshine / Cohere / NeMo / Kaldi / GigaAM / T-One / Dolphin / SenseVoice)
/// are owned by their respective slices and land as they're ported.
pub fn build_engine(cfg: EngineConfig) -> SttResult<Box<dyn Transcriber>> {
    match cfg.kind {
        EngineKind::NemotronTranscribe => Ok(Box::new(nemotron::NemotronEngine::load(&cfg)?)),
        // Whisper family (whisper / lite-whisper / distil / crisper) — proven via the STT benchmark.
        EngineKind::WhisperHf => Ok(Box::new(whisper::WhisperEngine::load(&cfg)?)),
        // Own engine files not yet ported.
        EngineKind::WhisperOrt => Err(SttError::Unsupported("WhisperOrt engine not yet ported")),
        EngineKind::Moonshine => Ok(Box::new(moonshine::MoonshineEngine::load(&cfg)?)),
        EngineKind::MoonshineStreaming => Ok(Box::new(
            moonshine_streaming::MoonshineStreamingEngine::load(&cfg)?,
        )),
        // All other families dispatch through `families::build_family_engine` (SenseVoice /
        // Dolphin / NeMo {Ctc,Rnnt,Tdt,Aed} / Kaldi / GigaAM / Cohere). Their numerics are
        // drafted but benchmark-gated — the LIVE path only enables a family after it's validated
        // (see `engine_kind_for` whitelist in managers/transcription.rs); the benchmark harness
        // (`stt_decode_bench --catalog`) reaches them directly to drive that validation.
        _ => families::build_family_engine(cfg),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_chunk_seconds_default_is_28() {
        // Whisper (30 s mel wall) and the AED decoders take the 28 s default.
        assert_eq!(EngineKind::WhisperHf.max_chunk_seconds(), 28.0);
        assert_eq!(EngineKind::CohereAsr.max_chunk_seconds(), 28.0);
        assert_eq!(EngineKind::NemoAed.max_chunk_seconds(), 28.0);
    }

    #[test]
    fn max_chunk_seconds_moonshine_override_under_token_budget() {
        // Moonshine's 448-token greedy cap → conservative 14 s; strictly below the default.
        let cap = EngineKind::Moonshine.max_chunk_seconds();
        assert_eq!(cap, 14.0);
        assert!(cap < EngineKind::WhisperHf.max_chunk_seconds());
        // Sanity on the budget arithmetic: 14 s at ~30 tok/s stays under the 446 content-token
        // budget (448 − bos − eos).
        assert!((cap * 30.0) < 446.0);
    }
}
