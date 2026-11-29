// The async hf-hub resolution + download pipeline (resolver sections 6 and 6b): request/plan types,
// resolve/resolve_blocking, local-dir and remote/cached-offline resolution, and the
// DownloadManager-facing plan/download/cache APIs.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use super::globs::{file_globs, glob_match, pick_kaldi_tiebreak, resolve_repo_for_quant};
use super::sidecars::{is_sidecar_for, verify_external_data_complete};
use crate::winstt::stt::{EngineKind, Quantization, ResolvedModel, SttError, SttResult};

// ---------------------------------------------------------------------------
// 6. The resolver (async hf-hub) + blocking wrapper
// ---------------------------------------------------------------------------

/// Inputs to one resolution. `effective_quant` is the quant the loader ACTUALLY wants AFTER the
/// catalog's int8-preferred / fp16-auto / DML resolution (see `catalog::resolve_quantization` and
/// `mod::resolve_quantization_auto`); the picker badge must check THIS, not the raw requested quant
/// (memory project_effective_quantization_bridge).
#[derive(Clone, Debug)]
pub struct ResolveRequest {
    pub model_id: String,
    pub kind: EngineKind,
    pub effective_quant: Quantization,
    /// Local custom-model dir (offline). When set, HF is bypassed and files are resolved from disk
    /// (spec §10). `model_id` still drives the engine kind.
    pub local_dir: Option<PathBuf>,
    /// Resolve from cache only (never hit the network). The first pass uses this; on a miss /
    /// incomplete-shard we retry with `false` exactly once.
    pub local_files_only: bool,
}

/// One repo file we intend to fetch: its POSIX repo path and whether it's a hard requirement.
#[derive(Clone, Debug)]
struct PlannedFile {
    /// Logical key (`encoder`, …) for the required files; `None` for the config/sidecar extras.
    key: Option<&'static str>,
    /// POSIX repo path (an `rfilename` from `ModelInfo.siblings`).
    repo_path: String,
}

/// Normalize and validate a Hugging Face repo-relative file path before it can
/// be matched, downloaded, or joined into the local cache layout.
pub(crate) fn validate_repo_path(raw: &str) -> Result<String, String> {
    let path = raw.trim();
    if path.is_empty() {
        return Err("empty repo path".into());
    }
    if path != raw {
        return Err(format!("repo path has surrounding whitespace: {raw}"));
    }
    if path.contains('\\')
        || path.contains('\0')
        || path.contains('?')
        || path.contains('#')
        || path.bytes().any(|b| b.is_ascii_control())
    {
        return Err(format!("repo path contains forbidden characters: {raw}"));
    }

    let candidate = Path::new(path);
    if candidate.is_absolute() {
        return Err(format!("repo path must be relative: {raw}"));
    }
    for component in candidate.components() {
        match component {
            Component::Normal(part) => {
                let Some(part) = part.to_str() else {
                    return Err(format!("repo path contains non-utf8 component: {raw}"));
                };
                if part.is_empty()
                    || part == "."
                    || part == ".."
                    || part.contains(':')
                    || part.bytes().any(|b| b.is_ascii_control())
                {
                    return Err(format!("repo path contains unsafe component: {raw}"));
                }
            }
            _ => return Err(format!("repo path contains unsafe component: {raw}")),
        }
    }
    Ok(path.to_string())
}

