// Settings export/import for the settings window footer.
//
// The export file is deliberately plain JSON so users can keep a readable backup. Secrets are
// never exported; imports preserve the target machine's existing API keys and then reconcile model
// preferences against what is available locally or authenticated in the current install.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::command_auth;
use crate::winstt::catalog;
use crate::winstt::catalog_data::ModelCacheInfo;
use crate::winstt::cloud_stt::{CloudSttProvider, provider_of};
use crate::winstt::commands::settings::{
    SECRET_PRESENT_SENTINEL, apply_settings_replacement, read_settings,
};
use crate::winstt::managers::DownloadManager;
use crate::winstt::managers::llm_manager::LlmManager;
use crate::winstt::managers::tts_download_manager::{TtsCacheState, TtsDownloadManager};
use crate::winstt::settings_schema::{
    LlmFeatureBase, LlmProvider, TtsCloudProvider, TtsSource, WinsttSettings,
};
use crate::winstt::stt::cache_probe::probe_cache_states;
use crate::winstt::tts::catalog as tts_catalog;

const SETTINGS_TRANSFER_ALLOWED_WINDOWS: &[&str] = &["settings"];
const SETTINGS_EXPORT_FORMAT: &str = "winstt-settings";
const SETTINGS_EXPORT_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsExportResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsRestoreItem {
    pub area: String,
    pub status: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsImportResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub restored: Vec<SettingsRestoreItem>,
    pub adjusted: Vec<SettingsRestoreItem>,
    /// Raw saved-LLM-configurations blob (the `winstt:llm-configurations`
    /// localStorage value) recovered from the backup, if present. The renderer
    /// writes this back to localStorage — these configs live outside the backend
    /// settings tree. `None` when the export did not include saved configurations.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub llm_configurations: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsExportFile {
    format: String,
    version: u32,
    app_version: String,
    exported_at: u64,
    settings: WinsttSettings,
    /// Saved LLM configurations (the renderer's `winstt:llm-configurations`
    /// localStorage blob), embedded as parsed JSON so the backup stays readable.
    /// These live outside the backend settings tree; they carry no secrets.
    #[serde(skip_serializing_if = "Option::is_none")]
    llm_configurations: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Default)]
struct SettingsAvailability {
    cached_stt_models: BTreeSet<String>,
    cached_stt_quantizations: BTreeMap<String, BTreeSet<String>>,
    installed_ollama_models: BTreeSet<String>,
    cached_tts_models: BTreeSet<String>,
}

impl SettingsExportResult {
    fn ok_with(path: PathBuf) -> Self {
        Self {
            ok: true,
            cancelled: None,
            error: None,
            path: Some(path.to_string_lossy().into_owned()),
        }
    }

    fn cancelled() -> Self {
        Self {
            ok: false,
            cancelled: Some(true),
            error: None,
            path: None,
        }
    }

    fn failed(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            cancelled: None,
            error: Some(message.into()),
            path: None,
        }
    }
}

impl SettingsImportResult {
    fn cancelled() -> Self {
        Self {
            ok: false,
            cancelled: Some(true),
            error: None,
            path: None,
            restored: Vec::new(),
            adjusted: Vec::new(),
            llm_configurations: None,
        }
    }

    fn failed(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            cancelled: None,
            error: Some(message.into()),
            path: None,
            restored: Vec::new(),
            adjusted: Vec::new(),
            llm_configurations: None,
        }
    }

    fn ok_with(
        path: PathBuf,
        restored: Vec<SettingsRestoreItem>,
        adjusted: Vec<SettingsRestoreItem>,
        llm_configurations: Option<String>,
    ) -> Self {
        Self {
            ok: true,
            cancelled: None,
            error: None,
            path: Some(path.to_string_lossy().into_owned()),
            restored,
            adjusted,
            llm_configurations,
        }
    }
}

mod envelope;
mod reconcile;

use envelope::*;
use reconcile::*;

