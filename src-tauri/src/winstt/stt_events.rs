//! The STT lifecycle / level event emitters (`stt:*` plain events). Lives outside the
//! command layer because the coordinator, recorder, realtime and loopback managers all
//! emit through it; `commands::dictation` re-exports it for the command-side callers.

use crate::winstt::event_names;
use tauri::{AppHandle, Emitter};

// ── STT lifecycle / level EVENT emitters (MISSING set — WU-3) ───────────────────
//
// Plain string events in WinSTT's byte-identical IPC shape. The renderer's
// ipc-client.ts wrappers read: onRealtimeText → `{text,is_final}`, onFullSentence →
// `{text}` (+ optional `speaker` on listen-mode rows),
// onAudioLevel → `{level}`, onTranscriptionStart → `{audioBase64}`, onConnectionChange
// → `{connected}`, onServerStatus → `{status}`; the no-payload events
// (recording-start/stop, vad-start/stop, no-audio-detected, transcription-failed,
// session-aborted) carry nothing. Event names match the renderer constants.

/// A thin facade so the core emit sites (coordinator / audio consumer / VAD
/// loop) have ONE typed entrypoint instead of scattered raw `app.emit("stt:...")`.
/// Every method swallows the emit error (a dropped lifecycle event must never crash
/// the audio thread). Usage from a wiring site: `SttEvents::recording_start(app)`.
pub struct SttEvents;

impl SttEvents {
    /// `stt:recording-start` — a new recording cycle began. The renderer wipes the
    /// realtime/ephemeral state and arms `isRecordingActive` (the overlay pill gate).
    pub fn recording_start(app: &AppHandle) {
        log::debug!("[stt] emit stt:recording-start (visualizer arm)");
        // Ducking is sequenced by `TranscribeAction::start` (duck_then_play_recording_chime):
        // background audio is ducked BEFORE the chime plays, and the chime — played in
        // WinSTT's own protected process — is never attenuated.
        crate::tray::on_tray_recording_start(app);
        let _ = app.emit(event_names::STT_RECORDING_START, ());
    }

    /// `stt:capture-active` — the mic is confirmed OPEN and delivering audio: the recorder
    /// just captured its FIRST frame of this recording (fired once per take). The renderer's
    /// hotkey badge uses this to switch from the "opening mic…" state to a live recording
    /// indicator, so the pulse reflects real capture rather than the keypress (which fires
    /// before WASAPI has finished opening an asleep device).
    pub fn capture_active(app: &AppHandle) {
        log::debug!("[stt] emit stt:capture-active (mic live)");
        let _ = app.emit(event_names::STT_CAPTURE_ACTIVE, ());
    }

    /// `stt:recording-stop` — the recorder stopped (VAD silence or PTT release). The
    /// renderer snaps the visualizer to zero; the pill stays until a terminal event.
    pub fn recording_stop(app: &AppHandle) {
        crate::winstt::ducking::request_restore();
        crate::tray::on_tray_recording_stop(app);
        let _ = app.emit(event_names::STT_RECORDING_STOP, ());
    }

    /// `stt:vad-start` — speech onset detected (drives `setSpeaking(true)`).
    pub fn vad_start(app: &AppHandle) {
        let _ = app.emit(event_names::STT_VAD_START, ());
    }

    /// `stt:vad-stop` — speech offset (drives `setSpeaking(false)`).
    pub fn vad_stop(app: &AppHandle) {
        let _ = app.emit(event_names::STT_VAD_STOP, ());
    }

    /// `stt:transcription-start` — transcription kicked off; carries the recorded
    /// audio (base64) for history playback. `audio_base64` may be `None`.
    pub fn transcription_start(app: &AppHandle, audio_base64: Option<&str>) {
        crate::tray::on_tray_transcription_start(app);
        let _ = app.emit(
            event_names::STT_TRANSCRIPTION_START,
            serde_json::json!({ "audioBase64": audio_base64 }),
        );
    }

    /// `stt:full-sentence` — a finalized transcription (post-LLM-cleanup if enabled).
    /// `onFullSentence` reads `.text`. This is a TERMINAL event (resets pill).
    pub fn full_sentence(app: &AppHandle, text: &str) {
        crate::tray::on_tray_transcription_stop(app);
        crate::tray::on_tray_idle(app);
        let _ = app.emit(
            event_names::STT_FULL_SENTENCE,
            serde_json::json!({ "text": text }),
        );
    }

    /// `stt:preview-ready` — preview-before-pasting is on: the finalized text is
    /// held back from auto-paste so the renderer can show the editable preview
    /// pill. Carries both the RAW transcript (`original`, the re-process source)
    /// and the auto-processed `text` (what the pill shows). NOT terminal — the
    /// pill stays up via `isPreviewActive` until `preview_confirm_paste`/`preview_cancel`.
    /// Same renderer event as `full_sentence`, but without dictation terminal side effects.
    /// Listen mode keeps capturing after each transcript row. `speaker` carries the
    /// diarized global speaker id for this caption row (`None` when diarization is
    /// off or the span has no labeled overlap yet); the renderer colors rows by it.
    pub fn listen_sentence(app: &AppHandle, text: &str, speaker: Option<i32>) {
        let _ = app.emit(
            event_names::STT_FULL_SENTENCE,
            serde_json::json!({ "text": text, "speaker": speaker }),
        );
    }