/// Resolve a model to its on-disk file set (async — uses the hf-hub async client).
///
/// Flow (port of resolver.py `resolve_model` + `_download_model` + onnxasr `_refetch_hf_snapshot`):
///   1. If `local_dir` is set → resolve files from disk only (no HF).
///   2. Else: list the repo tree, match every `file_globs(kind, quant)` glob against it, pick the
///      one matching path per logical key (>1 match = error, 0 = ModelFileNotFound), and ALSO plan
///      every `<stem>.onnx_data*` / `<stem>.weights` sidecar + `config.json`/`config.yaml`.
///   3. Download each planned file (`local_files_only` first), forming the path map.
///   4. Verify external-data completeness on every downloaded `.onnx`. If any shard is missing AND
///      we were cache-only → flip to a network refetch and retry the WHOLE plan ONCE (spec §2.3).
pub async fn resolve(req: &ResolveRequest) -> SttResult<ResolvedModel> {
    if let Some(dir) = &req.local_dir {
        return resolve_local_dir(dir, &req.model_id, req.kind, req.effective_quant);
    }

    // Pass 1 — honour the caller's cache-only flag (mirrors resolver.py: try local_files_only=True).
    // It is "good" only if it resolved AND every `.onnx` has complete external data.
    //
    // OFFLINE-FIRST (CRITICAL): a 100%-cached model must load with ZERO network. We derive
    // the planned file set straight from the ON-DISK hf-hub snapshot (`scan_cache`) and glob-match it
    // there — `repo.info().send()` (the HTTP tree listing) is NEVER touched on this pass. A genuine
    // cache miss / incomplete shard falls through to the single network pass below.
    if req.local_files_only {
        if let Ok(resolved) = resolve_cached_offline(req).await
            && all_onnx_complete(&resolved)
        {
            return Ok(resolved);
        }
        // else: cache present but incomplete → fall through to the load-time heal. Pass 2 —
        // exactly ONE network attempt, `fail_fast_weights = true`: heal a SMALL metadata gap (a
        // dropped `config.json`/`tokenizer.json`, a few MB) transparently, but do NOT silently
        // download a missing multi-GB weight (graph / `.onnx_data*` shard) — that is the "stuck
        // forever" load hang. A missing weight returns an actionable error the UI surfaces.
        let refetched = resolve_remote(req, false, true).await?;
        if all_onnx_complete(&refetched) {
            return Ok(refetched);
        }
        return Err(SttError::Resolve(format!(
            "external-data shards still incomplete after refetch for {}",
            req.model_id
        )));
    }

    // Caller explicitly asked for a network resolve from the start: one attempt, must be complete.
    // (No caller sets `local_files_only=false` today; this stays a full download for correctness.)
    let resolved = resolve_remote(req, false, false).await?;
    if all_onnx_complete(&resolved) {
        Ok(resolved)
    } else {
        Err(SttError::Resolve(format!(
            "external-data shards incomplete for {} after network resolve",
            req.model_id
        )))
    }
}

/// Resolve exactly one quantization from the existing Hub cache without a network heal.
///
/// Runtime quantization fallback uses this after the selected tier fails: an alternate is only
/// usable when it is already complete on disk. This deliberately differs from [`resolve`], whose
/// cache miss performs one metadata/network pass and reports an actionable download error.
pub async fn resolve_cached(req: &ResolveRequest) -> SttResult<ResolvedModel> {
    if let Some(dir) = &req.local_dir {
        return resolve_local_dir(dir, &req.model_id, req.kind, req.effective_quant);
    }
    let resolved = resolve_cached_offline(req).await?;
    if all_onnx_complete(&resolved) {
        Ok(resolved)
    } else {
        Err(SttError::Resolve(format!(
            "cached external-data shards incomplete for {}",
            req.model_id
        )))
    }
}

/// Blocking convenience for callers without an async context (engine load on a worker thread).
/// Drives `resolve` on the supplied tokio runtime handle. The coordinator owns a `Handle` (Tauri's
/// async runtime); pass `tokio::runtime::Handle::current()` from inside Tauri, or a dedicated
/// `Runtime::new()?.handle()`.
pub fn resolve_blocking(
    handle: &tokio::runtime::Handle,
    req: &ResolveRequest,
) -> SttResult<ResolvedModel> {
    // CONTRACT: call this from a NON-runtime thread (the engine load runs on a dedicated
    // `std::thread` / `spawn_blocking` worker), so `Handle::block_on` is valid. If you must call it
    // from inside a runtime worker, wrap with `tokio::task::block_in_place(|| handle.block_on(..))`
    // (multi-thread runtime only) at the call site instead.
    handle.block_on(resolve(req))
}

