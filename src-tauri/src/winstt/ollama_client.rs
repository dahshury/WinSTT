use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use specta::Type;
use tokio_util::sync::CancellationToken;

use crate::winstt::llm::{
    OLLAMA_NUM_CTX, OllamaStreamState, build_loopback_ollama_api_url, parse_chat_stream_line,
    validate_loopback_ollama_endpoint,
};

// ── Pull-progress event payload (`llm:pull-progress`, mirrors spec/openapi.yaml) ─

/// Coalesced status stage from the streaming `/api/pull` response.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, Type, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OllamaPullProgressStatus {
    Pulling,
    Downloading,
    Verifying,
    Writing,
    Success,
    Error,
    Cancelled,
}

/// Streaming progress event for a model pull — emitted on the plain `llm:pull-progress` channel.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OllamaPullProgress {
    pub model: String,
    pub status: OllamaPullProgressStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl OllamaPullProgress {
    /// A frame carrying only a model + stage (the leading "starting" frame, a
    /// cancel, …); fill the optional fields with struct-update syntax.
    pub fn new(model: &str, status: OllamaPullProgressStatus) -> Self {
        Self {
            model: model.to_string(),
            status,
            status_text: None,
            digest: None,
            completed: None,
            total: None,
            percent: None,
            error: None,
        }
    }

    /// A terminal `error` frame.
    pub fn error(model: &str, error: &str) -> Self {
        Self {
            error: Some(error.to_string()),
            ..Self::new(model, OllamaPullProgressStatus::Error)
        }
    }
}

/// Once streaming has started, abort if the response goes silent for this long.
/// A mid-generation pause this large normally means the runner is wedged.
const CHAT_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// The first streamed frame includes model scheduling plus prompt prefill. That
/// is materially slower than the gap between generated tokens, especially when
/// a model was just loaded or briefly lost GPU time to STT. Do not apply the
/// steady-state 30s idle ceiling to this distinct phase.
const CHAT_STREAM_FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(60);
/// Hard ceiling on a single post-process generation regardless of token flow —
/// bounds a runaway generation (a small model that never emits a stop token and
/// streams up to `num_predict`) that the idle timeout can't catch because tokens
/// keep trickling. Dictation cleanup completes in seconds on a healthy GPU; this
/// only fires on a degenerate stall, where we fail soft to the original text.
const CHAT_STREAM_TOTAL_TIMEOUT: Duration = Duration::from_secs(90);
/// Whole-request ceiling on the chat POST, covering the phase the loop timeouts
/// CANNOT see: everything before the response headers arrive. Ollama does not
/// send headers until the model is loaded, so this must absorb a cold in-request
/// load (~20s for a 14 GB model); but a wedged/dying server can otherwise hold
/// `.send()` open unboundedly (measured: an 84s hang ending in a transport error
/// while the island counted). Generous vs. the 90s in-stream ceiling — the loop
/// still cuts healthy-but-slow generations first.
const CHAT_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// The instant at which a silent chat stream must be aborted: the earlier of
/// the idle ceiling (measured from the last streamed frame; the first frame
/// gets the longer prefill window) and the hard total ceiling. Pure so the
/// threshold logic is unit-testable without standing up a stalling HTTP stream.
fn chat_stream_abort_deadline(
    last_token: tokio::time::Instant,
    started: tokio::time::Instant,
    received_frame: bool,
) -> tokio::time::Instant {
    let idle_timeout = if received_frame {
        CHAT_STREAM_IDLE_TIMEOUT
    } else {
        CHAT_STREAM_FIRST_FRAME_TIMEOUT
    };
    (last_token + idle_timeout).min(started + CHAT_STREAM_TOTAL_TIMEOUT)
}

/// Direct Ollama HTTP client for WinSTT's app-specific API contract.
pub struct OllamaClient {
    http: reqwest::Client,
    caps_cache: Mutex<HashMap<String, OllamaCapabilities>>,
}

impl OllamaClient {
    pub fn new(http: reqwest::Client) -> Self {
        Self {
            http,
            caps_cache: Mutex::new(HashMap::new()),
        }
    }

    /// True iff an Ollama server answers at the endpoint (`GET /api/version`).
    pub async fn detect(&self, endpoint: &str) -> bool {
        let Ok(url) = build_loopback_ollama_api_url(endpoint, "/api/version") else {
            return false;
        };
        self.http
            .get(url)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }

