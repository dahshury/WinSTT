//! The tauri-specta `Builder` construction: full command list +
//! event registry. Pure declarative, no shared state.

use tauri_specta::{Builder, collect_commands};

use tauri::AppHandle;

use crate::{shortcut, splash, tray, winstt};

// These window/update/quit commands live alongside `collect_commands!` (they were
// inline in `lib.rs` before the split). tauri-specta resolves a command's generated
// `__cmd__`/`__specta__fn__` macros by bare name only when the command shares this
// module, so they must be defined here rather than at the crate root.
#[tauri::command]
#[specta::specta]
pub(crate) fn window_show_main(app: AppHandle) -> Result<(), String> {
    // The first-run wizard must be completed, not bypassed: while it is up, no
    // renderer/tray path may surface the main window. `onboarding_finish` shows the
    // main window via `show_main_window` directly (after hiding the wizard), so the
    // completion path is unaffected by this gate.
    if crate::winstt::commands::onboarding::is_onboarding_in_progress(&app) {
        return Ok(());
    }
    crate::window_state::show_main_window_from_tray(&app);
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub(crate) fn app_quit(app: AppHandle) {
    crate::startup::request_app_exit(&app, "Quit requested");
}

/// Renderer acknowledgement that the splash exit animation completed. The
/// sequence makes duplicate or delayed callbacks idempotent.
#[tauri::command]
#[specta::specta]
pub(crate) fn splash_close_animation_complete(
    webview: tauri::WebviewWindow,
    sequence: u64,
) -> Result<(), String> {
    if webview.label() != splash::SPLASH_LABEL {
        return Err("splash_close_animation_complete is restricted to splash".into());
    }
    splash::schedule_splash_close(&webview, sequence)
}

/// Build the tauri-specta `Builder` with the full command + event registry.
/// Single source of truth for both `run()` (which mounts it on the live app) and
/// the `export_bindings` test (which calls `.export(...)` without starting the app).
pub fn make_specta_builder() -> tauri_specta::Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new().commands(collect_commands![
        shortcut::hotkey_change_binding,
        shortcut::hotkey_reset_binding,
        window_show_main,
        app_quit,
        splash_close_animation_complete,
        tray::history_copy_last_transcript,
        winstt::commands::cleanup::app_data_usage,
        winstt::commands::cleanup::app_data_remove_category,
        winstt::commands::cleanup::app_data_remove_all,
        winstt::commands::cleanup::app_data_remove_downloaded_models,
        winstt::commands::audio_devices::audio_set_output_device,
        winstt::commands::audio_devices::audio_is_recording,
        // ── WinSTT commands (lib_wiring.md §3) ──
        winstt::commands::settings::settings_snapshot,
        winstt::commands::settings::settings_patch,
        winstt::commands::settings::settings_reset_defaults,
        winstt::commands::settings_transfer::settings_export_full,
        winstt::commands::settings_transfer::settings_export_vocabulary,
        winstt::commands::settings_transfer::settings_import_full,
        winstt::commands::stt::stt_list_models,
        winstt::commands::tts_voice::tts_transcribe_reference,
        winstt::commands::stt::stt_live_resources,
        winstt::commands::tts::tts_speak,
        winstt::commands::tts::tts_cancel,
        winstt::commands::tts::tts_init,
        winstt::commands::tts::tts_list_voices,
        winstt::commands::tts::tts_list_cloud_voices,
        winstt::commands::tts::tts_cloud_subscription,
        winstt::commands::tts::tts_install_pause,
        winstt::commands::tts::tts_install_resume,
        winstt::commands::tts::tts_install_cancel,
        winstt::commands::tts::tts_preview_cloud,
        winstt::commands::tts::tts_preview_openrouter,
        winstt::commands::tts::tts_list_models_with_state,
        winstt::commands::tts::tts_predownload_model,
        winstt::commands::tts::tts_download_pause,
        winstt::commands::tts::tts_download_resume,
        winstt::commands::tts::tts_download_cancel,
        winstt::commands::tts::tts_delete_model,
        winstt::commands::tts_voice::tts_build_reference,
        winstt::commands::tts_voice::tts_delete_reference_clips,
        winstt::commands::tts_voice::tts_read_voice_library,
        winstt::commands::tts_voice::tts_write_voice_library,
        winstt::commands::tts_voice::tts_generate_voice_design_prompt,
        winstt::commands::llm::llm_process_text,
        winstt::commands::llm::ollama_refresh_models,
        winstt::commands::llm::openrouter_refresh_models,
        winstt::commands::llm::openrouter_refresh_stt_models,
        winstt::commands::llm::openrouter_refresh_tts_models,
        winstt::commands::llm::ollama_detect,
        winstt::commands::llm::ollama_start,
        winstt::commands::llm::ollama_pull,
        winstt::commands::llm::ollama_delete,
        winstt::commands::llm::cloud_verify_credential,
        winstt::commands::wakeword::wakeword_model_status,
        winstt::commands::wakeword::wakeword_start_model_download,
        winstt::commands::wakeword::wakeword_pause_model_download,
        winstt::commands::wakeword::wakeword_resume_model_download,
        winstt::commands::wakeword::wakeword_cancel_model_download,
        winstt::commands::mode_transition::recording_mode_transition_state,
        winstt::commands::listen::listen_start,
        winstt::commands::listen::listen_stop,
        winstt::commands::listen::listen_session_snapshot,
        winstt::commands::listen::listen_finalize_session,
        winstt::commands::listen_post_process::history_post_process,
        winstt::commands::wordts::stt_align_words,
        winstt::commands::file_transcribe::file_transcribe_enqueue,
        winstt::commands::file_transcribe::file_transcribe_pick_and_enqueue,
        winstt::commands::file_transcribe::file_transcribe_pause,
        winstt::commands::file_transcribe::file_transcribe_resume,
        winstt::commands::file_transcribe::file_transcribe_cancel,
        // ── frontend-port slice commands (10_frontend_port_plan.md WU-3..13) ──
        winstt::commands::swap_events::stt_switch_model,
        winstt::commands::dictation::stt_call_method,
        winstt::commands::dictation::app_emit_ready,
        winstt::commands::dictation::stt_get_parameter,
        winstt::commands::dictation::stt_set_parameter,
        winstt::commands::dictation::stt_recording_snapshot,
        winstt::commands::download::stt_predownload_quant,
        winstt::commands::download::stt_pause_quant_download,
        winstt::commands::download::stt_resume_quant_download,
        winstt::commands::download::stt_cancel_quant_download,
        winstt::commands::download::stt_delete_model_quantization,
        winstt::commands::download::stt_delete_model_cache,
        winstt::commands::encoder_dict::encoder_dict_status,
        winstt::commands::encoder_dict::encoder_dict_download_start,
        winstt::commands::encoder_dict::encoder_dict_download_pause,
        winstt::commands::encoder_dict::encoder_dict_download_resume,
        winstt::commands::encoder_dict::encoder_dict_download_cancel,
        winstt::commands::encoder_dict::encoder_dict_remove,
        winstt::commands::encoder_dict::encoder_dict_preload,
        winstt::commands::encoder_dict::encoder_dict_unload,
        winstt::commands::runtime::stt_runtime_info,
        winstt::commands::runtime::stt_list_models_with_state,
        winstt::commands::runtime::stt_assess_dictation_fit,
        winstt::commands::runtime::ollama_assess_fit,
        winstt::commands::runtime::gpu_info,
        winstt::commands::hotkey::hotkey_register,
        winstt::commands::hotkey::hotkey_unregister,
        winstt::commands::hotkey::hotkey_start_recording,
        winstt::commands::hotkey::hotkey_stop_recording,
        winstt::commands::audio_devices::audio_list_input_devices,
        winstt::commands::audio_devices::audio_refresh_input_devices,
        winstt::commands::audio_devices::audio_list_output_devices,
        winstt::commands::audio_devices::audio_refresh_output_devices,
        winstt::commands::audio_devices::audio_start_level_monitor,
        winstt::commands::audio_devices::audio_stop_level_monitor,
        winstt::commands::loopback::loopback_list_devices,
        winstt::commands::context::context_list_apps,
        winstt::commands::tts::tts_set_speed,
        winstt::commands::tts::tts_pause_playback,
        winstt::commands::tts::tts_resume_playback,
        winstt::commands::tts::tts_report_playback_started,
        winstt::commands::tts::tts_report_playback_ended,
        winstt::commands::ollama_library::ollama_refresh_library,
        winstt::commands::ollama_library::ollama_refresh_tags,
        winstt::commands::ollama_library::ollama_refresh_model_hit,
        winstt::commands::ollama_pull::ollama_cancel_pull,
        winstt::commands::ollama_pull::llm_warmup_status,
        winstt::commands::ollama_pull::llm_retry_warmup,
        winstt::commands::file_transcribe::file_transcribe_copy,
        winstt::commands::file_transcribe::file_transcribe_discard_all,
        winstt::commands::file_transcribe::file_transcribe_active,
        winstt::commands::file_transcribe::file_transcribe_retry,
        winstt::commands::history::history_list,
        winstt::commands::history::history_search,
        winstt::commands::history::history_toggle,
        winstt::commands::history::history_delete_row,
        winstt::commands::history::history_load_audio_by_row,
        winstt::commands::history::history_list_all,
        winstt::commands::history::history_clear,
        winstt::commands::history::history_delete,
        winstt::commands::history::history_load_audio,
        winstt::commands::history::history_list_transforms,
        winstt::commands::history::history_clear_transforms,
        winstt::commands::history::history_delete_transform,
        winstt::commands::history::history_list_tts,
        winstt::commands::history::history_clear_tts,
        winstt::commands::history::history_delete_tts,
        winstt::commands::history::history_load_tts_audio,
        winstt::commands::about::about_get_app_info,
        winstt::commands::diag::diag_open_logs_folder,
        winstt::commands::diag::diag_save_bundle,
        winstt::commands::diag::diag_observability_timeline,
        winstt::commands::diag::diag_clear_observability_timeline,
        winstt::commands::diag::diag_set_log_streaming,
        winstt::commands::sound::sound_library_add,
        winstt::commands::sound::sound_library_pick_and_add,
        winstt::commands::sound::sound_library_read_file,
        winstt::commands::sound::sound_library_remove,
        winstt::commands::transforms::transform_apply,
        winstt::commands::transforms::transform_apply_preview,
        winstt::commands::preview::preview_confirm_paste,
        winstt::commands::preview::preview_cancel,
        winstt::commands::overlay::overlay_ack_hide_transition,
        winstt::commands::overlay::overlay_set_hit_regions,
        // Debug-only raw context playground surface. These command ids stay in the
        // stable registry for binding compatibility, but the command bodies
        // return/no-op without reading UIA data in release builds unless the
        // explicit `context-playground` Cargo feature is enabled.
        winstt::commands::context_playground::context_playground_set_live,
        winstt::commands::context_playground::context_playground_arm_deep,
        winstt::commands::windows::diag_log_renderer,
        winstt::commands::windows::window_open,
        winstt::commands::windows::window_close,
        winstt::commands::windows::window_close_self,
        winstt::commands::windows::window_model_picker_ready,
        winstt::commands::windows::window_model_picker_close_complete,
        winstt::commands::windows::window_resize,
        winstt::commands::onboarding::onboarding_finish,
        winstt::commands::onboarding::onboarding_enable_dictation,
        winstt::commands::permission::permission_run_preflight,
        winstt::commands::permission::permission_request_microphone,
        winstt::commands::permission::permission_request_accessibility,
        winstt::commands::tray_indicator_window::tray_indicator_show,
        winstt::commands::tray_indicator_window::tray_indicator_hide,
        // ── de-brand/completion slice ──
        winstt::commands::cancel::stt_cancel_current_operation,
        winstt::commands::cancel::stt_skip_post_processing,
        winstt::commands::custom_models::stt_open_custom_models_folder,
        winstt::commands::model_lifecycle::stt_model_lifecycle_snapshots,
        winstt::commands::updater::updater_check_and_download,
        winstt::commands::updater::updater_clear_status_history,
        winstt::commands::updater::updater_status_history,
        winstt::commands::updater::updater_install,
    ])
}

