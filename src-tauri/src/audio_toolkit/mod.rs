pub mod audio;
pub mod constants;
pub mod utils;
pub mod vad;

pub use audio::{
    AudioRecorder, AudioRecorderError, CapturedAudio, CpalDeviceInfo, RealtimeAudioProgress,
    encode_wav_bytes, is_microphone_access_denied, is_no_input_device_error, list_input_devices,
    list_output_devices, read_wav_samples, resample_mono, samples_to_ms, save_wav_file,
    save_wav_file_with_spec, verify_wav_file, wav_duration_ms,
};
pub use utils::get_cpal_host;
pub use vad::{SileroVad, SpeechLabel, VoiceActivityDetector};
