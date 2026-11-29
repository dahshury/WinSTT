// Pure repo-id + glob resolution: the alias table, repo-id resolution, per-EngineKind file globs,
// and the POSIX glob matcher (resolver sections 1, 2, 3). No I/O, no async.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use super::sidecars::file_quantization;
use crate::winstt::stt::{EngineKind, Quantization};
use globset::{GlobBuilder, GlobMatcher};
use std::sync::LazyLock;

// ---------------------------------------------------------------------------
// 1. Alias / repo-id resolution (resolver.py `model_repos` + the `/`-in-id rule)
// ---------------------------------------------------------------------------

/// onnx-asr's `model_repos` alias table (resolver.py:19-70), ported verbatim. A bare alias
/// (`nemo-parakeet-ctc-0.6b`) maps to a slashed HF repo id; a model that already contains `/`
/// is used verbatim. The VAD / speaker-embedding aliases are included for completeness (the
/// diarization + VAD slices resolve through the same table).
pub const MODEL_REPOS: &[(&str, &str)] = &[
    ("gigaam-v2-ctc", "istupakov/gigaam-v2-onnx"),
    ("gigaam-v2-rnnt", "istupakov/gigaam-v2-onnx"),
    ("gigaam-v3-ctc", "istupakov/gigaam-v3-onnx"),
    ("gigaam-v3-rnnt", "istupakov/gigaam-v3-onnx"),
    ("gigaam-v3-e2e-ctc", "istupakov/gigaam-v3-onnx"),
    ("gigaam-v3-e2e-rnnt", "istupakov/gigaam-v3-onnx"),
    (
        "nemo-fastconformer-ru-ctc",
        "istupakov/stt_ru_fastconformer_hybrid_large_pc_onnx",
    ),
    (
        "nemo-fastconformer-ru-rnnt",
        "istupakov/stt_ru_fastconformer_hybrid_large_pc_onnx",
    ),
    ("nemo-parakeet-ctc-0.6b", "istupakov/parakeet-ctc-0.6b-onnx"),
    (
        "nemo-parakeet-rnnt-0.6b",
        "istupakov/parakeet-rnnt-0.6b-onnx",
    ),
    // DirectML-safe re-export (encoder via dynamo=False); see the nemo-canary-1b-v2 catalog entry.
    ("nemo-canary-1b-v2", "Masterx/canary-1b-v2-onnx"),
    ("whisper-base", "istupakov/whisper-base-onnx"),
    ("moonshine-tiny-ko", "onnx-community/moonshine-tiny-ko-ONNX"),
    ("moonshine-base-ko", "onnx-community/moonshine-base-ko-ONNX"),
    ("moonshine-tiny-uk", "onnx-community/moonshine-tiny-uk-ONNX"),
    ("moonshine-tiny-fr", "onnx-community/moonshine-tiny-fr-ONNX"),
    // DML-safe re-export (decoder attention decomposed + `If`s flattened); byte-identical weights
    // to onnx-community. See the `cohere-transcribe` catalog entry.
    (
        "cohere-transcribe",
        "Masterx/cohere-transcribe-03-2026-ONNX",
    ),
    (
        "dolphin-base-ctc",
        "csukuangfj/sherpa-onnx-dolphin-base-ctc-multi-lang-int8-2025-04-02",
    ),
    (
        "dolphin-small-ctc",
        "csukuangfj/sherpa-onnx-dolphin-small-ctc-multi-lang-int8-2025-04-02",
    ),
    (
        "zipformer-en",
        "csukuangfj/sherpa-onnx-zipformer-en-2023-06-26",
    ),
    (
        "sense-voice-small",
        "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
    ),
    ("silero", "istupakov/silero-vad-onnx"),
    (
        "wespeaker-voxceleb-resnet34-LM",
        "Wespeaker/wespeaker-voxceleb-resnet34-LM",
    ),
];

