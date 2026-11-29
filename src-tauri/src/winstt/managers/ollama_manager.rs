// OllamaManager — owns the mutable Ollama scrape/pull state that previously lived
// as file-statics in `winstt/commands/{ollama_library,ollama_pull}.rs`.
//
// Folded in here (managed via `app.manage(Arc::new(OllamaManager::new()))` in
// `bootstrap/state.rs`, mirroring `LlmManager`):
//   - the three in-process scrape caches (search / tags / catalog) with their TTLs,
//   - the one shared `reqwest::Client` (connection pooling + consistent TLS),
//   - the burst-control fetch `Semaphore`,
//   - the in-flight pull-cancel registry (shared `CancelRegistry`, awaitable tokens),
//   - the last warmup-status snapshot.
//
// The pure HTML parsing + the compiled-regex statics stay in `ollama_library.rs`
// (immutable — not state). Cache semantics/TTLs are byte-identical to the prior
// file-static implementation.
//
// CROSS-MODULE HANDLE: a process-global `OnceLock<Arc<OllamaManager>>` (set once at
// bootstrap) lets the few callers that have no `AppHandle`/`State` in scope
// (`llm.rs::ollama_pull`, `llm_manager::warmup`) reach the manager through the thin
// free functions re-exported from `ollama_pull.rs`. The `OnceLock` is a set-once
// handle, NOT a mutable cache — all mutable state lives on the `Arc<OllamaManager>`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use specta::Type;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

use crate::winstt::cancel_registry::CancelRegistry;
use crate::winstt::settings_schema::{LlmProvider, ModelUnloadTimeout, WinsttSettings};
use crate::winstt::sync_ext::MutexExt;