    pub fn preview_ready(app: &AppHandle, original: &str, text: &str) {
        let _ = app.emit(
            event_names::STT_PREVIEW_READY,
            serde_json::json!({ "original": original, "text": text }),
        );
    }

    /// `stt:no-audio-detected` — the recorder captured nothing usable. TERMINAL.
    pub fn no_audio_detected(app: &AppHandle) {
        crate::winstt::ducking::request_restore();
        crate::tray::on_tray_transcription_stop(app);
        crate::tray::on_tray_idle(app);
        let _ = app.emit(event_names::STT_NO_AUDIO_DETECTED, ());
    }

    /// `stt:transcription-failed` — a genuine transcriber error (honest pill vs the
    /// misleading "no audio detected"). TERMINAL. Memory:
    /// project_whisper_incomplete_vocab_and_transcription_failed.
    pub fn transcription_failed(app: &AppHandle, message: Option<&str>) {
        crate::winstt::ducking::request_restore();
        crate::tray::on_tray_transcription_stop(app);
        crate::tray::on_tray_idle(app);
        crate::winstt::commands::sound::play_error_sound(app);
        let _ = app.emit(
            event_names::STT_TRANSCRIPTION_FAILED,
            serde_json::json!({ "message": message }),
        );
    }

    /// `stt:audio-level` — RMS audio level (0.0..1.0) for the live visualizer.
    /// High-frequency: emitted per audio chunk from the consumer; `onAudioLevel`
    /// reads `.level`.
    pub fn audio_level(app: &AppHandle, level: f32) {
        crate::tray::on_tray_audio_level(app, level);
        let _ = app.emit(
            event_names::STT_AUDIO_LEVEL,
            serde_json::json!({ "level": level }),
        );
    }

    /// `realtime:update` — the live (raw) realtime preview `{text, is_final}`
    /// (the renderer's `NATIVE_EVENTS.REALTIME_UPDATE`).
    /// ORDERING (risk §6): emit `realtime:stabilized` BEFORE `realtime:update`.
    pub fn realtime_text(app: &AppHandle, text: &str) {
        Self::realtime_text_with_final(app, text, false);
    }

    pub fn realtime_text_with_final(app: &AppHandle, text: &str, is_final: bool) {
        let _ = app.emit(
            event_names::REALTIME_UPDATE,
            serde_json::json!({ "text": text, "is_final": is_final }),
        );
    }

    /// `realtime:stabilized` — the UI-safe MONOTONIC live preview (stabilizer output).
    /// Emitted BEFORE `realtime:update` on every realtime tick (mirrors RealtimeSTT's
    /// `on_realtime_transcription_stabilized` → `..._update` ordering in
    /// recorder_service.py:2852-2853). No renderer listens yet — the live-preview
    /// pane reads `realtime:update` (see the emit-coverage allowlist).
    pub fn realtime_stabilized(app: &AppHandle, text: &str) {
        Self::realtime_stabilized_with_final(app, text, false);
    }

    pub fn realtime_stabilized_with_final(app: &AppHandle, text: &str, is_final: bool) {
        let _ = app.emit(
            event_names::REALTIME_STABILIZED,
            serde_json::json!({ "text": text, "is_final": is_final }),
        );
    }

    /// `stt:session-aborted` — a user-initiated cancel just landed. The renderer
    /// resets toggle/visualizer/pill state. Emitted from `cancel_current_operation`'s
    /// WinSTT wiring (the abort epilogue).
    pub fn session_aborted(app: &AppHandle) {
        crate::winstt::ducking::request_restore();
        crate::tray::on_tray_transcription_stop(app);
        crate::tray::on_tray_idle(app);
        let _ = app.emit(event_names::STT_SESSION_ABORTED, ());
    }

    /// `stt:connection-change` — engine readiness. In the Tauri port the engine is
    /// in-proc (no external server), so this is emitted ONCE on boot as connected.
    /// `onConnectionChange` reads `.connected`.
    pub fn connection_change(app: &AppHandle, connected: bool) {
        let _ = app.emit(
            event_names::STT_CONNECTION_CHANGE,
            serde_json::json!({ "connected": connected }),
        );
    }

    /// `stt:server-status` — "running" | "idle". In-proc engine → "running" on boot.
    /// `onServerStatus` reads `.status`.
    pub fn server_status(app: &AppHandle, status: &str) {
        let _ = app.emit(
            event_names::STT_SERVER_STATUS,
            serde_json::json!({ "status": status }),
        );
    }
}
