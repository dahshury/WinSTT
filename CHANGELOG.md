# Changelog

## [0.1.3-beta.3] - 2026-11-30

Changes since `v0.1.3-beta.2`. Curated notes: [`docs/releases/0.1.3-beta.3.md`](docs/releases/0.1.3-beta.3.md).

### Added

- Added sentence-level segment timing to file transcripts from engines that report no timestamps of their own. CTC and transducer engines and Audio8-ASR-Infinite cut segments from token emission times. Other encoder-decoder and speech-LLM engines estimate sentence boundaries on the voice-activity timeline, snap them to real pauses, and fall back to the word aligner when a boundary is ambiguous. SRT, VTT, and CSV previously got one cue per ~28-second decode chunk.
- Added shortcut hint chips to the Recording, Output, Processing, and Text-to-Speech settings. Each shows the live binding and jumps to the matching Shortcuts-tab recorder row, highlighting it.
- Added loading skeletons for history cards and the History tab's stat tiles, gauge, streak banner, and voice profile, and precompute history statistics off-thread whenever history changes.
- Added 153 translated strings across all 20 locales for screen-reader labels, tooltips, placeholders, and toast messages. `check-no-literal-string` now also flags literal user-visible JSX attributes, label-type props, and toast messages.

### Changed

- Renamed 64 native commands to the `domain_verb_object` convention and regenerated `src/bindings.ts`. Moved every event name into `winstt/event_names.rs`; the renderer's `NATIVE_EVENTS` keys mirror those consts, the renderer alias map and the unused `collect_events!` export are gone, and `emit-coverage.test.ts` enforces both directions.
- Routed every renderer backend call through the `shared/api` wrappers with a single `unwrapResult`, enforced by a boundary test. `AGENTS.md` documents the IPC, event, and layering rules.
- Made 24 slow synchronous commands async so they no longer block the main thread, recovered poisoned locks at about 119 sites, and moved shared logic out of the commands layer (GPU discovery, STT cache probing, LLM settings conversions).
- Split large modules and components (`tts_voice`, `settings_transfer`, `catalog_data`, settings and model-picker views) and consolidated duplicated helpers (time, hashing, text, ONNX, resampling, WAV encoding, percentage clamping, error text).
- Replaced the fake IPC test layer with a typed harness (`@test/native`, `@test/render`) keyed by the generated command names. Test files are now type-checked in `prepush` and CI.
- Data-grid paste no longer coerces values to other types, and byte sizes use one unit base everywhere.

### Removed

- Removed 57 native commands nothing called, including the dead whole-model download-cancel chain and the vestigial hotkey-recording events.
- Removed unused renderer components and helpers (model-picker filter submenus, the old dropdown menu, fuzzy matching, `TranscriptionLine`, loopback-device and cache helpers), unused constants, the `ctl.rs` helper, 21 diagnostic probe examples, `tailwind.config.js`, and the empty `vendor/vad-rs`.
- Removed unused dependencies: `double-metaphone`, `cmdk`, `@tanstack/react-virtual`, `once_cell`, `num_cpus`, `objc2-application-services`, and `chrono` (replaced by `jiff` and the standard library clock).

### Fixed

- Fixed Windows builds on Rust 1.100, whose Cargo build-directory layout made `ort-sys` copy `DirectML.dll` into folders a fresh build never creates. `tauri-build.ps1`, `tauri-dev.ps1`, and Rust CI now create them and pick the DLL up from either layout.
- Fixed Rust 1.100 Clippy lints and Linux/macOS-only leftovers from the command cleanup.
- Fixed isolated inference from Cargo test harnesses on Rust 1.100, where test binaries move to `<profile>/build/<package>/<hash>/out/` and the worker launched the harness itself instead of the `winstt` binary.
- Fixed the tone resampler dropping the end of its input, NaN speech speeds from invalid input, and the Shortcuts-tab reveal flash rendering behind its row.

### Security

- Updated `openssl` to 0.10.82 (RUSTSEC-2026-0463, -0473 to -0479), `cookie` to 0.18.3 (RUSTSEC-2026-0594), `url` to 2.5.9 (RUSTSEC-2026-0592), and `rusqlite` to 0.43 with bundled SQLite 3.54 (RUSTSEC-2026-0459). Replaced the unmaintained `chrono` (RUSTSEC-2026-0543) and updated the yanked `async-executor`.