    /// Load or refresh a model through `/api/generate` with an empty prompt.
    pub async fn warmup_model(
        &self,
        endpoint: &str,
        model: &str,
        keep_alive: serde_json::Value,
        timeout: Duration,
    ) -> OllamaLoadResult {
        let url = match build_loopback_ollama_api_url(endpoint, "/api/generate") {
            Ok(url) => url,
            Err(err) => return OllamaLoadResult::Transport(err),
        };
        let response = self
            .http
            .post(url)
            .json(&serde_json::json!({
                "model": model,
                "prompt": "",
                "stream": false,
                "keep_alive": keep_alive,
                // Load with the SAME context the chat path requests. Ollama
                // reloads a model whenever `num_ctx` differs from the loaded
                // instance, so a default-ctx warmup would leave every real
                // dictation paying the full model reload it was meant to avoid.
                "options": { "num_ctx": OLLAMA_NUM_CTX },
            }))
            .timeout(timeout)
            .send()
            .await;

        let response = match response {
            Ok(response) => response,
            Err(err) => return OllamaLoadResult::Transport(err.to_string()),
        };

        if !response.status().is_success() {
            let status = response.status().as_u16();
            let body = response.text().await.unwrap_or_default();
            return OllamaLoadResult::Http { status, body };
        }

        let _ = response.bytes().await;
        OllamaLoadResult::Ok
    }

