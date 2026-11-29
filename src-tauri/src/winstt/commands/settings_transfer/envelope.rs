//! The export-file envelope: secret redaction, JSON serialization, and the strict
//! import parser (format/version check + exact section shapes).

use super::*;

pub(super) fn report(area: &str, status: &str, message: impl Into<String>) -> SettingsRestoreItem {
    SettingsRestoreItem {
        area: area.to_string(),
        status: status.to_string(),
        message: message.into(),
    }
}

pub(super) fn now_epoch_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs())
}

pub(super) fn default_export_filename() -> String {
    format!("winstt-settings-{}.json", now_epoch_seconds())
}

/// Redact one secret for the EXPORT file — always the BARE sentinel, never the
/// last-4 hint the renderer mask carries.
///
/// WHY the divergence: an exported settings file LEAVES THE MACHINE (backup
/// folder, cloud sync, a shared bug report), while the renderer mask never does.
/// A file that outlives its machine must carry no key material at all — not even
/// 4 characters, which narrow a brute force and are enough to fingerprint which
/// key an account is using. Keep this call site independent of
/// `settings_store::mask_secret_for_renderer`.
pub(super) fn redact_secret(value: &mut String) {
    if !value.trim().is_empty() {
        *value = SECRET_PRESENT_SENTINEL.to_string();
    }
}

pub(super) fn redact_export_secrets(settings: &mut WinsttSettings) {
    redact_secret(&mut settings.llm.openrouter_api_key);
    redact_secret(&mut settings.integrations.elevenlabs.api_key);
    // The backend-only `core` blob and any secret material it carries are stripped in
    // `export_file_json` — it is never re-imported (`full_settings_patch` ignores
    // it), so exporting it would only leak secrets/machine state.
}

/// Serialize an export file to bytes with the backend-only `core` section
/// removed. `core` is never re-imported and can carry secret material, so it is
/// dropped here to honour the "secrets are sentinel-only" export contract.
pub(super) fn export_file_json(file: &SettingsExportFile) -> Result<Vec<u8>, serde_json::Error> {
    let mut value = serde_json::to_value(file)?;
    if let Some(settings) = value
        .get_mut("settings")
        .and_then(serde_json::Value::as_object_mut)
    {
        settings.remove("core");
        // Backend-only, like `core`: the store schema revision is a property of
        // the MACHINE's persisted tree, not of a portable backup (the envelope
        // has its own `version` gate).
        settings.remove("schemaVersion");
    }
    serde_json::to_vec_pretty(&value)
}

pub(super) fn preserve_target_secrets(imported: &mut WinsttSettings, current: &WinsttSettings) {
    imported.llm.openrouter_api_key = current.llm.openrouter_api_key.clone();
    imported.integrations.elevenlabs.api_key = current.integrations.elevenlabs.api_key.clone();
    imported.integrations.elevenlabs.verified = current.integrations.elevenlabs.verified;
    imported.integrations.elevenlabs.last_verified_at =
        current.integrations.elevenlabs.last_verified_at;
}

/// Top-level import sections, paired with the human-readable area name shown in
/// the import report. The order here is the report order.
pub(super) const IMPORT_SECTIONS: &[(&str, &str)] = &[
    ("global", "General"),
    ("model", "Transcription"),
    ("quality", "Transcription quality"),
    ("audio", "Recording"),
    ("general", "Output & behavior"),
    ("hotkey", "Shortcuts"),
    ("dictionary", "Vocabulary"),
    ("snippets", "Snippets"),
    ("llm", "Processing"),
    ("tts", "Read Aloud"),
    ("integrations", "Integrations"),
];

/// A current-format settings export after exact schema validation.
#[derive(Debug)]
pub(super) struct ParsedImport {
    pub(super) settings: WinsttSettings,
    /// Raw saved-LLM-configurations blob recovered from the backup's
    /// `llmConfigurations` field (re-serialized to a compact string ready for
    /// `localStorage.setItem`), or `None` when none were exported.
    pub(super) llm_configurations: Option<String>,
}