### Maintenance

- Regenerated `.nix/bun.nix`, which had been stale since June because `check-nix-deps` skipped every Windows machine; it now skips only on Windows CI.
- Dropped the redundant `cargo fmt`/`cargo check` steps from the cross-platform Rust CI job, moved knip to its v6 schema, and moved Playwright into `tsconfig.node.json`.
- Bumped the application and context-sidecar versions from `0.1.3-beta.2` to `0.1.3-beta.3`.

## [0.1.3-beta.2] - 2026-10-30

Changes since `v0.1.3-beta.1`. Curated notes: [`docs/releases/0.1.3-beta.2.md`](docs/releases/0.1.3-beta.2.md).

### Added

- Added the optional Nemotron 3.5 Transcribe 30B-A4B CPU IQ4 model, which accepts direct ASR instructions and can reuse Processing cleanup presets; native ASR cleanup skips the separate cleanup model by default.
- Added **Identify speakers** and **Speaker prefixes** for file transcription. Speaker IDs and word timings propagate into TXT, SRT, VTT, JSON, and CSV exports.
- Added a lightweight native-streaming live preview, in its own supervised worker, for final-only main models.

### Changed

- File transcription always uses the dedicated file decode path and never runs the dictation cleanup model or dictation formatting.
- Native child processes are terminated with their supervised worker through Windows job objects or Unix process groups.

### Security

- Updated ZIP handling, the Tauri updater, TLS, certificate trust, async-runtime, and Windows clipboard dependencies for the RustSec audit.

### Maintenance

- Stabilized the history-client and hotkey-recorder tests against process-global mocks and Linux test ordering.
- Bumped the application and context-sidecar versions from `0.1.3-beta.1` to `0.1.3-beta.2`.

## [0.1.3-beta.1] - 2026-10-12

Changes since `v0.1.3-alpha.11`; the first beta. Curated notes: [`docs/releases/0.1.3-beta.1.md`](docs/releases/0.1.3-beta.1.md).

### Added

- Added dictionary and snippet import/export (versioned WinSTT JSON, CSV, word lists, and VoiceInk dictionaries).
- Added a back-to-top control to scrolled Settings pages.

### Changed

- Local speech recognition and word alignment run in supervised child processes with request deadlines, cancellation, and a one-time CPU retry after a GPU worker failure.
- Streaming recovery retains audio and finalization order, with a disk-backed replay buffer for long recordings. The capture callback uses a bounded, preallocated ring buffer.
- Managed STT downloads resolve pinned revisions and validate file sizes and SHA-256 hashes.
- Dictation and Listen mode share one microphone selection policy, and device changes refresh capture even with no renderer window open.
- Startup schedules work so the main window appears sooner, and quitting no longer waits for background initialization.

### Fixed

- Clipboard restoration on Windows and macOS confirms the paste before restoring prior contents.
- Shared cloud API requests reject redirects so private audio, text, or credentials are never replayed to another endpoint.

### Maintenance

- The release pipeline accepts numbered alpha and beta versions and publishes curated notes.
- Bumped the application and context-sidecar versions from `0.1.3-alpha.11` to `0.1.3-beta.1`.

## [0.1.3-alpha.11] - 2026-10-09

Changes since `v0.1.3-alpha.10`.

### Added

- Added Paradee 8M, a 9 MB English voice (WER 0.8%), with a Rust port of misaki's eSpeak-to-misaki phoneme conversion. Kokoro stays on eSpeak phonemes, where the conversion did not improve WER.
- Added Qwen3-TTS 0.6B and 1.7B Base, which clone a voice from a short reference clip with an optional transcript (WER 2.5–3.4%).
- Added NVIDIA Magpie TTS Multilingual 357M (10 languages, 5 voices), published as `Masterx/magpie-tts-multilingual-357m-ONNX`.
- Added Fun-CosyVoice3 0.5B (multilingual zero-shot cloning and instruct, int8 / q4 / fp32), published as `Masterx/Fun-CosyVoice3-0.5B-2512-ONNX`.
- Added Kitten TTS 0.8 micro (40M) and mini (80M).

