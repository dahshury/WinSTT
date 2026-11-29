//! Post-import reconciliation: re-point imported model / provider / device preferences at
//! what this install actually has (cached weights, authenticated cloud keys, present
//! devices), reporting every adjustment.

use super::*;

pub(super) fn stt_cache_to_available(
    cache_by_model: BTreeMap<String, BTreeMap<String, ModelCacheInfo>>,
) -> (BTreeSet<String>, BTreeMap<String, BTreeSet<String>>) {
    let mut models = BTreeSet::new();
    let mut quantizations = BTreeMap::new();
    for (model_id, by_quant) in cache_by_model {
        let cached_quants = by_quant
            .into_iter()
            .filter_map(|(quant, info)| (info.state == "cached").then_some(quant))
            .collect::<BTreeSet<_>>();
        if !cached_quants.is_empty() {
            models.insert(model_id.clone());
            quantizations.insert(model_id, cached_quants);
        }
    }
    (models, quantizations)
}

pub(super) fn tts_cached_models(downloads: &TtsDownloadManager) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for entry in tts_catalog::TTS_CATALOG {
        let quant = entry.default_quant();
        if downloads.cache_info(entry.id, quant).state == TtsCacheState::Cached {
            out.insert(entry.id.to_string());
        }
    }
    out
}

pub(super) async fn collect_availability(
    downloads: &DownloadManager,
    tts_downloads: &TtsDownloadManager,
    llm_manager: &LlmManager,
    settings: &WinsttSettings,
) -> SettingsAvailability {
    let cache_by_model = probe_cache_states(downloads).await;
    let (cached_stt_models, cached_stt_quantizations) = stt_cache_to_available(cache_by_model);
    let cached_tts_models = tts_cached_models(tts_downloads);
    let installed_ollama_models = if llm_manager.ollama_detect(&settings.llm.endpoint).await {
        llm_manager
            .ollama_list_models_detailed(&settings.llm.endpoint)
            .await
            .map(|models| models.into_iter().map(|model| model.name).collect())
            .unwrap_or_default()
    } else {
        BTreeSet::new()
    };

    SettingsAvailability {
        cached_stt_models,
        cached_stt_quantizations,
        installed_ollama_models,
        cached_tts_models,
    }
}

pub(super) fn has_cloud_stt_key(settings: &WinsttSettings, provider: CloudSttProvider) -> bool {
    match provider {
        CloudSttProvider::ElevenLabs => !settings.integrations.elevenlabs.api_key.trim().is_empty(),
        CloudSttProvider::OpenRouter => !settings.llm.openrouter_api_key.trim().is_empty(),
    }
}

pub(super) fn stt_model_available(model_id: &str, availability: &SettingsAvailability) -> bool {
    let canonical = catalog::canonical_model_id(model_id).to_string();
    catalog::find(&canonical).is_some() && availability.cached_stt_models.contains(&canonical)
}

/// The deterministic STT fallback for an import whose selection can't be
/// restored: ALWAYS the factory default (`tiny`). Never "the first cached
/// model in catalog order" — that once landed users on an arbitrary
/// small foreign-language model. The default is tiny enough that a
/// first-use download beats a surprise wrong model.
pub(super) fn fallback_stt_model(defaults: &WinsttSettings) -> String {
    defaults.model.model.clone()
}