/// Resolve a custom local-dir model (offline; no HF). Globs the dir for each required file.
fn resolve_local_dir(
    dir: &Path,
    model_id: &str,
    kind: EngineKind,
    quant: Quantization,
) -> SttResult<ResolvedModel> {
    let mut files = BTreeMap::new();
    let entries = list_dir_posix(dir)
        .map_err(|e| SttError::Resolve(format!("scan {}: {e}", dir.display())))?;
    for fg in file_globs(model_id, kind, quant) {
        // Required keys must resolve; config-only extras are added below.
        let matched: Vec<&(String, PathBuf)> = entries
            .iter()
            .filter(|(rel, _)| glob_match(&fg.glob, rel))
            .collect();
        let rels: Vec<&String> = matched.iter().map(|(rel, _)| rel).collect();
        let chosen_rel = match pick_kaldi_tiebreak(kind, &rels) {
            Ok(Some(rel)) => Some((*rel).clone()),
            Ok(None) => None,
            Err(()) => {
                return Err(SttError::Resolve(format!(
                    "more than one file matched {} in {}",
                    fg.glob,
                    dir.display()
                )));
            }
        };
        let matched_one = chosen_rel
            .as_ref()
            .and_then(|rel| matched.iter().find(|(r, _)| r == rel));
        match matched_one {
            Some((_, abs)) => {
                files.insert(fg.key.to_string(), abs.clone());
            }
            None => {
                // `.ort` fallback (resolver.py find()): try the `.onnx`→`.ort` swap.
                if let Some(ort_glob) = fg.glob.strip_suffix(".onnx") {
                    let ort_glob = format!("{ort_glob}.ort");
                    if let Some((_, abs)) =
                        entries.iter().find(|(rel, _)| glob_match(&ort_glob, rel))
                    {
                        files.insert(fg.key.to_string(), abs.clone());
                        continue;
                    }
                }
                if fg.optional {
                    continue;
                }
                return Err(SttError::Resolve(format!(
                    "missing {} ({}) in {}",
                    fg.key,
                    fg.glob,
                    dir.display()
                )));
            }
        }
    }
    // config.json if present.
    let cfg = dir.join("config.json");
    if cfg.is_file() {
        files.insert("config".into(), cfg);
    }
    Ok(ResolvedModel {
        files,
        effective_quantization: quant,
    })
}

/// True for the small text/config sidecars a load-time refetch may transparently heal (a few KB–MB
/// each): `config.*` / `vocab.*` / `tokenizer*.json` / `*.txt` / `*.jinja` / `*.yaml|.yml`. EVERY
/// other file — `.onnx` graphs, `.onnx_data*` / `.weights` / `.data` external-data shards, `.bin`
/// tables — is a potentially-MULTI-GB weight blob. A missing weight must NOT be silently downloaded
/// at model-LOAD time (that blocks the load for minutes/hours with zero feedback — the reported
/// "transcription stuck forever" after an interrupted download); the loader fails fast on it instead
/// and the caller routes the user to the progress-visible download flow.
fn is_small_metadata_path(repo_path: &str) -> bool {
    let name = repo_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(repo_path)
        .to_ascii_lowercase();
    [".json", ".txt", ".jinja", ".yaml", ".yml"]
        .iter()
        .any(|ext| name.ends_with(ext))
}