### Changed

- Replaced Orpheus 3B with Maya1 3B (voice design from a written description, 17 inline emotion tags, q8 / q4 CPU), published as `Masterx/maya1-ONNX`.
- Replaced Chatterbox Multilingual V2 with V3 (mean WER 2.0% vs 7.3% on the same sentences) and the third-party Chatterbox nano build with our own export, published as `Masterx/chatterbox-multilingual-v3-ONNX` and `Masterx/chatterbox-nano-ONNX`. Hebrew is no longer offered because V3 garbles it.
- Replaced Kitten nano 0.2 with Kitten nano 0.8, defaulting to fp32, which is 2.5–4.5× faster on CPU than the int8 build at the same WER (int8 remains as the smaller download).
- Removed Spark-TTS 0.5B in favor of Qwen3-TTS 0.6B Base.
- Pointed the Audio8 STT and TTS models at their new `Edge0/*` Hugging Face repos and renamed existing STT caches so they stay detected.
- Migrated saved TTS selections automatically: retired Kitten, Spark, Orpheus, and Chatterbox ids map to their successors on startup (cloned-voice clips are kept), and their downloaded files are removed.
- Updated Tauri to 2.12 and the `windows` crate to 0.62, along with the pending Rust crate updates.
- Updated the renderer dependencies, including motion 14 and rollup-plugin-visualizer 7, plus the npm minor and patch updates.

### Maintenance

- Bumped the GitHub Actions dependencies (`actions/checkout`, `Swatinem/rust-cache`, `actions/deploy-pages`), moved Dependabot's renderer updates to the bun ecosystem, and stopped it from proposing `windows-core` and TanStack Table major updates.
- Bumped the application and context-sidecar versions from `0.1.3-alpha.10` to `0.1.3-alpha.11` while retaining the alpha release policy.

## [0.1.3-alpha.10] - 2026-10-06

Changes since `v0.1.3-alpha.9`.

### Added

- Added NeMo Parakeet Ultra 0.6B (fp32 / fp16 / int8), which replaces Parakeet TDT 0.6B v3 with lower multilingual WER (FLEURS int8 6.45% vs 8.32%) and without v3's long-form language drift, plus the compact CPU-only Parakeet Redux 0.6B (ternary int4).
- Added Moonshine v2 streaming recognition (tiny / small / medium and Arabic, German, Spanish, Japanese, Tagalog, Vietnamese, and Chinese variants) with a sliding-window streaming encoder, published as `Masterx/moonshine-streaming-*-ONNX`.
- Added Audio8-ASR-Infinite, a self-exported long-form ONNX port (int4 / int8, CPU) with a Chinese/English language picker, and the export, graph, and parity tooling under `tools/onnx/`.
- Added the Audio8 TTS 0.1B voice (official INT8 ONNX runtime with its bundled reference voice) and Superwhisper S1-mini to the curated Ollama models.

### Changed

- Replaced the pyannote segmentation + WeSpeaker embedding diarization cascade with Nemotron 3 streaming diarization (speaker cache + FIFO), cutting pooled DER from 43.5% to 18.2%.
- Upgraded voice activity detection from Silero v4 to Silero v6.2 with input AGC (mean AUC 0.911 → 0.964, far fewer false triggers), retuned the mic and loopback thresholds, and dropped the vendored `vad-rs` crate in favor of a direct ONNX Runtime session.
- Replaced Granite 4.1 with Granite 4.2 (3B / 8B, toggleable reasoning) in the recommended Ollama models.
- Migrated saved settings automatically: retired Parakeet v3 and Moonshine v1 model ids map to their successors on startup (settings schema v2), and superseded model caches are removed by cleanup.

### Fixed

- Stopped Bluetooth LE Audio devices from hanging the app and swallowing speech.
- Made the Windows build and pre-push Rust gate find Visual Studio Build Tools, tolerate benign `vswhere` stderr, and fall back to the MSVC linker when LLVM is absent.
- Fixed the macOS/Linux build, where the Windows-only Communications audio error variant failed the dead-code lint, and moved fixed-width byte decoding to `as_chunks` so the build passes Rust 1.99 Clippy on every platform.

### Security

