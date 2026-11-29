//! Route-layer adapter for the STT model lifecycle registry
//! (`crate::winstt::model_lifecycle`, which the download manager and swap controller drive).

use crate::winstt::model_lifecycle::{SttModelLifecycleSnapshot, snapshots};

#[tauri::command]
#[specta::specta]
pub fn stt_model_lifecycle_snapshots() -> Vec<SttModelLifecycleSnapshot> {
    snapshots()
}