/// The remote resolve: list tree → glob → download each file (+ sidecars + config). `cache_only`
/// chooses `local_files_only` on every download (the first pass) vs a network fetch (the refetch).
/// `fail_fast_weights` (set on the LOAD-time heal pass) additionally refuses to network-download a
/// missing WEIGHT file: only small metadata (`is_small_metadata_path`) may be healed on load; a
/// missing graph/shard returns an actionable error instead of a silent multi-GB block.
async fn resolve_remote(
    req: &ResolveRequest,
    cache_only: bool,
    fail_fast_weights: bool,
) -> SttResult<ResolvedModel> {
    use hf_hub::HFClient;

    let (owner, name) =
        resolve_repo_for_quant(&req.model_id, req.effective_quant).ok_or_else(|| {
            SttError::Resolve(format!("unknown model alias / repo: {}", req.model_id))
        })?;

    let client = HFClient::new().map_err(|e| SttError::Resolve(format!("hf client init: {e}")))?;
    let repo = client.model(owner.clone(), name.clone());

    // Enumerate the repo's file list (`ModelInfo.siblings[].rfilename`) so we can glob-match like
    // Python's `path.glob(...)` does against the snapshot — but without downloading everything first.
    let revision = super::pins::revision(&owner, &name);
    let tree_paths = list_repo_tree(&repo, revision).await?;

    // Plan the required (logical-key) files by matching each glob against the tree.
    let globs = file_globs(&req.model_id, req.kind, req.effective_quant);
    let mut planned: Vec<PlannedFile> = Vec::new();
    let mut onnx_stems: Vec<String> = Vec::new();
    for fg in &globs {
        let mut matches: Vec<&String> = tree_paths
            .iter()
            .filter(|p| glob_match(&fg.glob, p))
            .collect();
        // `.ort` fallback when the `.onnx` form has no match (resolver.py find()).
        if matches.is_empty()
            && let Some(stem) = fg.glob.strip_suffix(".onnx")
        {
            let ort = format!("{stem}.ort");
            matches = tree_paths.iter().filter(|p| glob_match(&ort, p)).collect();
        }
        let path = match pick_kaldi_tiebreak(req.kind, &matches) {
            Ok(Some(p)) => p,
            Ok(None) if fg.optional => continue,
            Ok(None) => {
                return Err(SttError::Resolve(format!(
                    "missing {} ({}) in {}/{}",
                    fg.key, fg.glob, owner, name
                )));
            }
            Err(()) => {
                return Err(SttError::Resolve(format!(
                    "more than one file matched {} in {}/{}",
                    fg.glob, owner, name
                )));
            }
        };
        if path.ends_with(".onnx")
            && let Some(stem) = path.strip_suffix(".onnx")
        {
            onnx_stems.push(stem.to_string());
        }
        planned.push(PlannedFile {
            key: Some(fg.key),
            repo_path: (*path).clone(),
        });
    }

    // Plan every external-data sidecar for each planned `.onnx`: `<stem>.onnx_data`, `.onnx.data`,
    // `<stem>.weights`, and the sharded `.onnx_data_N` / `.onnx.data_N`. We add only the sidecars
    // the tree actually lists (avoids a 404 on single-file graphs). Forward-slash patterns
    // throughout (the Win bug).
    for stem in &onnx_stems {
        for p in &tree_paths {
            if is_sidecar_for(stem, p) {
                planned.push(PlannedFile {
                    key: None,
                    repo_path: p.clone(),
                });
            }
        }
    }

    // Always pull config.json / config.yaml when present (resolver.py:145-147).
    for cfg in ["config.json", "config.yaml"] {
        if tree_paths.iter().any(|p| p == cfg) {
            planned.push(PlannedFile {
                key: None,
                repo_path: cfg.to_string(),
            });
        }
    }

    // Download everything; build the logical-key → local-path map.
    let mut files: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut config_local: Option<PathBuf> = None;
    for pf in &planned {
        let local = if fail_fast_weights && !is_small_metadata_path(&pf.repo_path) {
            // LOAD-time heal: a missing weight file (graph / shard) would trigger a silent,
            // unbounded network download that blocks the model load. Accept it ONLY if already
            // cached; otherwise fail fast with an actionable message so the UI can route the user
            // to the download flow (which shows progress + supports pause/cancel).
            match download_one(&repo, &pf.repo_path, true, revision).await {
                Ok(p) => p,
                Err(_) => {
                    return Err(SttError::Resolve(format!(
                        "model '{}' is incompletely downloaded (missing weight file '{}') — \
                         re-download it from the model picker",
                        req.model_id, pf.repo_path
                    )));
                }
            }
        } else {
            download_one(&repo, &pf.repo_path, cache_only, revision).await?
        };
        if let Some(key) = pf.key {
            files.insert(key.to_string(), local.clone());
        } else if pf.repo_path == "config.json" {
            config_local = Some(local);
        }
    }
    if let Some(cfg) = config_local {
        files.insert("config".into(), cfg);
    }

    Ok(ResolvedModel {
        files,
        effective_quantization: req.effective_quant,
    })
}

/// Download one repo file (cache-aware). Returns the local cached path.
async fn download_one(
    repo: &hf_hub::HFRepository<hf_hub::RepoTypeModel>,
    repo_path: &str,
    cache_only: bool,
    revision: &str,
) -> SttResult<PathBuf> {
    repo.download_file()
        .revision(revision)
        .filename(repo_path)
        .local_files_only(cache_only)
        .send()
        .await
        .map_err(|e| SttError::Resolve(format!("download {repo_path}: {e}")))
}