// ── Ollama library payload types (mirror spec/openapi.yaml) ────────────────────────────────────

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OllamaLibraryHit {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pulls: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OllamaLibraryCatalogResult {
    pub hits: Vec<OllamaLibraryHit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OllamaLibraryTag {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_size: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_latest: Option<bool>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OllamaLibraryTagsResult {
    pub model: String,
    pub tags: Vec<OllamaLibraryTag>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ── Warmup status payload (`llm:warmup-status`, mirrors frontend LlmWarmupStatus) ─

#[derive(Clone, Debug, Serialize, Deserialize, Type, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum LlmWarmupOutcome {
    Ok,
    ModelNotFound,
    LoadFailed,
    Unreachable,
    Skipped,
    Loading,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LlmWarmupModelStatus {
    pub model: String,
    pub outcome: LlmWarmupOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_body: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LlmWarmupStatus {
    pub endpoint: String,
    pub in_progress: bool,
    pub models: Vec<LlmWarmupModelStatus>,
    pub ollama_installed: bool,
    pub reachable: bool,
    pub timestamp: f64,
}

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
// Full library catalog rarely changes — hold it for an hour. Per-tag pages keep the shorter TTL.
const CATALOG_TTL: Duration = Duration::from_secs(60 * 60);

// ── Burst control ────────────────────────────────────────────────────────────────
// ollama.com sits behind Cloudflare, which resets excess concurrent connections
// from one client and stalls the queued ones past the timeout. Browsing the library
// fires many tag scrapes at once (one renderer `invoke` per row), so a single
// request always succeeds while the burst fails. Cap concurrency so a single request
// always succeeds.
const MAX_CONCURRENT_FETCHES: usize = 3;

struct CacheEntry<T> {
    value: T,
    expires_at: Instant,
}

/// Owns the mutable Ollama scrape/pull state (caches, shared client, fetch gate,
/// pull-cancel set, warmup snapshot). Registered as managed state in bootstrap.
pub struct OllamaManager {
    /// One shared client (connection pooling + consistent TLS) across catalog/search/tags scrapes.
    http: reqwest::Client,
    /// One shared concurrency slot pool across catalog/search/tags scrapes.
    fetch_gate: Semaphore,
    tags_cache: Mutex<HashMap<String, CacheEntry<OllamaLibraryTagsResult>>>,
    /// Per-slug model-homepage scrape (description / capabilities / pulls / updated)
    /// for typed tags that aren't in the recommended catalog.
    hit_cache: Mutex<HashMap<String, CacheEntry<OllamaLibraryHit>>>,
    catalog_cache: Mutex<Option<CacheEntry<OllamaLibraryCatalogResult>>>,
    /// In-flight pull cancellation, keyed by model. The streaming pull drain
    /// holds the model's awaitable [`CancellationToken`] and `select!`s on it,
    /// so a cancel aborts the pull instantly (no between-chunk polling).
    pull_cancelled: CancelRegistry,
    /// Last published warmup snapshot (renderer reads it via `llm_warmup_status`).
    last_warmup_status: Mutex<Option<LlmWarmupStatus>>,
}

impl OllamaManager {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .build()
            .unwrap_or_else(|err| {
                log::warn!("failed to build timed Ollama HTTP client; using default client: {err}");
                reqwest::Client::new()
            });
        Self {
            http,
            fetch_gate: Semaphore::new(MAX_CONCURRENT_FETCHES),
            tags_cache: Mutex::new(HashMap::new()),
            hit_cache: Mutex::new(HashMap::new()),
            catalog_cache: Mutex::new(None),
            pull_cancelled: CancelRegistry::new(),
            last_warmup_status: Mutex::new(None),
        }
    }

    // ── HTTP access ──────────────────────────────────────────────────────────────

    pub(crate) fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub(crate) fn fetch_gate(&self) -> &Semaphore {
        &self.fetch_gate
    }

    // ── Scrape caches ────────────────────────────────────────────────────────────

    pub(crate) fn cache_get_tags(&self, key: &str) -> Option<OllamaLibraryTagsResult> {
        let mut map = self.tags_cache.lock_recover();
        match map.get(key) {
            Some(e) if e.expires_at > Instant::now() => Some(e.value.clone()),
            Some(_) => {
                map.remove(key);
                None
            }
            None => None,
        }
    }

    pub(crate) fn cache_set_tags(&self, key: String, value: OllamaLibraryTagsResult) {
        self.tags_cache.lock_recover().insert(
            key,
            CacheEntry {
                value,
                expires_at: Instant::now() + CACHE_TTL,
            },
        );
    }

    pub(crate) fn cache_get_hit(&self, key: &str) -> Option<OllamaLibraryHit> {
        let mut map = self.hit_cache.lock_recover();
        match map.get(key) {
            Some(e) if e.expires_at > Instant::now() => Some(e.value.clone()),
            Some(_) => {
                map.remove(key);
                None
            }
            None => None,
        }
    }

    pub(crate) fn cache_set_hit(&self, key: String, value: OllamaLibraryHit) {
        self.hit_cache.lock_recover().insert(
            key,
            CacheEntry {
                value,
                expires_at: Instant::now() + CATALOG_TTL,
            },
        );
    }

    pub(crate) fn cache_get_catalog(&self) -> Option<OllamaLibraryCatalogResult> {
        let guard = self.catalog_cache.lock_recover();
        match guard.as_ref() {
            Some(e) if e.expires_at > Instant::now() => Some(e.value.clone()),
            _ => None,
        }
    }

    pub(crate) fn cache_set_catalog(&self, value: OllamaLibraryCatalogResult) {
        *self.catalog_cache.lock_recover() = Some(CacheEntry {
            value,
            expires_at: Instant::now() + CATALOG_TTL,
        });
    }

    // ── Pull-cancel registry ───────────────────────────────────────────────────────

    /// Mark a model's in-flight pull as cancelled — fires the model's awaitable
    /// token, aborting the streaming drain instantly. Idempotent.
    pub fn mark_pull_cancelled(&self, model: &str) {
        self.pull_cancelled.cancel(model);
    }

    /// True if the given model's pull has been cancelled.
    pub fn is_pull_cancelled(&self, model: &str) -> bool {
        self.pull_cancelled.is_cancelled(model, false)
    }

    /// Clear a model's cancel flag once the pull loop has torn down (or completed).
    pub fn clear_pull_cancel(&self, model: &str) {
        self.pull_cancelled.clear(model);
    }

    /// Awaitable cancel handle for `model`'s in-flight pull. `ollama_pull` passes
    /// it into the streaming drain, which `select!`s on it between (and during)
    /// NDJSON frames.
    pub fn pull_cancel_token(&self, model: &str) -> CancellationToken {
        self.pull_cancelled.cancel_token(model)
    }

    // ── Warmup snapshot ────────────────────────────────────────────────────────────

    pub fn set_warmup_status(&self, status: LlmWarmupStatus) {
        *self.last_warmup_status.lock_recover() = Some(status);
    }

    pub fn clear_warmup_status(&self) {
        *self.last_warmup_status.lock_recover() = None;
    }

    pub fn warmup_status(&self) -> Option<LlmWarmupStatus> {
        self.last_warmup_status.lock_recover().clone()
    }
}

impl Default for OllamaManager {
    fn default() -> Self {
        Self::new()
    }
}

// ── Process-global handle (one instance, lazily created) ─────────────────────────
// Lets `llm.rs::ollama_pull` and `llm_manager::warmup` reach the manager through the
// thin free functions in `ollama_pull.rs` without an `AppHandle`/`State` in scope.
// `bootstrap::state` resolves the SAME `Arc` via `global()` and registers it with
// `app.manage`, so the managed state and the global handle are one instance. Set-once
// handle, never a mutable cache.

static GLOBAL: OnceLock<Arc<OllamaManager>> = OnceLock::new();

/// The process-global `OllamaManager`, creating it on first use. `bootstrap::state`
/// calls this and `app.manage`s the returned `Arc` so the managed state and the
/// global handle are the same instance regardless of call ordering.
pub fn global() -> Arc<OllamaManager> {
    GLOBAL
        .get_or_init(|| Arc::new(OllamaManager::new()))
        .clone()
}

/// Publish the latest warmup snapshot. Delegates to the process-global manager so
/// `llm_manager::warmup` keeps its context-free signature.
pub fn set_warmup_status(status: LlmWarmupStatus) {
    global().set_warmup_status(status);
}

/// Clear the warmup snapshot (renderer treats `null` as "no info, hide the banner").
pub fn clear_warmup_status() {
    global().clear_warmup_status();
}

/// Ollama models backing an ENABLED post-processing feature (dictation/transforms,
/// Ollama provider, non-empty model), deduped. Unlike [`enabled_ollama_models`]
/// this IGNORES the unload-timeout: it answers "which models is a live feature
/// using right now", which the VRAM-eviction diff in `apply_llm_runtime_settings`
/// needs even under the "never unload" policy (the timeout governs an enabled
/// model's idle lifetime, not whether a disabled feature frees its model).
pub(crate) fn ollama_models_for_enabled_features(settings: &WinsttSettings) -> Vec<String> {
    fn push_feature(out: &mut Vec<String>, enabled: bool, provider: LlmProvider, model: &str) {
        let model = model.trim();
        if !enabled || provider != LlmProvider::Ollama || model.is_empty() {
            return;
        }
        if !out.iter().any(|existing| existing == model) {
            out.push(model.to_string());
        }
    }

    let mut out = Vec::new();
    push_feature(
        &mut out,
        settings.llm.dictation.enabled,
        settings.llm.dictation.base.provider,
        &settings.llm.dictation.base.model,
    );
    push_feature(
        &mut out,
        settings.llm.transforms.enabled,
        settings.llm.transforms.base.provider,
        &settings.llm.transforms.base.model,
    );
    out
}

pub(crate) fn enabled_ollama_models(settings: &WinsttSettings) -> Vec<String> {
    // "Unload immediately" means nothing stays warm between uses.
    if settings.global.model_unload_timeout == ModelUnloadTimeout::Immediately {
        return Vec::new();
    }
    ollama_models_for_enabled_features(settings)
}
