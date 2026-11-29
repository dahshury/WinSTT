// WinSTT module tree for the Rust/Tauri app.
//
// Modules here are the active Rust paths.
// They stay grouped by dependency tier so build failures point at the owning
// layer.

// ───────────────────────── pure-logic (no new deps) ─────────────────────────

/// WinSTT's full nested settings tree (9 tabs) as a specta-typed struct.
pub mod settings_schema;

/// Canonical backend event names (`namespace:kebab` consts) — a leaf module so
/// every layer emits through it without importing the command layer.
pub mod event_names;
pub mod gpu;

/// Pure per-app LLM profile matching and effective-settings projection.
pub mod app_profiles;

/// Revisioned STT model acquisition + activation lifecycle registry.
pub mod model_lifecycle;
/// First-run wizard gate flags (onboarding active / model setup required).
pub mod onboarding_state;
/// Secret-at-rest seal/open (`enc:v1:` envelope) for the three secret settings
/// (`llm.openrouterApiKey` + the two `integrations.*.apiKey`):
/// `settings_patch` seals on write, `read_settings` opens on read so every
/// internal consumer (LLM / cloud-STT / verify) and the renderer see plaintext.
pub mod secret_storage;
/// CORE settings persistence service: on-disk store I/O + secret seal/open/mask +
/// cross-field normalization + seed/migrate. Both the `commands` route layer and the
/// `managers` service layer depend DOWNWARD on this for settings reads (it never
/// reaches back up into commands/managers).
pub mod settings_store;
/// Settings-tree validation + per-field salvage (pure logic).
pub mod settings_validation;
/// `SttEvents` — the typed `stt:*` lifecycle/level event emitters.
pub mod stt_events;

/// Full 65-model STT catalog + quant/EP auto-policy (pure data + string logic).
pub mod catalog;
/// The RICH editorial catalog (embedded catalog_data.json → CatalogModelInfo + ModelStateEntry
/// + ModelsWithState) the detached picker renders. Pure data; no commands. Consumed by commands::stt::stt_list_models
///   and commands::runtime::stt_list_models_with_state.
pub mod catalog_data;

/// Shared in-flight request cancel registry (cloud STT / LLM / TTS).
pub mod cancel_registry;

/// Generic context term extraction (proper nouns + code identifiers from the
/// Tier-1 snapshot) feeding the session vocabulary-biasing path. Pure string logic.
pub mod context_terms;

/// Cleanup service: FS deletion, HF-cache scan, OS cleanup-script staging, and the
/// model-uninstall settings patch behind the `remove_*` cleanup commands.
pub mod cleanup;
/// Windows microphone privacy consent-store probe + Settings deep link.
pub mod microphone_privacy;

/// Shared `std::sync::Mutex` poison-recovery idiom (`MutexExt::lock_recover`).
pub mod sync_ext;

/// Shared audio conditioning for batch STT and streaming wakeword detection.
pub mod audio_conditioning;

/// Event-driven audio device hotplug watcher. Uses native OS notifications when
/// available and keeps renderer device selectors in sync without polling.
pub mod audio_device_watcher;

/// Shared single-flight + warm-state tracking for heavyweight model lifecycles.
pub mod model_swap;
/// Out-of-process hard-exit cleanup for loopback Ollama models WinSTT loaded.
pub mod model_watchdog;

/// Per-provider cloud latency/outcome aggregates (`[cloud-metrics]` log lines +
/// the `diag_cloud_metrics` snapshot command).
pub mod cloud_metrics;

/// Local-only operational issue timeline for user-visible diagnostics and support bundles.
pub mod observability;

/// RealtimeSTT-faithful preview stabilizer + committed-watermark accumulator.
pub mod realtime_stabilizer;

/// Deterministic snippet / text-expansion engine (fuzzy trigger→expansion with
/// Jaro-Winkler + double-metaphone gates). Applied as the LAST post-processing step before paste.
pub mod snippets;

// ───────────────────────── reqwest / windows-feature ─────────────────────────
/// Shared pooled `reqwest::Client`s for every cloud API surface (STT/TTS/verify).
pub mod net;

/// Cloud STT: reqwest multipart to OpenAI/ElevenLabs.
pub mod cloud_stt;
/// Context-awareness: winstt-context.exe sidecar wrapper + deny-list.
pub mod context;
/// Shared HTTP asset transfers (Range resume, pause/cancel, progress, speed, ETA).
pub mod downloads;
/// System-audio ducking via per-session ISimpleAudioVolume (graduated 0-100%),
/// with crash-safe restore (worker-serialized COM, watchdog, on-disk journal).
pub mod ducking;
/// Masked-LM (mmBERT) dictionary corrector — the NON-LLM dictation fallback (context-aware vocab
/// snapping when LLM cleanup is off). Model downloads on demand.
pub mod encoder_dict;
/// All-Rust LLM post-processing: prompt composition + Ollama NDJSON streaming + CoT salvage.
pub mod llm;
/// Direct Ollama HTTP client used by the LLM manager.
pub mod ollama_client;
// ───────────────────────── heavy ONNX crates ─────────────────────────
/// Speaker diarization for Listen mode: NVIDIA Nemotron-3-Diarization (streaming
/// Sortformer with an arrival-order speaker cache, up to 8 speakers).
pub mod diarize;
/// Unified ONNX-on-`ort` STT engine: Transcriber trait + per-family engines.
pub mod stt;
/// Local Kokoro (in-process, on our ort) + cloud ElevenLabs TTS.
pub mod tts;
/// sherpa-onnx KWS wake word (open-vocabulary, offline).
pub mod wakeword;

// ───────────────────────── Advanced subsystems ─────────────────────────
/// WASAPI system-audio loopback capture (listen mode) + slow-tracking AGC.
pub mod loopback;
/// Cross-attention DTW word-level timestamps (karaoke playback).
pub mod word_timestamps;

// ───────────────────────── Tauri command + manager layer ─────────────────────────
/// #[tauri::command] #[specta::specta] wrappers (settings, stt, tts, llm, cloud_stt, wakeword, …).
pub mod commands;
/// Manager structs held in Tauri state (LlmManager, TtsManager, WakeWordManager, …).
pub mod managers;
