//! Realtime live-preview + native-streaming + final-reuse fast path.
//!
//! This file only adds an `impl TranscriptionManager` block on the type defined in the
//! module root; all shared free helpers / types / consts live in [`super`].

use super::{
    LoadedEngine, LoadedTranscriptionCapabilities, NATIVE_STREAM_FINAL_SILENCE_PAD_MS,
    NATIVE_STREAM_SAMPLE_RATE, RealtimeReuse, RealtimeStreamOutcome, RealtimeStreamText,
    SILENCE_AC_FLOOR, TranscriptionManager, dc_immune_rms, is_silent_recording_with_mask,
    native_stream_final_tail_capped, native_stream_final_tail_with_silence,
    trailing_silence_samples_from_mask,
};
use crate::winstt::stt::{NativeStreamUpdate, SttResult};
use crate::winstt::sync_ext::MutexExt;
use log::{debug, warn};
use std::sync::mpsc::{self, Sender};
use std::time::{Duration, Instant};

const NATIVE_STREAM_FINAL_WATCHDOG_THRESHOLDS_MS: [u64; 3] = [10_000, 30_000, 60_000];

struct NativeStreamFinalizeWatchdog {
    stop: Sender<()>,
}

impl NativeStreamFinalizeWatchdog {
    fn start(
        app_handle: tauri::AppHandle,
        model_id: Option<String>,
        tail_samples: usize,
        fed_tail_samples: usize,
        started: Instant,
    ) -> Self {
        let (stop, stop_rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut previous = Duration::from_millis(0);
            for threshold_ms in NATIVE_STREAM_FINAL_WATCHDOG_THRESHOLDS_MS {
                let threshold = Duration::from_millis(threshold_ms);
                match stop_rx.recv_timeout(threshold.saturating_sub(previous)) {
                    Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
                previous = threshold;

                let elapsed_ms = started.elapsed().as_millis() as u64;
                warn!(
                    "[realtime-final] native stream finalize still running after {elapsed_ms}ms tail_ms={} fed_tail_ms={}",
                    crate::audio_toolkit::samples_to_ms(tail_samples, NATIVE_STREAM_SAMPLE_RATE),
                    crate::audio_toolkit::samples_to_ms(
                        fed_tail_samples,
                        NATIVE_STREAM_SAMPLE_RATE
                    )
                );
                let mut issue = crate::winstt::observability::IssueBuilder::new(
                    "stt",
                    "native_stream_finalize_watchdog",
                    "STT native stream finalization is still running",
                )
                .detail(format!("still running after {elapsed_ms}ms"))
                .kind("timeout")
                .severity("warn")
                .duration_ms(elapsed_ms)
                .user_visible(false)
                .context("thresholdMs", threshold_ms.to_string())
                .context("tailSamples", tail_samples.to_string())
                .context(
                    "tailMs",
                    crate::audio_toolkit::samples_to_ms(tail_samples, NATIVE_STREAM_SAMPLE_RATE)
                        .to_string(),
                )
                .context("fedTailSamples", fed_tail_samples.to_string())
                .context(
                    "fedTailMs",
                    crate::audio_toolkit::samples_to_ms(
                        fed_tail_samples,
                        NATIVE_STREAM_SAMPLE_RATE,
                    )
                    .to_string(),
                );
                if let Some(model_id) = &model_id {
                    issue = issue.model_id(model_id.clone());
                }
                issue.record_without_log(Some(&app_handle));
            }
        });
        Self { stop }
    }
}

impl Drop for NativeStreamFinalizeWatchdog {
    fn drop(&mut self) {
        let _ = self.stop.send(());
    }
}

