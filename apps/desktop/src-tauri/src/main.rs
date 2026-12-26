#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod companion;

use companion::{
    capture_focused_ax_tree_impl, now_ms, send_native_imessage_impl, AxElementSnapshot,
    CompanionMachine, CompanionStatus, OverlayReticle,
};
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, State, WebviewWindow, WindowEvent,
};

struct CompanionGuard(Mutex<CompanionMachine>);

impl CompanionGuard {
    fn lock(&self) -> std::sync::MutexGuard<'_, CompanionMachine> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn require_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("This command is only permitted from the main window.".into())
    }
}

fn sync_overlay_window(app: &AppHandle, status: &CompanionStatus) {
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.set_ignore_cursor_events(true);
        if status.active_reticles.is_empty() {
            let _ = overlay.hide();
        } else {
            let _ = overlay.show();
        }
    }
}

#[tauri::command]
fn companion_status(guard: State<'_, CompanionGuard>) -> CompanionStatus {
    guard.lock().snapshot(now_ms())
}

#[tauri::command]
fn companion_set_active(
    app: AppHandle,
    window: WebviewWindow,
    guard: State<'_, CompanionGuard>,
    active: bool,
) -> Result<CompanionStatus, String> {
    require_main_window(&window)?;
    let status = guard.lock().set_active(active, now_ms())?;
    sync_overlay_window(&app, &status);
    Ok(status)
}

#[tauri::command]
fn companion_reset_emergency_stop(
    app: AppHandle,
    window: WebviewWindow,
    guard: State<'_, CompanionGuard>,
) -> Result<CompanionStatus, String> {
    require_main_window(&window)?;
    let status = guard.lock().reset_emergency_stop(now_ms());
    sync_overlay_window(&app, &status);
    Ok(status)
}

#[tauri::command]
fn companion_human_yield(
    app: AppHandle,
    window: WebviewWindow,
    guard: State<'_, CompanionGuard>,
    source: String,
) -> Result<CompanionStatus, String> {
    require_main_window(&window)?;
    let status = guard.lock().on_physical_human_input(&source, now_ms());
    sync_overlay_window(&app, &status);
    Ok(status)
}

#[tauri::command]
fn companion_on_escape(
    app: AppHandle,
    window: WebviewWindow,
    guard: State<'_, CompanionGuard>,
) -> Result<CompanionStatus, String> {
    require_main_window(&window)?;
    let status = guard.lock().on_escape_key(now_ms());
    sync_overlay_window(&app, &status);
    Ok(status)
}

#[tauri::command]
fn companion_emergency_stop(
    app: AppHandle,
    window: WebviewWindow,
    guard: State<'_, CompanionGuard>,
) -> Result<CompanionStatus, String> {
    require_main_window(&window)?;
    let status = guard
        .lock()
        .emergency_stop("Emergency stop (Esc x2)", now_ms());
    sync_overlay_window(&app, &status);
    Ok(status)
}

#[tauri::command]
fn companion_set_reticles(
    app: AppHandle,
    window: WebviewWindow,
    guard: State<'_, CompanionGuard>,
    reticles: Vec<OverlayReticle>,
) -> Result<CompanionStatus, String> {
    require_main_window(&window)?;
    let status = guard.lock().set_reticles(reticles, now_ms());
    sync_overlay_window(&app, &status);
    Ok(status)
}

#[tauri::command]
async fn capture_focused_ax_tree(
    window: WebviewWindow,
    guard: State<'_, CompanionGuard>,
) -> Result<Vec<AxElementSnapshot>, String> {
    require_main_window(&window)?;
    if !guard.lock().is_agent_active() {
        return Err("Companion accessibility bridge requires an active agent session.".into());
    }
    Ok(capture_focused_ax_tree_impl().await)
}

#[tauri::command]
async fn send_native_imessage(
    window: WebviewWindow,
    guard: State<'_, CompanionGuard>,
    recipient: String,
    body: String,
) -> Result<String, String> {
    require_main_window(&window)?;
    if !guard.lock().is_agent_active() {
        return Err("Native iMessage bridge requires an active companion session.".into());
    }
    send_native_imessage_impl(&recipient, &body).await
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        let focused = window.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = window.hide();
        } else {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn main() {
    tauri::Builder::default()
        .manage(CompanionGuard(Mutex::new(CompanionMachine::new(
            std::env::consts::OS,
        ))))
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Show / Hide Nyx", true, None::<&str>)?;
            let stop_item = MenuItem::with_id(
                app,
                "stop_companion",
                "Emergency Stop Companion",
                true,
                None::<&str>,
            )?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit Nyx", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &stop_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("nyx-tray")
                .menu(&menu)
                .tooltip("Nyx Sovereign OS")
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => toggle_main_window(app),
                    "stop_companion" => {
                        let guard = app.state::<CompanionGuard>();
                        let status = guard
                            .lock()
                            .emergency_stop("Emergency stop from tray", now_ms());
                        sync_overlay_window(app, &status);
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let has_tray = tray_builder.build(app).is_ok();

            if let Some(overlay) = app.get_webview_window("overlay") {
                let _ = overlay.set_ignore_cursor_events(true);
                let overlay_handle = overlay.clone();
                overlay.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = overlay_handle.hide();
                    }
                });
            }

            if has_tray {
                if let Some(main_win) = app.get_webview_window("main") {
                    let win_handle = main_win.clone();
                    main_win.on_window_event(move |event| {
                        if let WindowEvent::CloseRequested { api, .. } = event {
                            api.prevent_close();
                            let _ = win_handle.hide();
                        }
                    });
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            companion_status,
            companion_set_active,
            companion_reset_emergency_stop,
            companion_human_yield,
            companion_on_escape,
            companion_emergency_stop,
            companion_set_reticles,
            capture_focused_ax_tree,
            send_native_imessage
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nyx Sovereign OS desktop");
}
