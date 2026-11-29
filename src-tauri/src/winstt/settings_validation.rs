//! Settings-tree validation (per-section bounds, ids, hotkeys, presets, paths) and the
//! field-level salvage that keeps a patch's valid fields when one fails. Pure logic over
//! `WinsttSettings`; `commands::settings::apply_settings_patch` is the caller.

use crate::winstt::settings_schema::{
    AppProfileRule, AudioSettings, CustomModifier, DictionaryEntry, GeneralSettings,
    IntegrationsSettings, LlmFeatureBase, LlmSettings, ModelSettings, PresetEntry, PresetKey,
    QualitySettings, SnippetEntry, SoundLibraryEntry, TtsCloud, TtsSettings, WinsttSettings,
};

/// Full-tree validation over every section. Production paths validate SCOPED
/// subsets via [`validate_sections`] (the patch path passes the posted sections,
/// the swap path passes `["model"]`); tests assert the complete ruleset here.
#[cfg(test)]
pub(crate) fn validate_settings(settings: &WinsttSettings) -> Result<(), String> {
    validate_sections(
        settings,
        &[
            "global",
            "model",
            "quality",
            "audio",
            "general",
            "hotkey",
            "dictionary",
            "snippets",
            "llm",
            "tts",
            "integrations",
        ],
    )
}

/// Field-level salvage of patched sections that fail validation — the write-time
/// mirror of `settings_store::salvage_section_fields` (which salvages PARSE
/// failures), with the section validator as the oracle instead of serde.
///
/// Why: validation rules drift between app versions (catalog memberships, hotkey
/// token allowlists, builtin-asset lists, numeric ranges, endpoint rules). A
/// section is always posted WHOLE, so one field persisted under an older rule
/// set would otherwise make every future save of that section fail — observed
/// classes: a retired TTS catalog id breaking even the pill's speed slider, a
/// once-allowed non-loopback Ollama endpoint breaking background auto-learning.
///
/// Strategy per failing section: rebuild over a base (the PERSISTED section if
/// it still validates, else the schema defaults), then layer each incoming field
/// one at a time, keeping it only while the section stays valid. Good edits in
/// the same save survive; only the offending field reverts (to its persisted
/// value, or its default when the persisted value is itself the drifted one).
/// Array sections (dictionary/snippets) salvage per ENTRY instead. Errors only
/// if a section is somehow still invalid after salvage (defaults always
/// validate, so that would be a bug).
pub(crate) fn salvage_invalid_sections(
    next: &mut WinsttSettings,
    previous: &WinsttSettings,
    sections: &[&str],
) -> Result<(), String> {
    let failing: Vec<&str> = sections
        .iter()
        .copied()
        .filter(|section| validate_sections(next, &[*section]).is_err())
        .collect();
    if failing.is_empty() {
        return Ok(());
    }
    let mut tree = serde_json::to_value(&*next).map_err(|e| e.to_string())?;
    let previous_tree = serde_json::to_value(previous).map_err(|e| e.to_string())?;
    let defaults_tree =
        serde_json::to_value(WinsttSettings::default()).map_err(|e| e.to_string())?;
    for section in failing {
        let incoming = tree
            .get(section)
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        let base = if validate_sections(previous, &[section]).is_ok() {
            previous_tree.get(section).cloned()
        } else {
            defaults_tree.get(section).cloned()
        }
        .unwrap_or(serde_json::Value::Null);
        salvage_section_value(&mut tree, section, incoming, base)?;
    }
    *next = serde_json::from_value(tree).map_err(|e| e.to_string())?;
    validate_sections(next, sections)
}

/// Salvage one section in `tree`: layer `incoming` over `base` piecewise
/// (object → per field, array → per entry), keeping each piece only while
/// `validate_sections` accepts the section. Logs every dropped piece.
fn salvage_section_value(
    tree: &mut serde_json::Value,
    section: &str,
    incoming: serde_json::Value,
    base: serde_json::Value,
) -> Result<(), String> {
    let section_valid = |tree: &serde_json::Value| -> Result<bool, String> {
        let candidate: WinsttSettings =
            serde_json::from_value(tree.clone()).map_err(|e| e.to_string())?;
        Ok(validate_sections(&candidate, &[section]).is_ok())
    };
    match incoming {
        serde_json::Value::Object(fields) => {
            tree[section] = base;
            for (field, value) in fields {
                let kept = tree[section]
                    .as_object()
                    .and_then(|obj| obj.get(&field).cloned());
                tree[section][&field] = value;
                if !section_valid(tree)? {
                    log::warn!(
                        "[settings] salvaged `{section}.{field}`: incoming value fails current \
                         validation; kept the persisted/default value instead"
                    );
                    match kept {
                        Some(previous_value) => tree[section][&field] = previous_value,
                        None => {
                            if let Some(obj) = tree[section].as_object_mut() {
                                obj.remove(&field);
                            }
                        }
                    }
                }
            }
        }
        serde_json::Value::Array(entries) => {
            tree[section] = serde_json::Value::Array(Vec::new());
            for (index, entry) in entries.into_iter().enumerate() {
                if let Some(items) = tree[section].as_array_mut() {
                    items.push(entry);
                }
                if !section_valid(tree)? {
                    log::warn!(
                        "[settings] salvaged `{section}[{index}]`: entry fails current \
                         validation; dropped it"
                    );
                    if let Some(items) = tree[section].as_array_mut() {
                        items.pop();
                    }
                }
            }
        }
        other => {
            tree[section] = other;
            if !section_valid(tree)? {
                log::warn!(
                    "[settings] salvaged `{section}`: value fails current validation; reset to \
                     the persisted/default value"
                );
                tree[section] = base;
            }
        }
    }
    Ok(())
}