/// True iff `s` is a well-formed Hugging Face repo-id component (an `owner` or a `name`): non-empty,
/// no path-traversal (`..`), no leading/trailing `/` artifacts, and drawn ONLY from the HF id
/// charset `[A-Za-z0-9._-]`. This is the boundary guard that keeps an untrusted, user-supplied
/// `owner/name` from carrying URL meta-characters or `..` into the fixed HF host URL (SSRF /
/// path-traversal). Mirrors the `[A-Za-z0-9._\-/]` repo-id charset, applied per slash-split component.
fn is_valid_hf_repo_component(s: &str) -> bool {
    if s.is_empty() || s.contains("..") {
        return false;
    }
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Map a catalog id / bare alias to a `(owner, name)` HF repo pair. A model id that already
/// contains `/` is split as-is (`onnx-community/whisper-tiny` → `("onnx-community", "whisper-tiny")`);
/// a bare id is resolved through THREE sources, in order:
///   1. the WinSTT catalog (`catalog::find(id).onnx_model_name`) — the authoritative id→repo map the
///      engine-load path already uses (`transcription.rs` builds `ResolveRequest { model_id:
///      entry.onnx_model_name, .. }`). The catalog ships bare ids like `tiny` / `crisper-whisper` /
///      `nemo-canary-1b-flash` whose real HF repo (`onnx-community/whisper-tiny`, …) lives ONLY in
///      `onnx_model_name`, NOT in `MODEL_REPOS`. Without this lookup the per-quant DownloadManager
///      and the cache probe both passed the bare catalog id straight here, got `None`, and silently
///      settled the download as cancelled (badge cleared → "download does nothing / resets to
///      nothing / stuck at 0%") while the model showed "Not downloaded" even when fully cached.
///   2. the `MODEL_REPOS` onnx-asr alias table (Moonshine/NeMo/GigaAM/… aliases the catalog stores
///      verbatim in `onnx_model_name`, so step 1 already covers catalog rows; this remains for any
///      off-catalog alias callers).
///   3. `None` — caller treats it as a local-dir custom model or errors.
///
/// The catalog's `onnx_model_name` is itself either a slashed repo (Whisper/Cohere/Sense/Vosk) or a
/// `MODEL_REPOS` alias (Moonshine/NeMo/GigaAM), so we recurse through it once: a slash splits
/// directly, an alias falls to step 2. The single-level guard (`!= model`) prevents any self-loop.
/// Per-(model, quant) repo override: a specific precision that lives in a DIFFERENT repo than the
/// model's default `onnx_model_name`. Keyed by BOTH the catalog id (cache-probe path) and the
/// `onnx_model_name` (engine-load path). A model/quant not listed here is unaffected —
/// `resolve_repo_for_quant` == `resolve_repo` for everything else.
///
/// The `cohere-transcribe` int8 entries predate the full repoint of that model to Masterx (the
/// DML-safe re-export) and now resolve to the same repo as the default — kept because the
/// onnx-community id → Masterx mapping still redirects anyone loading the fused repo by name to the
/// DML-safe copy, and they keep the override machinery exercised.
const QUANT_REPO_OVERRIDES: &[(&str, Quantization, &str)] = &[
    (
        "cohere-transcribe",
        Quantization::Int8,
        "Masterx/cohere-transcribe-03-2026-ONNX",
    ),
    (
        "onnx-community/cohere-transcribe-03-2026-ONNX",
        Quantization::Int8,
        "Masterx/cohere-transcribe-03-2026-ONNX",
    ),
    // Streaming parakeet-unified fp16 tiers (2026-07-12): the sherpa maintainer publishes fp32
    // and int8 as SEPARATE repos with no fp16; these Masterx repos carry the fp16 conversion of
    // each fp32 repo's encoder/decoder/joiner + tokens.txt (all tier files resolve from the
    // override repo). Keyed by BOTH the catalog id and the csukuangfj2 repo id (the engine-load
    // path resolves by onnx_model_name).
    (
        "streaming-parakeet-unified-en-240ms",
        Quantization::Fp16,
        "Masterx/sherpa-onnx-nemo-parakeet-unified-en-0.6b-streaming-240ms-fp16",
    ),
    (
        "csukuangfj2/sherpa-onnx-nemo-parakeet-unified-en-0.6b-streaming-240ms",
        Quantization::Fp16,
        "Masterx/sherpa-onnx-nemo-parakeet-unified-en-0.6b-streaming-240ms-fp16",
    ),
    (
        "streaming-parakeet-unified-en-560ms",
        Quantization::Fp16,
        "Masterx/sherpa-onnx-nemo-parakeet-unified-en-0.6b-streaming-560ms-fp16",
    ),
    (
        "csukuangfj2/sherpa-onnx-nemo-parakeet-unified-en-0.6b-streaming-560ms",
        Quantization::Fp16,
        "Masterx/sherpa-onnx-nemo-parakeet-unified-en-0.6b-streaming-560ms-fp16",
    ),
    (
        "streaming-parakeet-unified-en-1120ms",
        Quantization::Fp16,
        "Masterx/sherpa-onnx-nemo-parakeet-unified-en-0.6b-streaming-1120ms-fp16",
    ),
    (
        "csukuangfj2/sherpa-onnx-nemo-parakeet-unified-en-0.6b-streaming-1120ms",
        Quantization::Fp16,
        "Masterx/sherpa-onnx-nemo-parakeet-unified-en-0.6b-streaming-1120ms-fp16",
    ),
];

/// Like `resolve_repo`, but applies the per-quant repo override first (see `QUANT_REPO_OVERRIDES`).
/// Every resolution site that knows the target quantization uses this so a per-precision repo split is
/// honored consistently across download, offline-cache resolve, and the picker's cache probe.
pub fn resolve_repo_for_quant(model: &str, quant: Quantization) -> Option<(String, String)> {
    if let Some((_, _, repo)) = QUANT_REPO_OVERRIDES
        .iter()
        .find(|(m, q, _)| *m == model && *q == quant)
    {
        return resolve_repo(repo);
    }
    resolve_repo(model)
}

pub fn resolve_repo(model: &str) -> Option<(String, String)> {
    if let Some((owner, name)) = model.split_once('/') {
        // SSRF / path-traversal guard: a slashed id is taken verbatim and later
        // interpolated into the fixed HF host URL (e.g. hf-hub `client.model(owner, name)`
        // and `https://huggingface.co/api/models/{owner}/{name}` in http_meta.rs). Reject any
        // owner/name that isn't a well-formed HF id BEFORE it can reach a URL. A real HF repo id
        // only ever uses `[A-Za-z0-9._-]` per component and never contains `..`.
        if !is_valid_hf_repo_component(owner) || !is_valid_hf_repo_component(name) {
            return None;
        }
        return Some((owner.to_string(), name.to_string()));
    }
    // 1. Catalog id → real repo / alias (the engine-load path's source of truth).
    if let Some(entry) = crate::winstt::catalog::find(model) {
        let onnx = entry.onnx_model_name;
        if onnx != model {
            if let Some((owner, name)) = onnx.split_once('/') {
                return Some((owner.to_string(), name.to_string()));
            }
            // onnx_model_name is a bare alias (Moonshine/NeMo/GigaAM) → resolve it via MODEL_REPOS.
            if let Some(repo) = MODEL_REPOS
                .iter()
                .find(|(alias, _)| *alias == onnx)
                .map(|(_, r)| *r)
            {
                let (owner, name) = repo.split_once('/')?;
                return Some((owner.to_string(), name.to_string()));
            }
        }
    }
    // 2. Bare onnx-asr alias not on the catalog.
    let repo = MODEL_REPOS
        .iter()
        .find(|(alias, _)| *alias == model)
        .map(|(_, r)| *r)?;
    let (owner, name) = repo.split_once('/')?;
    Some((owner.to_string(), name.to_string()))
}

// ---------------------------------------------------------------------------
// 2. Per-EngineKind file globs (resolver.py model_base + models/*.py `_get_model_files`)
// ---------------------------------------------------------------------------

/// A logical file requirement: the key the engine loader looks up + the quant-suffixed glob.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileGlob {
    pub key: &'static str,
    /// POSIX glob with `/` separators (NEVER a host `Path` — the Windows backslash bug). May start
    /// with `**/` (recurse any depth) or `*/` (one dir level), and uses `?` (single char) as the
    /// quant-separator wildcard so `?int8` matches BOTH `_int8` and `.int8`.
    pub glob: String,
    /// When `true`, a zero-match for this glob is NOT an error — the file is skipped (used for the
    /// Cohere `decoder_dyn` CPU-fallback graph, which older exports don't ship). A required glob
    /// (the default) that matches nothing is a hard resolve error.
    pub optional: bool,
}

