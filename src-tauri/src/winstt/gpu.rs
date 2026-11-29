// GPU adapter discovery (DXGI on Windows). Shared by the `gpu_info` command, the
// fit assessment snapshot and the STT load path's VRAM-aware auto-quant choice.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use specta::Type;

/// One GPU as the renderer's `GpuInfo` rows expect. The `gpu_info` command powers the model
/// picker / quality settings GPU chip. Enumerate adapters via DXGI; empty list = "no GPU detected".
#[derive(Clone, Debug, Serialize, Deserialize, Type, Default)]
pub struct GpuInfoEntry {
    pub name: String,
    pub total_vram_bytes: u64,
}

/// Enumerate physical GPU adapters via DXGI (skips the Microsoft Basic Render Driver / WARP
/// software adapter). The single shipped binary already registers the DirectML EP on Windows; this
/// just tells the UI (and VRAM fitness) whether a real GPU is present so the device choice is
/// correct out of the box. Empty on non-Windows or if the DXGI factory can't be created.
pub(crate) fn enumerate_gpus() -> Vec<GpuInfoEntry> {
    #[cfg(windows)]
    {
        use windows::Win32::Graphics::Dxgi::{
            CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, IDXGIFactory1,
        };
        let mut gpus = Vec::new();
        // SAFETY: DXGI factory and adapter interfaces are used only inside this enumeration
        // block, and each fallible COM call is checked before its result is read.
        unsafe {
            let factory: IDXGIFactory1 = match CreateDXGIFactory1() {
                Ok(f) => f,
                Err(_) => return gpus,
            };
            let mut idx = 0u32;
            while let Ok(adapter) = factory.EnumAdapters1(idx) {
                idx += 1;
                let desc = match adapter.GetDesc1() {
                    Ok(d) => d,
                    Err(_) => continue,
                };
                // Skip the software/WARP adapter (Microsoft Basic Render Driver).
                if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                    continue;
                }
                let end = desc
                    .Description
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(desc.Description.len());
                let name = String::from_utf16_lossy(&desc.Description[..end]);
                if name.trim().is_empty() {
                    continue;
                }
                let total_vram_bytes = desc.DedicatedVideoMemory as u64;
                // Optimus / virtual-display drivers (e.g. spacedesk) can surface ONE physical GPU
                // as two DXGI adapters. Dedupe by (name, vram) so the device picker lists one
                // entry per real GPU instead of "NVIDIA … ×2".
                if gpus.iter().any(|g: &GpuInfoEntry| {
                    g.name == name && g.total_vram_bytes == total_vram_bytes
                }) {
                    continue;
                }
                gpus.push(GpuInfoEntry {
                    name,
                    total_vram_bytes,
                });
            }
        }
        gpus
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// The largest detected GPU's total VRAM in bytes (0 if no GPU / non-Windows). The load-path
/// RAM/VRAM-aware auto-quant selector (`stt::fit_aware_auto_quant`) uses this to size the DirectML
/// budget. DXGI exposes only the static dedicated cap (not live free VRAM), which is the right
/// "can this model fit" upper bound for the auto choice.
pub(crate) fn detected_max_vram_bytes() -> u64 {
    static MAX_VRAM_BYTES: OnceLock<u64> = OnceLock::new();
    *MAX_VRAM_BYTES.get_or_init(|| {
        enumerate_gpus()
            .iter()
            .map(|g| g.total_vram_bytes)
            .max()
            .unwrap_or(0)
    })
}