#[cfg(test)]
mod command_registry_tests {
    use regex::Regex;
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::{Path, PathBuf};

    const INTENTIONAL_COMMAND_EXCLUSIONS: &[(&str, &str)] = &[(
        "winstt::commands::context::debug_read_context",
        "debug-only context probe; keep it off the normal registry instead of exposing raw snapshots",
    )];

    #[test]
    fn tauri_command_definitions_are_registered_or_explicitly_excluded() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let source_dir = manifest_dir.join("src");
        let registry_source = fs::read_to_string(source_dir.join("commands_registry.rs"))
            .expect("commands_registry.rs should be readable");
        let registered = registered_command_paths(&registry_source);
        let exclusions = intentional_exclusions();

        let mut missing = Vec::new();
        let mut seen_exclusions = BTreeSet::new();

        for file in rust_files(&source_dir) {
            let source = fs::read_to_string(&file)
                .unwrap_or_else(|err| panic!("{} should be readable: {err}", file.display()));
            let relative = relative_source_path(&source_dir, &file);
            for (line, name) in command_names_in_source(&source) {
                let registry_path =
                    expected_registry_path(&relative, &name).unwrap_or_else(|err| panic!("{err}"));
                if exclusions.contains(registry_path.as_str()) {
                    seen_exclusions.insert(registry_path.clone());
                } else if !registered.contains(registry_path.as_str()) {
                    missing.push(format!("{relative}:{line} -> {registry_path}"));
                }
            }
        }

