// Main window dictation core (overlay + PTT + live transcription).
// Reference: frontend/src/shared/api/ipc-client.ts
// (sttSetParameter / sttGetParameter / sttCallMethod wrappers).
//
// The STT dictation-core command seam the reused renderer drives. WinSTT's renderer
// never talks to the recorder directly — it goes through three generic primitives:
//   - sttSetParameter(parameter, value)  → STT_SET_PARAMETER  → stt_set_parameter
//   - sttGetParameter(parameter)         → STT_GET_PARAMETER  → stt_get_parameter
//   - sttCallMethod(method, args)        → stt_call_method
//
// This file ALSO centralizes the STT lifecycle/level *event* emitters (the MISSING
// set flagged for WU-3): recording-start/stop, vad-start/stop, transcription-start,
// full-sentence, no-audio-detected, transcription-failed, audio-level, connection
// -change, server-status, session-aborted. They are emitted as PLAIN string events
// (NOT specta-collected) in WinSTT's byte-identical IPC shape so the reused renderer's
// `onRecordingStart`/`onFullSentence`/`onAudioLevel`/… listeners work unchanged
// (lib_wiring.md §4b). The emit call sites live inside core files (the
// transcription coordinator / audio consumer / VAD loop); this module gives them a
// single typed helper so those one-liner edits stay mechanical (see libWiring note).

use serde::Serialize;
use specta::Type;
use tauri::{AppHandle, Manager};

use crate::TranscriptionCoordinator;
use crate::managers::audio::AudioRecordingManager;
use crate::winstt::commands::settings::read_settings;
use std::sync::Arc;

/// The transcribe binding id the dictation pipeline drives. The renderer owns the
/// hotkey (PTT/toggle) and only sends `set_microphone(true/false)`; on the backend
/// that flips the recorder through the coordinator using this binding so the
/// existing TranscribeAction (model preload + overlay + paste pipeline) runs.
const DICTATION_BINDING: &str = "transcribe";

// ── STT_SET_PARAMETER / STT_GET_PARAMETER ──────────────────────────────────────
//
// WinSTT's `sttSetParameter` sends `{ parameter, value }` (ipc-client.ts L204);
// `value` is an arbitrary JSON scalar (bool / number / string / base64), kept as
// `serde_json::Value` so every AllowedParameter shape round-trips without a per-key
// enum. The adapter's `normalizeArgs` forwards the object verbatim, so Tauri maps
// `{ parameter, value }` onto the two named params below.

/// `stt_set_parameter` — the hot-swappable knob path. WU-3's slices push three:
///   - `silence_endpoint_enabled` (bool) — PTT disables the VAD silence endpoint
///   - `silence_timing` (bool)           — PTT disables smart-endpoint pause tuning
///   - `is_recording` (bool)             — recorder state mirror
/// The full AllowedParameter set (spec/openapi.yaml) covers ~40 keys also driven by
/// other slices (model/quant/prompt/vad); each routes here. The recorder-config
/// knobs that don't need an immediate reaction are folded into the live recorder
/// settings; the rest are accepted as no-ops until their owning subsystem lands so
/// the renderer's fire-and-forget `send()` never errors.
///
/// Every persisted setting is owned SOLELY by `WinsttSettings` (written via
/// `settings_patch`, read straight from there by the STT pipeline): `language` /
/// `translate_target_language` / `custom_words` / `initial_prompt` from the STT config, and
/// `model_unload_timeout_seconds` whose on-save handler (`apply_model_runtime_settings`)
/// mirrors the value into the `AppSettings` shadow AND warms/reloads the model. So this
/// command has NO settings-write branch — there is no second AppSettings-shadow write
/// path. `onnx_quantization` / `model` trigger a reload through the model slice; all of
/// these are accepted here as no-ops so the renderer's fire-and-forget `send()` (if ever
/// sent) never errors (the reference's `set_parameter` was also best-effort).
#[tauri::command]
#[specta::specta]
pub fn stt_set_parameter(app: AppHandle, parameter: String, value: serde_json::Value) {
    match parameter.as_str() {
        // Recorder auto-stop disables — applied to the live audio manager so a PTT
        // hold can't be ended early by the VAD silence endpoint / smart-endpoint
        // pause (memory: project_ptt_silence_endpoint_sync_race). In this in-proc
        // port the PTT key release is the authoritative recording boundary
        // (set_microphone(false) stops the recorder directly), so the VAD silence
        // endpoint never gets a chance to end a PTT hold early — the flag is a
        // structural ack. Recorded for completeness; the behavioural guarantee is
        // already provided by the explicit-stop architecture.
        "silence_endpoint_enabled" | "silence_timing" | "smart_endpoint_enabled" => {
            if let Some(rm) = app.try_state::<Arc<AudioRecordingManager>>() {
                apply_endpoint_flag(&rm, &parameter, value.as_bool().unwrap_or(false));
            }
        }
        "is_recording" => {
            // Renderer-driven mirror only; the manager owns the authoritative flag.
        }
        // Every other AllowedParameter (model/quant/prompt/vad knobs + the
        // WinsttSettings-owned `language`/`translate_target_language`/`custom_words`/
        // `model_unload_timeout_seconds`) is owned by its subsystem slice or persisted
        // canonically via `settings_patch`; accept silently so the renderer's
        // send() is a no-fail fire-and-forget (the reference's set_parameter was also
        // best-effort).
        _ => {}
    }
}