/// Validate only the named top-level sections of a merged tree.
///
/// The patch path validates ONLY the sections the caller actually posts: an
/// invalid value already sitting in a PERSISTED, untouched section (e.g. an app
/// update retiring a quantization the catalog used to publish, or a stale LLM
/// model id) must degrade that one section — never permanently reject every
/// future save of every other section, and never fail an STT model swap.
pub(crate) fn validate_sections(
    settings: &WinsttSettings,
    sections: &[&str],
) -> Result<(), String> {
    for section in sections {
        match *section {
            "model" => validate_model_settings(&settings.model)?,
            "quality" => validate_quality_settings(&settings.quality)?,
            "audio" => validate_audio_settings(&settings.audio)?,
            "general" => validate_general_settings(&settings.general)?,
            "hotkey" => validate_hotkey(
                "hotkey.pushToTalkKey",
                &settings.hotkey.push_to_talk_key,
                true,
            )?,
            "dictionary" => validate_dictionary(&settings.dictionary)?,
            "snippets" => validate_snippets(&settings.snippets)?,
            "llm" => {
                validate_llm_settings(&settings.llm)?;
                validate_presets(&settings.llm.dictation.presets)?;
                validate_presets(&settings.llm.transforms.presets)?;
                crate::winstt::llm::validate_loopback_ollama_endpoint(&settings.llm.endpoint)?;
            }
            "tts" => validate_tts_settings(&settings.tts)?,
            "integrations" => validate_integrations(&settings.integrations)?,
            // `global` has no field validators (enum-typed; serde rejects bad values).
            _ => {}
        }
    }
    Ok(())
}

const MAX_ID_LEN: usize = 128;
const MAX_MODEL_ID_LEN: usize = 256;
const MAX_ENDPOINT_LEN: usize = 256;
const MAX_SECRET_LEN: usize = 8 * 1024;
const MAX_HOTKEY_LEN: usize = 96;
const MAX_LANGUAGE_LEN: usize = 32;
const MAX_LANGUAGE_CANDIDATES: usize = 16;
const MAX_PROMPT_LEN: usize = 16 * 1024;
const MAX_SHORT_TEXT_LEN: usize = 256;
const MAX_REPLACEMENT_LEN: usize = 2 * 1024;
const MAX_SNIPPET_EXPANSION_LEN: usize = 16 * 1024;
pub(crate) const MAX_DICTIONARY_ENTRIES: usize = 2_000;
const MAX_SNIPPETS: usize = 1_000;
const MAX_CUSTOM_MODIFIERS: usize = 128;
const MAX_APP_PROFILES: usize = 128;
const MAX_PRESETS: usize = 10;
const MAX_SOUND_LIBRARY_ENTRIES: usize = 50;
const MAX_CONTEXT_LIST_ENTRIES: usize = 256;
const MAX_CONTEXT_ENTRY_LEN: usize = 253;
const MAX_CUSTOM_WAKE_WORDS: usize = 32;
const MAX_DEVICE_SENSITIVITY_ENTRIES: usize = 128;
const MAX_DEVICE_ID_LEN: usize = 512;
const MAX_PATH_LEN: usize = 4096;
pub(crate) const MAX_OUTPUT_TOKENS: i64 = 200_000;
const BUILTIN_RECORDING_SOUND_FILES: &[&str] = &["marimba_start.wav"];

