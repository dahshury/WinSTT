//! Process-wide first-run-wizard state (the onboarding gate + the "no usable STT model"
//! flag). Lives outside the command layer because the recorder, shortcut, STT-startup and
//! model-warmup paths all consult it; `commands::onboarding` owns the commands that flip it.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager};

/// While the first-run wizard owns the launch, the app stays MODEL-FREE: the boot
/// STT load + warmup, the LLM/TTS/encoder background warmups, the settings-driven
/// warm/load side-effects, and wakeword arming are all held back. The user
/// shouldn't pay to load (or keep resident) a local model they may be about to
/// replace with a cloud provider — and choosing cloud should leave nothing local
/// loaded. Set at startup from the same predicate that opens the wizard window
/// (`should_show_onboarding`); cleared by `onboarding_finish`, which then runs the
/// deferred warmups via `warm_models_after_onboarding`.
static ONBOARDING_ACTIVE: AtomicBool = AtomicBool::new(false);

/// Mark the onboarding gate active (true while the wizard owns the launch).
pub fn set_onboarding_active(active: bool) {
    ONBOARDING_ACTIVE.store(active, Ordering::SeqCst);
}

/// True while onboarding is in progress — model load/warmup paths consult this to
/// stay dormant until the user has configured a local or cloud model.
pub fn is_onboarding_active() -> bool {
    ONBOARDING_ACTIVE.load(Ordering::SeqCst)
}

/// Set by the startup pass (`stt::startup_recovery`) when the persisted STT selection has no
/// weights on disk AND no other installed model exists to switch to. The app cannot dictate at
/// all in that state, so the wizard must run again to download one — this is the third input to
/// `should_show_onboarding` (alongside `!onboarded` and permission recovery) and it also makes a
/// native close of the wizard quit rather than drop the user into a model-free app.
///
/// Deliberately NOT persisted: it is re-derived from the cache on every launch, so a user who
/// quits mid-setup gets it again, and `onboarding_finish` clears it once a model has landed.
static MODEL_SETUP_REQUIRED: AtomicBool = AtomicBool::new(false);

pub fn set_model_setup_required(required: bool) {
    MODEL_SETUP_REQUIRED.store(required, Ordering::SeqCst);
}

/// True when this launch found no usable STT model and must route into the wizard.
pub fn is_model_setup_required() -> bool {
    MODEL_SETUP_REQUIRED.load(Ordering::SeqCst)
}

/// True while the first-run wizard window is up (created AND visible). Distinct
/// from `is_onboarding_active`, which the recording-mode demo lifts early to enable
/// dictation — this stays true until `onboarding_finish` HIDES the window. Used to
/// gate the main-window / settings entry points so the wizard can't be bypassed via
/// the tray or a renderer command. It keys off the live window instead of the
/// persisted `onboarded` flag.
/// `onboarding_finish` hides the wizard BEFORE it shows the main window, so the
/// completion path is never blocked by this check.
pub fn is_onboarding_in_progress(app: &AppHandle) -> bool {
    app.get_webview_window("onboarding")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}