/// Resolve a model to its on-disk file set using ONLY the local hf-hub cache — never the network
/// (no `repo.info().send()`). This is the offline-first Pass-1 of `resolve()`: a 100%-cached model
/// loads/swaps with zero network latency and works when HF is unreachable.
///
/// It scans the local cache (`scan_cache`, an fs walk — the SAME walk `cache_probe.rs` uses), finds
/// the repo's cached `(posix_name, abs_path)` pairs across every revision, then runs the IDENTICAL
/// planning + glob-matching as `resolve_remote` against that on-disk file list. A cache miss (repo
/// absent, or a required logical file not yet downloaded) returns `Err` so `resolve()` falls through
/// to exactly one network pass.
async fn resolve_cached_offline(req: &ResolveRequest) -> SttResult<ResolvedModel> {
    use hf_hub::HFClient;

    let (owner, name) =
        resolve_repo_for_quant(&req.model_id, req.effective_quant).ok_or_else(|| {
            SttError::Resolve(format!("unknown model alias / repo: {}", req.model_id))
        })?;
    let repo_key = format!("{owner}/{name}").to_ascii_lowercase();

    // Walk the local cache only — `scan_cache()` is a filesystem scan, no HTTP. A scan error or an
    // absent repo is a cache miss → caller does the one network pass.
    let client = HFClient::new().map_err(|e| SttError::Resolve(format!("hf client init: {e}")))?;
    let scan = client
        .scan_cache()
        .send()
        .await
        .map_err(|e| SttError::Resolve(format!("scan cache: {e}")))?;

    // Collect the repo's cached files as `(posix_repo_path, abs_pointer_path)` across all revisions
    // (dedup by repo path; first revision wins — pointer files refer to the same blob).
    let repo = scan
        .repos
        .iter()
        .find(|r| r.repo_id.to_ascii_lowercase() == repo_key)
        .ok_or_else(|| SttError::Resolve(format!("{owner}/{name} not in local cache")))?;
    let pinned = super::pins::revision(&owner, &name);
    let mut revisions: Vec<_> = repo.revisions.iter().collect();
    // Prefer the shipped revision, then newest complete legacy snapshots. Never combine them.
    revisions.sort_by(|a, b| {
        (b.commit_hash == pinned)
            .cmp(&(a.commit_hash == pinned))
            .then_with(|| b.last_modified.cmp(&a.last_modified))
    });
    for revision in revisions {
        let cached: Vec<_> = revision
            .files
            .iter()
            .map(|file| (file.file_name.replace('\\', "/"), file.file_path.clone()))
            .collect();
        if let Ok(resolved) = resolve_snapshot(req, &owner, &name, &cached)
            && all_onnx_complete(&resolved)
        {
            return Ok(resolved);
        }
    }
    Err(SttError::Resolve(format!(
        "no complete snapshot for {owner}/{name}; download the model again"
    )))
}