fn validate_model_settings(model: &ModelSettings) -> Result<(), String> {
    validate_model_id("model.asrPromptModel", &model.asr_prompt_model, false)?;
    if !matches!(
        model.asr_prompt_source.as_str(),
        "off" | "custom" | "cleanupPresets"
    ) {
        return Err("model.asrPromptSource must be off, custom or cleanupPresets".into());
    }
    if model.asr_instruction.len() > 16_384 || model.asr_instruction.contains('\0') {
        return Err(
            "model.asrInstruction must be at most 16384 UTF-8 bytes and contain no NUL".into(),
        );
    }
    validate_model_id("model.model", &model.model, true)?;
    // `realtimeModel` is OPTIONAL: `""` is the "no live-preview model" state.
    // The renderer's swap logic clears it whenever the chosen main model has no
    // native-streaming companion (see apply-swap.ts `realtimePatchForMainSwap`),
    // `cleanup` clears it on quant deletion, and `runtime.rs` already maps empty
    // → `None`. Requiring it non-empty rejected the WHOLE save when a user picked
    // a non-streaming model (e.g. GigaAM RU), reverting their pick to the default.
    validate_model_id("model.realtimeModel", &model.realtime_model, false)?;
    validate_short_text("model.language", &model.language, MAX_LANGUAGE_LEN, false)?;
    validate_collection_len(
        "model.languageCandidates",
        model.language_candidates.len(),
        MAX_LANGUAGE_CANDIDATES,
    )?;
    for (index, language) in model.language_candidates.iter().enumerate() {
        validate_short_text(
            &format!("model.languageCandidates[{index}]"),
            language,
            MAX_LANGUAGE_LEN,
            false,
        )?;
    }
    validate_quantization(&model.model, &model.onnx_quantization)?;
    validate_text("model.initialPrompt", &model.initial_prompt, MAX_PROMPT_LEN)?;
    validate_text(
        "model.initialPromptRealtime",
        &model.initial_prompt_realtime,
        MAX_PROMPT_LEN,
    )?;
    Ok(())
}

fn validate_quality_settings(quality: &QualitySettings) -> Result<(), String> {
    for (path, value, min, max) in [
        (
            "quality.realtimeProcessingPause",
            quality.realtime_processing_pause,
            0.0,
            30.0,
        ),
        (
            "quality.initRealtimeAfterSeconds",
            quality.init_realtime_after_seconds,
            0.0,
            30.0,
        ),
        (
            "quality.earlyTranscriptionOnSilence",
            quality.early_transcription_on_silence,
            0.0,
            30.0,
        ),
        (
            "quality.smartEndpointSpeed",
            quality.smart_endpoint_speed,
            0.5,
            3.0,
        ),
        (
            "quality.endOfSentenceDetectionPause",
            quality.end_of_sentence_detection_pause,
            0.1,
            5.0,
        ),
        (
            "quality.midSentenceDetectionPause",
            quality.mid_sentence_detection_pause,
            0.1,
            10.0,
        ),
        (
            "quality.unknownSentenceDetectionPause",
            quality.unknown_sentence_detection_pause,
            0.1,
            5.0,
        ),
    ] {
        validate_finite_range(path, value, min, max)?;
    }
    Ok(())
}

fn validate_audio_settings(audio: &AudioSettings) -> Result<(), String> {
    validate_optional_non_negative_i64("audio.inputDeviceIndex", audio.input_device_index)?;
    for (path, value, min, max) in [
        ("audio.sampleRate", audio.sample_rate, 8_000, 192_000),
        ("audio.bufferSize", audio.buffer_size, 64, 16_384),
        ("audio.webrtcSensitivity", audio.webrtc_sensitivity, 0, 3),
        (
            "audio.extraRecordingBufferMs",
            audio.extra_recording_buffer_ms,
            0,
            2_000,
        ),
    ] {
        validate_i64_range(path, value, min, max)?;
    }
    for (path, value, min, max) in [
        (
            "audio.sileroSensitivity",
            audio.silero_sensitivity,
            0.0,
            1.0,
        ),
        (
            "audio.postSpeechSilenceDuration",
            audio.post_speech_silence_duration,
            0.1,
            10.0,
        ),
        (
            "audio.minGapBetweenRecordings",
            audio.min_gap_between_recordings,
            0.0,
            30.0,
        ),
        (
            "audio.preRecordingBufferDuration",
            audio.pre_recording_buffer_duration,
            0.0,
            30.0,
        ),
    ] {
        validate_finite_range(path, value, min, max)?;
    }
    validate_collection_len(
        "audio.sileroSensitivityByDeviceName",
        audio.silero_sensitivity_by_device_name.len(),
        MAX_DEVICE_SENSITIVITY_ENTRIES,
    )?;
    for (device, sensitivity) in &audio.silero_sensitivity_by_device_name {
        validate_short_text(
            "audio.sileroSensitivityByDeviceName key",
            device,
            MAX_SHORT_TEXT_LEN,
            true,
        )?;
        validate_finite_range(
            &format!("audio.sileroSensitivityByDeviceName[{device}]"),
            *sensitivity,
            0.0,
            1.0,
        )?;
    }
    validate_optional_non_negative_i64("audio.clamshellMicrophone", audio.clamshell_microphone)?;
    Ok(())
}