- Updated `h2` to `0.4.19` (RUSTSEC-2026-0258), `rustls` to `0.23.45` (RUSTSEC-2026-0285), and replaced the yanked `chacha20 0.10.0` so the cargo-deny audit passes.

### Maintenance

- Bumped the application and context-sidecar versions from `0.1.3-alpha.9` to `0.1.3-alpha.10` while retaining the alpha release policy.

## [0.1.3-alpha.9] - 2026-08-16

Changes since `v0.1.3-alpha.8`.

### Added

- Added Ark ASR, Audio8, and VibeVoice AED speech-recognition families, live VAD support, and expanded model metadata and selection coverage.
- Added Audio8, NeuTTS, and OmniVoice text-to-speech backends alongside voice cloning, voice design, reusable voice libraries, inline tags, and scripted TTS playback.
- Added richer settings experiences for integrations, credential verification, feature assignment, recording-mode transitions, history filtering, shortcut guidance, app-data usage, and inline audio-device selection.
- Added a settings-control manifest and Playwright coverage, model/catalog parity fixtures, import-cycle detection, and stricter native-boundary and mock-discipline tests.

### Changed

- Expanded and reorganized STT, TTS, model-picker, navigation-popover, data-grid, overlay, history, dictionary, and settings capabilities across the renderer and Rust backend.
- Upgraded ONNX Runtime to `2.0.0-rc.13` and vendored the VAD integration so its runtime dependency remains compatible with the application workspace.
- Standardized GitHub Actions on Bun `1.3.14` and hardened the Windows, Linux, and macOS validation and packaging paths.

### Fixed

- Made shared Bun mocks export-complete and order-independent, eliminating full-suite failures caused by process-global module mocks and reused store singletons.
- Fixed cross-platform compilation of the DirectML probe and Windows-only shortcut test imports so all-target Rust checks pass on macOS and Linux.
- Corrected test IPC routing for dialog and log-folder operations and stabilized visualizer, widget, and live-debug-log test behavior.

### Maintenance

- Bumped the application and context-sidecar versions from `0.1.3-alpha.8` to `0.1.3-alpha.9` while retaining the alpha release policy.

## [0.1.3-alpha.8] - 2026-07-23

Changes since `v0.1.3-alpha.7`.

### Added

- Added and refined CTC, AED, streaming, Whisper, and Granite NAR recognition paths, including runtime-provider reporting and DirectML fallback behavior.
- Added listen-mode post-processing, diarization, microphone-mix capture, and integrated streaming transcription flows.

### Changed

- Refined LLM command and transport paths and polished transcript-preview controls.
- Removed the obsolete waveform visualizer and detached device-picker window after their replacements were integrated.

### Fixed

- Fixed Granite NAR decoding, non-Windows overlay/PTT compilation, and Windows-only clipboard and foreground dead-code checks.
- Skipped the secure-storage envelope test on hosts without OS-backed secure storage.

### Maintenance

- Added Rust formatting and Clippy to the push gate and bumped the application version from `0.1.3-alpha.7` to `0.1.3-alpha.8`.

## [0.1.3-alpha.7] - 2026-07-15

Changes since `v0.1.3-alpha.6`.

### Added

- Added per-app LLM profiles, permission preflight, searchable transcription history, transcript export support, live diagnostics, and an in-app What's New surface.
- Added suggested-model recommendations and shared model-picker primitives used across local STT, cloud STT, TTS, Ollama, onboarding, and settings flows.
- Added a context sidecar workspace, Windows accelerator support, ARM64 planning, and package/performance audit tooling for release validation.

### Changed

- Completed the renderer migration from the legacy string-channel IPC funnel to the typed native boundary and generated Tauri bindings.
- Reorganized model selection into Feature-Sliced Design boundaries, consolidating common catalog, filtering, hardware-fit, and presentation behavior while removing the legacy model-picker widget tree.
- Improved startup deferral, bundle composition, segmented downloads, audio resampling, transcription coordination, settings transfer, and cross-platform packaging.
- Expanded documentation, localization, onboarding, history, settings, diagnostics, and release workflows for the current desktop experience.

### Fixed

