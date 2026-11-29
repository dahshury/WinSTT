// About metadata. No manager.
//
// The settings About panel calls:
//   about_get_app_info  -> AboutAppInfo { version, frameworkVersion, webview2Version, copyright }
//
// The renderer consumes the public app version + copyright and ignores the
// implementation-version fields.
//
// The two version rows surface the Tauri framework version and the embedded WebView
// (WebView2 / WKWebView / WebKitGTK) version. Both fall back to "—" in the UI when empty, so an
// unavailable WebView probe degrades cleanly.

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::AppHandle;

/// © string shown under the WinSTT product name.
const COPYRIGHT: &str = "© 2024-2026 WinSTT contributors";

/// App metadata returned to the renderer. The About panel only displays the
/// product version and copyright; framework/runtime versions remain available
/// to native callers and generated bindings.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AboutAppInfo {
    pub version: String,
    /// Desktop-framework version — the Tauri framework version.
    pub framework_version: String,
    /// Embedded-WebView version (WebView2 on Windows).
    pub webview2_version: String,
    pub copyright: String,
}

/// Best-effort embedded-WebView version (WebView2 on Windows, WKWebView on
/// macOS, WebKitGTK on Linux). Returns an empty string if the probe fails so the
/// UI shows "—" rather than erroring.
fn webview_version() -> String {
    tauri::webview_version().unwrap_or_default()
}

/// `about_get_app_info` — app metadata for About/native surfaces.
#[tauri::command]
#[specta::specta]
pub fn about_get_app_info(app: AppHandle) -> AboutAppInfo {
    AboutAppInfo {
        version: app.package_info().version.to_string(),
        framework_version: tauri::VERSION.to_string(),
        webview2_version: webview_version(),
        copyright: COPYRIGHT.to_string(),
    }
}