fn validate_general_settings(general: &GeneralSettings) -> Result<(), String> {
    validate_i64_range(
        "general.systemAudioReductionWhileDictating",
        general.system_audio_reduction_while_dictating,
        0,
        100,
    )?;
    validate_recording_sound_path(&general.recording_sound_path, "general.recordingSoundPath")?;
    validate_sound_library(&general.recording_sound_library)?;
    validate_hotkey("general.repasteHotkey", &general.repaste_hotkey, true)?;
    validate_optional_non_negative_i64(
        "general.loopbackDeviceIndex",
        general.loopback_device_index,
    )?;
    validate_short_text("general.wakeWord", &general.wake_word, 64, false)?;
    validate_collection_len(
        "general.customWakeWords",
        general.custom_wake_words.len(),
        MAX_CUSTOM_WAKE_WORDS,
    )?;
    for (index, wake_word) in general.custom_wake_words.iter().enumerate() {
        validate_short_text(
            &format!("general.customWakeWords[{index}]"),
            wake_word,
            64,
            true,
        )?;
    }
    validate_finite_range(
        "general.wakeWordSensitivity",
        general.wake_word_sensitivity,
        0.0,
        1.0,
    )?;
    validate_finite_range(
        "general.wakeWordTimeout",
        general.wake_word_timeout,
        1.0,
        30.0,
    )?;
    for (path, value, min, max) in [
        (
            "general.visualizerBarCount",
            general.visualizer_bar_count,
            3,
            21,
        ),
        (
            "general.visualizerRadialDotCount",
            general.visualizer_radial_dot_count,
            6,
            48,
        ),
        (
            "general.visualizerRadialRadius",
            general.visualizer_radial_radius,
            20,
            90,
        ),
        (
            "general.visualizerGridRows",
            general.visualizer_grid_rows,
            3,
            8,
        ),
        (
            "general.visualizerGridColumns",
            general.visualizer_grid_columns,
            3,
            8,
        ),
        (
            "general.visualizerGridSpeed",
            general.visualizer_grid_speed,
            1,
            10,
        ),
        (
            "general.visualizerWaveLineWidth",
            general.visualizer_wave_line_width,
            1,
            6,
        ),
        (
            "general.visualizerWaveSmoothing",
            general.visualizer_wave_smoothing,
            0,
            100,
        ),
        (
            "general.visualizerWaveColorShift",
            general.visualizer_wave_color_shift,
            0,
            100,
        ),
        (
            "general.visualizerAuraBlur",
            general.visualizer_aura_blur,
            0,
            100,
        ),
        (
            "general.visualizerAuraBloom",
            general.visualizer_aura_bloom,
            0,
            100,
        ),
        (
            "general.visualizerAuraColorShift",
            general.visualizer_aura_color_shift,
            0,
            100,
        ),
        (
            "general.historyMaxEntries",
            general.history_max_entries,
            10,
            10_000,
        ),
        (
            "general.dictionaryContextChars",
            general.dictionary_context_chars,
            220,
            1000,
        ),
    ] {
        validate_i64_range(path, value, min, max)?;
    }
    validate_context_list("general.contextAllowList", &general.context_allow_list)?;
    validate_context_list("general.contextDenyList", &general.context_deny_list)?;
    if let Some(onboarded_at) = general.onboarded_at {
        validate_i64_range("general.onboardedAt", onboarded_at, 0, i64::MAX)?;
    }
    validate_text(
        "general.outputDeviceId",
        &general.output_device_id,
        MAX_DEVICE_ID_LEN,
    )?;
    Ok(())
}

pub(crate) fn validate_dictionary(dictionary: &[DictionaryEntry]) -> Result<(), String> {
    validate_collection_len("dictionary", dictionary.len(), MAX_DICTIONARY_ENTRIES)?;
    for (index, entry) in dictionary.iter().enumerate() {
        let base = format!("dictionary[{index}]");
        validate_short_text(&format!("{base}.id"), &entry.id, MAX_ID_LEN, true)?;
        validate_short_text(
            &format!("{base}.term"),
            &entry.term,
            MAX_SHORT_TEXT_LEN,
            true,
        )?;
        if let Some(replacement) = &entry.replacement {
            validate_text(
                &format!("{base}.replacement"),
                replacement,
                MAX_REPLACEMENT_LEN,
            )?;
        }
    }
    Ok(())
}

pub(crate) fn validate_snippets(snippets: &[SnippetEntry]) -> Result<(), String> {
    validate_collection_len("snippets", snippets.len(), MAX_SNIPPETS)?;
    for (index, entry) in snippets.iter().enumerate() {
        let base = format!("snippets[{index}]");
        validate_short_text(&format!("{base}.id"), &entry.id, MAX_ID_LEN, true)?;
        validate_short_text(
            &format!("{base}.trigger"),
            &entry.trigger,
            MAX_SHORT_TEXT_LEN,
            true,
        )?;
        validate_text(
            &format!("{base}.expansion"),
            &entry.expansion,
            MAX_SNIPPET_EXPANSION_LEN,
        )?;
        if entry.expansion.trim().is_empty() {
            return Err(format!("{base}.expansion must not be empty"));
        }
    }
    Ok(())
}