- Fixed model switching, cloud-key fallback, settings hydration, history playback/search, overlay startup, push-to-talk, TTS installation, and file-transcription edge cases covered by the expanded frontend and Rust test suites.

### Maintenance

- Promoted Windows and Linux package audits to required CI gates and expanded macOS/Linux/Windows release verification.
- Bumped the application version from `0.1.3-alpha.6` to `0.1.3-alpha.7` while keeping the alpha release policy.

## [0.1.3-alpha.6] - 2026-07-12

Changes since `v0.1.3-alpha.5`.

### Added

- Added hover model-spec cards across the STT, TTS, LLM, and Ollama pickers, backed by a shared `ModelSpecCard`/`ModelSpecHoverCard`, per-source spec builders, and a models.dev catalog integration for cloud/LLM metadata.
- Added a Listen-mode output-device picker surfaced as a footer chip, a detached picker window, and a recording-sound preview button, with device enumeration and hooks under `features/listen-mode`.
- Added dedicated settings-warning and LLM-settings-notice surfaces so hydration, capability, and provider issues are shown inline instead of failing silently.
- Added a dictionary context control and an encoder-dictionary workspace index, replacing the previous phonetics path.
- Added a modifier-only push-to-talk hotkey toast and a recording-mode settings command for clearer mode configuration.
- Added catalog/model-info and cloud-STT parity fixtures with matching frontend parity tests to keep the Rust catalog and the renderer in lockstep.

### Changed

- Completed the ESLint-to-Biome migration: removed `eslint.config.js` and the remaining ESLint dependencies, replacing the i18n JSX guard with a standalone `tools/i18n/check-no-literal-string.ts` scanner wired into `bun run lint`.
- Enriched the model pickers and switching UI with a switching quant badge, shared combobox-base primitives, a host-platform helper, and a performance-color utility.
- Refreshed backend catalog data, cloud STT, loopback capture, TTS, download, and command plumbing while keeping generated Tauri bindings in sync.

### Fixed

- Fixed model-picker, listen-mode device, settings-hydration, and cloud key-removal-revert edge cases covered by the expanded frontend and Rust test suites.

### Maintenance

- Bumped the application version from `0.1.3-alpha.5` to `0.1.3-alpha.6` while keeping the alpha release policy.

## [0.1.3-alpha.5] - 2026-07-08

Changes since `v0.1.3-alpha.4`.

### Added

- Added context-aware dictation: caret-split reading with a proximity-bounded visible window, a workspace index and file-reference resolver, generic UIA field context, and shared context terms so instructions route as content vs. commands instead of being echoed verbatim.
- Added a tray-indicator surface (third floating window) with a recording-mode pill and a PTT-plus-arrow mode-cycle gesture wired through the low-level hook.
- Added cloud STT provider support with per-run cloud metrics/cost tracking, a cloud selected-summary, cloud error surfacing, and automatic offline-to-local fallback and key-removal revert.
- Added new LLM→codec TTS engines (Orpheus, Spark, Qwen3-TTS voice-design) alongside shared token sampling, plus an STT fallback path.
- Added a full-fidelity clipboard snapshot, a pinned-foreground action, and a native networking module for the backend.
- Added Ollama thinking/lite-model catalog helpers, model-search fuzzy matching, saved-secret settings schema, and expanded onboarding/model-picker coverage.

### Changed

- Ported the wakeword detector from sherpa-onnx to a native ORT detector, removing the sherpa detector path.
- Migrated linting/formatting from Prettier + ESLint to Biome/Ultracite, dropping `.prettierrc`/`.prettierignore` and slimming ESLint to i18n-only checks.
- Reworked settings, model picker, tray, overlay, history, TTS, LLM, and Ollama UI and refreshed docs, screenshots, and demo assets to match the current app.
- Refreshed backend audio, STT, TTS, download, history, and command plumbing while keeping generated Tauri bindings in sync.

### Fixed

- Fixed context-leak edge cases (whole-inbox/OTP bleed into before-caret) with proximity bounds and on-screen range clamping, plus additional PTT, model-selection, overlay, and history edge cases.

### Maintenance

- Bumped the application version from `0.1.3-alpha.4` to `0.1.3-alpha.5` while keeping the alpha release policy.
- Applied Dependabot updates: `@babel/core` `7.29.7` → `8.0.1` and `@playwright/test` `1.61.0` → `1.61.1`, refreshing `bun.lock`.

