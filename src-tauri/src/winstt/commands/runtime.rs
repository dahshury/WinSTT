// Runtime info + fitness command surface. Reference:
//   frontend/src/shared/api/ipc-client.ts (fetchRuntimeInfo / fetchModelsWithState /
//     assessDictationFit / assessOllamaFitOnServer + the RuntimeInfoPayload /
//     ModelsWithStatePayload / FitAssessmentEntry shapes)
//   + server/src/recorder/infrastructure/model_state.py + fit_assessment.py.
//
// The runtime / fitness command surface for the picker. These read the catalog + the loaded-model
// state + the persisted device, none of which needs the recorder loaded (so they answer instantly
// during cold start — the renderer's `pre_ready` contract).
//
// Generated renderer command mapping:
//   getRuntimeInfo() → stt_runtime_info
//   sttListModelsWithState() → stt_list_models_with_state
//   assessDictationFit({ modelId, quantization, device }) → stt_assess_dictation_fit
//   assessOllamaFit({ sizeBytes }) → ollama_assess_fit
//   IPC.GPU_GET_INFO                (`gpu:get-info`)                                 → gpu_info
//
// The fit assessment commands are intentionally best-effort: the renderer mirrors the SAME formulas
// client-side (entities/system-resources/lib/fit-assessor.ts) and uses a typed nullable fallback,
// so returning `None` is a valid contract — the picker renders per-row badges from its mirror and
// only the actual selection-click round-trips here. Until the real footprint math lands they return
// `None` (the client mirror covers the UI); the wiring + payload types are real.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, State};

use crate::managers::transcription::TranscriptionManager;
use crate::winstt::catalog::Accelerator;
pub use crate::winstt::gpu::GpuInfoEntry;
use crate::winstt::gpu::enumerate_gpus;
use crate::winstt::managers::DownloadManager;
use crate::winstt::stt::cache_probe::probe_cache_states;

use super::settings::effective_realtime;
use super::stt::picker_accelerator;
use crate::winstt::catalog_data::{self, ModelsWithState, SystemInfoEntry};
use crate::winstt::settings_store::read_settings_raw;

/// Active-runtime snapshot — byte-identical to the renderer's `RuntimeInfoPayload` (ipc-client.ts):
/// drives the GPU/CPU chip + the `useSyncActiveModel` reconciliation.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct RuntimeInfoPayload {
    /// "cpu" | "directml" | "cuda" | "auto" (the resolved EP label).
    pub device: String,
    pub is_gpu: bool,
    /// True until the selected local model finishes loading and warming. Also
    /// covers later reloads, so the renderer has one race-free readiness bit.
    pub model_preparing: bool,
    /// The currently-loaded MAIN model id (`None` until a model loads).
    pub model: Option<String>,
    /// Active ORT execution providers (e.g. ["DmlExecutionProvider","CPUExecutionProvider"]).
    pub providers: Vec<String>,
    /// The currently-loaded REALTIME model id (`None` when realtime isn't loaded).
    pub realtime_model: Option<String>,
}

/// Map the resolved accelerator to (device label, is_gpu, provider list) the renderer chip reads.
fn accel_runtime(accel: Accelerator) -> (&'static str, bool, Vec<String>) {
    match accel {
        Accelerator::Cpu => ("cpu", false, vec!["CPUExecutionProvider".into()]),
        Accelerator::DirectMl => (
            "directml",
            true,
            vec!["DmlExecutionProvider".into(), "CPUExecutionProvider".into()],
        ),
        Accelerator::Cuda => (
            "cuda",
            true,
            vec![
                "CUDAExecutionProvider".into(),
                "CPUExecutionProvider".into(),
            ],
        ),
        Accelerator::CoreMl => (
            "coreml",
            true,
            vec![
                "CoreMLExecutionProvider".into(),
                "CPUExecutionProvider".into(),
            ],
        ),
        Accelerator::Rocm => (
            "rocm",
            true,
            vec![
                "ROCMExecutionProvider".into(),
                "CPUExecutionProvider".into(),
            ],
        ),
        Accelerator::OpenVino => (
            "openvino",
            true,
            vec![
                "OpenVINOExecutionProvider".into(),
                "CPUExecutionProvider".into(),
            ],
        ),
        Accelerator::WebGpu => (
            "webgpu",
            true,
            vec![
                "WebGpuExecutionProvider".into(),
                "CPUExecutionProvider".into(),
            ],
        ),
    }
}