fn validate_llm_settings(llm: &LlmSettings) -> Result<(), String> {
    validate_text("llm.endpoint", &llm.endpoint, MAX_ENDPOINT_LEN)?;
    validate_text(
        "llm.openrouterApiKey",
        &llm.openrouter_api_key,
        MAX_SECRET_LEN,
    )?;
    validate_i64_range("llm.timeout", llm.timeout, 1_000, 30_000)?;
    validate_hotkey("llm.profileSwapHotkey", &llm.profile_swap_hotkey, true)?;
    validate_model_id("llm.localModel", &llm.local_model, false)?;
    validate_llm_feature_base("llm.dictation", &llm.dictation.base)?;
    validate_short_text(
        "llm.dictation.configurationId",
        &llm.dictation.configuration_id,
        MAX_ID_LEN,
        false,
    )?;
    validate_presets_len("llm.dictation.presets", &llm.dictation.presets)?;
    validate_custom_modifiers(
        "llm.dictation.customModifiers",
        &llm.dictation.custom_modifiers,
    )?;
    validate_llm_feature_base("llm.readAloud", &llm.read_aloud.base)?;
    validate_short_text(
        "llm.readAloud.configurationId",
        &llm.read_aloud.configuration_id,
        MAX_ID_LEN,
        false,
    )?;
    validate_presets_len("llm.readAloud.presets", &llm.read_aloud.presets)?;
    validate_presets(&llm.read_aloud.presets)?;
    validate_custom_modifiers(
        "llm.readAloud.customModifiers",
        &llm.read_aloud.custom_modifiers,
    )?;
    validate_llm_feature_base("llm.transforms", &llm.transforms.base)?;
    validate_short_text(
        "llm.transforms.configurationId",
        &llm.transforms.configuration_id,
        MAX_ID_LEN,
        false,
    )?;
    validate_presets_len("llm.transforms.presets", &llm.transforms.presets)?;
    validate_custom_modifiers(
        "llm.transforms.customModifiers",
        &llm.transforms.custom_modifiers,
    )?;
    validate_hotkey("llm.transforms.hotkey", &llm.transforms.hotkey, true)?;
    validate_app_profiles(&llm.app_profiles.rules)?;
    Ok(())
}

fn validate_llm_feature_base(path: &str, base: &LlmFeatureBase) -> Result<(), String> {
    validate_model_id(&format!("{path}.model"), &base.model, false)?;
    validate_model_id(
        &format!("{path}.openrouterModel"),
        &base.openrouter_model,
        false,
    )?;
    validate_model_id(
        &format!("{path}.openrouterFallbackModel"),
        &base.openrouter_fallback_model,
        false,
    )?;
    if let Some(tokens) = base.max_output_tokens {
        validate_i64_range(
            &format!("{path}.maxOutputTokens"),
            tokens,
            1,
            MAX_OUTPUT_TOKENS,
        )?;
    }
    Ok(())
}

fn validate_custom_modifiers(path: &str, items: &[CustomModifier]) -> Result<(), String> {
    validate_collection_len(path, items.len(), MAX_CUSTOM_MODIFIERS)?;
    let mut ids = std::collections::HashSet::new();
    for (index, modifier) in items.iter().enumerate() {
        let base = format!("{path}[{index}]");
        validate_short_text(&format!("{base}.id"), &modifier.id, MAX_ID_LEN, true)?;
        if !ids.insert(modifier.id.as_str()) {
            return Err(format!("{path}: duplicate modifier id `{}`", modifier.id));
        }
        validate_short_text(
            &format!("{base}.name"),
            &modifier.name,
            MAX_SHORT_TEXT_LEN,
            false,
        )?;
        validate_text(&format!("{base}.prompt"), &modifier.prompt, MAX_PROMPT_LEN)?;
        if matches!(
            modifier.level,
            Some(crate::winstt::settings_schema::PresetLevel::Caveman)
        ) {
            return Err(format!(
                "{base}.level: caveman is reserved for the concise preset"
            ));
        }
    }
    Ok(())
}

fn validate_app_profiles(rules: &[AppProfileRule]) -> Result<(), String> {
    validate_collection_len("llm.appProfiles.rules", rules.len(), MAX_APP_PROFILES)?;
    let mut ids = std::collections::HashSet::new();
    for (index, rule) in rules.iter().enumerate() {
        let path = format!("llm.appProfiles.rules[{index}]");
        validate_short_text(&format!("{path}.id"), &rule.id, MAX_ID_LEN, true)?;
        if !ids.insert(rule.id.as_str()) {
            return Err(format!(
                "llm.appProfiles.rules: duplicate rule id `{}`",
                rule.id
            ));
        }
        validate_short_text(
            &format!("{path}.appExe"),
            &rule.app_exe,
            MAX_SHORT_TEXT_LEN,
            false,
        )?;
        validate_text(
            &format!("{path}.titlePattern"),
            &rule.title_pattern,
            MAX_SHORT_TEXT_LEN,
        )?;
        validate_text(
            &format!("{path}.urlPattern"),
            &rule.url_pattern,
            MAX_ENDPOINT_LEN,
        )?;
        validate_short_text(
            &format!("{path}.configurationId"),
            &rule.configuration_id,
            MAX_ID_LEN,
            false,
        )?;
        validate_short_text(
            &format!("{path}.configurationName"),
            &rule.configuration_name,
            MAX_SHORT_TEXT_LEN,
            false,
        )?;
        validate_llm_feature_base(&format!("{path}.config"), &rule.config.base)?;
        validate_presets_len(&format!("{path}.config.presets"), &rule.config.presets)?;
        validate_presets(&rule.config.presets)?;
        validate_custom_modifiers(
            &format!("{path}.config.customModifiers"),
            &rule.config.custom_modifiers,
        )?;
    }
    Ok(())
}