pub(super) fn reconcile_stt_model(
    imported: &mut WinsttSettings,
    current: &WinsttSettings,
    availability: &SettingsAvailability,
    adjusted: &mut Vec<SettingsRestoreItem>,
) {
    let defaults = WinsttSettings::default();
    let selected = imported.model.model.clone();
    if let Some(provider) = provider_of(&selected) {
        if has_cloud_stt_key(current, provider) {
            return;
        }
        let fallback = fallback_stt_model(&defaults);
        imported.model.model = fallback.clone();
        imported.model.onnx_quantization = defaults.model.onnx_quantization;
        adjusted.push(report(
            "Transcription model",
            "adjusted",
            format!(
                "Cloud speech model '{selected}' was not restored because the {} API key is missing; using '{fallback}'.",
                provider.id()
            ),
        ));
        return;
    }

    if stt_model_available(&selected, availability) {
        if !["", "auto"].contains(&imported.model.onnx_quantization.as_str()) {
            let canonical = catalog::canonical_model_id(&selected);
            let saved_quant = imported.model.onnx_quantization.clone();
            let has_saved_quant = availability
                .cached_stt_quantizations
                .get(canonical)
                .is_some_and(|quants| quants.contains(&saved_quant));
            if !has_saved_quant {
                imported.model.onnx_quantization = defaults.model.onnx_quantization;
                adjusted.push(report(
                    "Transcription precision",
                    "adjusted",
                    format!(
                        "Model '{selected}' was restored, but saved precision '{saved_quant}' was not cached; using Auto."
                    ),
                ));
            }
        }
        return;
    }

    let fallback = fallback_stt_model(&defaults);
    imported.model.model = fallback.clone();
    imported.model.onnx_quantization = defaults.model.onnx_quantization;
    adjusted.push(report(
        "Transcription model",
        "adjusted",
        format!("Local speech model '{selected}' was not available; using '{fallback}'."),
    ));
}

pub(super) fn reconcile_realtime_model(
    imported: &mut WinsttSettings,
    availability: &SettingsAvailability,
    adjusted: &mut Vec<SettingsRestoreItem>,
) {
    let defaults = WinsttSettings::default();
    let selected = imported.model.realtime_model.clone();
    if stt_model_available(&selected, availability) {
        return;
    }
    let fallback = if stt_model_available(&imported.model.model, availability) {
        imported.model.model.clone()
    } else {
        fallback_stt_model(&defaults)
    };
    imported.model.realtime_model = fallback.clone();
    adjusted.push(report(
        "Realtime model",
        "adjusted",
        format!("Realtime model '{selected}' was not available locally; using '{fallback}'."),
    ));
}

pub(super) fn first_ollama_model(availability: &SettingsAvailability) -> String {
    availability
        .installed_ollama_models
        .iter()
        .next()
        .cloned()
        .unwrap_or_default()
}

pub(super) fn reconcile_llm_base(
    area: &str,
    enabled: &mut bool,
    base: &mut LlmFeatureBase,
    default_base: &LlmFeatureBase,
    has_openrouter_key: bool,
    availability: &SettingsAvailability,
    adjusted: &mut Vec<SettingsRestoreItem>,
) {
    match base.provider {
        LlmProvider::Openrouter => {
            if has_openrouter_key {
                return;
            }
            let fallback = first_ollama_model(availability);
            base.provider = LlmProvider::Ollama;
            base.model = fallback.clone();
            base.openrouter_model = default_base.openrouter_model.clone();
            base.openrouter_fallback_model = default_base.openrouter_fallback_model.clone();
            if fallback.is_empty() {
                *enabled = false;
                adjusted.push(report(
                    area,
                    "adjusted",
                    "OpenRouter was selected but no API key is saved here; no local Ollama model was available, so this feature was disabled.",
                ));
            } else {
                adjusted.push(report(
                    area,
                    "adjusted",
                    format!(
                        "OpenRouter was selected but no API key is saved here; switched to local Ollama model '{fallback}'."
                    ),
                ));
            }
        }
        LlmProvider::Ollama => {
            if base.model.is_empty() {
                if *enabled {
                    let fallback = first_ollama_model(availability);
                    base.model = fallback.clone();
                    if fallback.is_empty() {
                        *enabled = false;
                        adjusted.push(report(
                            area,
                            "adjusted",
                            "No saved or installed Ollama model was available, so this feature was disabled.",
                        ));
                    } else {
                        adjusted.push(report(
                            area,
                            "adjusted",
                            format!("No saved Ollama model was set; using '{fallback}'."),
                        ));
                    }
                }
                return;
            }
            if availability.installed_ollama_models.contains(&base.model) {
                return;
            }
            let missing = base.model.clone();
            let fallback = first_ollama_model(availability);
            base.model = fallback.clone();
            if fallback.is_empty() {
                *enabled = false;
                adjusted.push(report(
                    area,
                    "adjusted",
                    format!(
                        "Ollama model '{missing}' is not installed here and no local replacement was found, so this feature was disabled."
                    ),
                ));
            } else {
                adjusted.push(report(
                    area,
                    "adjusted",
                    format!("Ollama model '{missing}' is not installed here; using '{fallback}'."),
                ));
            }
        }
        LlmProvider::AppleIntelligence => {}
    }
}

