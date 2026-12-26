#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod companion;

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::State;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompanionControlState {
    Idle,
    AgentActive,
    HumanYielded,
    EmergencyStopped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanionStatus {
    pub state: CompanionControlState,
    pub os: String,
    pub reason: Option<String>,
}

struct CompanionGuard(Mutex<CompanionStatus>);

#[tauri::command]
fn companion_status(guard: State<'_, CompanionGuard>) -> CompanionStatus {
    guard.0.lock().unwrap().clone()
}

#[tauri::command]
fn companion_set_active(guard: State<'_, CompanionGuard>, active: bool) -> CompanionStatus {
    let mut st = guard.0.lock().unwrap();
    if active {
        st.state = CompanionControlState::AgentActive;
        st.reason = None;
    } else {
        st.state = CompanionControlState::Idle;
        st.reason = Some("Paused by owner".into());
    }
    st.clone()
}

#[tauri::command]
fn companion_emergency_stop(guard: State<'_, CompanionGuard>) -> CompanionStatus {
    let mut st = guard.0.lock().unwrap();
    st.state = CompanionControlState::EmergencyStopped;
    st.reason = Some("Emergency stop (Esc x2)".into());
    st.clone()
}

fn main() {
    let initial = CompanionStatus {
        state: CompanionControlState::Idle,
        os: std::env::consts::OS.to_string(),
        reason: None,
    };

    tauri::Builder::default()
        .manage(CompanionGuard(Mutex::new(initial)))
        .invoke_handler(tauri::generate_handler![
            companion_status,
            companion_set_active,
            companion_emergency_stop,
            companion::capture_focused_ax_tree,
            companion::send_native_imessage
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nyx Sovereign OS desktop");
}