## [0.1.3-alpha.4] - 2026-07-03

Changes since `v0.1.3-alpha.3`.

### Added

- Added a reusable input-device selector and device-picker window coverage for the recording and device-picker flows.
- Added model author/provider usage analysis and a model-author radar view for transcription history.
- Added post-processing profile swap helpers and expanded LLM/settings coverage for provider configuration, modifier presets, and processing extras.

### Changed

- Refined settings, model picker, shortcut, tray, overlay, diagnostics, updates, transcription-history, and data-grid UI behavior.
- Reworked backend audio, STT, TTS, file-transcribe, download, history, settings, window-placement, and command plumbing while keeping generated Tauri bindings in sync.
- Moved the Rust crate to edition 2024 and refreshed dependency pinning, lockfile checks, and cargo-deny policy.
- Updated release verification examples and app metadata for `0.1.3-alpha.4`.

### Fixed

- Fixed additional audio-device, push-to-talk, model-selection, snippets, history, tray-menu, and processing-extra edge cases covered by the expanded test suite.
- Fixed updater/about diagnostics presentation and restart/status messaging across localized settings strings.

### Maintenance

- Bumped the application version from `0.1.3-alpha.3` to `0.1.3-alpha.4` while keeping the alpha release policy.

## [0.1.3-alpha.3] - 2026-07-01

Changes since `v0.1.3-alpha.2`.

### Added

- Added Qwen3-ASR local STT support with `qwen3-asr-0.6b` and `qwen3-asr-1.7b` int4 ONNX catalog entries, resolver globs, engine routing, tokenizer/prompt handling, and a smoke-test binary.
- Expanded the STT catalog to 73 shipped models across 11 families, including Granite Speech 4.1 2B Plus/NAR, Qwen3-ASR, Dolphin, and additional native streaming NeMo/Nemotron/Parakeet variants.
- Added dynamic Ollama library discovery, tag browsing, local model capability/context metadata, and richer pull progress handling so newly available Ollama models can be found and installed from inside the app.
- Added a model-footprint window and runtime resource breakdown surfaces for installed/loaded models.
- Added shared toast, brand-logo, entry-card-list, data-grid, and picker primitives used across settings, model selection, history, and diagnostics.

### Changed

- Overhauled the local, cloud STT, TTS, OpenRouter, and Ollama model picker flows with better filtering, favorites, quantization shelves, hardware-fit chips, and delete confirmations.
- Reworked LLM cleanup and transform settings around provider-specific model selection, warmup status, credentials, OpenRouter fallbacks, and safer cloud-key removal behavior.
- Improved TTS download/model selection flows across local and cloud providers, including shared download progress helpers and clearer installation states.
- Refactored settings persistence, settings sync, context capture, cleanup, diagnostics, and backend command organization while preserving generated Tauri command bindings.
- Updated the public docs to describe the 73-model / 11-family catalog, Qwen3-ASR support, Granite/Dolphin additions, and dynamic Ollama model discovery.
- Updated release verification examples and app metadata for `0.1.3-alpha.3`.

### Fixed

- Fixed stale local model selections through catalog id migration, including the Granite Speech 4.1 2B to 2B Plus replacement.
- Fixed Ollama pull progress rendering so high-frequency NDJSON frames no longer stall model-picker navigation.
- Fixed cached partial Ollama pulls so saved progress can appear immediately after reopening the renderer.
- Fixed OpenRouter catalog-scan failures so they report consistent user-visible issues for LLM, STT, and TTS scans.
- Fixed cleanup, audio, push-to-talk, recording-sound, transcript-preview, history, and overlay edge cases covered by the expanded tests.

### Removed

- Removed the old diarization pipeline and speaker-color/speaker-text frontend surfaces.
- Removed legacy shared CRUD/table components in favor of the new shared data-grid primitives.

### Maintenance

- Bumped the application version from `0.1.3-alpha.2` to `0.1.3-alpha.3` while keeping the alpha release policy.
- Included upstream dependency maintenance after the last release: `actions/checkout` pin updates, Cargo minor patch updates, and the `sysinfo` patch bump.