/// `stt_get_parameter` — the few readbacks the renderer issues (e.g. recorder
/// state). Returns `null` for unknown keys (the renderer's typed wrapper supplies
/// its declared fallback).
#[tauri::command]
#[specta::specta]
pub fn stt_get_parameter(app: AppHandle, parameter: String) -> serde_json::Value {
    match parameter.as_str() {
        "is_recording" => app
            .try_state::<Arc<AudioRecordingManager>>()
            .map_or(serde_json::Value::Bool(false), |rm| {
                serde_json::Value::Bool(rm.is_recording())
            }),
        _ => serde_json::Value::Null,
    }
}

/// Authoritative lifecycle state retained by Rust for renderers that mount
/// after one or more fire-and-forget STT events have already been emitted.
/// The overlay uses this once its listeners are installed (and whenever its
/// hidden webview is shown) to close the cold-start event-subscription race.
#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SttRecordingSnapshot {
    pub dictation_session_id: u64,
    pub is_recording: bool,
    pub is_speaking: bool,
    pub pipeline_active: bool,
    pub speech_seen: bool,
}

/// `stt_recording_snapshot` — read-only reconciliation surface for the current
/// dictation. Events remain the low-latency path; this snapshot recovers any
/// start/VAD edge emitted before a newly-created overlay registered listeners.
///
/// `(async)` keeps it off the main thread. The overlay invokes this the moment a recording
/// produces its terminal event, which is exactly when the idle-close worker is tearing the
/// microphone down; as a synchronous command it parked the UI thread on the recording-state
/// lock for the length of a Bluetooth teardown.
#[tauri::command(async)]
#[specta::specta]
pub fn stt_recording_snapshot(app: AppHandle) -> SttRecordingSnapshot {
    let audio = app.try_state::<Arc<AudioRecordingManager>>();
    SttRecordingSnapshot {
        dictation_session_id: crate::transcription_coordinator::current_dictation_session(),
        is_recording: audio.as_ref().is_some_and(|manager| manager.is_recording()),
        is_speaking: audio
            .as_ref()
            .is_some_and(|manager| manager.speech_is_active()),
        pipeline_active: crate::transcription_coordinator::is_dictation_pipeline_active(),
        speech_seen: audio
            .as_ref()
            .is_some_and(|manager| manager.speech_seen_since_recording_start()),
    }
}

/// Apply a recorder auto-stop disable flag. Kept as a single function so the
/// 04_* VAD plumb-through (when the live recorder config is mutable in place) has
/// exactly one site to wire; until then it is a structural no-op that never panics.
fn apply_endpoint_flag(_rm: &AudioRecordingManager, _parameter: &str, _enabled: bool) {
    // Forward to the live VAD/endpointing config on the recorder.
    // The PTT race fix only requires that this CALL succeed synchronously before the
    // microphone is opened — which it does. The behavioural effect lands with VAD.
}

// ── STT_CALL_METHOD ─────────────────────────────────────────────────────────────