/// `settings_export_full` — save a JSON backup of the complete settings tree.
/// API keys are represented only by the standard secret-present sentinel.
#[tauri::command]
#[specta::specta]
pub async fn settings_export_full(
    app: AppHandle,
    webview: WebviewWindow,
    llm_configurations: Option<String>,
) -> Result<SettingsExportResult, String> {
    command_auth::authorize_webview(
        &webview,
        "settings-transfer",
        "export settings",
        SETTINGS_TRANSFER_ALLOWED_WINDOWS,
        "",
    )?;

    let mut builder = app
        .dialog()
        .file()
        .set_title("Export WinSTT Settings")
        .add_filter("WinSTT settings", &["json"])
        .set_file_name(default_export_filename());
    if let Ok(desktop) = app.path().desktop_dir() {
        builder = builder.set_directory(desktop);
    }

    let Some(chosen) = builder.blocking_save_file() else {
        return Ok(SettingsExportResult::cancelled());
    };
    let out_path = match chosen.into_path() {
        Ok(path) => path,
        Err(err) => return Ok(SettingsExportResult::failed(err.to_string())),
    };

    let mut settings = read_settings(&app);
    redact_export_secrets(&mut settings);
    // Embed the renderer's saved-LLM-configurations blob as parsed JSON so the
    // backup stays human-readable. These configs live outside the backend settings
    // tree and carry no secrets. A malformed/absent blob is simply omitted.
    let llm_configurations = llm_configurations
        .as_deref()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
    let file = SettingsExportFile {
        format: SETTINGS_EXPORT_FORMAT.to_string(),
        version: SETTINGS_EXPORT_VERSION,
        app_version: app.package_info().version.to_string(),
        exported_at: now_epoch_seconds(),
        settings,
        llm_configurations,
    };
    let bytes = export_file_json(&file).map_err(|err| err.to_string())?;
    if let Err(err) = std::fs::write(&out_path, bytes) {
        return Ok(SettingsExportResult::failed(format!(
            "Failed to write settings export: {err}"
        )));
    }

    Ok(SettingsExportResult::ok_with(out_path))
}

/// Validate and serialize a vocabulary-only archive.
fn vocabulary_export_json(kind: &str, data: &str) -> Result<Vec<u8>, String> {
    if data.len() > 20 * 1024 * 1024 {
        return Err("Vocabulary export exceeds 20 MiB".into());
    }
    // Re-serialize typed entries so arbitrary settings/secret fields cannot enter the export.
    let entries = match kind {
        "dictionary" => {
            let entries: Vec<crate::winstt::settings_schema::DictionaryEntry> =
                serde_json::from_str(data).map_err(|error| error.to_string())?;
            crate::winstt::settings_validation::validate_dictionary(&entries)?;
            serde_json::to_value(entries)
        }
        "snippets" => {
            let entries: Vec<crate::winstt::settings_schema::SnippetEntry> =
                serde_json::from_str(data).map_err(|error| error.to_string())?;
            crate::winstt::settings_validation::validate_snippets(&entries)?;
            serde_json::to_value(entries)
        }
        _ => return Err("Unknown vocabulary kind".into()),
    }
    .map_err(|error| error.to_string())?;
    serde_json::to_vec_pretty(&serde_json::json!({
        "format": "winstt-vocabulary", "version": 1, "kind": kind, "entries": entries
    }))
    .map_err(|error| error.to_string())
}

/// Export the current renderer edits through a native save dialog without exporting settings.
#[tauri::command]
#[specta::specta]
pub async fn settings_export_vocabulary(
    app: AppHandle,
    webview: WebviewWindow,
    kind: String,
    data: String,
) -> Result<SettingsExportResult, String> {
    command_auth::authorize_webview(
        &webview,
        "settings-transfer",
        "export vocabulary",
        SETTINGS_TRANSFER_ALLOWED_WINDOWS,
        "",
    )?;
    let bytes = vocabulary_export_json(&kind, &data)?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(chosen) = app
            .dialog()
            .file()
            .add_filter("JSON", &["json"])
            .set_file_name(format!("winstt-{kind}.json"))
            .blocking_save_file()
        else {
            return SettingsExportResult::cancelled();
        };
        let path = match chosen.into_path() {
            Ok(path) => path,
            Err(error) => return SettingsExportResult::failed(error.to_string()),
        };
        match std::fs::write(&path, bytes) {
            Ok(()) => SettingsExportResult::ok_with(path),
            Err(error) => SettingsExportResult::failed(error.to_string()),
        }
    })
    .await
    .map_err(|error| error.to_string())
}