impl TranscriptionManager {
    /// Realtime live-preview decode: ONE raw pass for the live transcription overlay.
    ///
    /// Ported from the reference server's `_transcribe_realtime_window` /
    /// `_safe_transcribe` (recorder_service.py:2765-2781). Key contract:
    ///
    /// * NON-BLOCKING on the engine — `try_lock` only. If the engine mutex is contended
    ///   (a batch decode holds it) OR no engine is loaded (`None`, or `take()`n out mid-batch),
    ///   return `None` immediately. Blocking here would stall the final batch decode on PTT
    ///   release (the worst-case latency the spec calls out). A skipped tick is normal: the
    ///   worker simply publishes nothing this iteration and tries again.
    /// * PEEK, never `take()` — the guard borrows the engine in place via `match &mut *guard`,
    ///   so a racing batch `transcribe()`'s `engine_guard.take()` still works the instant this
    ///   releases the lock. The lock is held only for the decode itself, which is acceptable
    ///   precisely because the worker bails (returns `None`) the moment a batch decode wants it.
    /// * WinSTT (ort/whisper-DML) engine ONLY — realtime is whisper/ort for now (single
    ///   shared engine; there is NO separate realtime engine). Any other `LoadedEngine` arm
    ///   returns `None`.
    /// * RAW text only — no silence gate, no history, no custom-words/filler/post-processing.
    ///   The stabilizer + assembly happen in the realtime worker.
    /// * `catch_unwind` around the decode (mirrors the batch path) so a realtime panic can't
    ///   poison the worker; returns `None` on panic.
    ///
    /// REUSES THE MAIN ENGINE: there is deliberately no second realtime engine in this port —
    /// do not wire one. The reference server's separate realtime transcriber maps to this single
    /// in-proc engine, shared with the batch path under the same mutex.
    pub fn transcribe_realtime(&self, audio: &[f32], language: Option<&str>) -> Option<String> {
        if audio.is_empty() {
            return None;
        }
        // Silence backstop (same floor as the batch gate): a low-AC-energy window is the
        // ambient/silence the Silero VAD let through — decoding it makes Whisper hallucinate
        // ("Thank you.") into the LIVE PREVIEW, which would reveal the pill on silence.
        // Return None so the watermark/preview pick up no phantom text.
        if dc_immune_rms(audio) < SILENCE_AC_FLOOR {
            return None;
        }
        // Non-blocking: bail the instant the engine is busy (batch decode), but RECOVER
        // from poison instead of treating it like contention. The previous `Err(_) =>
        // return None` collapsed `Poisoned` into the WouldBlock case, so a single panic
        // (which poisons the mutex) wedged live preview forever — every subsequent tick
        // saw a poisoned lock and returned None. Mirror `lock_engine`: WouldBlock skips
        // the tick (a batch decode owns the lock), Poisoned is recovered via
        // `into_inner()` so realtime keeps working after a one-off panic.
        let mut guard = self.try_lock_engine()?;

        // The WinSTT-arm realtime decode (peak-normalize + configured-language opts) is owned by
        // the backend (audit #14). The core keeps only the `try_lock` non-blocking + poison
        // recovery + `catch_unwind` discipline. The backend borrows `&mut dyn Transcriber` in
        // place (PEEK, never `take()`); it must NOT lock the mutex.
        let backend = self.backend.clone();
        let decoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            match &mut *guard {
                Some(LoadedEngine::Winstt(e)) => {
                    backend.decode_realtime(e.as_mut(), audio, language)
                }
                // No local engine loaded, or taken out by a batch decode.
                _ => None,
            }
        }));

        let text = match decoded {
            Ok(text) => text,
            Err(_) => {
                warn!("Realtime decode panicked -- skipping tick");
                None
            }
        };
        drop(guard);
        if text.is_some()
            && let Some(model_id) = self.get_current_model()
        {
            self.mark_model_warmed_if_current(&model_id);
        }
        text
    }

    /// Capability peek for final-reuse policy. This blocks because final reuse runs on the
    /// transcription blocking pool after release; waiting here lets any in-flight realtime
    /// `stream_accept` finish and publish its covered-sample cache before finalization consumes it.
    fn loaded_capabilities(&self) -> LoadedTranscriptionCapabilities {
        let guard = self.lock_engine();
        match &*guard {
            Some(LoadedEngine::Winstt(e)) => {
                let kind = e.kind();
                LoadedTranscriptionCapabilities {
                    final_reuse_safe: kind.final_reuse_safe(),
                    native_streaming: e.supports_native_streaming(),
                }
            }
            None => LoadedTranscriptionCapabilities::CONSERVATIVE,
        }
    }

    fn run_native_stream_finalize(
        engine: &mut Option<LoadedEngine>,
        tail: &[f32],
    ) -> Option<SttResult<String>> {
        match engine {
            Some(LoadedEngine::Winstt(e)) if e.supports_native_streaming() => {
                if !tail.is_empty()
                    && let Err(err) = e.stream_accept(tail)
                {
                    return Some(Err(err));
                }
                Some(e.stream_finalize())
            }
            _ => None,
        }
    }

    fn run_native_stream_accept(
        engine: &mut Option<LoadedEngine>,
        new_samples: &[f32],
    ) -> Option<SttResult<NativeStreamUpdate>> {
        match engine {
            Some(LoadedEngine::Winstt(e)) if e.supports_native_streaming() => {
                Some(e.stream_accept(new_samples))
            }
            _ => None,
        }
    }

    /// Feed any final tail samples the realtime tick did not see, then flush the loaded
    /// native-streaming engine's right context and return its final stream text.
    /// This is deliberately blocking and is called from the transcription blocking pool: after
    /// release, final paste should wait for the engine's own end-of-stream callback instead of
    /// guessing a fixed microphone hold-open duration.
    ///
    /// `already_silent_samples` is the trailing real silence the capture already carries (from the
    /// mic mask); the finalize pad is shortened by it. `None` (listen mode, no mask) keeps the full
    /// fixed pad.
    fn finalize_native_stream_text(
        &self,
        tail: &[f32],
        already_silent_samples: Option<usize>,
    ) -> Option<String> {
        let started = Instant::now();
        let final_tail = match already_silent_samples {
            Some(sil) => native_stream_final_tail_capped(tail, sil),
            None => native_stream_final_tail_with_silence(tail),
        };
        let _watchdog = NativeStreamFinalizeWatchdog::start(
            self.app_handle.clone(),
            self.get_current_model(),
            tail.len(),
            final_tail.len(),
            started,
        );
        debug!(
            "[realtime-final] native stream finalizing captured_tail_samples={} silence_pad_ms={} fed_tail_samples={} fed_tail_ms={}",
            tail.len(),
            NATIVE_STREAM_FINAL_SILENCE_PAD_MS,
            final_tail.len(),
            (final_tail.len() as f32 / NATIVE_STREAM_SAMPLE_RATE as f32 * 1000.0).round() as u64
        );
        let mut guard = self.lock_engine();
        let decoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            Self::run_native_stream_finalize(&mut guard, &final_tail)
        }));
        if let Some(LoadedEngine::Winstt(engine)) = guard.as_ref() {
            self.set_active_engine_providers(Some(engine.active_providers().to_vec()));
        }
        let text = match decoded {
            Ok(Some(Ok(text))) => text,
            Ok(Some(Err(err))) => {
                warn!("Native stream finalize failed: {err}");
                return None;
            }
            Ok(None) => return None,
            Err(_) => {
                warn!("Native stream finalize panicked");
                return None;
            }
        };
        drop(guard);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            None
        } else {
            debug!(
                "[realtime-final] native stream finalized in {}ms final_chars={}",
                started.elapsed().as_millis(),
                trimmed.chars().count()
            );
            Some(trimmed.to_string())
        }
    }

    /// Listen-mode segment finalization. Unlike mic final reuse, this does not promote text to
    /// paste/post-processing; it only drains the native stream tail so loopback captions do not
    /// lose the last sub-chunk before VAD closes the utterance.
    pub fn stream_finalize_realtime_blocking(&self, tail: &[f32]) -> Option<String> {
        // Listen mode has no capture mask → keep the full fixed finalize pad.
        self.finalize_native_stream_text(tail, None)
    }

    /// Peek whether the loaded engine does NATIVE streaming (carries cross-chunk cache state so the
    /// realtime worker can feed only new samples per tick). `Some(true/false)` when an engine is
    /// loaded; `None` when none is loaded yet OR the lock is contended (the caller awaits the
    /// engine lifecycle edge). Non-blocking.
    pub fn realtime_native_streaming(&self) -> Option<bool> {
        // This is a read-only capability probe, so deliberately use the raw mutex instead of an
        // `EngineGuard`: dropping an `EngineGuard` publishes a lifecycle edge, which would make an
        // unloaded-engine waiter wake itself and spin. The realtime worker observes the lifecycle
        // generation *before* this probe, so any real install/release edge remains durable.
        let guard = match self.engine.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::WouldBlock) => return None,
            Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                warn!("Engine mutex was poisoned during realtime capability probe, recovering");
                poisoned.into_inner()
            }
        };
        // Realtime is WinSTT-arm-only; any other loaded engine would use the window path.
        guard
            .as_ref()
            .map(|LoadedEngine::Winstt(e)| e.supports_native_streaming())
    }

    /// Feed the next chunk of NEW 16 kHz samples into the loaded native-streaming engine (cache
    /// carried internally) and return the incremental text. NON-BLOCKING (`try_lock`, like
    /// `transcribe_realtime`): a contended lock yields [`RealtimeStreamOutcome::Skipped`] so the
    /// worker retries the same samples next tick instead of dropping them. A non-streaming engine
    /// yields [`RealtimeStreamOutcome::NotStreaming`]. `catch_unwind` so a decode panic can't wedge
    /// the worker.
    pub fn stream_accept_realtime(
        &self,
        generation: u64,
        covered: usize,
        new_samples: &[f32],
    ) -> RealtimeStreamOutcome {
        if new_samples.is_empty() {
            return RealtimeStreamOutcome::Text(RealtimeStreamText::interim(String::new()));
        }
        let mut guard = match self.try_lock_engine() {
            Some(guard) => guard,
            None => return RealtimeStreamOutcome::Skipped,
        };
        let decoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            Self::run_native_stream_accept(&mut guard, new_samples)
        }));
        if let Some(LoadedEngine::Winstt(engine)) = guard.as_ref() {
            self.set_active_engine_providers(Some(engine.active_providers().to_vec()));
        }
        let (outcome, did_decode, cache_text) = match decoded {
            Ok(Some(Ok(update))) => {
                let text = update.text;
                (
                    RealtimeStreamOutcome::Text(RealtimeStreamText {
                        text: text.clone(),
                        is_final: update.is_final,
                    }),
                    true,
                    Some(text),
                )
            }
            Ok(Some(Err(err))) => {
                warn!("Native stream decode failed; retrying same samples: {err}");
                (RealtimeStreamOutcome::Skipped, false, None)
            }
            Ok(None) => (RealtimeStreamOutcome::NotStreaming, false, None),
            Err(_) => {
                warn!("Native stream decode panicked; retrying same samples");
                (RealtimeStreamOutcome::Skipped, false, None)
            }
        };
        if let Some(raw_text) = cache_text {
            debug!(
                "[realtime-final] cached native stream generation={} covered_samples={} chars={}",
                generation,
                covered,
                raw_text.chars().count()
            );
            *self.realtime_reuse.lock_recover() = Some(RealtimeReuse {
                generation,
                covered,
                raw_text,
            });
        }
        drop(guard);
        if did_decode && let Some(model_id) = self.get_current_model() {
            self.mark_model_warmed_if_current(&model_id);
        }
        outcome
    }

    /// Listen-mode native-stream feed. This is blocking by design: loopback capture runs on its own
    /// producer thread, so the listen consumer must preserve ordering and retry semantics instead of
    /// dropping into a `try_lock` spin when the shared engine is briefly busy.
    pub fn stream_accept_realtime_blocking(
        &self,
        generation: u64,
        covered: usize,
        new_samples: &[f32],
    ) -> RealtimeStreamOutcome {
        if new_samples.is_empty() {
            return RealtimeStreamOutcome::Text(RealtimeStreamText::interim(String::new()));
        }
        let mut guard = self.lock_engine();
        let decoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            Self::run_native_stream_accept(&mut guard, new_samples)
        }));
        if let Some(LoadedEngine::Winstt(engine)) = guard.as_ref() {
            self.set_active_engine_providers(Some(engine.active_providers().to_vec()));
        }
        let (outcome, did_decode, cache_text) = match decoded {
            Ok(Some(Ok(update))) => {
                let text = update.text;
                (
                    RealtimeStreamOutcome::Text(RealtimeStreamText {
                        text: text.clone(),
                        is_final: update.is_final,
                    }),
                    true,
                    Some(text),
                )
            }
            Ok(Some(Err(err))) => {
                warn!("Native listen stream decode failed; retrying same samples: {err}");
                (RealtimeStreamOutcome::Skipped, false, None)
            }
            Ok(None) => (RealtimeStreamOutcome::NotStreaming, false, None),
            Err(_) => {
                warn!("Native listen stream decode panicked; retrying same samples");
                (RealtimeStreamOutcome::Skipped, false, None)
            }
        };
        if let Some(raw_text) = cache_text {
            debug!(
                "[realtime-final] cached native listen stream generation={} covered_samples={} chars={}",
                generation,
                covered,
                raw_text.chars().count()
            );
            *self.realtime_reuse.lock_recover() = Some(RealtimeReuse {
                generation,
                covered,
                raw_text,
            });
        }
        drop(guard);
        if did_decode && let Some(model_id) = self.get_current_model() {
            self.mark_model_warmed_if_current(&model_id);
        }
        outcome
    }

    /// Zero the loaded native-streaming engine's stream state (new utterance). No-op for a
    /// non-streaming or unloaded engine. This waits for any in-flight final decode so a quick
    /// release+re-press cannot carry the previous stream's text/cache into the new recording.
    pub fn stream_reset_realtime(&self) {
        let mut guard = self.lock_engine();
        if let Some(LoadedEngine::Winstt(e)) = &mut *guard
            && e.supports_native_streaming()
        {
            e.stream_reset();
        }
    }

    /// Cache the latest realtime full-buffer decode for the final-paste reuse fast path. Called by
    /// the realtime worker after each successful full-buffer decode; overwrites any prior entry
    /// (only the freshest, most-complete decode matters). Empty text is never cached (so reuse can
    /// never resurrect a blank/silent tick).
    pub fn cache_realtime_reuse(&self, generation: u64, covered: usize, raw_text: &str) {
        if raw_text.trim().is_empty() {
            return;
        }
        *self.realtime_reuse.lock_recover() = Some(RealtimeReuse {
            generation,
            covered,
            raw_text: raw_text.to_string(),
        });
    }

    /// Drop the realtime-reuse cache without promoting it to the final transcript.
    /// Preview-before-pasting needs a fresh batch decode so the editable/rewrite
    /// surface starts from the main finalization path, not the live preview cache.
    pub fn clear_realtime_reuse(&self) {
        let _ = self.realtime_reuse.lock_recover().take();
    }

    /// Satisfy the FINAL transcription by REUSING the realtime worker's last full-buffer decode —
    /// avoiding a redundant re-decode of audio the live engine already transcribed (the live decode
    /// used the same engine on the same growing buffer, so it == the final decode sans
    /// post-processing). Returns the post-processed final text when ALL hold:
    ///   * a cached decode exists for THIS recording `generation`,
    ///   * the whole recording is not silent (defer to `transcribe`'s silence gate otherwise — the
    ///     realtime path skips that gate and may have hallucinated on near-silence), and
    ///   * for non-native streaming, the audio past what the cached decode covered carries no speech.
    ///     Native-streaming engines receive that tail before finalizing the stream.
    ///
    /// Returns `None` (→ caller does a fresh `transcribe`) otherwise. The cache is consumed either
    /// way so a stale decode can't leak into the next recording.
    ///
    /// `speech_mask` is the mic capture's per-frame speech mask: it drives the mask-aware whole-clip
    /// silence gate and shortens the native-stream finalize pad by the trailing silence the capture
    /// already carries. `None` = no capture mask.
    pub fn try_reuse_realtime(
        &self,
        generation: u64,
        samples: &[f32],
        speech_mask: Option<&[bool]>,
    ) -> Option<String> {
        // Context-dependent engines (attention enc-dec: Whisper/Canary/Cohere) must re-decode with
        // proper VAD-segmentation — the chunked realtime watermark text has arbitrary cut points and
        // is lower quality than a clean-boundary final. Only the frame-synchronous (CTC / transducer
        // / native-streaming) families, which carry no cross-utterance text context, reuse the live
        // output.
        let capabilities = self.loaded_capabilities();
        // Consume the cache after the capability wait above. For native streaming, that wait also
        // lets an in-flight realtime `stream_accept` publish the newest covered sample count before
        // finalization computes and feeds the remaining tail.
        let entry = self.realtime_reuse.lock_recover().take()?;
        if !capabilities.final_reuse_safe {
            return None;
        }
        if entry.generation != generation {
            return None;
        }
        // Whole-recording silence → let the batch path's gate emit the honest "no audio". Mask-aware
        // (capture is ungated) so a quiet-but-real speaker isn't rejected here.
        if is_silent_recording_with_mask(samples, speech_mask) {
            return None;
        }
        // Trailing real silence the capture already carries (from the mask) shortens the native
        // finalize pad — the encoder already has that right context.
        let already_silent = speech_mask.map(trailing_silence_samples_from_mask);
        // Trailing audio the realtime decode never saw (last partial chunk + extra-buffer tail).
        // Native-streaming engines can accept that tail before finalizing. Window-redecode engines
        // cannot, so speech-bearing tail must fall back to a fresh final decode.
        let covered = entry.covered.min(samples.len());
        let tail = &samples[covered..];
        debug!(
            "[realtime-final] reuse candidate generation={} native={} covered_samples={} total_samples={} tail_samples={} cached_chars={}",
            generation,
            capabilities.native_streaming,
            covered,
            samples.len(),
            tail.len(),
            entry.raw_text.chars().count()
        );
        let raw_text = if capabilities.native_streaming {
            let finalized = if tail.is_empty() {
                self.finalize_native_stream_text(tail, already_silent)
                    .unwrap_or_else(|| entry.raw_text.clone())
            } else {
                self.finalize_native_stream_text(tail, already_silent)?
            };
            if !tail.is_empty()
                && finalized.chars().count() <= entry.raw_text.chars().count()
                && dc_immune_rms(tail) >= SILENCE_AC_FLOOR
            {
                debug!(
                    "[realtime-final] native stream final text did not grow despite speech-bearing tail; falling back to fresh decode"
                );
                return None;
            }
            finalized
        } else {
            if !tail.is_empty() && dc_immune_rms(tail) >= SILENCE_AC_FLOOR {
                return None;
            }
            entry.raw_text
        };
        // A reuse hit IS a completed transcription — keep the idle-unload watcher from evicting the
        // engine out from under an actively-dictating user (the `transcribe` path it bypasses is
        // where `touch_activity` normally runs).
        self.touch_activity();
        // Same cleanup the WinSTT `decode` path applies, so reuse == a fresh decode would produce.
        let ws = crate::winstt::settings_store::read_settings_raw(&self.app_handle);
        Some(crate::winstt::stt::backend::winstt_postprocess(
            &raw_text, &ws,
        ))
    }
}