        let stale_exclusions: Vec<_> = exclusions
            .iter()
            .filter(|path| !seen_exclusions.contains(**path))
            .copied()
            .collect();

        assert!(
            missing.is_empty() && stale_exclusions.is_empty(),
            "{}{}",
            if missing.is_empty() {
                String::new()
            } else {
                format!(
                    "Tauri commands missing from collect_commands![]:\n{}\nAdd them to src/commands_registry.rs or add an intentional exclusion with a reason.\n",
                    missing.join("\n")
                )
            },
            if stale_exclusions.is_empty() {
                String::new()
            } else {
                format!(
                    "Stale command registry exclusions:\n{}\nRemove exclusions when commands are removed or registered.\n",
                    stale_exclusions.join("\n")
                )
            }
        );
    }

    fn intentional_exclusions() -> BTreeSet<&'static str> {
        INTENTIONAL_COMMAND_EXCLUSIONS
            .iter()
            .map(|(path, reason)| {
                assert!(
                    !reason.trim().is_empty(),
                    "command registry exclusions need a reason"
                );
                *path
            })
            .collect()
    }

    fn rust_files(source_dir: &Path) -> Vec<PathBuf> {
        fn visit(dir: &Path, files: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir)
                .unwrap_or_else(|err| panic!("{} should be readable: {err}", dir.display()))
            {
                let path = entry.expect("directory entry should be readable").path();
                if path.is_dir() {
                    visit(&path, files);
                } else if path.extension().is_some_and(|ext| ext == "rs") {
                    files.push(path);
                }
            }
        }

        let mut files = Vec::new();
        visit(source_dir, &mut files);
        files.sort();
        files
    }

    fn command_names_in_source(source: &str) -> Vec<(usize, String)> {
        let command_re = Regex::new(
            r"(?ms)#\s*\[\s*tauri::command[^\]]*\]\s*(?:#\s*\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)",
        )
        .expect("command regex should compile");

        command_re
            .captures_iter(source)
            .map(|captures| {
                let full = captures.get(0).expect("full command match");
                let line = source[..full.start()].lines().count() + 1;
                let name = captures.get(1).expect("command name").as_str().to_owned();
                (line, name)
            })
            .collect()
    }

    fn registered_command_paths(registry_source: &str) -> BTreeSet<String> {
        let command_path_re =
            Regex::new(r"(?m)^\s*([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)\s*,")
                .expect("registered command regex should compile");
        command_path_re
            .captures_iter(collect_commands_macro_body(registry_source))
            .map(|captures| captures[1].to_owned())
            .collect()
    }

    fn collect_commands_macro_body(source: &str) -> &str {
        let start = source
            .find("collect_commands![")
            .expect("commands_registry.rs should contain collect_commands![]")
            + "collect_commands![".len();
        let mut depth = 1usize;
        for (offset, ch) in source[start..].char_indices() {
            match ch {
                '[' => depth += 1,
                ']' => {
                    depth -= 1;
                    if depth == 0 {
                        return &source[start..start + offset];
                    }
                }
                _ => {}
            }
        }
        panic!("collect_commands![] should have a closing bracket");
    }

    fn expected_registry_path(source: &str, name: &str) -> Result<String, String> {
        let maybe_module = |prefix: &str| {
            source
                .strip_prefix(prefix)
                .and_then(|path| path.strip_suffix(".rs"))
                .map(|path| path.replace('/', "::"))
        };

        match source {
            "src/commands_registry.rs" => Ok(name.to_string()),
            "src/tray.rs" => Ok(format!("tray::{name}")),
            "src/helpers/clamshell.rs" => Ok(format!("helpers::clamshell::{name}")),
            "src/shortcut/mod.rs" => Ok(format!("shortcut::{name}")),
            _ if source.starts_with("src/shortcut/") => {
                let module = maybe_module("src/shortcut/").ok_or_else(|| {
                    format!("{source} should be under src/shortcut/ and end with .rs")
                })?;
                Ok(format!("shortcut::{module}::{name}"))
            }
            _ if source.starts_with("src/winstt/commands/") => {
                let module_path = maybe_module("src/winstt/commands/").ok_or_else(|| {
                    format!("{source} should be under src/winstt/commands/ and end with .rs")
                })?;
                if module_path == "mod" {
                    Ok(format!("winstt::commands::{name}"))
                } else {
                    Ok(format!("winstt::commands::{module_path}::{name}"))
                }
            }
            _ => Err(format!(
                "No command registry path mapping for {source}. Add a mapping before defining #[tauri::command] there."
            )),
        }
    }

    fn relative_source_path(source_dir: &Path, file: &Path) -> String {
        let relative = file
            .strip_prefix(
                source_dir
                    .parent()
                    .expect("source dir should have a parent"),
            )
            .expect("source file should be under manifest dir");
        relative.to_string_lossy().replace('\\', "/")
    }
}