/// Map a loaded engine's ACTUAL first execution provider to the (device label, is_gpu) the chip
/// reads. `None` for an unrecognized provider string → caller falls back to the device-derived
/// values.
fn provider_runtime(providers: &[String]) -> Option<(&'static str, bool)> {
    match providers.first().map(String::as_str) {
        Some("CPUExecutionProvider") => Some(("cpu", false)),
        Some("DmlExecutionProvider") => Some(("directml", true)),
        Some("CUDAExecutionProvider") => Some(("cuda", true)),
        Some("CoreMLExecutionProvider") => Some(("coreml", true)),
        Some("ROCMExecutionProvider") => Some(("rocm", true)),
        Some("OpenVINOExecutionProvider") => Some(("openvino", true)),
        Some("WebGpuExecutionProvider") => Some(("webgpu", true)),
        _ => None,
    }
}

/// `stt_runtime_info` — the active EP + loaded-model snapshot the GPU/CPU chip and the active-model
/// reconciliation (`useSyncActiveModel`) read. Reads the loaded model from the TranscriptionManager
/// (falling back to the persisted `model.model` when nothing is loaded yet). The EP is the LOADED
/// engine's real per-session provider list whenever one is resident — so a DML-incompatible model
/// that `override_dml_to_cpu_for_kind` routed to CPU reports `is_gpu=false` and the footer chip
/// flips to CPU with the RAM fill bar. Only when nothing is loaded yet does the snapshot fall back
/// to the persisted-device derivation (the cold-boot chip shows the user's chosen device intent).
#[tauri::command]
#[specta::specta]
pub fn stt_runtime_info(
    app: AppHandle,
    transcription: State<'_, Arc<TranscriptionManager>>,
) -> RuntimeInfoPayload {
    runtime_info_snapshot(&app, transcription.inner().as_ref())
}

/// Build the active-EP + loaded-model snapshot. Shared by the `stt_runtime_info` command and the
/// swap orchestration (which pushes a fresh `stt:runtime-info` after each completed swap). Prefers
/// the actually-loaded model; falls back to the persisted setting so the cold-boot chip shows the
/// user's chosen model before the engine finishes loading.
pub fn runtime_info_snapshot(
    app: &AppHandle,
    transcription: &TranscriptionManager,
) -> RuntimeInfoPayload {
    let accel = picker_accelerator(app);
    // Prefer the LOADED engine's real per-session providers (a DML-incompatible model routed to
    // CPU must show CPU); fall back to the persisted-device derivation when nothing is resident.
    let (device, is_gpu, providers) = match transcription.active_engine_providers() {
        Some(active) => match provider_runtime(&active) {
            Some((device, is_gpu)) => (device, is_gpu, active),
            None => accel_runtime(accel),
        },
        None => accel_runtime(accel),
    };
    let settings = read_settings_raw(app);
    let loaded = transcription.get_current_model();

    // Is the RESIDENT engine the SEPARATE realtime model? In listen mode (and any
    // time realtime runs as its own engine) `get_current_model()` returns the
    // realtime id, NOT the main model. Reporting that in the MAIN-slot `model`
    // field made `useSyncActiveModel` adopt the realtime model into the main
    // settings slot, pairing it with the main model's `onnxQuantization` (e.g.
    // main=fp16 vs a realtime model that only offers int8) → the rejected
    // `settings:save`. The `model` field must always describe the MAIN model, so
    // fall back to the persisted main model whenever the realtime engine is what's
    // loaded.
    let realtime_id = settings.model.realtime_model.clone();
    let loaded_is_separate_realtime = !settings.quality.use_main_model_for_realtime
        && !realtime_id.is_empty()
        && loaded.as_deref() == Some(realtime_id.as_str());
    let persisted_main = {
        let m = settings.model.model.clone();
        if m.is_empty() { None } else { Some(m) }
    };
    let model = if loaded_is_separate_realtime {
        persisted_main
    } else {
        loaded.or(persisted_main)
    };

    // The selected realtime model is only actually loaded when realtime is
    // enabled for the current settings AND a SEPARATE model is used (not the main
    // model). Reporting it whenever the setting is non-empty made the footer chip
    // / model-footprint show a "LIVE" realtime model the user had disabled.
    let companion = app
        .try_state::<Arc<crate::winstt::managers::RealtimeManager>>()
        .and_then(|manager| manager.loaded_companion_model());
    let final_only = crate::winstt::catalog::find(&settings.model.model)
        .is_some_and(|entry| !entry.supports_realtime);
    let realtime_model = if final_only
        && settings.general.recording_mode != crate::winstt::settings_schema::RecordingMode::Listen
    {
        companion
    } else if effective_realtime(&settings)
        && !settings.quality.use_main_model_for_realtime
        && !realtime_id.is_empty()
    {
        Some(realtime_id)
    } else {
        None
    };
    RuntimeInfoPayload {
        device: device.to_string(),
        is_gpu,
        model_preparing: !crate::splash::is_stt_boot_done()
            || transcription.is_model_loading()
            || transcription.is_model_warming(),
        model,
        providers,
        realtime_model,
    }
}