    /// Send one non-streaming `/api/chat` request and discard the answer — used
    /// by the warm-up to prime llama.cpp's prompt-prefix (KV) cache with the
    /// REAL dictation scaffolding. The empty `/api/generate` warm loads the
    /// weights but caches no prompt tokens, so the FIRST real dictation still
    /// paid the full system-prompt prefill that later requests skip via the
    /// prefix cache; sending the same prefix once at warm time moves that cost
    /// off the user's first dictation.
    pub async fn prime_chat(
        &self,
        endpoint: &str,
        body: &serde_json::Value,
        timeout: Duration,
    ) -> Result<(), String> {
        let url = build_loopback_ollama_api_url(endpoint, "/api/chat")?;
        let response = self
            .http
            .post(url)
            .json(body)
            .timeout(timeout)
            .send()
            .await
            .map_err(|err| err.to_string())?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("HTTP {status}: {body}"));
        }
        let _ = response.bytes().await;
        Ok(())
    }

    /// Unload a warmed model through `/api/generate` with `keep_alive: 0`.
    pub async fn unload_model(&self, endpoint: &str, model: &str, timeout: Duration) {
        let url = match build_loopback_ollama_api_url(endpoint, "/api/generate") {
            Ok(url) => url,
            Err(err) => {
                log::debug!("[llm] Ollama evict skipped for invalid endpoint: {err}");
                return;
            }
        };
        let result = self
            .http
            .post(url)
            .json(&serde_json::json!({
                "model": model,
                "prompt": "",
                "stream": false,
                "keep_alive": 0,
            }))
            .timeout(timeout)
            .send()
            .await;
        match result {
            Ok(resp) if resp.status().is_success() => log::debug!(
                "[llm] Ollama evict '{model}' succeeded: HTTP {} (keep_alive=0)",
                resp.status().as_u16()
            ),
            Ok(resp) => log::warn!(
                "[llm] Ollama evict '{model}' returned HTTP {} (keep_alive=0)",
                resp.status().as_u16()
            ),
            Err(err) => log::warn!("[llm] Ollama evict failed for '{model}': {err}"),
        }
    }

    /// Probe `/api/show` for a model's capabilities, caching by endpoint + model.
    pub async fn capabilities(
        &self,
        endpoint: &str,
        model: &str,
    ) -> Result<OllamaCapabilities, String> {
        let normalized_endpoint = validate_loopback_ollama_endpoint(endpoint)?;
        let cache_key = format!("{normalized_endpoint}\0{model}");
        if let Some(hit) = self
            .caps_cache
            .lock()
            .ok()
            .and_then(|m| m.get(&cache_key).cloned())
        {
            return Ok(hit);
        }

        let url = build_loopback_ollama_api_url(endpoint, "/api/show")?;
        // Metadata-only endpoint, normally instant. Bound it: a wedged/overloaded
        // Ollama used to hold this open indefinitely, and this probe runs at the
        // START of every dictation cleanup — before any cancellation-aware code —
        // so it froze the island with Alt+S/Esc unanswered.
        let resp = self
            .http
            .post(url)
            .json(&serde_json::json!({ "model": model }))
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| format!("Ollama /api/show failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Ollama /api/show HTTP {}", resp.status().as_u16()));
        }

        let json: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("Ollama /api/show parse: {e}"))?;
        let caps = parse_ollama_show(&json);
        if let Ok(mut m) = self.caps_cache.lock() {
            m.insert(cache_key, caps.clone());
        }
        Ok(caps)
    }

    /// Check Ollama's scheduler state without issuing a generation. The
    /// app-lifetime warmup loop uses this before refreshing a model so its
    /// once-per-minute health check cannot compete with live dictation.
    pub async fn is_model_running(&self, endpoint: &str, model: &str) -> Result<bool, String> {
        let url = build_loopback_ollama_api_url(endpoint, "/api/ps")?;
        let resp = self
            .http
            .get(url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|e| format!("Ollama /api/ps failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Ollama /api/ps HTTP {}", resp.status().as_u16()));
        }
        let json: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("Ollama /api/ps parse: {e}"))?;
        Ok(ollama_ps_has_model(&json, model))
    }

    /// POST `/api/chat`, drain the NDJSON stream, and fold chunks into state.
    /// `cancel` aborts the request the instant it fires — a `select!` branch,
    /// not a poll — by dropping the in-flight future/stream, which closes the
    /// connection and makes Ollama stop the generation.
    pub async fn stream_chat<D>(
        &self,
        endpoint: &str,
        body: serde_json::Value,
        cancel: &CancellationToken,
        mut on_thinking_delta: D,
    ) -> Result<OllamaStreamState, String>
    where
        D: FnMut(&str) + Send,
    {
        let url = build_loopback_ollama_api_url(endpoint, "/api/chat")?;
        let send = self
            .http
            .post(url)
            .json(&body)
            .timeout(CHAT_REQUEST_TIMEOUT)
            .send();
        // Ollama does not send response headers until the model is loaded and the
        // prompt is prefilling, so this await can run for most of the 120s request
        // ceiling. Race it against cancellation so Esc / Alt+S aborts the request
        // instantly instead of sitting unanswered until headers finally arrive.
        let sent = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err("Ollama chat cancelled".to_string()),
            sent = send => sent,
        };
        let resp = sent.map_err(|e| {
            if e.is_timeout() {
                // Distinct marker: a request-ceiling timeout means the model
                // is prefilling too slowly for this hardware (measured: a
                // ≥2048-token dictation prompt at ~10-25 tok/s on a
                // CPU-offloaded 14 GB model). The caller's load-crash
                // classifier matches "timed out" and backs the model off so
                // the NEXT dictation fails soft instantly instead of paying
                // this ceiling again.
                format!(
                    "Ollama chat request timed out after {}s (model too slow on this hardware)",
                    CHAT_REQUEST_TIMEOUT.as_secs()
                )
            } else {
                format!("Ollama POST failed: {e}")
            }
        })?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let t = resp.text().await.unwrap_or_default();
            return Err(format!("Ollama HTTP {status}: {t}"));
        }

        let mut state = OllamaStreamState::default();
        let mut buf = String::new();
        let mut stream = resp.bytes_stream();
        let mut cancelled = false;
        let mut stalled = false;
        // The original loop blocked on `stream.next()` forever and only checked
        // cancellation when a token arrived. If the model produced NOTHING (GPU
        // starved / runner wedged), post-processing hung indefinitely and the
        // user's only escape was a manual cancel — meanwhile Ollama kept the
        // generation alive on the GPU. Bound it: abort after an idle gap (no
        // token) or a hard total ceiling — those deadlines are inherently
        // time-based (they measure silence) — while cancellation is a `select!`
        // branch that fires the instant Esc / Alt+S lands, with no polling tick.
        // On any of these we drop the stream (closing the connection so Ollama
        // stops generating) and fail soft to the original transcription.
        let started = tokio::time::Instant::now();
        let mut last_token = started;
        let mut received_frame = false;
        loop {
            let next = tokio::select! {
                biased;
                () = cancel.cancelled() => {
                    cancelled = true;
                    break;
                }
                next = tokio::time::timeout_at(
                    chat_stream_abort_deadline(last_token, started, received_frame),
                    stream.next(),
                ) => next,
            };
            match next {
                Ok(Some(chunk)) => {
                    last_token = tokio::time::Instant::now();
                    received_frame = true;
                    let bytes = chunk.map_err(|e| e.to_string())?;
                    buf.push_str(&String::from_utf8_lossy(&bytes));
                    while let Some(nl) = buf.find('\n') {
                        let line: String = buf.drain(..=nl).collect();
                        if let Some(c) = parse_chat_stream_line(&line) {
                            let deltas = state.apply_chunk(&c);
                            if let Some(t) = deltas.thinking {
                                on_thinking_delta(&t);
                            }
                        }
                    }
                    // Ollama marks completion with a final `{"done":true}` line.
                    // Break on THAT rather than waiting for the HTTP body to reach
                    // EOF: a pooled keep-alive connection can hold the stream open
                    // briefly after the last chunk, which would freeze `last_token`
                    // and trip the 30s idle "stall" — throwing away a VALID answer.
                    // Long-reasoning models (gpt-oss streams a big `thinking` phase
                    // before a short answer) are the most exposed, so they were the
                    // ones that appeared to hang / never paste.
                    if state.done {
                        break;
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    // The idle/total abort deadline elapsed with no frame.
                    stalled = true;
                    break;
                }
            }
        }
        // A cancelled stream holds only a partial response — for a structured
        // `format` request that is a JSON fragment like `{` or `{"text`. Returning
        // it as success makes the caller paste that scaffolding (the dictation
        // session is NOT cancelled here — only this request id is). Surface
        // cancellation as an error so the caller fails soft to the original text.
        if cancelled {
            return Err("Ollama chat cancelled".to_string());
        }
        if stalled {
            let idle = last_token.elapsed().as_secs();
            let phase = if received_frame {
                "between streamed frames"
            } else {
                "waiting for first streamed frame"
            };
            log::warn!(
                "[llm] Ollama chat stalled after {idle}s ({phase}); aborting, will fall back to original text"
            );
            return Err(format!("Ollama chat stalled after {idle}s"));
        }
        if let Some(c) = parse_chat_stream_line(&buf) {
            state.apply_chunk(&c);
        }
        Ok(state)
    }

    /// List local Ollama models (`/api/tags`). Returns the raw model ids.
    pub async fn list_models(&self, endpoint: &str) -> Result<Vec<String>, String> {
        let json = self.tags_json(endpoint).await?;
        let models = json
            .get("models")
            .and_then(|m| m.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| m.get("name").and_then(|n| n.as_str()).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        Ok(models)
    }

    /// List local Ollama models as full detail rows plus capability enrichment.
    pub async fn list_models_detailed(
        &self,
        endpoint: &str,
    ) -> Result<Vec<OllamaModelInfo>, String> {
        let json = self.tags_json(endpoint).await?;
        let mut models = parse_ollama_tags(&json);
        for m in &mut models {
            if let Ok(caps) = self.capabilities(endpoint, &m.name).await {
                if !caps.capabilities.is_empty() {
                    m.capabilities = Some(caps.capabilities);
                }
                m.context_length = caps.context_length;
            }
        }
        Ok(models)
    }

    async fn tags_json(&self, endpoint: &str) -> Result<serde_json::Value, String> {
        let url = build_loopback_ollama_api_url(endpoint, "/api/tags")?;
        let resp = self
            .http
            .get(url)
            .send()
            .await
            .map_err(|e| format!("Ollama /api/tags failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Ollama /api/tags HTTP {}", resp.status().as_u16()));
        }
        resp.json()
            .await
            .map_err(|e| format!("Ollama /api/tags parse: {e}"))
    }

    /// Delete a local Ollama model (`DELETE /api/delete { model }`).
    pub async fn delete(&self, endpoint: &str, model: &str) -> (bool, Option<String>) {
        let url = match build_loopback_ollama_api_url(endpoint, "/api/delete") {
            Ok(url) => url,
            Err(err) => return (false, Some(err)),
        };
        match self
            .http
            .delete(url)
            .json(&serde_json::json!({ "model": model }))
            .timeout(Duration::from_secs(15))
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => (true, None),
            Ok(resp) => {
                let status = resp.status().as_u16();
                let body = resp.text().await.unwrap_or_default();
                (
                    false,
                    Some(format!("Ollama /api/delete HTTP {status}: {body}")),
                )
            }
            Err(e) => (false, Some(format!("Ollama /api/delete failed: {e}"))),
        }
    }

    /// Stream a model pull, coalescing per-layer Ollama progress into one bar.
    /// `cancel` aborts the pull the instant it fires (a `select!` branch — the
    /// dropped stream closes the connection and Ollama stops the pull), even
    /// while the stream is silent between NDJSON frames.
    pub async fn pull_stream<E>(
        &self,
        endpoint: &str,
        model: &str,
        cancel: &CancellationToken,
        mut emit: E,
    ) -> PullOutcome
    where
        E: FnMut(OllamaPullProgress) + Send,
    {
        let url = match build_loopback_ollama_api_url(endpoint, "/api/pull") {
            Ok(url) => url,
            Err(err) => {
                emit(OllamaPullProgress::error(model, &err));
                return PullOutcome::Error(err);
            }
        };
        let send = self
            .http
            .post(url)
            .json(&serde_json::json!({ "model": model, "stream": true, "insecure": false }))
            .send();
        let sent = tokio::select! {
            biased;
            () = cancel.cancelled() => return PullOutcome::Cancelled,
            sent = send => sent,
        };
        let resp = match sent {
            Ok(r) => r,
            Err(e) => {
                let msg = format!("Ollama /api/pull failed: {e}");
                emit(OllamaPullProgress::error(model, &msg));
                return PullOutcome::Error(msg);
            }
        };
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            let msg = format!("Ollama /api/pull HTTP {status}: {body}");
            emit(OllamaPullProgress::error(model, &msg));
            return PullOutcome::Error(msg);
        }

        let mut buf = String::new();
        let mut stream = resp.bytes_stream();
        let mut success = false;
        let mut last_error: Option<String> = None;
        let mut layers = PullLayers::default();

        loop {
            let next = tokio::select! {
                biased;
                () = cancel.cancelled() => return PullOutcome::Cancelled,
                next = stream.next() => next,
            };
            let Some(chunk) = next else {
                break;
            };
            let bytes = match chunk {
                Ok(b) => b,
                Err(e) => {
                    let msg = format!("Ollama /api/pull stream error: {e}");
                    emit(OllamaPullProgress::error(model, &msg));
                    return PullOutcome::Error(msg);
                }
            };
            buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(nl) = buf.find('\n') {
                let line: String = buf.drain(..=nl).collect();
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Some((status, payload)) = parse_pull_line(model, trimmed, &mut layers) {
                    if status == OllamaPullProgressStatus::Success {
                        success = true;
                    }
                    if let Some(err) = payload.error.clone() {
                        last_error = Some(err);
                    }
                    emit(payload);
                }
            }
        }

        let trimmed = buf.trim();
        if !trimmed.is_empty()
            && let Some((status, payload)) = parse_pull_line(model, trimmed, &mut layers)
        {
            if status == OllamaPullProgressStatus::Success {
                success = true;
            }
            emit(payload);
        }

        if success {
            PullOutcome::Success
        } else {
            let msg =
                last_error.unwrap_or_else(|| "Pull did not complete successfully".to_string());
            emit(OllamaPullProgress::error(model, &msg));
            PullOutcome::Error(msg)
        }
    }
}