pub(super) fn reconcile_llm(
    imported: &mut WinsttSettings,
    availability: &SettingsAvailability,
    adjusted: &mut Vec<SettingsRestoreItem>,
) {
    let defaults = WinsttSettings::default();
    let has_openrouter_key = !imported.llm.openrouter_api_key.trim().is_empty();
    reconcile_llm_base(
        "Dictation cleanup",
        &mut imported.llm.dictation.enabled,
        &mut imported.llm.dictation.base,
        &defaults.llm.dictation.base,
        has_openrouter_key,
        availability,
        adjusted,
    );
    reconcile_llm_base(
        "Text transforms",
        &mut imported.llm.transforms.enabled,
        &mut imported.llm.transforms.base,
        &defaults.llm.transforms.base,
        has_openrouter_key,
        availability,
        adjusted,
    );
}

pub(super) fn has_cloud_tts_key(settings: &WinsttSettings, provider: TtsCloudProvider) -> bool {
    match provider {
        TtsCloudProvider::Elevenlabs => !settings.integrations.elevenlabs.api_key.trim().is_empty(),
        TtsCloudProvider::Openrouter => !settings.llm.openrouter_api_key.trim().is_empty(),
    }
}

pub(super) fn fallback_tts_model(
    availability: &SettingsAvailability,
    defaults: &WinsttSettings,
) -> String {
    tts_catalog::TTS_CATALOG
        .iter()
        .find(|entry| availability.cached_tts_models.contains(entry.id))
        .map_or_else(|| defaults.tts.model.clone(), |entry| entry.id.to_string())
}

pub(super) fn local_tts_available(model_id: &str, availability: &SettingsAvailability) -> bool {
    tts_catalog::find(model_id).is_some() && availability.cached_tts_models.contains(model_id)
}

pub(super) fn switch_tts_to_local_fallback(
    imported: &mut WinsttSettings,
    availability: &SettingsAvailability,
    defaults: &WinsttSettings,
) -> String {
    let fallback = fallback_tts_model(availability, defaults);
    imported.tts.source = TtsSource::Local;
    imported.tts.model = fallback.clone();
    if !local_tts_available(&fallback, availability) {
        imported.tts.enabled = false;
    }
    fallback
}

pub(super) fn reconcile_tts(
    imported: &mut WinsttSettings,
    current: &WinsttSettings,
    availability: &SettingsAvailability,
    adjusted: &mut Vec<SettingsRestoreItem>,
) {
    let defaults = WinsttSettings::default();
    match imported.tts.source {
        TtsSource::Cloud => {
            if has_cloud_tts_key(current, imported.tts.cloud.provider) {
                return;
            }
            let provider = imported.tts.cloud.provider;
            let fallback = switch_tts_to_local_fallback(imported, availability, &defaults);
            adjusted.push(report(
                "Read Aloud",
                "adjusted",
                format!(
                    "Cloud TTS provider '{provider:?}' was not restored because its API key is missing; using local model '{fallback}'."
                ),
            ));
        }
        TtsSource::Local => {
            let selected = imported.tts.model.clone();
            if local_tts_available(&selected, availability) {
                return;
            }
            let fallback = switch_tts_to_local_fallback(imported, availability, &defaults);
            adjusted.push(report(
                "Read Aloud",
                "adjusted",
                format!("Local TTS model '{selected}' was not available; using '{fallback}'."),
            ));
        }
    }
}