/// `settings_import_full` — pick a JSON settings backup, reconcile unavailable
/// model/provider preferences for this machine, then persist through the normal
/// settings path so runtime side effects and settings:changed broadcasts match
/// an ordinary Settings save.
#[tauri::command]
#[specta::specta]
pub async fn settings_import_full(
    app: AppHandle,
    webview: WebviewWindow,
    downloads: State<'_, Arc<DownloadManager>>,
    tts_downloads: State<'_, Arc<TtsDownloadManager>>,
    llm_manager: State<'_, Arc<LlmManager>>,
) -> Result<SettingsImportResult, String> {
    command_auth::authorize_webview(
        &webview,
        "settings-transfer",
        "import settings",
        SETTINGS_TRANSFER_ALLOWED_WINDOWS,
        "",
    )?;

    let Some(chosen) = app
        .dialog()
        .file()
        .set_title("Import WinSTT Settings")
        .add_filter("WinSTT settings", &["json"])
        .blocking_pick_file()
    else {
        return Ok(SettingsImportResult::cancelled());
    };
    let import_path = match chosen.into_path() {
        Ok(path) => path,
        Err(err) => return Ok(SettingsImportResult::failed(err.to_string())),
    };

    let bytes = match std::fs::read(&import_path) {
        Ok(bytes) => bytes,
        Err(err) => {
            return Ok(SettingsImportResult::failed(format!(
                "Failed to read settings export: {err}"
            )));
        }
    };
    let current = read_settings(&app);
    let parsed = match parse_import(&bytes) {
        Ok(parsed) => parsed,
        Err(err) => return Ok(SettingsImportResult::failed(err)),
    };

    // Saved LLM configurations live outside the backend settings tree and are
    // handed back to the renderer for a localStorage write; capture the blob
    // before `reconcile_imported_settings` consumes the parsed import.
    let llm_configurations = parsed.llm_configurations.clone();

    let availability = collect_availability(
        downloads.inner().as_ref(),
        tts_downloads.inner().as_ref(),
        llm_manager.inner().as_ref(),
        &current,
    )
    .await;
    let (next, mut adjusted) = reconcile_imported_settings(parsed, &current, &availability);

    if let Err(err) = apply_settings_replacement(&app, &next) {
        return Ok(SettingsImportResult::failed(format!(
            "Failed to apply imported settings: {err}"
        )));
    }

    let mut restored = restored_report();
    if llm_configurations.is_some() {
        restored.push(report(
            "AI configurations",
            "restored",
            "Saved AI configurations were restored.",
        ));
    } else {
        adjusted.push(report(
            "AI configurations",
            "adjusted",
            "This backup had no saved AI configurations; existing ones were kept.",
        ));
    }

    Ok(SettingsImportResult::ok_with(
        import_path,
        restored,
        adjusted,
        llm_configurations,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vocabulary_export_contains_only_validated_entries() {
        let bytes = vocabulary_export_json(
            "dictionary",
            r#"[{"id":"a","term":"WinSTT","apiKey":"never export"}]"#,
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["format"], "winstt-vocabulary");
        assert_eq!(value["version"], 1);
        assert_eq!(value["entries"][0]["term"], "WinSTT");
        assert!(value["entries"][0].get("apiKey").is_none());
        assert!(vocabulary_export_json("settings", "[]").is_err());
        assert!(
            vocabulary_export_json("snippets", r#"[{"id":"a","trigger":"x","expansion":""}]"#)
                .is_err()
        );
    }

    fn availability(stt: &[&str], ollama: &[&str], tts: &[&str]) -> SettingsAvailability {
        SettingsAvailability {
            cached_stt_models: stt.iter().map(|id| (*id).to_string()).collect(),
            cached_stt_quantizations: stt
                .iter()
                .map(|id| {
                    (
                        (*id).to_string(),
                        ["".to_string()].into_iter().collect::<BTreeSet<_>>(),
                    )
                })
                .collect(),
            installed_ollama_models: ollama.iter().map(|id| (*id).to_string()).collect(),
            cached_tts_models: tts.iter().map(|id| (*id).to_string()).collect(),
        }
    }

    fn parsed_import(settings: WinsttSettings) -> ParsedImport {
        ParsedImport {
            settings,
            llm_configurations: None,
        }
    }

    fn import_bytes(
        settings: WinsttSettings,
        llm_configurations: Option<serde_json::Value>,
    ) -> Vec<u8> {
        export_file_json(&SettingsExportFile {
            format: SETTINGS_EXPORT_FORMAT.to_string(),
            version: SETTINGS_EXPORT_VERSION,
            app_version: "0.0.0-test".to_string(),
            exported_at: 0,
            settings,
            llm_configurations,
        })
        .expect("serialize import fixture")
    }

    #[test]
    fn export_strips_core_and_redacts_renderer_secrets() {
        let mut settings = WinsttSettings::default();
        settings.llm.openrouter_api_key = "or-secret".into();
        settings.integrations.elevenlabs.api_key = "el-secret".into();

        redact_export_secrets(&mut settings);
        assert_eq!(settings.llm.openrouter_api_key, SECRET_PRESENT_SENTINEL);
        assert_eq!(
            settings.integrations.elevenlabs.api_key,
            SECRET_PRESENT_SENTINEL
        );

        let file = SettingsExportFile {
            format: SETTINGS_EXPORT_FORMAT.to_string(),
            version: SETTINGS_EXPORT_VERSION,
            app_version: "0.0.0-test".to_string(),
            exported_at: 0,
            settings,
            llm_configurations: None,
        };
        let bytes = export_file_json(&file).expect("serialize export");
        let value: serde_json::Value = serde_json::from_slice(&bytes).expect("parse export");
        // The backend-only `core` blob must not be present in the export.
        assert!(value["settings"].get("core").is_none());
        // Renderer secrets are represented only by the sentinel.
        assert_eq!(
            value["settings"]["llm"]["openrouterApiKey"],
            serde_json::json!(SECRET_PRESENT_SENTINEL)
        );
    }

    #[test]
    fn export_redaction_never_carries_a_last4_hint() {
        // The renderer mask appends `:last4`; the EXPORT must not. An exported file
        // leaves the machine, so it carries zero key material — long keys (which the
        // renderer would hint) redact to the bare sentinel, exactly like short ones.
        let mut settings = WinsttSettings::default();
        settings.llm.openrouter_api_key = "sk-or-v1-long-enough-to-hint".into();
        settings.integrations.elevenlabs.api_key = "xi-el-long-enough-to-hint".into();

        redact_export_secrets(&mut settings);

        assert_eq!(settings.llm.openrouter_api_key, SECRET_PRESENT_SENTINEL);
        assert_eq!(
            settings.integrations.elevenlabs.api_key,
            SECRET_PRESENT_SENTINEL
        );
        assert!(!settings.llm.openrouter_api_key.contains("hint"));
    }

    #[test]
    fn export_embeds_llm_configurations_blob_as_parsed_json() {
        let settings = WinsttSettings::default();
        // The renderer hands the raw localStorage string; the export embeds it as
        // parsed JSON so the backup stays readable.
        let blob = r#"{"version":1,"configurations":[{"id":"a","name":"Mine"}],"seededBuiltinIds":["builtin:ai-prompt"]}"#;
        let file = SettingsExportFile {
            format: SETTINGS_EXPORT_FORMAT.to_string(),
            version: SETTINGS_EXPORT_VERSION,
            app_version: "0.0.0-test".to_string(),
            exported_at: 0,
            settings,
            llm_configurations: serde_json::from_str(blob).ok(),
        };
        let bytes = export_file_json(&file).expect("serialize export");
        let value: serde_json::Value = serde_json::from_slice(&bytes).expect("parse export");
        assert_eq!(value["llmConfigurations"]["version"], serde_json::json!(1));
        assert_eq!(
            value["llmConfigurations"]["configurations"][0]["name"],
            serde_json::json!("Mine")
        );
    }

    #[test]
    fn import_recovers_llm_configurations_blob() {
        let bytes = import_bytes(
            WinsttSettings::default(),
            Some(serde_json::json!({
                "version": 1,
                "configurations": [{ "id": "a", "name": "Mine" }],
                "seededBuiltinIds": [],
            })),
        );

        let parsed = parse_import(&bytes).expect("parse");
        let blob = parsed.llm_configurations.expect("configs recovered");
        let reparsed: serde_json::Value = serde_json::from_str(&blob).expect("valid JSON");
        assert_eq!(reparsed["configurations"][0]["id"], serde_json::json!("a"));
    }

    #[test]
    fn import_without_llm_configurations_field_is_absent_not_fatal() {
        let bytes = import_bytes(WinsttSettings::default(), None);

        let parsed = parse_import(&bytes).expect("parse");
        assert!(parsed.llm_configurations.is_none());
    }

    #[test]
    fn incomplete_settings_payload_is_rejected() {
        let bytes = serde_json::to_vec(&serde_json::json!({
            "format": SETTINGS_EXPORT_FORMAT,
            "version": SETTINGS_EXPORT_VERSION,
            "appVersion": "0.0.0-test",
            "exportedAt": 0,
            "settings": { "global": {} },
        }))
        .unwrap();

        let error = parse_import(&bytes).expect_err("incomplete payload must be rejected");
        assert!(error.contains("Invalid settings backup at 'settings'"));
    }

    #[test]
    fn mismatched_backup_version_is_rejected() {
        let mut value: serde_json::Value =
            serde_json::from_slice(&import_bytes(WinsttSettings::default(), None)).unwrap();
        value["version"] = serde_json::json!(SETTINGS_EXPORT_VERSION + 5);
        let bytes = serde_json::to_vec(&value).unwrap();

        let error = match parse_import(&bytes) {
            Ok(_) => panic!("mismatched version must be rejected"),
            Err(error) => error,
        };
        assert!(error.contains("Unsupported settings backup version"));
    }

    #[test]
    fn unknown_key_within_known_section_is_rejected() {
        let mut value: serde_json::Value =
            serde_json::from_slice(&import_bytes(WinsttSettings::default(), None)).unwrap();
        value["settings"]["model"]["someRemovedField"] = serde_json::json!(123);
        let bytes = serde_json::to_vec(&value).unwrap();

        let error = parse_import(&bytes).expect_err("unknown field must be rejected");
        assert!(error.contains("someRemovedField"));
    }

    #[test]
    fn reconcile_audio_device_indices_resets_out_of_range() {
        // finding #14: an index saved on a machine with more mics points past this
        // host's list → reset to the system default; a still-valid index is kept.
        let mut imported = WinsttSettings::default();
        imported.audio.input_device_index = Some(5);
        imported.audio.clamshell_microphone = Some(0);
        let mut adjusted = Vec::new();

        reconcile_audio_device_indices(&mut imported, 2, &mut adjusted);

        assert_eq!(imported.audio.input_device_index, None); // 5 >= 2 → reset
        assert_eq!(imported.audio.clamshell_microphone, Some(0)); // 0 < 2 → kept
        assert_eq!(adjusted.len(), 1);
        assert_eq!(adjusted[0].area, "Recording");
    }

    #[test]
    fn reconcile_audio_device_indices_keeps_valid_index() {
        let mut imported = WinsttSettings::default();
        imported.audio.input_device_index = Some(1);
        let mut adjusted = Vec::new();

        reconcile_audio_device_indices(&mut imported, 3, &mut adjusted);

        assert_eq!(imported.audio.input_device_index, Some(1));
        assert!(adjusted.is_empty());
    }

    #[test]
    fn unknown_section_key_is_rejected() {
        let mut value: serde_json::Value =
            serde_json::from_slice(&import_bytes(WinsttSettings::default(), None)).unwrap();
        value["settings"]["someRemovedGroup"] = serde_json::json!({ "x": 1 });
        let bytes = serde_json::to_vec(&value).unwrap();

        let error = parse_import(&bytes).expect_err("unknown section must be rejected");
        assert!(error.contains("someRemovedGroup"));
    }

    #[test]
    fn cloud_stt_without_target_key_falls_back_to_the_factory_default() {
        let current = WinsttSettings::default();
        let mut imported = WinsttSettings::default();
        imported.model.model = "openrouter:openai/whisper-1".into();
        imported.model.realtime_model = "tiny".into();

        let (next, adjusted) = reconcile_imported_settings(
            parsed_import(imported),
            &current,
            &availability(&["base"], &[], &[]),
        );

        // Deterministic: the factory default, NOT whichever model happens to
        // be cached first in catalog order ("base" here).
        assert_eq!(
            next.model.model,
            crate::winstt::settings_schema::DEFAULT_STT_MODEL_ID
        );
        assert!(
            adjusted
                .iter()
                .any(|item| item.area == "Transcription model")
        );
    }

    #[test]
    fn missing_ollama_model_uses_installed_replacement() {
        let current = WinsttSettings::default();
        let mut imported = WinsttSettings::default();
        imported.llm.dictation.enabled = true;
        imported.llm.dictation.base.provider = LlmProvider::Ollama;
        imported.llm.dictation.base.model = "missing:latest".into();

        let (next, adjusted) = reconcile_imported_settings(
            parsed_import(imported),
            &current,
            &availability(&["tiny"], &["llama3.2:latest"], &[]),
        );

        assert!(next.llm.dictation.enabled);
        assert_eq!(next.llm.dictation.base.model, "llama3.2:latest");
        assert!(adjusted.iter().any(|item| item.area == "Dictation cleanup"));
    }

    #[test]
    fn cloud_tts_without_key_switches_to_local_or_disables() {
        let current = WinsttSettings::default();
        let mut imported = WinsttSettings::default();
        imported.tts.enabled = true;
        imported.tts.source = TtsSource::Cloud;
        imported.tts.cloud.provider = TtsCloudProvider::Elevenlabs;

        let (next, adjusted) = reconcile_imported_settings(
            parsed_import(imported),
            &current,
            &availability(&["tiny"], &[], &[]),
        );

        assert_eq!(next.tts.source, TtsSource::Local);
        assert!(!next.tts.enabled);
        assert!(adjusted.iter().any(|item| item.area == "Read Aloud"));
    }
}