fn validate_tts_settings(tts: &TtsSettings) -> Result<(), String> {
    if crate::winstt::tts::catalog::find(&tts.model).is_none() {
        return Err(format!(
            "tts.model is not in the TTS catalog: {}",
            tts.model
        ));
    }
    validate_model_id("tts.model", &tts.model, true)?;
    validate_short_text("tts.voice", &tts.voice, MAX_MODEL_ID_LEN, true)?;
    validate_short_text("tts.lang", &tts.lang, MAX_LANGUAGE_LEN, true)?;
    // Supertonic supports 0.4x; all other local engines clamp to their own
    // narrower floor at synthesis time.
    validate_finite_range("tts.speed", tts.speed, 0.4, 2.0)?;
    validate_hotkey("tts.hotkey", &tts.hotkey, true)?;
    validate_tts_cloud(&tts.cloud)?;
    Ok(())
}

fn validate_tts_cloud(cloud: &TtsCloud) -> Result<(), String> {
    validate_short_text("tts.cloud.voice", &cloud.voice, MAX_MODEL_ID_LEN, false)?;
    validate_model_id("tts.cloud.model", &cloud.model, true)?;
    validate_model_id("tts.cloud.openrouterModel", &cloud.openrouter_model, false)?;
    validate_short_text(
        "tts.cloud.openrouterVoice",
        &cloud.openrouter_voice,
        MAX_MODEL_ID_LEN,
        false,
    )?;
    validate_finite_range("tts.cloud.stability", cloud.stability, 0.0, 1.0)?;
    validate_finite_range("tts.cloud.similarity", cloud.similarity, 0.0, 1.0)?;
    validate_finite_range("tts.cloud.style", cloud.style, 0.0, 1.0)?;
    validate_finite_range("tts.cloud.speed", cloud.speed, 0.7, 1.2)?;
    Ok(())
}

fn validate_integrations(integrations: &IntegrationsSettings) -> Result<(), String> {
    validate_text(
        "integrations.elevenlabs.apiKey",
        &integrations.elevenlabs.api_key,
        MAX_SECRET_LEN,
    )?;
    if let Some(last_verified_at) = integrations.elevenlabs.last_verified_at {
        validate_i64_range(
            "integrations.elevenlabs.lastVerifiedAt",
            last_verified_at,
            0,
            i64::MAX,
        )?;
    }
    Ok(())
}

fn validate_presets_len(path: &str, presets: &[PresetEntry]) -> Result<(), String> {
    validate_collection_len(path, presets.len(), MAX_PRESETS)?;
    for (index, preset) in presets.iter().enumerate() {
        if let Some(target_lang) = &preset.target_lang {
            validate_short_text(
                &format!("{path}[{index}].targetLang"),
                target_lang,
                MAX_LANGUAGE_LEN,
                true,
            )?;
        }
    }
    Ok(())
}

fn validate_sound_library(library: &[SoundLibraryEntry]) -> Result<(), String> {
    validate_collection_len(
        "general.recordingSoundLibrary",
        library.len(),
        MAX_SOUND_LIBRARY_ENTRIES,
    )?;
    for (index, entry) in library.iter().enumerate() {
        let base = format!("general.recordingSoundLibrary[{index}]");
        validate_short_text(&format!("{base}.id"), &entry.id, MAX_ID_LEN, true)?;
        validate_short_text(
            &format!("{base}.name"),
            &entry.name,
            MAX_SHORT_TEXT_LEN,
            true,
        )?;
        validate_recording_sound_path(&entry.path, &format!("{base}.path"))?;
        if entry.path.is_empty() || entry.path.starts_with("builtin:") {
            return Err(format!(
                "{base}.path must point to a managed custom sound file"
            ));
        }
        if !has_extension(&entry.path, &["wav", "mp3"]) {
            return Err(format!("{base}.path must be a .wav or .mp3 file"));
        }
    }
    Ok(())
}