/// Build the quant suffix the way every `_get_model_files` does: `"?" + quant` when a quant is set,
/// else `""`. The leading `?` is a single-char glob that matches the `_` (onnx-community) or `.`
/// (Kaldi/sherpa) separator that precedes the quant tag. `Quantization::Default` → no suffix.
pub(crate) fn quant_suffix(quant: Quantization) -> String {
    match quant {
        Quantization::Default => String::new(),
        q => format!("?{}", q.suffix()),
    }
}

fn granite_quant_dir(quant: Quantization) -> &'static str {
    match quant {
        Quantization::Default => "fp32",
        Quantization::Int8 => "int8",
        Quantization::Fp16w => "fp16w",
        _ => quant.suffix(),
    }
}

/// The logical file globs for one engine kind at one quantization. Ported one-for-one from each
/// family's `_get_model_files` (spec §2.2 table; cross-checked against the onnx-asr source).
/// `config.json` / `config.yaml` are ALWAYS added by `download_set()` so they aren't listed here.
///
/// `model_id` is threaded through so the Kaldi arm can pick the right LAYOUT: Vosk packs nest the
/// graphs one dir down (`am/encoder.onnx` + `lang/tokens.txt`), while icefall / sherpa-onnx
/// zipformer packs ship them at the repo ROOT with an epoch-suffixed name
/// (`encoder-epoch-99-avg-1.onnx` …). This mirrors onnx-asr's `IcefallZipformer._get_model_files`
/// override of `KaldiTransducer._get_model_files` (models/kaldi.py L110-118 vs L39-47).
pub fn file_globs(model_id: &str, kind: EngineKind, quant: Quantization) -> Vec<FileGlob> {
    let s = quant_suffix(quant);
    let g = |key: &'static str, glob: String| FileGlob {
        key,
        glob,
        optional: false,
    };
    let go = |key: &'static str, glob: String| FileGlob {
        key,
        glob,
        optional: true,
    };
    match kind {
        EngineKind::NemotronTranscribe => vec![
            g(
                "decoder",
                "NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-AD-IQ4_NL.gguf".into(),
            ),
            g(
                "encoder",
                "NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-Encoder-F16.gguf".into(),
            ),
            go("license", "LICENSE".into()),
        ],
        EngineKind::WhisperHf => vec![
            g("encoder", format!("**/encoder_model{s}.onnx")),
            g("decoder", format!("**/decoder_model_merged{s}.onnx")),
            g("vocab", "vocab.json".into()),
            g("added_tokens", "added_tokens.json".into()),
        ],
        EngineKind::WhisperOrt => vec![
            // whisper-base-ort layout: encoder/decoder + vocab.json/added_tokens.json (_ort.py).
            g("encoder", format!("**/encoder_model{s}.onnx")),
            g("decoder", format!("**/decoder_model_merged{s}.onnx")),
            g("vocab", "vocab.json".into()),
            g("added_tokens", "added_tokens.json".into()),
        ],
        EngineKind::Moonshine => vec![
            g("encoder", format!("**/encoder_model{s}.onnx")),
            g("decoder", format!("**/decoder_model{s}.onnx")),
            g(
                "decoder_with_past",
                format!("**/decoder_with_past_model{s}.onnx"),
            ),
            g("tokenizer", "tokenizer.json".into()),
            g("tokenizer_config", "tokenizer_config.json".into()),
        ],
        // Masterx/moonshine-streaming-*-ONNX (flat root). The frontend is one fp32 graph shared by
        // every tier (it is ~3% of the model and its state carry must stay exact); the four
        // transformer graphs carry the quant suffix.
        EngineKind::MoonshineStreaming => vec![
            g("frontend", "frontend.onnx".into()),
            g("encoder", format!("encoder{s}.onnx")),
            g("adapter", format!("adapter{s}.onnx")),
            g("cross_kv", format!("cross_kv{s}.onnx")),
            g("decoder_kv", format!("decoder_kv{s}.onnx")),
            g("streaming_config", "streaming_config.json".into()),
            g("tokenizer", "tokenizer.json".into()),
            g("tokenizer_config", "tokenizer_config.json".into()),
        ],
        EngineKind::CohereAsr => vec![
            g("encoder", format!("**/encoder_model{s}.onnx")),
            g("decoder", format!("**/decoder_model_merged{s}.onnx")),
            // CPU-fallback decoder (growing-self KV — faster than the DML-static graph on the CPU EP).
            // Optional: legacy Cohere exports ship only the single decoder.
            go(
                "decoder_dyn",
                format!("**/decoder_model_merged{s}_dyn.onnx"),
            ),
            g("tokenizer", "tokenizer.json".into()),
            g("tokenizer_config", "tokenizer_config.json".into()),
        ],
        EngineKind::GraniteSpeechAr => {
            let d = granite_quant_dir(quant);
            vec![
                g("encoder", format!("{d}/encoder.onnx")),
                g("prompt_encode", format!("{d}/prompt_encode.onnx")),
                g("decode_step", format!("{d}/decode_step.onnx")),
                g("embed_tokens", format!("{d}/embed_tokens.onnx")),
                g("tokenizer", "tokenizer.json".into()),
                g("tokenizer_config", "tokenizer_config.json".into()),
                g("preprocessor_config", "preprocessor_config.json".into()),
                g("chat_template", "chat_template.jinja".into()),
            ]
        }
        EngineKind::GraniteSpeechNar => {
            let d = granite_quant_dir(quant);
            vec![
                g("encoder", format!("{d}/encoder.onnx")),
                g("editor", format!("{d}/editor.onnx")),
                g("embed_tokens", format!("{d}/embed_tokens.onnx")),
                g("tokenizer", "tokenizer.json".into()),
                g("tokenizer_config", "tokenizer_config.json".into()),
                g("preprocessor_config", "preprocessor_config.json".into()),
            ]
        }
        EngineKind::Qwen3Asr => vec![
            // andrewleech/qwen3-asr-*-onnx ships at the repo ROOT. The quant suffix (`?int4`) uses
            // the `.` separator (`encoder.int4.onnx`, `decoder_weights.int4.data`); `embed_tokens.bin`
            // is a single fp16 table shared across precisions, so it carries NO suffix.
            g("encoder", format!("encoder{s}.onnx")),
            g("decoder_init", format!("decoder_init{s}.onnx")),
            g("decoder_step", format!("decoder_step{s}.onnx")),
            // Shared external-data blob for BOTH decoder graphs. Not a `<stem>.onnx_data` sidecar, so
            // the automatic sidecar sweep won't find it — it MUST be an explicit logical-key file.
            g("decoder_weights", format!("decoder_weights{s}.data")),
            g("embed_tokens", "embed_tokens.bin".into()),
            g("tokenizer", "tokenizer.json".into()),
            g("tokenizer_config", "tokenizer_config.json".into()),
        ],
        EngineKind::Audio8Asr => {
            // Edge0/Audio8-ASR-0.1B-onnx-runtime ships everything under `model_bundle/` with the
            // `_` quant separator (`lm_cache_prefill_int8.onnx`). The int8/int4 LM graphs carry
            // `<stem>.onnx.data` external-data sidecars, which the automatic sidecar sweep
            // resolves — only the graphs themselves need logical keys.
            //
            // The audio tower is quantized INDEPENDENTLY of the LM: the bundle ships fp32 and int8
            // towers only, so the int4 tier reuses the int8 tower (there is no `audio_hidden_int4`).
            // Hence the tower glob is derived from the tier, not from the shared `{s}` suffix.
            let tower = match quant {
                Quantization::Default => "audio_hidden.onnx".to_string(),
                _ => "audio_hidden_int8.onnx".to_string(),
            };
            vec![
                g("audio_tower", format!("model_bundle/{tower}")),
                g(
                    "lm_prefill",
                    format!("model_bundle/lm_cache_prefill{s}.onnx"),
                ),
                g("lm_decode", format!("model_bundle/lm_cache_decode{s}.onnx")),
                // Host-side weights the bundle keeps OUTSIDE ONNX: the fp32 token-embedding table
                // (`[vocab, 512]`) the decode loop looks rows up from, and the MLP adapter
                // (LayerNorm + Linear 1024→512) applied to the tower's hidden states. Both are
                // shared across precisions → no quant suffix.
                g(
                    "embed_tokens",
                    "model_bundle/weights/token_embedding.npy".into(),
                ),
                g(
                    "audio_projector",
                    "model_bundle/weights/audio_projector.npz".into(),
                ),
                g("tokenizer", "model_bundle/tokenizer.json".into()),
                g(
                    "tokenizer_config",
                    "model_bundle/tokenizer_config.json".into(),
                ),
                // Prompt scaffold token ids + the adapter's merge factor / hop length live here,
                // NOT in the repo-root `config.json` that `download_set()` adds automatically.
                g("bundle_metadata", "model_bundle/metadata.json".into()),
            ]
        }
        EngineKind::ArkAsr => {
            // ark-asr-*-onnx ships FLAT at the repo root with literal file names — no `?quant`
            // suffix anywhere. Only the LM has more than one precision: the upstream 0.6B publishes
            // int8 alone, while our 3B re-export additionally carries a weight-only int4
            // (MatMulNBits) LM, which is both smaller and faster on CPU. The encoder stays int8 in
            // every tier (it is convolution-heavy, so there is no MatMul weight to 4-bit).
            // `int8g` selects the GROWING-cache LM: `past_* -> present_*` instead of a fixed
            // buffer re-fed every token, so attention costs O(actual length) and the engine can
            // keep the KV device-resident. Same weights, different decode contract — the engine
            // detects which it got from the graph's input names.
            let lm = match quant {
                Quantization::Int4 => "llm_kv_cpu_fp32_int4.onnx",
                Quantization::Int8g => "llm_kv_growing_int8.onnx",
                _ => "llm_kv_cpu_fp32_int8.onnx",
            };
            vec![
                g("audio_encoder", "audio_encoder_whisper_int8.onnx".into()),
                g("audio_adapter", "audio_encoder_adapter_int8.onnx".into()),
                // ONE graph serves prefill AND decode (unlike the Audio8-ASR bundle's pair).
                g("lm", lm.into()),
                // The raw `[vocab, hidden]` embedding table. NOT a `<stem>.onnx_data` sidecar, so
                // the automatic sweep would never fetch it — it must be an explicit logical key or
                // a download would complete without the embeddings and fail at load.
                //
                // BOTH spellings are optional because a bundle ships exactly ONE of them: upstream
                // uses fp32, our re-export uses fp16 (half the download, and the engine downcasts
                // to f16 on load regardless, so nothing is lost). `ArkAsrEngine::load` requires
                // exactly one to have resolved. Marking them optional costs the cache badge
                // nothing — `required_onnx_globs` only counts `.onnx` graphs.
                go("embed_tokens", "embedding_fp32.data".into()),
                go("embed_tokens_fp16", "embedding_fp16.data".into()),
                g("runtime_manifest", "runtime_manifest.json".into()),
                g("tokenizer", "tokenizer.json".into()),
                g("tokenizer_config", "tokenizer_config.json".into()),
            ]
        }
        EngineKind::Audio8Infinite => vec![
            // Masterx/Audio8-ASR-Infinite-ONNX ships flat at the repo root with the `_` quant
            // separator (`decoder_int4.onnx`); each graph's weights sit in a `<stem>.onnx.data`
            // sidecar the automatic sweep resolves. The host tables are precision-independent:
            // the raw bf16 token-embedding table, the per-layer delay-modulation scales, and the
            // streaming geometry/clock/special ids the engine is driven by.
            g("encoder", format!("audio_encoder{s}.onnx")),
            g("decoder", format!("decoder{s}.onnx")),
            g("embed_tokens", "embed_tokens.bf16".into()),
            g("ada_scale", "ada_scale.f32".into()),
            g("runtime", "runtime.json".into()),
            g("tokenizer", "tokenizer.json".into()),
            g("tokenizer_config", "tokenizer_config.json".into()),
        ],
        EngineKind::VibeVoiceAsr => vec![
            // Masterx/vibevoice-asr-bitnet-onnx ships at the repo ROOT with the qwen3 layout
            // (`.` quant separator, shared decoder external-data blob, suffix-less fp16 embed
            // table). `audio_encoder`'s external data is a `<stem>.onnx_data` sidecar, so the
            // automatic sidecar sweep resolves it — no explicit key needed.
            g("audio_encoder", format!("audio_encoder{s}.onnx")),
            g("decoder_init", format!("decoder_init{s}.onnx")),
            g("decoder_step", format!("decoder_step{s}.onnx")),
            // Shared external-data blob for BOTH decoder graphs (same transformer weights —
            // per-graph blobs would double the download). Explicit key: not a `.onnx_data`
            // sidecar, the automatic sweep won't find it.
            g("decoder_weights", format!("decoder_weights{s}.data")),
            g("embed_tokens", "embed_tokens.bin".into()),
            g("tokenizer", "tokenizer.json".into()),
            g("tokenizer_config", "tokenizer_config.json".into()),
        ],
        EngineKind::NemoCtc => vec![
            g("model", format!("model{s}.onnx")),
            g("vocab", "vocab.txt".into()),
        ],
        EngineKind::NemoRnnt | EngineKind::NemoTdt => vec![
            // TDT's fp16 tier is uniform — it runs all-DML at float precisions (measured
            // 2026-07-11 on the v3 graph Parakeet Ultra reuses: fp16 all-DML 231 ms vs fp32
            // 459 ms, transcripts byte-identical). No fp16 tier exists for the v1 rnnt export
            // (fp16 garbage on the DML EP). Parakeet Redux's only tier is `int4` (ternary
            // encoder as 4-bit MatMulNBits) under the same file names.
            g("encoder", format!("encoder-model{s}.onnx")),
            g("decoder_joint", format!("decoder_joint-model{s}.onnx")),
            g("vocab", "vocab.txt".into()),
        ],
        EngineKind::NemoAed => {
            // fp16 tier is MIXED-precision: canary's decode sessions are CPU-pinned (growing
            // self-KV would re-fuse per token on DML — see canary.rs::load), and fp16 on the
            // CPU EP is slower than fp32 — so fp16 resolves the fp32 decoder artifacts
            // alongside the fp16 (DML) encoder.
            let dec_s = if quant == Quantization::Fp16 {
                String::new()
            } else {
                s.clone()
            };
            vec![
                g("encoder", format!("encoder-model{s}.onnx")),
                g("decoder", format!("decoder-model{dec_s}.onnx")),
                // KV fast-path artifacts (Masterx re-exports): cross-attn K/V hoist + true-KV-cache
                // step decoder. Optional — istupakov-era caches don't ship them; the engine falls
                // back to the legacy decoder_mems loop.
                go("cross_kv", format!("cross-kv-model{dec_s}.onnx")),
                go("decoder_kv", format!("decoder-kv-model{dec_s}.onnx")),
                g("vocab", "vocab.txt".into()),
            ]
        }
        EngineKind::KaldiTransducer => {
            // onnx-asr splits the Kaldi transducer file set by repo layout (models/kaldi.py):
            //   * `KaldiTransducer` (Vosk) nests one dir down: `*/encoder{?q}.onnx`, `*/tokens.txt`.
            //   * `IcefallZipformer` (sherpa-onnx / icefall zipformer) ships at the ROOT with an
            //     epoch suffix: `encoder-*{?q}.onnx`, `decoder-*{?q}.onnx`, `joiner-*{?q}.onnx`,
            //     `tokens.txt`.
            // We select on the model id the catalog uses (`zipformer-en`, `icefall-zipformer`).
            let id = model_id.to_ascii_lowercase();
            if id.contains("zipformer") || id.contains("icefall") {
                vec![
                    g("encoder", format!("encoder-*{s}.onnx")),
                    g("decoder", format!("decoder-*{s}.onnx")),
                    g("joiner", format!("joiner-*{s}.onnx")),
                    g("vocab", "tokens.txt".into()),
                ]
            } else {
                vec![
                    g("encoder", format!("*/encoder{s}.onnx")),
                    g("decoder", format!("*/decoder{s}.onnx")),
                    g("joiner", format!("*/joiner{s}.onnx")),
                    g("vocab", "*/tokens.txt".into()),
                ]
            }
        }
        EngineKind::KaldiCtc => vec![
            // icefall zipformer CTC single-graph export (Muno459/zipformer_p-arabic-v2):
            // flat root `zipformer_*{?q}.onnx` + `tokens.txt`. The default-quant glob also
            // matches the `.int8` sibling — disambiguated by `pick_kaldi_tiebreak`.
            g("model", format!("zipformer*{s}.onnx")),
            g("vocab", "tokens.txt".into()),
        ],
        EngineKind::GigaamCtc => vec![
            // GigaAM v3 e2e ctc: flat root, `v3_e2e_ctc{sfx}.onnx` (gigaam.py:144). The `v?_` glob
            // also covers v2 (`v2_ctc.onnx`); we use the e2e form the catalog ships.
            g("model", format!("v3_e2e_ctc{s}.onnx")),
            g("vocab", "v3_e2e_ctc_vocab.txt".into()),
        ],
        EngineKind::GigaamRnnt => vec![
            g("encoder", format!("v3_e2e_rnnt_encoder{s}.onnx")),
            g("decoder", format!("v3_e2e_rnnt_decoder{s}.onnx")),
            g("joint", format!("v3_e2e_rnnt_joint{s}.onnx")),
            g("vocab", "v3_e2e_rnnt_vocab.txt".into()),
        ],
        EngineKind::ToneCtc => vec![
            // T-One single-graph streaming CTC (models/tone.py): flat `model{sfx}.onnx` only.
            // T-One has NO tokens.txt — its vocabulary lives in `config.json`
            // (decoder_params.vocabulary), which `download_set()` auto-resolves into the
            // "config" key. `_get_model_files` returns just `{"model": "model{?quant}.onnx"}`.
            g("model", format!("model{s}.onnx")),
        ],
        EngineKind::DolphinCtc | EngineKind::SenseVoiceCtc => vec![
            // Both ship a flat root `model{?quant}.onnx` + `tokens.txt` (dolphin.py / sense_voice.py).
            g("model", format!("model{s}.onnx")),
            g("vocab", "tokens.txt".into()),
        ],
        // sherpa-format streaming packs (driven by WinSTT native ORT streaming engines):
        EngineKind::NemoCtcStreaming => vec![
            // streaming NeMo FastConformer CTC: flat `model{?q}.onnx` + `tokens.txt`.
            g("model", format!("model{s}.onnx")),
            g("vocab", "tokens.txt".into()),
        ],
        EngineKind::NemoRnntStreaming => vec![
            // streaming NeMo RNN-T: flat encoder/decoder/joiner + `tokens.txt`.
            g("encoder", format!("encoder{s}.onnx")),
            g("decoder", format!("decoder{s}.onnx")),
            g("joiner", format!("joiner{s}.onnx")),
            g("vocab", "tokens.txt".into()),
        ],
        EngineKind::KaldiTransducerStreaming => vec![
            // streaming Zipformer2 publishes left-64 and left-128 graph sets in the same repo.
            // Pick left-128 deterministically so the loose epoch glob does not resolve ambiguously.
            g("encoder", format!("encoder-*chunk-16-left-128{s}.onnx")),
            g("decoder", format!("decoder-*chunk-16-left-128{s}.onnx")),
            g("joiner", format!("joiner-*chunk-16-left-128{s}.onnx")),
            g("vocab", "tokens.txt".into()),
        ],
    }
}

