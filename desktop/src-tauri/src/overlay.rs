use tauri::{AppHandle, LogicalSize, Manager, Size, State, Url, WebviewUrl, WebviewWindowBuilder};

use crate::backend::BackendState;

pub const OVERLAY_LABEL: &str = "overlay";

pub fn toggle_overlay_window(app: &AppHandle, state: &BackendState) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let visible = win.is_visible().unwrap_or(false);
        if visible {
            let _ = win.hide();
            return Ok(false);
        } else {
            let _ = win.show();
            let _ = win.set_always_on_top(true);
            return Ok(true);
        }
    }

    let port = state
        .port()
        .ok_or_else(|| "Backend is still starting up.".to_string())?;
    let url = Url::parse(&format!("http://127.0.0.1:{port}/overlay?native=1"))
        .map_err(|e| format!("Invalid overlay URL: {e}"))?;

    let shim_script = r#"
(function() {
  if (window.pywebview && window.pywebview.api) return;
  const invoke = (cmd, args) =>
    window.__TAURI_INTERNALS__ ? window.__TAURI_INTERNALS__.invoke(cmd, args || {}) : Promise.resolve();
  const sizes = { mini: [340, 38], compare: [430, 460], drawer: [450, 660] };
  window.pywebview = {
    api: {
      set_mode: (mode) => {
        const s = sizes[mode] || sizes.mini;
        return invoke("resize_overlay", { width: s[0], height: s[1] });
      },
      set_click_through: (enabled) => invoke("set_overlay_clickthrough", { ignore: !!enabled }),
      hide_overlay: () => invoke("toggle_overlay"),
      close_overlay: () => invoke("toggle_overlay"),
      get_hotkey: () => Promise.resolve({ ok: true, hotkey: { vk: 79, mods: 5, label: "Alt+Shift+O" } }),
    }
  };
  document.addEventListener("mousedown", (e) => {
    if (e.button === 0 && e.target && e.target.closest && e.target.closest(".pywebview-drag-region")) {
      if (!e.target.closest("button,input,select,textarea,a")) {
        invoke("plugin:window|start_dragging").catch(() => {});
      }
    }
  }, true);
  window.dispatchEvent(new Event("pywebviewready"));
})();
"#;

    let mut builder = WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::External(url))
        .title("Path of Assistant Overlay")
        .inner_size(340.0, 38.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .focused(false)
        .initialization_script(shim_script);

    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let size = monitor.size();
        let logical_w = size.width as f64 / scale;
        let x = (logical_w - 340.0 - 24.0).max(0.0);
        builder = builder.position(x, 24.0);
    }

    builder
        .build()
        .map_err(|e| format!("Could not create overlay window: {e}"))?;
    Ok(true)
}

#[tauri::command]
pub fn toggle_overlay(app: AppHandle, state: State<'_, BackendState>) -> Result<bool, String> {
    toggle_overlay_window(&app, &state)
}

#[tauri::command]
pub fn set_overlay_clickthrough(app: AppHandle, ignore: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        win.set_ignore_cursor_events(ignore)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn resize_overlay(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let w = width.clamp(220.0, 900.0);
        let h = height.clamp(32.0, 1000.0);
        win.set_size(Size::Logical(LogicalSize::new(w, h)))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn get_backend_port(state: State<'_, BackendState>) -> Option<u16> {
    state.port()
}