fn validate_recording_sound_path(path: &str, field: &str) -> Result<(), String> {
    validate_text(field, path, MAX_PATH_LEN)?;
    if path.is_empty() {
        return Ok(());
    }
    if let Some(file_name) = path.strip_prefix("builtin:") {
        if BUILTIN_RECORDING_SOUND_FILES.contains(&file_name) {
            return Ok(());
        }
        return Err(format!(
            "{field} is not an allowed built-in recording sound"
        ));
    }
    if has_parent_segment(path) {
        return Err(format!("{field} must not contain path traversal segments"));
    }
    if !has_extension(path, &["wav", "mp3", "ogg", "flac", "m4a", "aac"]) {
        return Err(format!("{field} must use a supported audio extension"));
    }
    Ok(())
}

fn validate_context_list(path: &str, entries: &[String]) -> Result<(), String> {
    validate_collection_len(path, entries.len(), MAX_CONTEXT_LIST_ENTRIES)?;
    for (index, entry) in entries.iter().enumerate() {
        let field = format!("{path}[{index}]");
        validate_short_text(&field, entry, MAX_CONTEXT_ENTRY_LEN, true)?;
        if entry.contains(['/', '\\']) {
            return Err(format!(
                "{field} must be an executable basename or host suffix"
            ));
        }
    }
    Ok(())
}

pub(crate) fn validate_quantization(model_id: &str, quantization: &str) -> Result<(), String> {
    validate_short_text(
        "model.onnxQuantization",
        quantization,
        MAX_SHORT_TEXT_LEN,
        false,
    )?;
    let quant = quantization.trim();
    if quant != quantization {
        return Err(
            "model.onnxQuantization must not contain leading or trailing whitespace".into(),
        );
    }
    const KNOWN_QUANTIZATIONS: &[&str] = &[
        "", "auto", "fp16", "fp16w", "q4", "q4f16", "bnb4", "int8", "uint8", "int4",
    ];
    if !KNOWN_QUANTIZATIONS.contains(&quant) {
        return Err(format!("unknown model.onnxQuantization: {quant}"));
    }
    if quant.is_empty() || quant == "auto" {
        return Ok(());
    }
    if let Some(entry) = crate::winstt::catalog::find(model_id)
        && !entry.available_quantizations.contains(&quant)
    {
        return Err(format!(
            "model.onnxQuantization '{quant}' is not available for model '{}'",
            entry.id
        ));
    }
    Ok(())
}

fn validate_model_id(path: &str, value: &str, required: bool) -> Result<(), String> {
    validate_short_text(path, value, MAX_MODEL_ID_LEN, required)?;
    if value.is_empty() {
        return Ok(());
    }
    if value.trim() != value {
        return Err(format!(
            "{path} must not contain leading or trailing whitespace"
        ));
    }
    if value.contains("..") || value.contains('\\') || value.contains("://") {
        return Err(format!("{path} has an invalid model id format"));
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':' | '@'))
    {
        return Err(format!("{path} contains unsupported model id characters"));
    }
    if let Some((provider, bare_id)) = crate::winstt::cloud_stt::split_model_id(value) {
        if bare_id.is_empty() {
            return Err(format!("{path} cloud model id is missing a provider model"));
        }
        if provider == crate::winstt::cloud_stt::CloudSttProvider::ElevenLabs
            && !crate::winstt::cloud_stt::cloud_models_for(provider)
                .iter()
                .any(|model| model.id == bare_id)
        {
            return Err(format!("{path} is not in the ElevenLabs STT catalog"));
        }
    }
    Ok(())
}

fn validate_hotkey(path: &str, value: &str, required: bool) -> Result<(), String> {
    validate_short_text(path, value, MAX_HOTKEY_LEN, required)?;
    if value.is_empty() {
        return Ok(());
    }
    if value.trim() != value {
        return Err(format!(
            "{path} must not contain leading or trailing whitespace"
        ));
    }
    let mut seen = Vec::<String>::new();
    let tokens: Vec<&str> = value.split('+').collect();
    if tokens.len() > 8 {
        return Err(format!("{path} has too many key parts"));
    }
    for token in tokens {
        let token = token.trim();
        if token.is_empty() {
            return Err(format!("{path} contains an empty key part"));
        }
        if token.len() > 32 || !is_supported_hotkey_token(token) {
            return Err(format!("{path} contains unsupported key token '{token}'"));
        }
        let normalized = token.to_ascii_lowercase();
        if seen.iter().any(|existing| existing == &normalized) {
            return Err(format!("{path} contains duplicate key token '{token}'"));
        }
        seen.push(normalized);
    }
    let binding_id = if path == "hotkey.pushToTalkKey" {
        "transcribe"
    } else {
        "settingsHotkey"
    };
    crate::shortcut::validate_binding_for_active_backend(binding_id, value)
        .map_err(|error| format!("{path} is not a usable global shortcut: {error}"))?;
    Ok(())
}

