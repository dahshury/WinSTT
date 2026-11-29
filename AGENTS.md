# WinSTT — Rust + Tauri (repo root)

This repository is **WinSTT** — a local-first speech-to-text desktop app built
with **Rust + Tauri** (React renderer, `ort`/ONNX Runtime STT backend).

## Layout

```
/                      ← Tauri WinSTT app (this is the app)
├── src/               renderer (Feature-Sliced Design)
├── src-tauri/         Rust backend (winstt::* modules, STT engines on `ort`)
├── public/ windows/ messages/ packages/ spec/ tools/
├── docs/              project docs
├── index.html  package.json  vite.config.ts  tsconfig*.json
└── tools/windows/     Windows build helpers (.bat: vcvars + cargo/bun)
```

## Build / run (Windows)

The Tauri app needs the VS build env + bun/cargo on PATH. Use the helpers in
`tools/windows/` (they set up vcvars and `cd` to the right place):

- `tools\windows\tauri-dev.ps1` — `bun run tauri dev` (long-running). **Prefer this:** Ctrl+C
  closes cleanly (no cmd "Terminate batch job (Y/N)?" prompt). `tauri-dev.bat` still works but,
  being a batch file, cmd shows that prompt on Ctrl+C.
- `tools\windows\tauri-build.bat` — `bun run tauri build --no-bundle`
- `tools\windows\cargo-env.bat check|build` — cargo in `src-tauri/`

Note: `cargo build --release` leaves Tauri in **dev mode** (webview loads the dev URL);
only `tauri build` produces a standalone exe.

## Critical rules

- **NEVER `git stash`** in any form — the working tree is huge and stash conflicts hold
  work hostage. Use `cp file file.bak` or `git show <ref>:<path>` to compare.
- Commit/push only when asked. End commit messages with:
  `Co-Authored-By: Codex Opus 4.8 (1M context) <noreply@anthropic.com>`
- Moving `src-tauri/` invalidates absolute paths baked into `target/` — clear
  `target/debug/build/{tauri,winstt}-*` + matching `.fingerprint/*` if codegen paths break.

## Gates

Git hooks live in `.husky/` and shell out to npm scripts. Skip with
`WINSTT_SKIP_GIT_HOOKS=1` only when you have a reason.

- **`bun run precommit`** — lockfile, `lint`, `typecheck`, `check:cycles`.
- **`bun run prepush`** — lockfile, `test`, `check:deadcode` (knip), `check:rust`.

`check:cycles` runs `tools/check-cycles.mjs` (zero-dependency). **Do not swap it for `madge`** —
madge throws under this repo's TypeScript 7. The usual cycle is a module importing its own slice
barrel; fix it by importing from the defining module.

## IPC & events conventions

- **All frontend → backend calls use generated bindings, through `shared/api`.** Only
  `src/shared/api/**` may import the value `{ commands }` from `@/bindings` (tauri-specta);
  features, widgets, views and entities call the thin wrappers re-exported by
  `@/shared/api/ipc-client` (add one to `src/shared/api/ipc/*.ts`, e.g. `ipc/app.ts`, when a
  command has none). `import type` from `@/bindings` is fine anywhere. Wrappers unwrap a `Result`
  with the ONE `unwrapResult` in `native-boundary.ts` — data on `ok`, otherwise the backend's
  error value (usually a string) is thrown — so call sites use `try/catch` / `.catch`, never
  `result.status`. `src/shared/api/native-boundary.test.ts` fails on a `commands` import outside
  `shared/api`, and if the retired string-channel funnel (`ipc-channels.ts`, `COMMAND_INVOKERS`,
  `native-bridge-adapter.ts`) comes back. `native-events.ts` holds event names only;
  `native-boundary.ts` owns listen/invoke.
- **A new Rust command needs only 2 edits:** (a) the `#[tauri::command] #[specta::specta]`
  fn, and (b) its entry in `collect_commands![]` (`commands_registry.rs`). A
  completeness guard test enforces (b); regenerate `bindings.ts` via the
  `export_bindings` test, then call it from the renderer through `commands.*`.
- **Command names are `domain_verb_object`.** The ~200 commands share one global
  namespace, so the `domain` prefix (`stt`/`tts`/`llm`/`ollama`/`openrouter`/
  `wakeword`/`history`/`file_transcribe`/…) is mandatory — never a bare verb like
  `list_models`. Verb conventions: `list_*` for local/cached reads,
  `refresh_*` for network re-scans (e.g. `ollama_refresh_models`,
  `openrouter_refresh_stt_models`), `get_*` only when no plainer noun fits (prefer
  `wakeword_model_status` over `get_wakeword_status`). The generated binding is the
  command's camelCase (`stt_list_models` → `commands.sttListModels`); a rename means
  editing the fn + registry + `bindings.ts` (hand-edit or regenerate) together.
- **Event names are `namespace:kebab`, defined once as Rust consts.** Every event name lives in
  the leaf module `src-tauri/src/winstt/event_names.rs` as `pub const NAME: &str = "ns:kebab"`,
  with NAME = the value upper-snaked (`WAKEWORD_DETECTED = "wakeword:detected"`). Rust code does
  `use crate::winstt::event_names;` and `app.emit(event_names::WAKEWORD_DETECTED, payload)` —
  never a string literal, never a local alias const. Each event has ONE emitter helper when its
  payload is non-trivial (e.g. `emit_tts_chunk`, `LlmManager::emit_pull_progress`). The renderer
  listens via `NATIVE_EVENTS` in `src/shared/api/native-events.ts`, whose keys equal the Rust
  const names. There is no `collect_events!` / typed-event export; the consts plus the
  `emit-coverage` test (`src/shared/api/emit-coverage.test.ts`) are the contract. It fails if a
  const is misnamed or unreferenced, a Rust file spells an event literal outside `event_names.rs`,
  a `NATIVE_EVENTS` entry has no matching const, a const has no renderer channel (allowlist it
  with a reason if it is Rust-internal / deliberately unconsumed), or renderer code listens on a
  raw literal.
- **Layering.** Domain modules (`winstt/{managers,stt,tts,llm,context}`) must not import
  `crate::winstt::commands`; put shared logic in the domain module and let the command call it.

## Spending context

- Read narrowly: search first, then read the lines you need. Do not dump whole large or
  generated files or lockfiles.
- Bound command output (`| tail -40`, counts, summaries); read the failure lines of a gate, not
  the whole log.
- Delegate to subagents only for large, independent work; never to verify or double-check your
  own work. Run each gate once after a change; re-run only after changing something.
