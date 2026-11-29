//! Canonical backend event names. Every event the backend emits over the Tauri
//! event bus is named here ONCE (`namespace:kebab`, const name = the value upper-
//! snaked) so the emit site and the renderer listener can never drift apart. The
//! renderer's `NATIVE_EVENTS` (src/shared/api/native-events.ts) mirrors these
//! consts key-for-key; the `emit-coverage` test enforces both directions and that
//! no Rust source spells an event name as a literal outside this file.
//!
//! A leaf module (no deps) so domain modules (managers/stt/tts/llm) can emit
//! without importing the command layer.

pub const AUDIO_DEVICECHANGE_DETECTED: &str = "audio:devicechange-detected";
pub const AUDIO_DEVICES_CHANGED: &str = "audio:devices-changed";
pub const AUDIO_MICROPHONE_LEVELS: &str = "audio:microphone-levels";
pub const AUDIO_OUTPUT_DEVICES_CHANGED: &str = "audio:output-devices-changed";
pub const CLOUD_CONNECTIVITY: &str = "cloud:connectivity";
pub const CONTEXT_PLAYGROUND_REPORT: &str = "context-playground:report";
/// One existing, privacy-gated app log record for Settings > About.
pub const DIAGNOSTICS_LOG_LINE: &str = "diagnostics:log-line";
/// Encoder-dictionary model download reached a terminal outcome.
pub const ENCODER_DICT_DOWNLOAD_COMPLETE: &str = "encoder-dict:download-complete";
/// Encoder-dictionary model download progress/status changed.
pub const ENCODER_DICT_DOWNLOAD_PROGRESS: &str = "encoder-dict:download-progress";
/// The downloaded encoder-dictionary model could not be loaded.
pub const ENCODER_DICT_MODEL_ERROR: &str = "encoder-dict:model-error";
pub const FILE_QUEUE_ACTIVE: &str = "file:queue-active";
pub const FILE_QUEUE_PROGRESS: &str = "file:queue-progress";
pub const FILE_QUEUE_UPDATE: &str = "file:queue-update";
pub const HISTORY_ADDED: &str = "history:added";
pub const HISTORY_DELETED: &str = "history:deleted";
pub const HISTORY_ROW_ADDED: &str = "history:row-added";
pub const HISTORY_ROW_DELETED: &str = "history:row-deleted";
pub const HISTORY_ROW_TOGGLED: &str = "history:row-toggled";
/// Rust-internal: a `HistoryUpdatePayload` from the history manager; the
/// history bridge fans it out as the `history:*` renderer events.
pub const HISTORY_UPDATE: &str = "history:update";
pub const HOTKEY_PRESSED: &str = "hotkey:pressed";
pub const HOTKEY_RELEASED: &str = "hotkey:released";
/// Authoritative ongoing Listen-session transcript snapshot.
pub const LISTEN_SESSION_CHANGED: &str = "listen:session-changed";
/// A per-app post-processing rule matched at recording start.
pub const LLM_APP_PROFILE_ACTIVE: &str = "llm:app-profile-active";
pub const LLM_CATALOG: &str = "llm:catalog";
/// Proper nouns the cleanup model identified during the last structured-output pass.
pub const LLM_LEARNED_PROPER_NOUNS: &str = "llm:learned-proper-nouns";
pub const LLM_PROCESSING_END: &str = "llm:processing-end";
pub const LLM_PROCESSING_START: &str = "llm:processing-start";
/// Cycle to the next saved post-processing profile in renderer-owned order.
pub const LLM_PROFILE_SWAP: &str = "llm:profile-swap";
pub const LLM_PULL_PROGRESS: &str = "llm:pull-progress";
pub const LLM_REASONING_DELTA: &str = "llm:reasoning-delta";
pub const LLM_UNLOAD_STATUS: &str = "llm:unload-status";
pub const LLM_WARMUP_STATUS: &str = "llm:warmup-status";
/// Fresh RAM/VRAM snapshot delivered to the prewarmed footprint renderer
/// immediately before its hover window is shown.
pub const MODEL_FOOTPRINT_RESOURCES: &str = "model-footprint:resources";
/// Latest window-local panel rectangle for the detached model picker.
pub const MODEL_PICKER_ANCHOR: &str = "model-picker:anchor";
/// Model-picker close generation whose renderer animation must complete.
pub const MODEL_PICKER_CLOSING: &str = "model-picker:closing";
/// Picker kind of an incoming open, sent to the hidden model picker before
/// placement so it can remount its body for that kind while the window is
/// still being positioned and shown.
pub const MODEL_PICKER_PREPARE: &str = "model-picker:prepare";
/// Model load/swap lifecycle changed — refreshes the tray menu.
pub const MODEL_STATE_CHANGED: &str = "model:state-changed";
/// A paste into the focused app failed (clipboard/typing path).
pub const OUTPUT_PASTE_ERROR: &str = "output:paste-error";
/// The shared overlay window should animate out; payload is its hide generation.
pub const OVERLAY_HIDE: &str = "overlay:hide";
pub const PTT_MODIFIER_ONLY_UNSUPPORTED: &str = "ptt:modifier-only-unsupported";
/// UI-safe MONOTONIC realtime preview (stabilizer output).
pub const REALTIME_STABILIZED: &str = "realtime:stabilized";
/// Raw realtime preview (pre-stabilization) — drives the noise-break heuristic.
pub const REALTIME_UPDATE: &str = "realtime:update";
/// A recording could not start / aborted with an error.
pub const RECORDING_ERROR: &str = "recording:error";
/// The transcribe (PTT) hotkey was held while ArrowUp was pressed — advance to
/// the next recording mode (ptt → toggle → listen → wakeword → ptt). Emitted by
/// the WinSTT-owned cycle-gesture keyboard hook; the main renderer owns the
/// mode-cycle order and applies + persists the new mode.
pub const RECORDING_MODE_CYCLE: &str = "recording:mode-cycle";
/// A recording-mode change is preparing (loading the new mode's model) or has
/// settled. Drives the mode switcher's spinner + disabled state.
pub const RECORDING_MODE_TRANSITION: &str = "recording:mode-transition";
pub const SETTINGS_CHANGED: &str = "settings:changed";
pub const SETTINGS_SAVE_ERROR: &str = "settings:save-error";
/// The settings window was shown by `window_open` (payload: whether it was
/// already visible). The keep-alive settings renderer replays its enter
/// animation on this — window focus/visibility are not reliably delivered
/// by WebView2 across a native hide/show cycle.
pub const SETTINGS_WINDOW_SHOWN: &str = "settings:window-shown";
pub const STT_AUDIO_LEVEL: &str = "stt:audio-level";
pub const STT_CAPTURE_ACTIVE: &str = "stt:capture-active";
/// A cloud STT request failed; payload `code` is the renderer-facing category
/// (`auth_failed` / `network_error` / `key_missing` / `rate_limited` / `provider_error`).
pub const STT_CLOUD_ERROR: &str = "stt:cloud-error";
pub const STT_CONNECTION_CHANGE: &str = "stt:connection-change";
pub const STT_DEVICE_SWITCH_FAILED: &str = "stt:device-switch-failed";
pub const STT_DIARIZATION_TOGGLE_COMPLETED: &str = "stt:diarization-toggle-completed";
pub const STT_DIARIZATION_TOGGLE_FAILED: &str = "stt:diarization-toggle-failed";
pub const STT_DIARIZATION_TOGGLE_STARTED: &str = "stt:diarization-toggle-started";
pub const STT_FULL_SENTENCE: &str = "stt:full-sentence";
/// WASAPI loopback capture started for Listen mode.
pub const STT_LOOPBACK_STARTED: &str = "stt:loopback-started";
/// WASAPI loopback capture stopped for Listen mode.
pub const STT_LOOPBACK_STOPPED: &str = "stt:loopback-stopped";
pub const STT_MODEL_CACHE_CHANGED: &str = "stt:model-cache-changed";
pub const STT_MODEL_DOWNLOAD_COMPLETE: &str = "stt:model-download-complete";
pub const STT_MODEL_DOWNLOAD_PAUSED: &str = "stt:model-download-paused";
pub const STT_MODEL_DOWNLOAD_PROGRESS: &str = "stt:model-download-progress";
pub const STT_MODEL_DOWNLOAD_START: &str = "stt:model-download-start";
/// Authoritative per-model/quant acquisition and activation snapshot.
pub const STT_MODEL_LIFECYCLE: &str = "stt:model-lifecycle";
/// An atomic STT model transaction committed.
pub const STT_MODEL_SWAP_COMPLETED: &str = "stt:model-swap-completed";
/// An atomic STT model transaction failed or was superseded.
pub const STT_MODEL_SWAP_FAILED: &str = "stt:model-swap-failed";
/// An atomic STT model transaction started.
pub const STT_MODEL_SWAP_STARTED: &str = "stt:model-swap-started";
pub const STT_NO_AUDIO_DETECTED: &str = "stt:no-audio-detected";
pub const STT_PIPELINE_UNAVAILABLE: &str = "stt:pipeline-unavailable";
pub const STT_PREVIEW_READY: &str = "stt:preview-ready";
/// Selected STT precision was unavailable and a cached precision of the same model was used.
pub const STT_QUANTIZATION_FALLBACK: &str = "stt:quantization-fallback";
pub const STT_RECORDING_START: &str = "stt:recording-start";
pub const STT_RECORDING_STOP: &str = "stt:recording-stop";
/// Authoritative selected/resident STT runtime snapshot.
pub const STT_RUNTIME_INFO: &str = "stt:runtime-info";
pub const STT_SERVER_STATUS: &str = "stt:server-status";
pub const STT_SESSION_ABORTED: &str = "stt:session-aborted";
pub const STT_TRANSCRIPTION_FAILED: &str = "stt:transcription-failed";
pub const STT_TRANSCRIPTION_START: &str = "stt:transcription-start";
pub const STT_VAD_START: &str = "stt:vad-start";
pub const STT_VAD_STOP: &str = "stt:vad-stop";
pub const TRANSFORM_HISTORY_ADDED: &str = "transform-history:added";
pub const TRANSFORM_HISTORY_DELETED: &str = "transform-history:deleted";
pub const TRANSFORMS_APPLIED: &str = "transforms:applied";
pub const TRANSFORMS_FAILED: &str = "transforms:failed";
pub const TRANSFORMS_PROCESSING_END: &str = "transforms:processing-end";
pub const TRANSFORMS_PROCESSING_START: &str = "transforms:processing-start";
pub const TTS_HISTORY_ADDED: &str = "tts-history:added";
pub const TTS_HISTORY_DELETED: &str = "tts-history:deleted";
pub const TTS_CATALOG_MODEL_DOWNLOAD_COMPLETE: &str = "tts:catalog-model-download-complete";
pub const TTS_CATALOG_MODEL_DOWNLOAD_PROGRESS: &str = "tts:catalog-model-download-progress";
pub const TTS_CHUNK: &str = "tts:chunk";
pub const TTS_COMPLETED: &str = "tts:completed";
pub const TTS_DISCARD_PLAYBACK: &str = "tts:discard-playback";
pub const TTS_FAILED: &str = "tts:failed";
pub const TTS_INSTALL_FAILED: &str = "tts:install-failed";
pub const TTS_INSTALL_PAUSED: &str = "tts:install-paused";
pub const TTS_INSTALL_RESUMED: &str = "tts:install-resumed";
pub const TTS_INSTALL_STATUS: &str = "tts:install-status";
pub const TTS_MODEL_CACHE_CHANGED: &str = "tts:model-cache-changed";
pub const TTS_MODEL_DOWNLOAD_COMPLETE: &str = "tts:model-download-complete";
pub const TTS_MODEL_DOWNLOAD_PROGRESS: &str = "tts:model-download-progress";
pub const TTS_MODEL_DOWNLOAD_START: &str = "tts:model-download-start";
pub const TTS_PAUSE_PLAYBACK: &str = "tts:pause-playback";
pub const TTS_PLAYBACK_ENDED: &str = "tts:playback-ended";
pub const TTS_PLAYBACK_STARTED: &str = "tts:playback-started";
pub const TTS_RESUME_PLAYBACK: &str = "tts:resume-playback";
pub const TTS_SCRIPT: &str = "tts:script";
pub const TTS_STARTED: &str = "tts:started";
pub const TTS_UNAVAILABLE: &str = "tts:unavailable";
pub const TTS_UNLOAD_STATUS: &str = "tts:unload-status";
pub const UPDATER_STATUS: &str = "updater:status";
/// Wake-word detected (INACTIVE → LISTENING cue). Renderer reshapes to `{ word }`.
pub const WAKEWORD_DETECTED: &str = "wakeword:detected";
pub const WAKEWORD_MODEL_STATUS: &str = "wakeword:model-status";
