#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod crafting;
mod economy;
mod gems;
mod item_parser;
mod overlay;
mod passive_tree;
mod proxy;

use backend::BackendState;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, Url, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

fn focus_main(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn escape_js_string(input: &str) -> String {
    serde_json::to_string(input).unwrap_or_else(|_| "\"Unknown error\"".to_string())
}

fn main() {
    let backend_state = BackendState::default();
    let backend_for_exit = backend_state.clone();

    let app = tauri::Builder::default()
        .manage(backend_state)
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main(app);
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let toggle_sc = Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyO);
                    if shortcut == &toggle_sc {
                        let state = app.state::<BackendState>();
                        let _ = overlay::toggle_overlay_window(app, &state);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            overlay::toggle_overlay,
            overlay::set_overlay_clickthrough,
            overlay::resize_overlay,
            overlay::get_backend_port,
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            // Register global shortcut (Alt+Shift+O) to toggle native overlay — never panic if busy.
            let toggle_sc = Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyO);
            if let Err(err) = app.global_shortcut().register(toggle_sc) {
                eprintln!("[tauri] Could not register Alt+Shift+O shortcut: {err}");
            }

            // Build native system tray menu
            let open_item = MenuItem::with_id(app, "open", "Open Path of Assistant", true, None::<&str>)?;
            let overlay_item = MenuItem::with_id(app, "overlay", "Toggle Overlay (Alt+Shift+O)", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &overlay_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Path of Assistant")
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => focus_main(app),
                    "overlay" => {
                        let state = app.state::<BackendState>();
                        let _ = overlay::toggle_overlay_window(app, &state);
                    }
                    "quit" => {
                        let state = app.state::<BackendState>();
                        state.shutdown();
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        focus_main(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            // Boot or attach to the Python backend off the UI thread, then navigate from splash.
            let state = app.state::<BackendState>().inner().clone();
            std::thread::spawn(move || match backend::ensure_started(&state) {
                Ok(port) => {
                    if let Some(win) = handle.get_webview_window("main") {
                        if let Ok(url) = Url::parse(&format!("http://127.0.0.1:{port}/")) {
                            let _ = win.navigate(url);
                        }
                    }
                }
                Err(msg) => {
                    if let Some(win) = handle.get_webview_window("main") {
                        let js = format!("window.__setSplashError && window.__setSplashError({});", escape_js_string(&msg));
                        let _ = win.eval(&js);
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { .. } = event {
                    let app = window.app_handle();
                    let state = app.state::<BackendState>();
                    state.shutdown();
                    app.exit(0);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Path of Assistant");

    app.run(move |_app, event| {
        if let RunEvent::Exit = event {
            backend_for_exit.shutdown();
        }
    });
}
