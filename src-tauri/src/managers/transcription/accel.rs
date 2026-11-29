//! Accelerator settings reporting for the WinSTT-owned STT engine.

use crate::winstt::settings_store::read_settings_raw;

/// Apply persisted accelerator preferences. The current local STT path resolves
/// providers directly from WinSTT settings when a model loads, so this function is
/// intentionally limited to logging the selected preferences for diagnostics.
pub fn apply_accelerator_settings(app: &tauri::AppHandle) {
    let settings = read_settings_raw(app).core;
    log::debug!(
        "STT accelerator preferences: whisper={:?}, ort={:?}, gpu_device={}",
        settings.whisper_accelerator,
        settings.ort_accelerator,
        settings.whisper_gpu_device
    );
}