/// `owner`/`name` are the repo the caller already resolved for `req` (used only in
/// cache-miss diagnostics), so this never re-resolves (and can never panic on) the alias.
fn resolve_snapshot(
    req: &ResolveRequest,
    owner: &str,
    name: &str,
    cached: &[(String, PathBuf)],
) -> SttResult<ResolvedModel> {
    // Plan the required (logical-key) files by matching each glob against the cached file list —
    // the SAME planning logic as `resolve_remote`, just over the on-disk snapshot instead of the
    // remote tree. A missing required file is a cache miss (→ network pass).
    let globs = file_globs(&req.model_id, req.kind, req.effective_quant);
    let mut files: BTreeMap<String, PathBuf> = BTreeMap::new();
    for fg in &globs {
        // Match the glob (and the `.onnx`→`.ort` fallback) against the cached POSIX paths.
        let mut matches: Vec<&String> = cached
            .iter()
            .map(|(p, _)| p)
            .filter(|p| glob_match(&fg.glob, p))
            .collect();
        if matches.is_empty()
            && let Some(stem) = fg.glob.strip_suffix(".onnx")
        {
            let ort = format!("{stem}.ort");
            matches = cached
                .iter()
                .map(|(p, _)| p)
                .filter(|p| glob_match(&ort, p))
                .collect();
        }
        let chosen = match pick_kaldi_tiebreak(req.kind, &matches) {
            Ok(Some(p)) => (*p).clone(),
            Ok(None) if fg.optional => continue,
            Ok(None) => {
                // Required file not cached → genuine miss; let `resolve()` go to the network.
                return Err(SttError::Resolve(format!(
                    "missing {} ({}) in local cache {}/{}",
                    fg.key, fg.glob, owner, name
                )));
            }
            Err(()) => {
                return Err(SttError::Resolve(format!(
                    "more than one cached file matched {} in {}/{}",
                    fg.glob, owner, name
                )));
            }
        };
        let abs = cached
            .iter()
            .find(|(p, _)| *p == chosen)
            .map(|(_, abs)| abs.clone())
            .ok_or_else(|| {
                SttError::Resolve(format!(
                    "cache path lost for {} in {}/{}",
                    fg.key, owner, name
                ))
            })?;
        files.insert(fg.key.to_string(), abs);
    }

    // config.json (resolver.py:145-147): include it when cached so families that read decode params
    // from config (e.g. T-One vocab) have it. Optional — its absence is not a cache miss. The
    // external-data sidecars don't need enumerating into the map (they're not logical-key entries);
    // `resolve()`'s `all_onnx_complete` verifies them on disk next, relative to each `.onnx`'s dir.
    if let Some((_, abs)) = cached.iter().find(|(p, _)| p == "config.json") {
        files.insert("config".into(), abs.clone());
    }

    Ok(ResolvedModel {
        files,
        effective_quantization: req.effective_quant,
    })
}

// ---------------------------------------------------------------------------
// 6b. Per-quant download PLAN + progress-aware fetch (consumed by DownloadManager)
// ---------------------------------------------------------------------------

/// The full set of repo-relative POSIX paths a `(model_id, kind, quant)` download must fetch INTO
/// the HF cache: every required graph (`.onnx`) + its external-data sidecars + `config.json` /
/// `config.yaml` + the vocab/tokenizer text files. Mirrors `resolve_remote`'s planning step but
/// returns the path LIST (instead of downloading) so the DownloadManager can stream each file with
/// pause/cancel/progress. Lists the repo tree once over the network.
pub async fn plan_quant_download(
    model_id: &str,
    kind: EngineKind,
    quant: Quantization,
) -> SttResult<Vec<String>> {
    use hf_hub::HFClient;

    let (owner, name) = resolve_repo_for_quant(model_id, quant)
        .ok_or_else(|| SttError::Resolve(format!("unknown model alias / repo: {model_id}")))?;
    let client = HFClient::new().map_err(|e| SttError::Resolve(format!("hf client init: {e}")))?;
    let repo = client.model(owner.clone(), name.clone());
    let revision = super::pins::revision(&owner, &name);
    let tree_paths = list_repo_tree(&repo, revision).await?;

    let globs = file_globs(model_id, kind, quant);
    let mut planned: Vec<String> = Vec::new();
    let mut onnx_stems: Vec<String> = Vec::new();
    for fg in &globs {
        let mut matches: Vec<&String> = tree_paths
            .iter()
            .filter(|p| glob_match(&fg.glob, p))
            .collect();
        if matches.is_empty()
            && let Some(stem) = fg.glob.strip_suffix(".onnx")
        {
            let ort = format!("{stem}.ort");
            matches = tree_paths.iter().filter(|p| glob_match(&ort, p)).collect();
        }
        // Kaldi-scoped tie-break (zipformer default glob also matches `.int8` siblings); for any
        // other kind a unique match is chosen, and >1 falls back to `first()` (pre-existing behaviour).
        let path = match pick_kaldi_tiebreak(kind, &matches) {
            Ok(Some(p)) => p.clone(),
            // An OPTIONAL file with no match is skipped, not planned (parity with `resolve_remote` /
            // `resolve_cached_offline`). Without this, a per-quant download whose repo doesn't ship
            // an optional graph — e.g. the Cohere Arabic export has no `decoder_model_merged_int8_dyn`
            // — failed to PLAN and settled the download as cancelled ("stuck, can't download").
            Ok(None) if fg.optional => continue,
            Ok(None) => {
                return Err(SttError::Resolve(format!(
                    "missing {} ({}) in {owner}/{name}",
                    fg.key, fg.glob
                )));
            }
            Err(()) => match matches.first() {
                Some(p) => (*p).clone(),
                None => {
                    return Err(SttError::Resolve(format!(
                        "missing {} ({}) in {owner}/{name}",
                        fg.key, fg.glob
                    )));
                }
            },
        };
        if let Some(stem) = path.strip_suffix(".onnx") {
            onnx_stems.push(stem.to_string());
        }
        planned.push(path);
    }
    // External-data sidecars for each planned `.onnx`.
    for stem in &onnx_stems {
        for p in &tree_paths {
            if is_sidecar_for(stem, p) {
                planned.push(p.clone());
            }
        }
    }
    // config.json / config.yaml when present.
    for cfg in ["config.json", "config.yaml"] {
        if tree_paths.iter().any(|p| p == cfg) {
            planned.push(cfg.to_string());
        }
    }
    // De-dup (a sidecar could in theory also be a planned graph match — defensive).
    planned.sort();
    planned.dedup();
    Ok(planned)
}