/// Resolve a set of glob matches to ONE path, applying a Kaldi-scoped tie-break.
///
/// The icefall/zipformer root globs (`encoder-*{?q}.onnx`) are intentionally loose so they catch
/// the epoch-suffixed name (`encoder-epoch-99-avg-1.onnx`). But for the DEFAULT (unsuffixed) quant
/// the `*` after `encoder-` ALSO spans the `.int8` / `.fp16` separator, so a repo that ships both
/// precisions yields >1 match (`encoder-epoch-99-avg-1.onnx` AND `encoder-epoch-99-avg-1.int8.onnx`).
/// The resolver normally errors on >1 match; for Kaldi we instead pick the file whose stem carries
/// NO recognised quant tag (the shortest stem — the default export). For a NON-Kaldi kind, or when
/// a single match exists, behaviour is unchanged (0 = caller's not-found error, >1 = error).
///
/// `matches` are POSIX repo paths. Returns `Ok(Some(path))` for a unique/resolved match, `Ok(None)`
/// for zero matches (caller raises the family-specific "missing" error), and `Err(())` only when
/// the tie-break could not disambiguate (>1 match that are all untagged, or a non-Kaldi >1).
pub(crate) fn pick_kaldi_tiebreak<'a>(
    kind: EngineKind,
    matches: &[&'a String],
) -> Result<Option<&'a String>, ()> {
    match matches.len() {
        0 => Ok(None),
        1 => Ok(Some(matches[0])),
        _ if matches!(
            kind,
            EngineKind::KaldiTransducer
                | EngineKind::KaldiTransducerStreaming
                | EngineKind::KaldiCtc
        ) =>
        {
            // Keep only the matches with NO quant tag on the `.onnx` stem (the default export).
            // `tokens.txt` (vocab) never has a tag, so this only ever fires on the graph globs.
            let untagged: Vec<&&'a String> = matches
                .iter()
                .filter(|p| {
                    let fname: &str = p.rsplit('/').next().unwrap_or(p.as_str());
                    file_quantization(fname) == Quantization::Default
                })
                .collect();
            match untagged.len() {
                1 => Ok(Some(untagged[0])),
                _ => Err(()), // 0 (all tagged) or >1 (ambiguous) → can't disambiguate.
            }
        }
        _ => Err(()), // non-Kaldi: >1 match is genuinely ambiguous → error.
    }
}