pub(super) fn settings_from_envelope(
    root: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let root_object = root
        .as_object()
        .ok_or_else(|| "Invalid settings backup: expected a JSON object.".to_string())?;
    const REQUIRED: &[&str] = &["format", "version", "appVersion", "exportedAt", "settings"];
    const ALLOWED: &[&str] = &[
        "format",
        "version",
        "appVersion",
        "exportedAt",
        "settings",
        "llmConfigurations",
    ];
    let missing = REQUIRED
        .iter()
        .filter(|key| !root_object.contains_key(**key))
        .copied()
        .collect::<Vec<_>>();
    if !missing.is_empty() {
        return Err(format!(
            "Invalid settings backup: missing field(s): {}.",
            missing.join(", ")
        ));
    }
    let unknown = root_object
        .keys()
        .filter(|key| !ALLOWED.contains(&key.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    if !unknown.is_empty() {
        return Err(format!(
            "Invalid settings backup: unknown field(s): {}.",
            unknown.join(", ")
        ));
    }
    if root
        .get("appVersion")
        .and_then(serde_json::Value::as_str)
        .is_none()
    {
        return Err("Invalid settings backup: appVersion must be a string.".to_string());
    }
    if root
        .get("exportedAt")
        .and_then(serde_json::Value::as_u64)
        .is_none()
    {
        return Err("Invalid settings backup: exportedAt must be an unsigned integer.".to_string());
    }
    let format = root
        .get("format")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Invalid settings backup: missing format.".to_string())?;
    if format != SETTINGS_EXPORT_FORMAT {
        return Err(format!(
            "Unsupported settings backup format '{format}'; expected '{SETTINGS_EXPORT_FORMAT}'."
        ));
    }
    let version = root
        .get("version")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| "Invalid settings backup: missing version.".to_string())?;
    if version != u64::from(SETTINGS_EXPORT_VERSION) {
        return Err(format!(
            "Unsupported settings backup version {version}; expected {SETTINGS_EXPORT_VERSION}."
        ));
    }
    root.get("settings")
        .cloned()
        .ok_or_else(|| "Invalid settings backup: missing settings payload.".to_string())
}

pub(super) fn validate_exact_shape(
    input: &serde_json::Value,
    canonical: &serde_json::Value,
    path: &str,
) -> Result<(), String> {
    match (input, canonical) {
        (serde_json::Value::Object(input), serde_json::Value::Object(canonical)) => {
            let missing = canonical
                .keys()
                .filter(|key| !input.contains_key(*key))
                .cloned()
                .collect::<Vec<_>>();
            let unknown = input
                .keys()
                .filter(|key| !canonical.contains_key(*key))
                .cloned()
                .collect::<Vec<_>>();
            if !missing.is_empty() || !unknown.is_empty() {
                return Err(format!(
                    "Invalid settings backup at '{path}': missing [{}], unknown [{}].",
                    missing.join(", "),
                    unknown.join(", ")
                ));
            }
            for (key, value) in input {
                validate_exact_shape(value, &canonical[key], &format!("{path}.{key}"))?;
            }
        }
        (serde_json::Value::Array(input), serde_json::Value::Array(canonical)) => {
            for (index, (value, canonical_value)) in input.iter().zip(canonical).enumerate() {
                validate_exact_shape(value, canonical_value, &format!("{path}[{index}]"))?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn parse_import(bytes: &[u8]) -> Result<ParsedImport, String> {
    let root: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|err| format!("Invalid settings JSON: {err}"))?;

    // Saved LLM configurations travel alongside `settings` as the top-level
    // `llmConfigurations` field (embedded parsed JSON). Read it before `root` may
    // be moved into `settings_value` below. Re-serialize to a compact string ready
    // for `localStorage.setItem`.
    let llm_configurations = root
        .get("llmConfigurations")
        .filter(|value| !value.is_null())
        .and_then(|value| serde_json::to_string(value).ok());

    let settings_value = settings_from_envelope(&root)?;
    let Some(_) = settings_value.as_object() else {
        return Err("Invalid settings payload: expected a JSON object.".to_string());
    };

    let settings: WinsttSettings = serde_json::from_value(settings_value.clone())
        .map_err(|err| format!("Invalid settings payload: {err}"))?;
    let mut canonical = serde_json::to_value(&settings)
        .map_err(|err| format!("Could not validate settings payload: {err}"))?;
    if let Some(canonical_map) = canonical.as_object_mut() {
        canonical_map.remove("core");
        // Stripped from exports (see `export_file_json`), so the shape check
        // must not require it either.
        canonical_map.remove("schemaVersion");
    }
    validate_exact_shape(&settings_value, &canonical, "settings")?;

    Ok(ParsedImport {
        settings,
        llm_configurations,
    })
}