/// Download ONE planned repo file INTO the HF cache, reporting byte-level progress via `progress`
/// (an hf-hub `ProgressHandler`). Returns the local cached path. `cache_only` skips the network
/// when the file is already present (used to short-circuit already-cached files cheaply).
pub async fn download_planned_file(
    model_id: &str,
    repo_path: &str,
    quant: Quantization,
    cache_only: bool,
    progress: impl Into<hf_hub::progress::Progress>,
) -> SttResult<PathBuf> {
    use hf_hub::HFClient;

    let repo_path = validate_repo_path(repo_path)
        .map_err(|e| SttError::Resolve(format!("unsafe repo path: {e}")))?;
    // Resolve the repo for the SET's quant (not the individual file's suffix) so shared metadata
    // (tokenizer/config, which carry no suffix) follows the same repo as the graphs — e.g. int8 →
    // Masterx routes the WHOLE int8 set, tokenizer included. Non-overridden quants resolve as before.
    let (owner, name) = resolve_repo_for_quant(model_id, quant)
        .ok_or_else(|| SttError::Resolve(format!("unknown model alias / repo: {model_id}")))?;
    let client = HFClient::new().map_err(|e| SttError::Resolve(format!("hf client init: {e}")))?;
    let revision = super::pins::revision(&owner, &name);
    let repo = client.model(owner.clone(), name.clone());
    let progress: hf_hub::progress::Progress = progress.into();
    let path = repo
        .download_file()
        .revision(revision)
        .filename(&repo_path)
        .local_files_only(cache_only)
        .progress(progress)
        .send()
        .await
        .map_err(|e| SttError::Resolve(format!("download {repo_path}: {e}")))?;
    if cache_only {
        Ok(path)
    } else {
        super::pins::verify(&owner, &name, &repo_path, path).await
    }
}

/// True iff `repo_path` is already present + complete in the HF cache (used to skip already-cached
/// files when resuming a partial per-quant download). A cache-only `download_file` succeeds iff the
/// file is cached; we then verify external-data completeness for `.onnx`.
pub async fn is_file_cached(model_id: &str, repo_path: &str, quant: Quantization) -> bool {
    struct Noop;
    impl hf_hub::progress::ProgressHandler for Noop {
        fn on_progress(&self, _e: &hf_hub::progress::ProgressEvent) {}
    }
    match download_planned_file(model_id, repo_path, quant, true, Noop).await {
        Ok(p) => {
            if repo_path.ends_with(".onnx") {
                verify_external_data_complete(&p)
            } else {
                p.metadata().is_ok_and(|m| m.len() > 0)
            }
        }
        Err(_) => false,
    }
}