fn ollama_ps_has_model(json: &serde_json::Value, model: &str) -> bool {
    json.get("models")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|models| {
            models.iter().any(|entry| {
                ["name", "model"].iter().any(|key| {
                    entry
                        .get(key)
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|running| running == model)
                })
            })
        })
}

pub enum OllamaLoadResult {
    Ok,
    Http { status: u16, body: String },
    Transport(String),
}

/// Outcome of a streaming pull.
pub enum PullOutcome {
    Success,
    Cancelled,
    Error(String),
}

/// One Ollama model's capabilities (from `/api/show`).
#[derive(Clone, Debug, Default)]
pub struct OllamaCapabilities {
    pub capabilities: Vec<String>,
    pub supports_thinking: bool,
    pub context_length: Option<u64>,
}

/// One Ollama model row as parsed from `/api/tags` plus enriched capabilities.
#[derive(Clone, Debug, Default)]
pub struct OllamaModelInfo {
    pub name: String,
    pub size: Option<i64>,
    pub modified_at: Option<String>,
    pub details: Option<OllamaModelDetails>,
    pub capabilities: Option<Vec<String>>,
    pub context_length: Option<u64>,
}

/// Per-model detail metadata (`/api/tags` `details` object).
#[derive(Clone, Debug, Default)]
pub struct OllamaModelDetails {
    pub format: Option<String>,
    pub family: Option<String>,
    pub families: Option<Vec<String>>,
    pub parameter_size: Option<String>,
    pub quantization_level: Option<String>,
}