/// Machine-specific reconciliation for the General section: a recording-sound
/// path from another machine (an absolute library path) will not exist here, so
/// fall back to the built-in chime. `""` (built-in) and `builtin:<file>`
/// (bundled) are machine-independent and left as-is. The mic index and wakeword
/// live in the backend-only `core` blob / are free-form KWS phrases, so those
/// machine-specific values are not checkable here (see notes).
pub(super) fn reconcile_general_paths(
    imported: &mut WinsttSettings,
    adjusted: &mut Vec<SettingsRestoreItem>,
) {
    let path = imported.general.recording_sound_path.clone();
    if path.is_empty() || path.starts_with("builtin:") {
        return;
    }
    if !std::path::Path::new(&path).exists() {
        imported.general.recording_sound_path = String::new();
        adjusted.push(report(
            "Recording",
            "adjusted",
            format!(
                "Recording sound '{path}' was not found on this machine; using the built-in chime."
            ),
        ));
    }
}

/// Machine-specific reconciliation for input-device indices (finding #14). An
/// `audio.inputDeviceIndex` / `audio.clamshellMicrophone` saved on another machine
/// may point past THIS host's input-device list; reset any out-of-range index to
/// the system default (`null`) and report it. Best-effort: if the device list
/// can't be enumerated, indices are left untouched. Still unreconcilable here: the
/// backend-only core-blob mic index and the free-form wakeword phrase.
pub(super) fn reconcile_audio_devices(
    imported: &mut WinsttSettings,
    adjusted: &mut Vec<SettingsRestoreItem>,
) {
    // Skip enumerating the audio host entirely when there's nothing to check.
    if imported.audio.input_device_index.is_none() && imported.audio.clamshell_microphone.is_none()
    {
        return;
    }
    let Ok(devices) = crate::audio_toolkit::list_input_devices() else {
        return;
    };
    reconcile_audio_device_indices(imported, devices.len() as i64, adjusted);
}

/// Pure core of [`reconcile_audio_devices`], split out so the range logic is unit
/// testable without touching the audio host. Indices are 0-based, so any index
/// `>= device_count` (including everything when `device_count == 0`) is invalid.
pub(super) fn reconcile_audio_device_indices(
    imported: &mut WinsttSettings,
    device_count: i64,
    adjusted: &mut Vec<SettingsRestoreItem>,
) {
    if let Some(index) = imported.audio.input_device_index
        && index >= device_count
    {
        imported.audio.input_device_index = None;
        adjusted.push(report(
            "Recording",
            "adjusted",
            format!(
                "Saved microphone #{index} is not present on this machine ({device_count} input device(s)); using the system default."
            ),
        ));
    }
    if let Some(index) = imported.audio.clamshell_microphone
        && index >= device_count
    {
        imported.audio.clamshell_microphone = None;
        adjusted.push(report(
            "Recording",
            "adjusted",
            format!(
                "Saved clamshell microphone #{index} is not present on this machine; the clamshell override was disabled."
            ),
        ));
    }
}

pub(super) fn restored_report() -> Vec<SettingsRestoreItem> {
    IMPORT_SECTIONS
        .iter()
        .map(|(_, area)| report(area, "restored", format!("{area} settings were restored.")))
        .collect()
}

pub(super) fn reconcile_imported_settings(
    parsed: ParsedImport,
    current: &WinsttSettings,
    availability: &SettingsAvailability,
) -> (WinsttSettings, Vec<SettingsRestoreItem>) {
    let ParsedImport {
        mut settings,
        llm_configurations: _,
    } = parsed;
    let mut adjusted = Vec::new();
    preserve_target_secrets(&mut settings, current);

    reconcile_general_paths(&mut settings, &mut adjusted);
    reconcile_audio_devices(&mut settings, &mut adjusted);
    reconcile_stt_model(&mut settings, current, availability, &mut adjusted);
    reconcile_realtime_model(&mut settings, availability, &mut adjusted);
    reconcile_llm(&mut settings, availability, &mut adjusted);
    reconcile_tts(&mut settings, current, availability, &mut adjusted);

    (settings, adjusted)
}