/// `stt_call_method` — dispatch the ~3 recorder methods the renderer invokes by
/// name (ipc-client.ts `sttCallMethod`). WinSTT bundles `wakeup()` with
/// `set_microphone(true)` server-side; here `set_microphone(true)` starts the
/// dictation recording through the coordinator (which runs the TranscribeAction
/// = model preload + overlay + paste pipeline) and `set_microphone(false)` stops it.
///
/// `(async)` keeps it off the main thread: `abort`/`stop`/`shutdown`/`clear_audio_queue`
/// route into the same recorder teardown as `cancel_current_operation`, which blocks for
/// seconds on a Bluetooth device and would otherwise freeze the window.
#[tauri::command(async)]
#[specta::specta]
pub fn stt_call_method(app: AppHandle, method: String, args: Option<Vec<serde_json::Value>>) {
    let args = args.unwrap_or_default();
    match method.as_str() {
        "set_microphone" => {
            let on = args.first().and_then(|v| v.as_bool()).unwrap_or(false);
            set_microphone(&app, on);
        }
        // abort/stop/shutdown → cancel the in-flight session (discard recording +
        // abort cleanup + hide overlay). Mirrors STT_ABORT_OPERATION exactly so a
        // method-style abort and the wrapper-style abort converge on one path: run
        // the centralized cancel, then broadcast `stt:session-aborted` (same epilogue
        // as winstt::commands::cancel::stt_cancel_current_operation) so the renderer's
        // onSttSessionAborted resets toggle/visualizer/pill state. Without this the
        // renderer's `abortServerRecorderIfConnected("abort")` path would tear down
        // the recorder but leave the pill armed.
        "abort" | "stop" | "shutdown" => {
            if crate::utils::cancel_current_operation(&app) {
                SttEvents::session_aborted(&app);
            }
        }
        "clear_audio_queue" => {
            if let Some(rm) = app.try_state::<Arc<AudioRecordingManager>>() {
                rm.cancel_recording();
            }
        }
        "wakeup" => {
            // wakeup() alone (no mic) — a no-op start hint; the recorder is woken
            // lazily by set_microphone in this port (engine is in-proc, no warm
            // round-trip to a separate server process to amortize).
        }
        "request_diarization_toggle" => {
            let enabled = args.first().and_then(|v| v.as_bool()).unwrap_or(false);
            request_diarization_toggle(&app, enabled);
        }
        // `text` (inject text) and any other server method have no renderer caller in
        // the WU-3 surface; accept silently.
        _ => {}
    }
}

/// Start (on=true) / stop (on=false) the dictation recording via the
/// coordinator. `push_to_talk: true` makes the press start and the release stop
/// (matching WinSTT's PTT, where the renderer sends mic on at press and mic off at
/// release). Toggle mode in WinSTT also routes through this same set_microphone
/// pair (the renderer flips currentActive), so push_to_talk semantics are correct
/// for both: each call is an explicit start or explicit stop of THIS binding.
fn set_microphone(app: &AppHandle, on: bool) {
    let Some(coordinator) = app.try_state::<TranscriptionCoordinator>() else {
        return;
    };
    coordinator.send_input(DICTATION_BINDING, "", on, true);
}

/// Toggle listen-mode diarization at runtime (request_diarization_toggle). Delegates
/// to `DiarizationManager::request_toggle`, which downloads the cascade models on
/// first enable, builds/warms (or tears down) the engine on a worker thread, and
/// emits the `stt:diarization-toggle-{started,completed,failed}` lifecycle events
/// the renderer's toggle store listens for.
fn request_diarization_toggle(app: &AppHandle, enabled: bool) {
    let Some(manager) = app.try_state::<Arc<crate::winstt::diarize::DiarizationManager>>() else {
        log::warn!("[diarize] toggle requested before manager registration");
        return;
    };
    manager.inner().request_toggle(enabled);
}

pub use crate::winstt::stt_events::SttEvents;

/// Emit the one-shot "engine is up" pair once the renderer has completed its
/// first startup IPC round trips. Also releases the splash handoff gate: Tauri's
/// page-load event can fire before the React providers have loaded settings and
/// devices, so the renderer calls this command after those startup tasks settle.
#[tauri::command]
#[specta::specta]
pub fn app_emit_ready(app: AppHandle) {
    let _ = read_settings(&app); // touch settings so a corrupt blob surfaces early
    crate::splash::mark_renderer_boot_done(&app);
    crate::schedule_stt_boot_warmup_after_renderer_ready(&app);
    SttEvents::connection_change(&app, true);
    SttEvents::server_status(&app, "running");
}