fn parse_ollama_tags(json: &serde_json::Value) -> Vec<OllamaModelInfo> {
    json.get("models")
        .and_then(|m| m.as_array())
        .map(|arr| arr.iter().filter_map(parse_ollama_tags_model).collect())
        .unwrap_or_default()
}

fn parse_ollama_tags_model(m: &serde_json::Value) -> Option<OllamaModelInfo> {
    let name = m.get("name").and_then(|n| n.as_str())?.to_string();
    let size = m.get("size").and_then(serde_json::Value::as_i64);
    let modified_at = m
        .get("modified_at")
        .or_else(|| m.get("modifiedAt"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let details = m.get("details").and_then(parse_ollama_details);
    Some(OllamaModelInfo {
        name,
        size,
        modified_at,
        details,
        capabilities: None,
        context_length: None,
    })
}

fn str_field(v: &serde_json::Value, key: &str) -> Option<String> {
    v.get(key).and_then(|x| x.as_str()).map(str::to_string)
}

fn parse_ollama_details(d: &serde_json::Value) -> Option<OllamaModelDetails> {
    let families = d.get("families").and_then(|f| f.as_array()).map(|arr| {
        arr.iter()
            .filter_map(|x| x.as_str().map(str::to_string))
            .collect::<Vec<_>>()
    });
    let out = OllamaModelDetails {
        format: str_field(d, "format"),
        family: str_field(d, "family"),
        families,
        parameter_size: str_field(d, "parameter_size"),
        quantization_level: str_field(d, "quantization_level"),
    };
    let any = out.format.is_some()
        || out.family.is_some()
        || out.families.is_some()
        || out.parameter_size.is_some()
        || out.quantization_level.is_some();
    if any { Some(out) } else { None }
}

fn parse_ollama_show(json: &serde_json::Value) -> OllamaCapabilities {
    let capabilities = json
        .get("capabilities")
        .and_then(|c| c.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let supports_thinking = capabilities.iter().any(|v| v == "thinking");
    let context_length = json
        .get("model_info")
        .and_then(|mi| mi.as_object())
        .and_then(|obj| {
            obj.iter()
                .find(|(k, _)| k.ends_with(".context_length"))
                .and_then(|(_, v)| v.as_u64())
        });
    OllamaCapabilities {
        capabilities,
        supports_thinking,
        context_length,
    }
}

fn classify_pull_status(status_text: &str) -> OllamaPullProgressStatus {
    let lower = status_text.to_lowercase();
    if lower.starts_with("success") {
        OllamaPullProgressStatus::Success
    } else if lower.starts_with("pulling manifest") || lower.starts_with("retrieving") {
        OllamaPullProgressStatus::Pulling
    } else if lower.starts_with("pulling ") || lower.starts_with("downloading") {
        OllamaPullProgressStatus::Downloading
    } else if lower.starts_with("verifying") {
        OllamaPullProgressStatus::Verifying
    } else if lower.starts_with("writing") || lower.starts_with("removing") {
        OllamaPullProgressStatus::Writing
    } else {
        OllamaPullProgressStatus::Pulling
    }
}

#[derive(Default)]
struct PullLayers {
    by_digest: HashMap<String, (i64, i64)>,
}

impl PullLayers {
    fn record(&mut self, digest: Option<&str>, completed: Option<i64>, total: Option<i64>) {
        if let (Some(d), Some(t)) = (digest, total)
            && t > 0
        {
            let c = completed.unwrap_or(0).clamp(0, t);
            self.by_digest.insert(d.to_string(), (c, t));
        }
    }

    fn aggregate(&self) -> Option<(i64, i64)> {
        if self.by_digest.is_empty() {
            return None;
        }
        let (mut completed, mut total) = (0i64, 0i64);
        for (c, t) in self.by_digest.values() {
            completed += c;
            total += t;
        }
        Some((completed, total))
    }
}

fn parse_pull_line(
    model: &str,
    line: &str,
    layers: &mut PullLayers,
) -> Option<(OllamaPullProgressStatus, OllamaPullProgress)> {
    let json: serde_json::Value = serde_json::from_str(line).ok()?;
    let status_text = json.get("status").and_then(|s| s.as_str()).unwrap_or("");
    let status = classify_pull_status(status_text);
    let completed = json.get("completed").and_then(serde_json::Value::as_i64);
    let total = json.get("total").and_then(serde_json::Value::as_i64);
    let digest = json.get("digest").and_then(|d| d.as_str());
    let error = json.get("error").and_then(|e| e.as_str());

    layers.record(digest, completed, total);
    let (agg_completed, agg_total) = match (status, layers.aggregate()) {
        (OllamaPullProgressStatus::Success, Some((_, t))) => (Some(t), Some(t)),
        (_, Some((c, t))) => (Some(c), Some(t)),
        (_, None) => (completed, total),
    };

    let payload = pull_progress(
        model,
        status,
        Some(status_text),
        digest,
        agg_completed,
        agg_total,
        error,
    );
    Some((status, payload))
}

fn pull_progress(
    model: &str,
    status: OllamaPullProgressStatus,
    status_text: Option<&str>,
    digest: Option<&str>,
    completed: Option<i64>,
    total: Option<i64>,
    error: Option<&str>,
) -> OllamaPullProgress {
    let percent = match (completed, total) {
        (Some(c), Some(t)) if t > 0 => Some(((c as f64 / t as f64) * 100.0).clamp(0.0, 100.0)),
        _ => None,
    };
    OllamaPullProgress {
        status_text: status_text.map(str::to_string),
        digest: digest.map(str::to_string),
        completed,
        total,
        percent,
        error: error.map(str::to_string),
        ..OllamaPullProgress::new(model, status)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_show_detects_thinking_and_ctx() {
        let json = serde_json::json!({
            "capabilities": ["completion", "thinking", "tools"],
            "model_info": { "qwen3.context_length": 32768u64 }
        });
        let caps = parse_ollama_show(&json);
        assert!(caps.supports_thinking);
        assert_eq!(
            caps.capabilities,
            vec![
                "completion".to_string(),
                "thinking".to_string(),
                "tools".to_string()
            ]
        );
        assert_eq!(caps.context_length, Some(32768));
    }

    #[test]
    fn parse_show_non_thinking_model() {
        let json = serde_json::json!({ "capabilities": ["completion"] });
        let caps = parse_ollama_show(&json);
        assert!(!caps.supports_thinking);
        assert_eq!(caps.capabilities, vec!["completion".to_string()]);
        assert_eq!(caps.context_length, None);
    }

    #[test]
    fn parse_tags_extracts_name_size_details() {
        let json = serde_json::json!({
            "models": [
                {
                    "name": "llama3.2:1b",
                    "size": 1_300_000_000i64,
                    "modified_at": "2025-01-01T00:00:00Z",
                    "details": {
                        "format": "gguf",
                        "family": "llama",
                        "families": ["llama"],
                        "parameter_size": "1.2B",
                        "quantization_level": "Q4_K_M"
                    }
                }
            ]
        });
        let models = parse_ollama_tags(&json);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].name, "llama3.2:1b");
        assert_eq!(models[0].size, Some(1_300_000_000));
        let d = models[0].details.as_ref().unwrap();
        assert_eq!(d.family.as_deref(), Some("llama"));
        assert_eq!(d.quantization_level.as_deref(), Some("Q4_K_M"));
    }

    #[test]
    fn classify_pull_status_stages() {
        assert_eq!(
            classify_pull_status("pulling manifest"),
            OllamaPullProgressStatus::Pulling
        );
        assert_eq!(
            classify_pull_status("pulling 1a2b3c"),
            OllamaPullProgressStatus::Downloading
        );
        assert_eq!(
            classify_pull_status("downloading"),
            OllamaPullProgressStatus::Downloading
        );
        assert_eq!(
            classify_pull_status("verifying sha256"),
            OllamaPullProgressStatus::Verifying
        );
        assert_eq!(
            classify_pull_status("writing manifest"),
            OllamaPullProgressStatus::Writing
        );
        assert_eq!(
            classify_pull_status("success"),
            OllamaPullProgressStatus::Success
        );
    }

    #[test]
    fn pull_progress_serializes_the_spec_shape() {
        let v = pull_progress(
            "m",
            OllamaPullProgressStatus::Downloading,
            Some("pulling x"),
            None,
            Some(50),
            Some(100),
            None,
        );
        // Same JSON the renderer's `onOllamaPullProgress` parsed before the
        // payload was typed: camelCase keys, absent optionals omitted.
        assert_eq!(
            serde_json::to_value(&v).unwrap(),
            serde_json::json!({
                "model": "m",
                "status": "downloading",
                "statusText": "pulling x",
                "completed": 50,
                "total": 100,
                "percent": 50.0,
            })
        );
        assert_eq!(
            serde_json::to_value(OllamaPullProgress::error("m", "boom")).unwrap(),
            serde_json::json!({ "model": "m", "status": "error", "error": "boom" })
        );
    }

    #[test]
    fn pull_layers_sum_across_digests() {
        let mut layers = PullLayers::default();
        layers.record(Some("sha256:a"), Some(50), Some(100));
        layers.record(Some("sha256:b"), Some(200), Some(400));
        assert_eq!(layers.aggregate(), Some((250, 500)));
    }

    #[test]
    fn pull_layers_clamp_and_ignore_undigested() {
        let mut layers = PullLayers::default();
        layers.record(Some("sha256:x"), Some(250), Some(100));
        layers.record(None, Some(10), Some(20));
        layers.record(Some("sha256:y"), Some(5), None);
        assert_eq!(layers.aggregate(), Some((100, 100)));
    }

    #[test]
    fn parse_pull_line_reports_aggregate_not_per_layer() {
        let mut layers = PullLayers::default();
        let cfg = serde_json::json!({
            "status": "pulling cfg", "digest": "sha256:cfg", "total": 1000, "completed": 1000
        })
        .to_string();
        let gguf = serde_json::json!({
            "status": "pulling gguf", "digest": "sha256:gguf", "total": 4_000_000_000i64, "completed": 0
        })
        .to_string();
        parse_pull_line("m", &cfg, &mut layers);
        let (_, payload) = parse_pull_line("m", &gguf, &mut layers).unwrap();
        assert!(payload.percent.unwrap() < 1.0);
    }

    #[test]
    fn parse_pull_line_success_forces_full_bar() {
        let mut layers = PullLayers::default();
        let dl = serde_json::json!({
            "status": "pulling gguf", "digest": "sha256:gguf", "total": 100, "completed": 40
        })
        .to_string();
        parse_pull_line("m", &dl, &mut layers);
        let success = serde_json::json!({ "status": "success" }).to_string();
        let (_, payload) = parse_pull_line("m", &success, &mut layers).unwrap();
        assert_eq!(payload.percent, Some(100.0));
    }

    /// Would a stream that has been idle `idle_for` and running `running_for`
    /// be past its abort deadline right now?
    fn chat_stream_should_abort(
        idle_for: Duration,
        running_for: Duration,
        received_frame: bool,
    ) -> bool {
        // Anchor "now" well ahead of the real clock so subtracting the largest
        // test durations can never underflow the platform Instant.
        let now = tokio::time::Instant::now() + Duration::from_secs(3600);
        chat_stream_abort_deadline(now - idle_for, now - running_for, received_frame) <= now
    }

    #[test]
    fn chat_stream_aborts_on_idle_or_total_timeout() {
        // Healthy generation: frames flowing (tiny idle), short total → keep going.
        assert!(!chat_stream_should_abort(
            Duration::from_secs(0),
            Duration::from_secs(2),
            true,
        ));
        assert!(!chat_stream_should_abort(
            Duration::from_secs(5),
            Duration::from_secs(20),
            true,
        ));
        // Prompt prefill gets a longer first-frame window than an established
        // stream; 30 seconds of initial silence is not itself a failure.
        assert!(!chat_stream_should_abort(
            CHAT_STREAM_IDLE_TIMEOUT,
            CHAT_STREAM_IDLE_TIMEOUT,
            false,
        ));
        assert!(chat_stream_should_abort(
            CHAT_STREAM_FIRST_FRAME_TIMEOUT,
            CHAT_STREAM_FIRST_FRAME_TIMEOUT,
            false,
        ));
        // Stuck after output began: no frame for the steady-state idle window.
        assert!(chat_stream_should_abort(
            CHAT_STREAM_IDLE_TIMEOUT,
            Duration::from_secs(31),
            true,
        ));
        // Runaway-but-streaming: frames keep trickling (idle stays low) but the
        // generation blows past the hard ceiling — the total timeout catches it.
        assert!(chat_stream_should_abort(
            Duration::from_secs(1),
            CHAT_STREAM_TOTAL_TIMEOUT,
            true,
        ));
        // Just under both thresholds → still running.
        assert!(!chat_stream_should_abort(
            CHAT_STREAM_IDLE_TIMEOUT - Duration::from_millis(1),
            CHAT_STREAM_TOTAL_TIMEOUT - Duration::from_millis(1),
            true,
        ));
    }

    #[test]
    fn parse_ps_matches_running_model_name_or_model_field() {
        let json = serde_json::json!({
            "models": [
                { "name": "gemma4:e4b-it-qat", "model": "gemma4:e4b-it-qat" },
                { "model": "qwen3.5:4b" }
            ]
        });
        assert!(ollama_ps_has_model(&json, "gemma4:e4b-it-qat"));
        assert!(ollama_ps_has_model(&json, "qwen3.5:4b"));
        assert!(!ollama_ps_has_model(&json, "missing:latest"));
        assert!(!ollama_ps_has_model(
            &serde_json::json!({}),
            "gemma4:e4b-it-qat"
        ));
    }
}