fn is_supported_hotkey_token(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "lctrl"
            | "rctrl"
            | "ctrl"
            | "control"
            | "lshift"
            | "rshift"
            | "shift"
            | "lalt"
            | "ralt"
            | "alt"
            | "altgr"
            | "lmeta"
            | "rmeta"
            | "meta"
            | "super"
            | "win"
            | "windows"
            | "cmd"
            | "command"
            | "space"
            | "tab"
            | "enter"
            | "return"
            | "escape"
            | "esc"
            | "backspace"
            | "delete"
            | "forwarddelete"
            | "insert"
            | "home"
            | "end"
            | "pageup"
            | "pagedown"
            | "arrowleft"
            | "arrowright"
            | "arrowup"
            | "arrowdown"
    ) || is_function_key(&lower)
        || (token.len() == 1 && token.chars().all(|c| c.is_ascii_graphic() && c != '+'))
}

fn is_function_key(token: &str) -> bool {
    let Some(number) = token.strip_prefix('f') else {
        return false;
    };
    matches!(number.parse::<u8>(), Ok(1..=24))
}

fn validate_text(path: &str, value: &str, max_len: usize) -> Result<(), String> {
    if value.len() > max_len {
        return Err(format!("{path} must be at most {max_len} bytes"));
    }
    if value.contains('\0') {
        return Err(format!("{path} must not contain NUL bytes"));
    }
    Ok(())
}

fn validate_short_text(
    path: &str,
    value: &str,
    max_len: usize,
    required: bool,
) -> Result<(), String> {
    validate_text(path, value, max_len)?;
    if value.chars().any(char::is_control) {
        return Err(format!("{path} must not contain control characters"));
    }
    if required && value.trim().is_empty() {
        return Err(format!("{path} must not be empty"));
    }
    Ok(())
}

fn validate_collection_len(path: &str, len: usize, max_len: usize) -> Result<(), String> {
    if len > max_len {
        return Err(format!("{path} has {len} entries; maximum is {max_len}"));
    }
    Ok(())
}

fn validate_i64_range(path: &str, value: i64, min: i64, max: i64) -> Result<(), String> {
    if value < min || value > max {
        return Err(format!("{path} must be between {min} and {max}"));
    }
    Ok(())
}

fn validate_optional_non_negative_i64(path: &str, value: Option<i64>) -> Result<(), String> {
    if let Some(value) = value {
        validate_i64_range(path, value, 0, i64::MAX)?;
    }
    Ok(())
}

fn validate_finite_range(path: &str, value: f64, min: f64, max: f64) -> Result<(), String> {
    if !value.is_finite() || value < min || value > max {
        return Err(format!(
            "{path} must be a finite number between {min} and {max}"
        ));
    }
    Ok(())
}

fn has_extension(path: &str, allowed: &[&str]) -> bool {
    std::path::Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            let ext = ext.to_ascii_lowercase();
            allowed.iter().any(|allowed| *allowed == ext)
        })
}

fn has_parent_segment(path: &str) -> bool {
    path.split(['/', '\\']).any(|part| part == "..")
}

pub(crate) fn validate_presets(presets: &[PresetEntry]) -> Result<(), String> {
    use std::collections::HashSet;

    let mut seen: HashSet<&'static str> = HashSet::new();
    let mut tone_count = 0;
    for p in presets {
        let key = p.key;
        let slug = preset_slug(key);
        if !seen.insert(slug) {
            return Err(format!("duplicate preset: {slug}"));
        }
        if is_tone_preset(key) {
            tone_count += 1;
            if tone_count > 1 {
                return Err("at most one tone preset is allowed".into());
            }
        }
        if p.level.is_some() && !is_leveled_preset(key) {
            return Err(format!("preset {slug} does not accept a level"));
        }
        if matches!(
            p.level,
            Some(crate::winstt::settings_schema::PresetLevel::Caveman)
        ) && key != PresetKey::Concise
        {
            return Err("caveman level is only allowed for concise".into());
        }
        if p.target_lang.is_some() && key != PresetKey::Translate {
            return Err(format!("preset {slug} does not accept a target language"));
        }
    }
    Ok(())
}

fn preset_slug(key: PresetKey) -> &'static str {
    match key {
        PresetKey::Neutral => "neutral",
        PresetKey::Formal => "formal",
        PresetKey::Friendly => "friendly",
        PresetKey::Technical => "technical",
        PresetKey::Concise => "concise",
        PresetKey::Summarize => "summarize",
        PresetKey::Reorder => "reorder",
        PresetKey::Restructure => "restructure",
        PresetKey::RewordForClarity => "rewordForClarity",
        PresetKey::Translate => "translate",
    }
}

fn is_tone_preset(key: PresetKey) -> bool {
    matches!(
        key,
        PresetKey::Neutral | PresetKey::Formal | PresetKey::Friendly | PresetKey::Technical
    )
}

fn is_leveled_preset(key: PresetKey) -> bool {
    matches!(key, PresetKey::Concise | PresetKey::Summarize)
}