/// `stt_list_models_with_state` — the `{ models, states, system_info }` payload `fetchModelsWithState`
/// consumes (model-state-store.ts). `states[*].cache_by_quantization` is keyed per precision and the
/// `effective_quantization` badge bridge tells the picker WHICH precision's cache state to trust.
///
/// Cache states are sourced from a REAL probe of the HuggingFace cache (the same cache the resolver
/// downloads into) overlaid with the DownloadManager's in-flight registry; system_info is the
/// live-resources snapshot reshaped to `SystemInfoEntry`. The effective-quant bridge keys the
/// overall badge off the precision the loader will ACTUALLY load, so "Downloaded" never lies into a
/// silent re-download.
///
/// Async (audit #7): this `await`s the HF cache scan via `DownloadManager::cache_snapshot_async`
/// rather than `block_on`-ing it on the command thread, so the whole-catalog cache walk (the Rust
/// re-incarnation of the documented Python `list_models_onnx_parse_loop_starvation` bug) no longer
/// blocks the IPC pump. The scan is memoized with a short TTL (invalidated on `model-cache-changed`)
/// so the picker's repeated calls reuse one walk, and the per-`.onnx` external-data verify was moved
/// off this list path (it runs lazily on load only). Async Tauri commands register identically in
/// `generate_handler!` — no `lib.rs` change is needed.
#[tauri::command]
#[specta::specta]
// The async command shape requires a `Result`; `()` keeps the generated binding unchanged (see below).
#[allow(clippy::result_unit_err)]
pub async fn stt_list_models_with_state(
    app: AppHandle,
    downloads: State<'_, Arc<DownloadManager>>,
) -> Result<ModelsWithState, ()> {
    let accel = picker_accelerator(&app);
    let cache_by_model = probe_cache_states(downloads.inner().as_ref()).await;
    let sys = system_info_snapshot();
    // Async Tauri commands MUST return `Result` (the framework requires `Result<T, E>` for the async
    // command shape with a borrowed `State<'_, _>`). `()` as the error type serializes to `null`;
    // we never return `Err` here so the renderer always receives the `Ok(ModelsWithState)` payload —
    // `TAURI_INVOKE` unwraps the `Ok` so the renderer-side type/value is unchanged.
    Ok(catalog_data::models_with_state(accel, sys, &cache_by_model))
}

/// Live system snapshot for the fitness fields. `sysinfo` for RAM + DXGI for VRAM. Zeros are
/// a valid "unknown" answer (the fit heuristics skip warnings when RAM/VRAM read 0).
pub(crate) fn system_info_snapshot() -> SystemInfoEntry {
    // Real total RAM via sysinfo (fixes the model-download dialog's "RAM: unknown") + real DXGI
    // GPU enumeration for `gpus` (powers the settings device picker + VRAM fitness). A zero/empty
    // result is a valid "unknown" the fit heuristics skip; a non-empty list makes the picker offer
    // the GPU/Auto option instead of lying "CPU only".
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    let gpus = enumerate_gpus()
        .into_iter()
        .map(|g| catalog_data::SystemInfoGpu {
            name: g.name,
            total_vram_bytes: g.total_vram_bytes,
        })
        .collect();
    SystemInfoEntry {
        total_ram_bytes: sys.total_memory(), // bytes in sysinfo 0.30+
        gpus,
    }
}

