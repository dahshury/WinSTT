// Transducer (RNNT/TDT) engine for Kaldi/Zipformer, NeMo-RNNT/TDT, and GigaAM-RNNT.
//
// Greedy (beam=1) transducer decode — port of `_AsrWithTransducerDecoding._decoding`. The encoder
// emits `(1, T, D)` (Kaldi) or `(1, D, T)→transpose→(1, T, D)` (NeMo); per-frame we run the
// decoder+joiner, argmax, advance by `step` (TDT duration) or 1.
//
// Compatibility behavior: exact per-export encoder/decoder/joiner input+output names vary
// (NeMo vs icefall vs GigaAM). Resolve them by name with deterministic fallbacks; the control flow
// and tensor shapes are exact.
//
// Lifted verbatim out of the old monolithic `families.rs`; depends only on the shared `support`
// layer and the `frontend` featurizers, never on a peer engine.

use std::time::{Duration, Instant};

use ndarray::{Array1, Array2, ArrayD, Axis};
use ort::memory::{AllocationDevice, AllocatorType, MemoryInfo, MemoryType};
use ort::session::Session;
use ort::value::Tensor;

use super::super::{
    Accelerator, EngineConfig, EngineKind, Segment, SttError, SttResult, TranscribeOptions,
    Transcriber, Transcription,
};
use super::frontend;
use super::support::*;