// ---------------------------------------------------------------------------
// 3. POSIX glob matching (forward-slash; `**` / `*` / `?` semantics)
// ---------------------------------------------------------------------------

static GLOB_MATCHER_CACHE: LazyLock<Mutex<HashMap<String, Option<Arc<GlobMatcher>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Match a POSIX repo path against one of our `_get_model_files` globs. Semantics mirror Python's
/// `pathlib.Path.glob` as onnx-asr uses it:
///   * `**` matches any number of path segments (including zero);
///   * `*`  matches within a single segment (not across `/`);
///   * `?`  matches exactly one character (the quant-separator wildcard);
///   * everything else is literal.
///
/// `path` MUST be a forward-slash POSIX path (an HF repo path is always POSIX). We normalise any
/// stray backslash to `/` defensively so a Windows-side comparison can't silently miss.
pub fn glob_match(glob: &str, path: &str) -> bool {
    let path = path.replace('\\', "/");
    compiled_glob_matcher(glob).is_some_and(|matcher| matcher.is_match(path.as_str()))
}

fn compiled_glob_matcher(glob: &str) -> Option<Arc<GlobMatcher>> {
    // `**` — matches any number of segments. Two forms: `**/rest` and trailing `**`.
    let pattern = globset_pattern(glob);
    let mut cache = GLOB_MATCHER_CACHE.lock().ok()?;
    if let Some(cached) = cache.get(&pattern) {
        return cached.clone();
    }

    let matcher = GlobBuilder::new(&pattern)
        .literal_separator(true)
        .backslash_escape(true)
        .build()
        .ok()
        .map(|glob| Arc::new(glob.compile_matcher()));
    cache.insert(pattern, matcher.clone());
    matcher
}

fn globset_pattern(glob: &str) -> String {
    let mut pattern = String::with_capacity(glob.len());
    for ch in glob.chars() {
        match ch {
            '*' | '?' | '/' => pattern.push(ch),
            '[' | ']' | '{' | '}' | '\\' => {
                pattern.push('\\');
                pattern.push(ch);
            }
            _ => pattern.push(ch),
        }
    }
    pattern
}
