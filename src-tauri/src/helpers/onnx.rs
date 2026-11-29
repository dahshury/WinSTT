//! Small `ort` tensor helpers shared by the STT, TTS and encoder-dictionary engines.
//!
//! They return [`ort::Result`]; each engine maps the error into its own error type (and
//! adds its own context) at the call site.

use ndarray::ArrayD;
use ort::value::{DynValue, Tensor, ToShape};

/// An i64 tensor of `shape` over row-major `data`.
pub fn tensor_i64(shape: impl ToShape, data: Vec<i64>) -> ort::Result<Tensor<i64>> {
    Tensor::from_array((shape, data))
}

/// A zero-element KV-cache tensor (the first decode step's `past_key_values`). `shape`
/// carries a `0` on the sequence axis; `f16` picks the element type the graph expects.
pub fn empty_kv(shape: impl ToShape, f16: bool) -> ort::Result<DynValue> {
    Ok(if f16 {
        Tensor::from_array((shape, Vec::<half::f16>::new()))?.into_dyn()
    } else {
        Tensor::from_array((shape, Vec::<f32>::new()))?.into_dyn()
    })
}

/// Copy an f32 OR f16 output tensor into an owned f32 array (fp16 exports emit f16
/// outputs; callers want one code path). On a non-float tensor the f16 error is returned.
pub fn extract_f32(value: &DynValue) -> ort::Result<ArrayD<f32>> {
    if let Ok(view) = value.try_extract_array::<f32>() {
        return Ok(view.to_owned());
    }
    Ok(value.try_extract_array::<half::f16>()?.mapv(|v| v.to_f32()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tensor_i64_and_empty_kv_have_expected_shapes() {
        let t = tensor_i64([1usize, 3], vec![1, 2, 3]).unwrap();
        assert_eq!(&**t.shape(), &[1i64, 3]);

        let kv = empty_kv([1usize, 4, 0, 8], false).unwrap();
        let arr = extract_f32(&kv).unwrap();
        assert_eq!(arr.shape(), &[1, 4, 0, 8]);

        let kv16 = empty_kv([1usize, 2, 0, 4], true).unwrap();
        assert_eq!(extract_f32(&kv16).unwrap().shape(), &[1, 2, 0, 4]);
    }

    #[test]
    fn extract_f32_widens_f16() {
        let t = Tensor::from_array((
            [2usize],
            vec![half::f16::from_f32(1.5), half::f16::from_f32(-2.0)],
        ))
        .unwrap()
        .into_dyn();
        assert_eq!(extract_f32(&t).unwrap().as_slice().unwrap(), &[1.5, -2.0]);
    }
}