/// The `AllocationDevice` (+ id) the transducer sessions run on, for IoBinding the Kaldi decoder's
/// `decoder_out` device-resident and rebinding it straight into the joiner without a host round-trip
/// (mirrors `whisper::device_for_providers` / the whisper KV-cache binding). Derived from the FIRST
/// requested accelerator: DirectML/CUDA → that device; everything else (incl. Rocm/CoreML/OpenVINO,
/// which route to a CPU fallback) → CPU, where IoBinding simply binds host memory (still correct).
fn transducer_device(providers: &[Accelerator]) -> (AllocationDevice, i32) {
    match providers.first() {
        Some(Accelerator::DirectMl) => (AllocationDevice::DIRECTML, 0),
        Some(Accelerator::Cuda) => (AllocationDevice::CUDA, 0),
        _ => (AllocationDevice::CPU, 0),
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum TransducerKind {
    /// icefall/Kaldi stateless-2-context: decoder cached by `(-1, blank, *ctx)[-2:]`.
    KaldiStateless,
    /// NeMo RNN-T: stateful predictor `(input_states_1, input_states_2)`, RNN-T (step always 1).
    NemoRnnt,
    /// NeMo TDT: like RNN-T but joint emits `[vocab | duration]` → step = argmax(duration head).
    NemoTdt,
    /// GigaAM v3 E2E RNN-T (gigaam.py GigaamV2Rnnt): separate decoder (`x`/`h.1`/`c.1`→`dec`/`h`/`c`)
    /// + joiner (`enc`(1,768,1)/`dec`(1,320,1)→`joint`). LSTM predictor state (h,c) of width 320,
    ///   cached `dec` reused across blank frames (re-run decoder only on a token emission). blank=1024,
    ///   max_tokens_per_step=3 (config.json). 64-mel `gigaam_v3_features` front-end; encoder outputs
    ///   `encoded`(1,768,T')/`encoded_len`.
    GigaamRnnt,
}

/// NeMo RNN-T/TDT predictor LSTM state `(output_states_1, output_states_2)` carried across emitted
/// tokens as session-owned `DynValue`s (zero-copy: re-fed as views, never extracted to host or
/// re-uploaded). Updated only on a non-blank emission (Kaldi-stateless transducers don't use it).
type NemoState = (ort::value::DynValue, ort::value::DynValue);

/// GigaAM RNN-T predictor cache: the LSTM `(h, c)` state (each `(1,1,320)`) PLUS the cached decoder
/// output `dec` `(1,1,320)`. Mirrors onnx-asr's `prev_state[:] = (dec, h, c)` caching: `dec` is reused
/// while frames produce blanks; `(h, c)` advance only when the decoder is re-run after a token.
struct GigaamPredState {
    dec: ArrayD<f32>,
    h: ArrayD<f32>,
    c: ArrayD<f32>,
}

pub struct TransducerEngine {
    encoder: Session,
    decoder: Session,
    joiner: Option<Session>, // None for fused NeMo decoder_joint
    vocab: Vocab,
    kind: EngineKind,
    tkind: TransducerKind,
    vocab_size: usize,
    blank_id: i64,
    max_tokens_per_step: usize,
    context_size: usize,
    mel_fb: Array2<f32>,
    model_name: String,
    providers: Vec<String>,
    /// Device the sessions run on, for binding the Kaldi decoder's `decoder_out` device-resident and
    /// rebinding it into the joiner with no host round-trip. `CPU` when no GPU EP is active (then
    /// IoBinding just binds host memory). Only the Kaldi decode/joiner path uses this.
    device: AllocationDevice,
    device_id: i32,
}

impl TransducerEngine {
    pub(crate) fn load(cfg: &EngineConfig, tkind: TransducerKind) -> SttResult<TransducerEngine> {
        let session_start = std::time::Instant::now();
        let encoder = build_session(file(&cfg.resolved, "encoder")?, &cfg.providers)?;
        crate::log_model_duration("transducer encoder session", session_start);
        let decoder_key = match tkind {
            TransducerKind::KaldiStateless | TransducerKind::GigaamRnnt => "decoder",
            TransducerKind::NemoRnnt | TransducerKind::NemoTdt => "decoder_joint",
        };
        // HYBRID device split for the NeMo transducers on DirectML (the canary/cohere lesson,
        // plus onnx-asr issue #13 "GPU slower than CPU for parakeet-tdt"): the heavy single-shot
        // conformer ENCODER wins on the GPU EP, while the per-frame fused decoder_joint is
        // hundreds of tiny runs that can lose to CPU. MEASURED (66 s clip, warm min-of-N, RTX
        // 3080 Ti, 2026-07-11):
        //   * parakeet-rnnt fp32: hybrid 643 ms < all-DML 815 ms (981 joint calls; small-vocab
        //     joint → CPU 0.35-0.44 ms/call < DML 0.53 ms) — hybrid at EVERY quant.
        //   * parakeet-rnnt int8: hybrid 645 ms « all-CPU 2.38 s (the old policy pin) — the QDQ
        //     decoder demotes on DML (and the int8 encoder still wins there), so hybrid.
        //   * parakeet-tdt-v3 fp32: all-DML 459 ms < hybrid 510 ms (263 joint calls; the large
        //     multilingual joint favors the GPU: DML 0.61 ms/call < CPU 0.79-0.85) — NO hybrid.
        //   * parakeet-tdt-v3 int8: hybrid 503 ms < all-DML 702 ms (QDQ decoder 1.7-2.7 ms/call
        //     on DML vs 0.28 ms CPU) — hybrid only when QUANTIZED.
        // Escape: `WINSTT_TRANSDUCER_DECODER_DML` keeps the decoder_joint on the full provider
        // list (A/B benchmarking).
        let cpu_only = [Accelerator::Cpu];
        let dml_primary = cfg.providers.first() == Some(&Accelerator::DirectMl);
        let quantized = matches!(
            cfg.resolved.effective_quantization,
            super::super::Quantization::Int8
                | super::super::Quantization::Q4
                | super::super::Quantization::Q4f16
                | super::super::Quantization::Bnb4
                | super::super::Quantization::Uint8
        );
        let hybrid = match tkind {
            TransducerKind::NemoRnnt => true,
            TransducerKind::NemoTdt => quantized,
            TransducerKind::KaldiStateless | TransducerKind::GigaamRnnt => false,
        };
        let dec_providers: &[Accelerator] =
            if dml_primary && hybrid && std::env::var("WINSTT_TRANSDUCER_DECODER_DML").is_err() {
                &cpu_only
            } else {
                &cfg.providers
            };
        let session_start = std::time::Instant::now();
        let decoder = build_session(file(&cfg.resolved, decoder_key)?, dec_providers)?;
        crate::log_model_duration("transducer decoder session", session_start);
        let (device, device_id) = transducer_device(&cfg.providers);
        let joiner = match tkind {
            TransducerKind::KaldiStateless => Some(build_session(
                file(&cfg.resolved, "joiner")?,
                &cfg.providers,
            )?),
            // GigaAM ships its joiner under the `joint` key (gigaam.py `_get_model_files`).
            TransducerKind::GigaamRnnt => Some(build_session(
                file(&cfg.resolved, "joint")?,
                &cfg.providers,
            )?),
            _ => None,
        };
        let vocab = Vocab::load(file(&cfg.resolved, "vocab")?, false, true)?;
        let vocab_size = vocab.size;
        let blank_id = vocab.blank_idx;
        let max_tokens_per_step = match tkind {
            TransducerKind::KaldiStateless => 1,
            TransducerKind::NemoRnnt | TransducerKind::NemoTdt => 10,
            // GigaAM v3 config.json max_tokens_per_step = 3.
            TransducerKind::GigaamRnnt => 3,
        };
        // NeMo transducer uses the proven 128-mel Slaney featurizer (read mel count from audio_signal);
        // Vosk/zipformer uses the 80-mel kaldi fbank with the HTK-mel bank (`build_zipformer_mel_
        // filterbank`); GigaAM v3 uses its own embedded 64-mel featurizer. Read before `encoder` is
        // moved into the struct.
        let mel_fb = match tkind {
            TransducerKind::KaldiStateless => frontend::build_zipformer_mel_filterbank(),
            TransducerKind::GigaamRnnt => Array2::<f32>::zeros((0, 0)), // unused (embedded featurizer)
            _ => frontend::build_nemo_mel_filterbank(feat_dim_of(&encoder, "audio_signal")),
        };

        Ok(TransducerEngine {
            encoder,
            decoder,
            joiner,
            vocab,
            kind: cfg.kind,
            tkind,
            vocab_size,
            blank_id,
            max_tokens_per_step,
            context_size: 2,
            mel_fb,
            model_name: cfg.model_name.clone(),
            providers: providers_to_strings(&cfg.providers),
            device,
            device_id,
        })
    }

    /// Run the encoder → `(encoder_out (T, D), T_len)`.
    fn encode(&mut self, audio: &[f32]) -> SttResult<(Array2<f32>, usize)> {
        let fbank = match self.tkind {
            // Vosk/zipformer Kaldi transducer: 80-mel kaldi fbank with the HTK-mel bank.
            TransducerKind::KaldiStateless => frontend::compute_kaldi_fbank(audio, &self.mel_fb),
            TransducerKind::GigaamRnnt => frontend::gigaam_v3_features(audio),
            _ => frontend::nemo_features(audio, &self.mel_fb),
        };
        let t = fbank.nrows();
        if t == 0 {
            return Ok((Array2::zeros((0, 0)), 0));
        }
        let feat_dim = fbank.ncols();

        let (x, x_len_name, x_name, out_name, out_len_name) = match self.tkind {
            TransducerKind::KaldiStateless => {
                // (1, T, 80)
                let x = fbank
                    .into_shape_with_order((1, t, feat_dim))
                    .map_err(|e| SttError::Inference(format!("kaldi enc reshape: {e}")))?;
                (x, "x_lens", "x", "encoder_out", "encoder_out_lens")
            }
            TransducerKind::GigaamRnnt => {
                // (1, 64, T). GigaAM encoder: audio_signal/length → encoded(1,768,T')/encoded_len.
                let tr = fbank.t().as_standard_layout().into_owned();
                let x = tr
                    .into_shape_with_order((1, feat_dim, t))
                    .map_err(|e| SttError::Inference(format!("gigaam enc reshape: {e}")))?;
                (x, "length", "audio_signal", "encoded", "encoded_len")
            }
            TransducerKind::NemoRnnt | TransducerKind::NemoTdt => {
                // (1, feat, T). Force C-contiguous after the transpose (see NemoMel note above).
                let tr = fbank.t().as_standard_layout().into_owned();
                let x = tr
                    .into_shape_with_order((1, feat_dim, t))
                    .map_err(|e| SttError::Inference(format!("nemo enc reshape: {e}")))?;
                (x, "length", "audio_signal", "outputs", "encoded_lengths")
            }
        };

        let x_tensor =
            Tensor::from_array(x).map_err(|e| SttError::Inference(format!("enc tensor: {e}")))?;
        let len_tensor = tensor_i64_1d(vec![t as i64])?;

        let outputs = self
            .encoder
            .run(ort::inputs![ x_name => x_tensor, x_len_name => len_tensor ])
            .map_err(|e| SttError::Inference(format!("encoder run: {e}")))?;

        // encoder_out shape: Kaldi (1, T', D); NeMo (1, D, T') → transpose to (1, T', D).
        let enc = out_to_f32(&outputs[out_name])?;
        let enc3 = enc
            .into_dimensionality::<ndarray::Ix3>()
            .map_err(|e| SttError::Inference(format!("enc dim: {e}")))?;
        // Force standard (row-major) layout after the NeMo transpose: `reversed_axes` only swaps
        // strides, and the decode loop borrows each frame ROW as a zero-copy contiguous slice.
        let enc2 = match self.tkind {
            TransducerKind::KaldiStateless => enc3.index_axis_move(Axis(0), 0).to_owned(),
            _ => enc3
                .index_axis_move(Axis(0), 0)
                .reversed_axes()
                .as_standard_layout()
                .into_owned(), // (D,T')→(T',D)
        };
        let lens = out_to_i64(&outputs[out_len_name])?;
        let enc_rows = enc2.nrows();
        let t_len = lens
            .iter()
            .next()
            .copied()
            .unwrap_or(enc_rows as i64)
            .max(0) as usize;
        Ok((enc2, t_len.min(enc_rows)))
    }

    /// Run decoder+joiner for ONE encoder frame → `(logits, step, new_state?)`.
    /// `step` is the TDT duration (>0) or -1 for RNN-T/Kaldi (caller advances by 1). `new_state`
    /// is the freshly-advanced NeMo predictor state (None for Kaldi); the caller keeps it only on
    /// a non-blank emission.
    fn decode_frame(
        &mut self,
        prev_tokens: &[i64],
        prev_state: Option<&NemoState>,
        enc_frame: &[f32],
    ) -> SttResult<(Vec<f32>, i64, Option<NemoState>)> {
        match self.tkind {
            TransducerKind::KaldiStateless => {
                let (v, step) = self.decode_frame_kaldi(prev_tokens, enc_frame)?;
                Ok((v, step, None))
            }
            TransducerKind::NemoRnnt => {
                let st = prev_state.ok_or_else(|| {
                    SttError::Inference("nemo transducer predictor state missing".into())
                })?;
                let (v, ns) = self.decode_frame_nemo(prev_tokens, st, enc_frame)?;
                Ok((v, -1, Some(ns)))
            }
            TransducerKind::NemoTdt => {
                let st = prev_state.ok_or_else(|| {
                    SttError::Inference("nemo transducer predictor state missing".into())
                })?;
                let (v, ns) = self.decode_frame_nemo(prev_tokens, st, enc_frame)?;
                // joint output is [vocab | duration]; split.
                let (vocab_part, dur_part) = v.split_at(self.vocab_size.min(v.len()));
                let step = if dur_part.is_empty() {
                    -1
                } else {
                    argmax_1d(dur_part).0 as i64
                };
                Ok((vocab_part.to_vec(), step, Some(ns)))
            }
            // GigaAM RNN-T decodes via the dedicated `transcribe_gigaam` (decoder-output caching +
            // distinct decoder/joiner I/O); the generic per-frame `decode_frame` is never reached.
            TransducerKind::GigaamRnnt => Err(SttError::Unsupported(
                "gigaam rnnt uses transcribe_gigaam, not the generic decode_frame",
            )),
        }
    }

    fn decode_frame_kaldi(
        &mut self,
        prev_tokens: &[i64],
        enc_frame: &[f32],
    ) -> SttResult<(Vec<f32>, i64)> {
        // context = (-1, blank, *prev)[-2:]
        let mut ctx_full: Vec<i64> = vec![-1, self.blank_id];
        ctx_full.extend_from_slice(prev_tokens);
        let ctx = &ctx_full[ctx_full.len().saturating_sub(self.context_size)..];
        let ctx2 = Array2::from_shape_vec((1, ctx.len()), ctx.to_vec())
            .map_err(|e| SttError::Inference(format!("kaldi ctx: {e}")))?;
        let y_tensor = Tensor::from_array(ctx2)
            .map_err(|e| SttError::Inference(format!("kaldi y tensor: {e}")))?;

        // Device/host `MemoryInfo` (CPU when no GPU EP, so this path stays correct + ~free there).
        let dev_mem = MemoryInfo::new(
            self.device,
            self.device_id,
            AllocatorType::Device,
            MemoryType::Default,
        )
        .map_err(|e| SttError::Inference(format!("kaldi device mem: {e}")))?;
        let cpu_mem = MemoryInfo::new(
            AllocationDevice::CPU,
            0,
            AllocatorType::Device,
            MemoryType::CPUOutput,
        )
        .map_err(|e| SttError::Inference(format!("kaldi cpu mem: {e}")))?;

        // Decoder: bind `decoder_out` DEVICE-resident so it feeds straight into the joiner without a
        // host round-trip (mirrors the whisper KV-cache: a bound output rebound as the next graph's
        // input). The (1,2) `y` context is the only host→device upload here.
        let decoder_out: ort::value::DynValue = {
            let mut binding = self
                .decoder
                .create_binding()
                .map_err(|e| SttError::Inference(format!("kaldi decoder binding: {e}")))?;
            binding
                .bind_input("y", &y_tensor)
                .map_err(|e| SttError::Inference(format!("kaldi bind y: {e}")))?;
            binding
                .bind_output_to_device("decoder_out", &dev_mem)
                .map_err(|e| SttError::Inference(format!("kaldi bind decoder_out: {e}")))?;
            let mut outputs = self
                .decoder
                .run_binding(&binding)
                .map_err(|e| SttError::Inference(format!("kaldi decoder run_binding: {e}")))?;
            // DML/CUDA run_binding is async w.r.t. the device stream; sync before the joiner consumes
            // the device value (no-op on CPU). Matches the whisper encoder/decoder sync.
            binding
                .synchronize_outputs()
                .map_err(|e| SttError::Inference(format!("kaldi decoder synchronize: {e}")))?;
            outputs.remove("decoder_out").ok_or_else(|| {
                SttError::Inference("kaldi decoder produced no decoder_out".into())
            })?
        };

        // joiner(encoder_out=(1,D), decoder_out) → logit. The encoder ROW changes every frame (the
        // joiner sees one row of the (T,D) encoder output), borrowed zero-copy per frame;
        // `decoder_out` is the device value carried straight from the decoder above. `logit` →
        // host for the argmax.
        let enc_shape = [1usize, enc_frame.len()];
        let enc_tensor = ort::value::TensorRef::from_array_view((enc_shape.as_slice(), enc_frame))
            .map_err(|e| SttError::Inference(format!("kaldi enc view: {e}")))?;
        let joiner = self
            .joiner
            .as_mut()
            .ok_or(SttError::Unsupported("kaldi transducer missing joiner"))?;
        let mut binding = joiner
            .create_binding()
            .map_err(|e| SttError::Inference(format!("kaldi joiner binding: {e}")))?;
        binding
            .bind_input("encoder_out", &enc_tensor)
            .map_err(|e| SttError::Inference(format!("kaldi bind encoder_out: {e}")))?;
        binding
            .bind_input("decoder_out", &decoder_out)
            .map_err(|e| SttError::Inference(format!("kaldi bind decoder_out (joiner): {e}")))?;
        binding
            .bind_output_to_device("logit", &cpu_mem)
            .map_err(|e| SttError::Inference(format!("kaldi bind logit: {e}")))?;
        let outputs = joiner
            .run_binding(&binding)
            .map_err(|e| SttError::Inference(format!("kaldi joiner run_binding: {e}")))?;
        binding
            .synchronize_outputs()
            .map_err(|e| SttError::Inference(format!("kaldi joiner synchronize: {e}")))?;
        let logit = out_to_f32(
            outputs
                .get("logit")
                .ok_or_else(|| SttError::Inference("kaldi joiner produced no logit".into()))?,
        )?;
        Ok((logit.iter().copied().collect(), -1))
    }

    /// NeMo fused decoder_joint for ONE frame: feeds the stateful predictor states and returns the
    /// joint logits + the NEW `(output_states_1, output_states_2)` (port of nemo.py
    /// `NemoConformerRnnt._decode`). The caller updates the carried state only on a non-blank
    /// emission (see `transcribe`). Zero-copy: the encoder frame passes as a borrowed `(1, D, 1)`
    /// view over the encoder-output row, and the carried states pass as `DynValue` views — the
    /// old path cloned both state arrays into fresh tensors EVERY frame (~10 KB × T' copies) and
    /// extracted the new states back to host arrays even on blank frames that discard them.
    fn decode_frame_nemo(
        &mut self,
        prev_tokens: &[i64],
        prev_state: &NemoState,
        enc_frame: &[f32],
    ) -> SttResult<(Vec<f32>, NemoState)> {
        let last = prev_tokens.last().copied().unwrap_or(self.blank_id);
        // NeMo decoder_joint declares `targets`/`target_length` as INT32 (ORT rejects int64).
        let targets = tensor_i32((1, 1), vec![last as i32])?;
        let target_length = tensor_i32_1d(vec![1i32])?;
        // encoder_outputs (1, D, 1) — borrowed straight from the encoder-output row.
        let enc_shape = [1usize, enc_frame.len(), 1usize];
        let enc_ref = ort::value::TensorRef::from_array_view((enc_shape.as_slice(), enc_frame))
            .map_err(|e| SttError::Inference(format!("nemo enc view: {e}")))?;

        let mut outputs = self
            .decoder
            .run(ort::inputs![
                "encoder_outputs" => enc_ref,
                "targets" => targets,
                "target_length" => target_length,
                "input_states_1" => prev_state.0.view(),
                "input_states_2" => prev_state.1.view(),
            ])
            .map_err(|e| SttError::Inference(format!("nemo decoder_joint run: {e}")))?;
        let joint = out_to_f32(&outputs["outputs"])?;
        let ns1 = outputs
            .remove("output_states_1")
            .ok_or_else(|| SttError::Inference("nemo decoder_joint produced no states_1".into()))?;
        let ns2 = outputs
            .remove("output_states_2")
            .ok_or_else(|| SttError::Inference("nemo decoder_joint produced no states_2".into()))?;
        drop(outputs);
        Ok((joint.iter().copied().collect(), (ns1, ns2)))
    }

    /// Zero predictor state `(input_states_1, input_states_2)` (NeMo RNN-T/TDT only), as
    /// `DynValue`s so the first frame feeds them exactly like every carried state after it.
    fn create_nemo_state(&self) -> SttResult<NemoState> {
        let z = |name: &str| -> SttResult<ort::value::DynValue> {
            Ok(
                Tensor::from_array(ArrayD::<f32>::zeros(ndarray::IxDyn(&input_state_shape(
                    &self.decoder,
                    name,
                ))))
                .map_err(|e| SttError::Inference(format!("nemo zero state {name}: {e}")))?
                .into_dyn(),
            )
        };
        Ok((z("input_states_1")?, z("input_states_2")?))
    }

    /// GigaAM RNN-T predictor step: decoder(`x=token`, `h.1`, `c.1`) → `(dec, h, c)`
    /// (gigaam.py `GigaamV2Rnnt._decode`, the `len(prev_state)==2` branch). Re-run only after a token
    /// emission; the result's `dec` is cached and reused across blank frames.
    fn gigaam_decoder_step(
        &mut self,
        token: i64,
        h: &ArrayD<f32>,
        c: &ArrayD<f32>,
    ) -> SttResult<GigaamPredState> {
        // x is (1,1) int64 (decoder declares int64); h.1/c.1 are (1,1,320).
        let x = tensor_i64((1, 1), vec![token])?;
        let h_t = Tensor::from_array(h.clone())
            .map_err(|e| SttError::Inference(format!("gigaam h.1: {e}")))?;
        let c_t = Tensor::from_array(c.clone())
            .map_err(|e| SttError::Inference(format!("gigaam c.1: {e}")))?;
        let out = self
            .decoder
            .run(ort::inputs![ "x" => x, "h.1" => h_t, "c.1" => c_t ])
            .map_err(|e| SttError::Inference(format!("gigaam decoder run: {e}")))?;
        let dec = out_to_f32(&out["dec"])?;
        let nh = out_to_f32(&out["h"])?;
        let nc = out_to_f32(&out["c"])?;
        drop(out);
        Ok(GigaamPredState { dec, h: nh, c: nc })
    }

    /// GigaAM joiner: `joint = joiner(enc=encoder_out[None,:,None] (1,768,1), dec=dec.transpose(0,2,1)
    /// (1,320,1))` → squeeze → (1025,) (gigaam.py `_decode`). `dec` is the cached decoder output
    /// `(1,1,320)`; we transpose it to `(1,320,1)`.
    fn gigaam_joiner_step(
        &mut self,
        enc_frame: &Array1<f32>,
        dec: &ArrayD<f32>,
    ) -> SttResult<Vec<f32>> {
        let d_enc = enc_frame.len();
        // enc: (1, 768, 1)
        let enc3 = enc_frame
            .view()
            .into_shape_with_order((1, d_enc, 1))
            .map_err(|e| SttError::Inference(format!("gigaam joiner enc: {e}")))?
            .to_owned();
        let enc_t = Tensor::from_array(enc3)
            .map_err(|e| SttError::Inference(format!("gigaam joiner enc tensor: {e}")))?;
        // dec is (1,1,320) → transpose(0,2,1) → (1,320,1).
        let dec3 = dec
            .clone()
            .into_dimensionality::<ndarray::Ix3>()
            .map_err(|e| SttError::Inference(format!("gigaam dec dim: {e}")))?;
        let dec_t_arr = dec3
            .permuted_axes([0, 2, 1])
            .as_standard_layout()
            .into_owned();
        let dec_t = Tensor::from_array(dec_t_arr)
            .map_err(|e| SttError::Inference(format!("gigaam joiner dec tensor: {e}")))?;
        let joint = self
            .joiner
            .as_mut()
            .ok_or(SttError::Unsupported("gigaam transducer missing joiner"))?
            .run(ort::inputs![ "enc" => enc_t, "dec" => dec_t ])
            .map_err(|e| SttError::Inference(format!("gigaam joiner run: {e}")))?;
        // joint is (1,1,1,1025) → flatten to (1025,).
        let j = out_to_f32(&joint["joint"])?;
        Ok(j.iter().copied().collect())
    }

    /// GigaAM v3 E2E RNN-T greedy decode — faithful port of onnx-asr `_AsrWithTransducerDecoding.
    /// _decoding` specialized to `GigaamV2Rnnt._decode`'s decoder-output caching. The LSTM `(h,c)`
    /// state advances only on a token emission; the cached `dec` is reused while frames produce blanks.
    /// `max_tokens_per_step=3` caps emissions per encoder frame; step is always 1 (RNN-T).
    fn transcribe_gigaam(
        &mut self,
        encoder_out: &Array2<f32>,
        t_len: usize,
    ) -> SttResult<(Vec<i64>, Vec<usize>)> {
        let pred_hidden = 320usize;
        let zeros_state = || ArrayD::<f32>::zeros(ndarray::IxDyn(&[1, 1, pred_hidden]));

        // `state` mirrors onnx-asr's `prev_state`: after a token emission it holds ONLY (h,c) so the
        // next frame re-runs the decoder; between emissions it holds the cached (dec,h,c).
        // We model both with GigaamPredState + a `dirty` flag (true ⇒ dec must be recomputed).
        let mut h = zeros_state();
        let mut c = zeros_state();
        let mut cached: Option<GigaamPredState> = None; // Some ⇒ dec is fresh for the current context
        let mut tokens: Vec<i64> = Vec::new();
        let mut frames: Vec<usize> = Vec::new();

        let mut t = 0usize;
        let mut emitted = 0usize;
        while t < t_len {
            let enc_frame = encoder_out.index_axis(Axis(0), t).to_owned();

            // Ensure we have a fresh decoder output for the current (last-token, h, c) context.
            // Re-run the decoder iff the context changed since the last decoder run (cached == None).
            if cached.is_none() {
                let last = tokens.last().copied().unwrap_or(self.blank_id);
                let st = self.gigaam_decoder_step(last, &h, &c)?;
                cached = Some(st);
            }
            let Some(pred) = cached.as_ref() else {
                return Err(SttError::Inference(
                    "GigaAM decoder cache was not initialized".into(),
                ));
            };
            let logits = self.gigaam_joiner_step(&enc_frame, &pred.dec)?;
            let (best, _) = argmax_1d(&logits);
            let token = best as i64;

            if token != self.blank_id {
                // Emit: advance the LSTM state to the just-computed (h,c) and invalidate the cache so
                // the NEXT frame re-runs the decoder with the new last token (onnx-asr: prev_state=state).
                let Some(pred) = cached.take() else {
                    return Err(SttError::Inference("GigaAM decoder cache was empty".into()));
                };
                h = pred.h;
                c = pred.c;
                tokens.push(token);
                frames.push(t);
                emitted += 1;
                if emitted == self.max_tokens_per_step {
                    t += 1;
                    emitted = 0;
                }
            } else {
                // Blank: keep the cached dec (reused next frame), advance time.
                t += 1;
                emitted = 0;
            }
        }
        Ok((tokens, frames))
    }
}

impl TransducerEngine {
    fn render(&self, tokens: &[i64]) -> String {
        let syms: Vec<&str> = tokens.iter().filter_map(|&id| self.vocab.get(id)).collect();
        join_and_normalize(&syms, self.vocab.lowercase_decoded)
    }

    /// Sentence segments from the encoder frame each token was emitted on (`t_len` frames span
    /// the `samples` of decoded audio).
    fn token_segments(
        &self,
        tokens: &[i64],
        frames: &[usize],
        t_len: usize,
        samples: usize,
    ) -> Vec<Segment> {
        let duration = samples as f32 / 16_000.0;
        vocab_token_segments(
            tokens,
            frames,
            duration / t_len.max(1) as f32,
            duration,
            &self.vocab,
            |ids| self.render(ids),
        )
    }
}

impl Transcriber for TransducerEngine {
    fn kind(&self) -> EngineKind {
        self.kind
    }
    fn model_name(&self) -> &str {
        &self.model_name
    }
    fn is_ready(&self) -> bool {
        true
    }
    fn active_providers(&self) -> &[String] {
        &self.providers
    }

    fn transcribe(&mut self, audio: &[f32], opts: &TranscribeOptions) -> SttResult<Transcription> {
        if audio.is_empty() {
            return Ok(Transcription::default());
        }
        let total_started = Instant::now();
        let audio_ms = audio.len() * 1000 / 16_000;
        log::debug!(
            "[stt][transducer] transcribe_start model='{}' kind={:?} providers='{}' audio_ms={}",
            self.model_name,
            self.kind,
            self.providers.join(","),
            audio_ms
        );
        let encode_started = Instant::now();
        let (encoder_out, t_len) = self.encode(audio)?;
        log::debug!(
            "[stt][transducer] encode_complete model='{}' kind={:?} elapsed_ms={} frames={}",
            self.model_name,
            self.kind,
            encode_started.elapsed().as_millis(),
            t_len
        );
        if t_len == 0 {
            return Ok(Transcription::default());
        }

        // GigaAM RNN-T uses a distinct decoder/joiner archetype + decoder-output caching; decode it
        // with the dedicated faithful port, then share the symbol-join below.
        if self.tkind == TransducerKind::GigaamRnnt {
            let decode_started = Instant::now();
            let (tokens, frames) = self.transcribe_gigaam(&encoder_out, t_len)?;
            let text = self.render(&tokens);
            let segments = opts
                .return_timestamps
                .then(|| self.token_segments(&tokens, &frames, t_len, audio.len()));
            log::debug!(
                "[stt][transducer] decode_complete model='{}' kind={:?} elapsed_ms={} frames={} tokens={} text_chars={} total_ms={}",
                self.model_name,
                self.kind,
                decode_started.elapsed().as_millis(),
                t_len,
                tokens.len(),
                text.chars().count(),
                total_started.elapsed().as_millis()
            );
            return Ok(Transcription {
                text,
                segments,
                words: None,
            });
        }

        let mut tokens: Vec<i64> = Vec::new();
        let mut frames: Vec<usize> = Vec::new();
        let mut t = 0usize;
        let mut emitted = 0usize;
        // NeMo predictor state (None for stateless Kaldi). Updated only on non-blank emission
        // (port of onnx-asr asr.py `_AsrWithTransducerDecoding._decoding`).
        let mut prev_state: Option<NemoState> = match self.tkind {
            TransducerKind::KaldiStateless => None,
            _ => Some(self.create_nemo_state()?),
        };
        let decode_started = Instant::now();
        let mut iterations = 0usize;
        let mut zero_step_emits = 0usize;
        let mut positive_steps = 0usize;
        let mut blank_steps = 0usize;
        let mut capped_steps = 0usize;
        let mut last_slow_progress = Instant::now();
        while t < t_len {
            let row = encoder_out.row(t);
            let frame = row.as_slice().ok_or_else(|| {
                SttError::Inference("transducer encoder row not contiguous".into())
            })?;
            iterations += 1;
            let (logits, step, new_state) =
                self.decode_frame(&tokens, prev_state.as_ref(), frame)?;
            let (best, _) = argmax_1d(&logits);
            let token = best as i64;

            if token != self.blank_id {
                tokens.push(token);
                frames.push(t);
                emitted += 1;
                if let Some(ns) = new_state {
                    prev_state = Some(ns); // advance the predictor only when a token is emitted
                }
            }
            if step > 0 {
                t += step as usize;
                emitted = 0;
                positive_steps += 1;
            } else if token == self.blank_id || emitted == self.max_tokens_per_step {
                if token == self.blank_id {
                    blank_steps += 1;
                } else {
                    capped_steps += 1;
                }
                t += 1;
                emitted = 0;
            } else {
                zero_step_emits += 1;
            }

            if last_slow_progress.elapsed() >= Duration::from_secs(5) {
                log::warn!(
                    "[stt][transducer] decode_slow_progress model='{}' kind={:?} elapsed_ms={} frame={} frames={} tokens={} iterations={} zero_step_emits={} positive_steps={} blank_steps={} capped_steps={}",
                    self.model_name,
                    self.kind,
                    decode_started.elapsed().as_millis(),
                    t,
                    t_len,
                    tokens.len(),
                    iterations,
                    zero_step_emits,
                    positive_steps,
                    blank_steps,
                    capped_steps
                );
                last_slow_progress = Instant::now();
            }
        }

        let text = self.render(&tokens);
        let segments = opts
            .return_timestamps
            .then(|| self.token_segments(&tokens, &frames, t_len, audio.len()));
        if std::env::var("WINSTT_TRANSDUCER_PROFILE").is_ok() {
            let dec_ms = decode_started.elapsed().as_secs_f64() * 1000.0;
            eprintln!(
                "[transducer-profile] enc={:.1}ms dec={:.1}ms ({} joint calls, {:.2}ms/call) frames={} tokens={} total={:.1}ms",
                encode_started.elapsed().as_secs_f64() * 1000.0 - dec_ms,
                dec_ms,
                iterations,
                dec_ms / iterations.max(1) as f64,
                t_len,
                tokens.len(),
                total_started.elapsed().as_secs_f64() * 1000.0,
            );
        }
        log::debug!(
            "[stt][transducer] decode_complete model='{}' kind={:?} elapsed_ms={} frames={} tokens={} text_chars={} iterations={} zero_step_emits={} positive_steps={} blank_steps={} capped_steps={} total_ms={}",
            self.model_name,
            self.kind,
            decode_started.elapsed().as_millis(),
            t_len,
            tokens.len(),
            text.chars().count(),
            iterations,
            zero_step_emits,
            positive_steps,
            blank_steps,
            capped_steps,
            total_started.elapsed().as_millis()
        );
        Ok(Transcription {
            text,
            segments,
            words: None,
        })
    }
}