/// Collect the repo's POSIX file paths via `repo.info().send()` → `ModelInfo.siblings`, each a
/// `RepoSibling { rfilename: String, .. }` (the relative repo path — the same `siblings`/`rfilename`
/// surface the Python `huggingface_hub` exposes, which onnx-asr's resolver fnmatches). This is
/// preferred over `list_tree()` (whose `RepoTreeEntry` is an enum we'd have to destructure) because
/// `rfilename` is a flat `String` we can glob directly.
async fn list_repo_tree(
    repo: &hf_hub::HFRepository<hf_hub::RepoTypeModel>,
    revision: &str,
) -> SttResult<Vec<String>> {
    // The HF `/api/models/{id}` response includes `siblings` (rfilename) by default, so a
    // plain `info().send()` should populate `ModelInfo.siblings`. If the builder gates siblings
    // behind an expand flag (e.g. `.expand("siblings")` / `.files(true)`), add it on the next line.
    let info = repo
        .info()
        .revision(revision)
        .send()
        .await
        .map_err(|e| SttError::Resolve(format!("repo info: {e}")))?;
    let siblings = info.siblings.unwrap_or_default();
    Ok(siblings
        .into_iter()
        .filter_map(|s| match validate_repo_path(&s.rfilename) {
            Ok(path) => Some(path),
            Err(err) => {
                log::warn!("[stt-resolver] skipped unsafe HF repo path: {err}");
                None
            }
        })
        .collect())
}

/// True iff every `.onnx` in the resolved set has complete external data on disk.
fn all_onnx_complete(resolved: &ResolvedModel) -> bool {
    resolved
        .files
        .values()
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("onnx"))
        .all(|p| verify_external_data_complete(p))
}

/// Recursively list a local dir, returning `(posix_relative_path, absolute_path)` pairs. Used by
/// the custom-model offline resolver so the same `glob_match` works on disk.
fn list_dir_posix(root: &Path) -> std::io::Result<Vec<(String, PathBuf)>> {
    fn walk(base: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) -> std::io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.is_dir() {
                walk(base, &path, out)?;
            } else if let Ok(rel) = path.strip_prefix(base) {
                let posix = rel.to_string_lossy().replace('\\', "/");
                out.push((posix, path));
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(root, root, &mut out)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_path_validation_accepts_safe_posix_relative_paths() {
        assert_eq!(
            validate_repo_path("onnx/encoder_model_fp16.onnx").unwrap(),
            "onnx/encoder_model_fp16.onnx"
        );
        assert_eq!(validate_repo_path("config.json").unwrap(), "config.json");
    }

    #[test]
    fn repo_path_validation_rejects_traversal_and_host_paths() {
        for path in [
            "../outside.onnx",
            "onnx/../../outside.onnx",
            "/absolute/model.onnx",
            "C:/Windows/win.ini",
            "onnx\\decoder.onnx",
            "onnx/model?.onnx",
            "onnx/model#frag.onnx",
            "onnx/file:stream",
            " onnx/model.onnx",
        ] {
            assert!(
                validate_repo_path(path).is_err(),
                "{path} should be rejected"
            );
        }
    }

    #[test]
    fn small_metadata_healable_but_weights_fail_fast() {
        // Small text/config sidecars a load-time refetch MAY heal transparently.
        for p in [
            "config.json",
            "generation_config.json",
            "onnx/tokenizer_config.json",
            "tokenizer.json",
            "added_tokens.json",
            "preprocessor_config.json",
            "vocab.txt",
            "tokens.txt",
            "chat_template.jinja",
            "config.yaml",
        ] {
            assert!(is_small_metadata_path(p), "{p} should be healable metadata");
        }
        // Potentially-multi-GB weight blobs a load MUST NOT silently download — the loader fails
        // fast on these so the model load never blocks for minutes/hours with no feedback.
        for p in [
            "onnx/encoder_model_int8.onnx",
            "onnx/encoder_model_int8.onnx_data",
            "onnx/encoder_model_int8.onnx_data_1",
            "onnx/decoder_model_merged.onnx.data",
            "onnx/encoder.weights",
            "decoder_weights.int4.data",
            "embed_tokens.bin",
        ] {
            assert!(
                !is_small_metadata_path(p),
                "{p} is a weight file and must fail fast, not heal"
            );
        }
    }
}