/// Server-authoritative fit assessment — mirrors the renderer's `FitAssessmentEntry`. Returned as
/// `Option` because the renderer has a full client-side mirror and tolerates `None`
/// through its typed wrapper; the per-row badges render from the mirror regardless.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct FitAssessmentEntry {
    pub severity: String,
    pub target: String,
    pub required_bytes: u64,
    pub available_bytes: u64,
    pub reasons: Vec<String>,
}

/// `stt_assess_dictation_fit` — best-effort server fit for `(model_id, quantization, device)`. Returns
/// `None` (client mirror covers it) until the real footprint+host math lands.
#[tauri::command]
#[specta::specta]
pub fn stt_assess_dictation_fit(
    _app: AppHandle,
    model_id: String,
    quantization: Option<String>,
    device: Option<String>,
) -> Option<FitAssessmentEntry> {
    let _ = (model_id, quantization, device);
    None
}

/// `ollama_assess_fit` — best-effort server fit for an Ollama model of `size_bytes`. `None` until
/// the host snapshot is wired; the renderer's `assessOllamaFitClient` mirror covers the UI.
#[tauri::command]
#[specta::specta]
pub fn ollama_assess_fit(_app: AppHandle, size_bytes: u64) -> Option<FitAssessmentEntry> {
    let _ = size_bytes;
    None
}

/// `gpu_info` — the detected GPU list (drives the GPU chip + the "DirectML available?" hint).
/// Real DXGI adapter enumeration: a non-empty list means a DirectML-capable GPU exists, so the
/// settings device picker stops lying ("no GPU") and offers the Auto/GPU option, agreeing with the
/// main-window chip. Empty (true no-GPU box, or DXGI unavailable) → renderer shows "CPU only".
#[tauri::command]
#[specta::specta]
pub async fn gpu_info(_app: AppHandle) -> Vec<GpuInfoEntry> {
    // DXGI adapter discovery is a synchronous COM/driver call. Running it in a
    // synchronous Tauri command executes it on the Windows event-loop thread;
    // some DirectML drivers block that call while an execution provider is
    // initializing, which makes every window control and IPC command appear
    // frozen. Keep the native UI thread free regardless of driver latency.
    tauri::async_runtime::spawn_blocking(enumerate_gpus)
        .await
        .unwrap_or_else(|error| {
            log::warn!("GPU enumeration worker failed: {error}");
            Vec::new()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_runtime_reflects_actual_first_provider() {
        // DML-incompatible engine routed to CPU on a GPU box: first provider is CPU → chip = CPU.
        let cpu_routed = vec!["CPUExecutionProvider".to_string()];
        assert_eq!(provider_runtime(&cpu_routed), Some(("cpu", false)));

        // GPU session (CPU is only the op-level fallback) → chip = GPU.
        let dml = vec![
            "DmlExecutionProvider".to_string(),
            "CPUExecutionProvider".to_string(),
        ];
        assert_eq!(provider_runtime(&dml), Some(("directml", true)));

        // Unknown/empty provider lists fall back to the persisted-device derivation.
        assert_eq!(provider_runtime(&[]), None);
        assert_eq!(provider_runtime(&["MysteryProvider".to_string()]), None);
    }

    #[test]
    fn accel_labels_match_renderer_chip() {
        let (d, gpu, providers) = accel_runtime(Accelerator::DirectMl);
        assert_eq!(d, "directml");
        assert!(gpu);
        assert!(providers.iter().any(|p| p == "DmlExecutionProvider"));

        let (d, gpu, _) = accel_runtime(Accelerator::Cpu);
        assert_eq!(d, "cpu");
        assert!(!gpu);
    }
}
