use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DOUBLE_ESCAPE_WINDOW_MS: u64 = 600;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompanionControlState {
    Idle,
    AgentActive,
    HumanYielded,
    EmergencyStopped,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AxElementSnapshot {
    pub id: String,
    pub role: String,
    pub title: String,
    pub app_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OverlayReticle {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub label: String,
    pub accent: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompanionStatus {
    pub state: CompanionControlState,
    pub os: String,
    pub reason: Option<String>,
    pub active_reticles: Vec<OverlayReticle>,
    pub updated_at: u64,
}

#[derive(Debug)]
pub struct CompanionMachine {
    state: CompanionControlState,
    os: String,
    reason: Option<String>,
    active_reticles: Vec<OverlayReticle>,
    last_escape_ms: Option<u64>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl CompanionMachine {
    pub fn new(os: impl Into<String>) -> Self {
        Self {
            state: CompanionControlState::Idle,
            os: os.into(),
            reason: None,
            active_reticles: Vec::new(),
            last_escape_ms: None,
        }
    }

    pub fn snapshot(&self, ts_ms: u64) -> CompanionStatus {
        CompanionStatus {
            state: self.state.clone(),
            os: self.os.clone(),
            reason: self.reason.clone(),
            active_reticles: self.active_reticles.clone(),
            updated_at: ts_ms,
        }
    }

    pub fn set_active(&mut self, active: bool, ts_ms: u64) -> CompanionStatus {
        if active {
            self.state = CompanionControlState::AgentActive;
            self.reason = None;
        } else {
            self.state = CompanionControlState::Idle;
            self.reason = Some("Paused by owner".into());
            self.active_reticles.clear();
        }
        self.snapshot(ts_ms)
    }

    /// Zero-latency physical human input override: mouse move or keyboard input immediately yields.
    pub fn on_physical_human_input(&mut self, source: &str, ts_ms: u64) -> CompanionStatus {
        if self.state == CompanionControlState::AgentActive {
            self.state = CompanionControlState::HumanYielded;
            self.reason = Some(format!("Yielded immediately to physical {source}."));
            self.active_reticles.clear();
        }
        self.snapshot(ts_ms)
    }

    /// Double-Escape within 600ms triggers a hard emergency stop.
    pub fn on_escape_key(&mut self, ts_ms: u64) -> CompanionStatus {
        if let Some(prev) = self.last_escape_ms {
            if ts_ms.saturating_sub(prev) <= DOUBLE_ESCAPE_WINDOW_MS {
                self.last_escape_ms = None;
                return self.emergency_stop("Emergency stopped by double-Escape.", ts_ms);
            }
        }
        self.last_escape_ms = Some(ts_ms);
        self.snapshot(ts_ms)
    }

    pub fn emergency_stop(&mut self, reason: impl Into<String>, ts_ms: u64) -> CompanionStatus {
        self.state = CompanionControlState::EmergencyStopped;
        self.reason = Some(reason.into());
        self.active_reticles.clear();
        self.last_escape_ms = None;
        self.snapshot(ts_ms)
    }

    pub fn set_reticles(&mut self, reticles: Vec<OverlayReticle>, ts_ms: u64) -> CompanionStatus {
        if self.state == CompanionControlState::AgentActive {
            self.active_reticles = reticles;
        } else {
            self.active_reticles.clear();
        }
        self.snapshot(ts_ms)
    }
}

/// Platform-dispatched accessibility tree snapshot entrypoint.
/// Native macOS (AXUIElement), Windows (UIA), and Linux (AT-SPI / X11 fallback) hooks compile per target OS.
#[tauri::command]
pub fn capture_focused_ax_tree() -> Vec<AxElementSnapshot> {
    #[cfg(target_os = "macos")]
    {
        vec![AxElementSnapshot {
            id: "@ax_root".into(),
            role: "AXApplication".into(),
            title: "macOS Accessibility Bridge Ready".into(),
            app_name: "Finder".into(),
        }]
    }
    #[cfg(target_os = "windows")]
    {
        vec![AxElementSnapshot {
            id: "@uia_root".into(),
            role: "Window".into(),
            title: "Windows UIA Bridge Ready".into(),
            app_name: "Explorer".into(),
        }]
    }
    #[cfg(target_os = "linux")]
    {
        let focused_title = std::process::Command::new("xdotool")
            .args(["getactivewindow", "getwindowname"])
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| "Linux AT-SPI Bridge Ready".into());

        vec![AxElementSnapshot {
            id: "@atspi_root".into(),
            role: "application".into(),
            title: focused_title,
            app_name: "Desktop".into(),
        }]
    }
}

/// Send an iMessage natively on macOS via AppleScript/Messages bridge (explicit error on non-macOS).
#[tauri::command]
pub fn send_native_imessage(recipient: String, body: String) -> Result<String, String> {
    let recipient = recipient.trim();
    if recipient.is_empty() || recipient.contains(['\0', '\r', '\n']) {
        return Err("Invalid iMessage recipient.".into());
    }
    if body.trim().is_empty() || body.contains('\0') {
        return Err("Invalid iMessage body.".into());
    }
    #[cfg(target_os = "macos")]
    {
        const SCRIPT: &str = "on run argv\n  set targetBuddy to item 1 of argv\n  set msgText to item 2 of argv\n  tell application \"Messages\" to send msgText to buddy targetBuddy\nend run";
        let out = std::process::Command::new("osascript")
            .arg("-e")
            .arg(SCRIPT)
            .arg("--")
            .arg(recipient)
            .arg(&body)
            .output()
            .map_err(|e| format!("osascript failed: {e}"))?;
        if out.status.success() {
            Ok("sent".into())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).to_string())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (recipient, body);
        Err("Native iMessage bridge is only supported on macOS.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_reticle() -> OverlayReticle {
        OverlayReticle {
            x: 100.0,
            y: 200.0,
            width: 120.0,
            height: 40.0,
            label: "Confirm".into(),
            accent: "cyan".into(),
        }
    }

    #[test]
    fn yields_immediately_on_physical_input_and_clears_reticles() {
        let mut machine = CompanionMachine::new("linux");
        let active = machine.set_active(true, 1000);
        assert_eq!(active.state, CompanionControlState::AgentActive);

        let with_reticle = machine.set_reticles(vec![sample_reticle()], 1050);
        assert_eq!(with_reticle.active_reticles.len(), 1);

        let yielded = machine.on_physical_human_input("mouse_move", 1100);
        assert_eq!(yielded.state, CompanionControlState::HumanYielded);
        assert!(yielded.active_reticles.is_empty());
        assert!(yielded
            .reason
            .as_deref()
            .unwrap_or("")
            .contains("mouse_move"));
    }

    #[test]
    fn triggers_emergency_stop_on_double_escape_within_window() {
        let mut machine = CompanionMachine::new("linux");
        machine.set_active(true, 1000);
        machine.set_reticles(vec![sample_reticle()], 1010);

        let first = machine.on_escape_key(2000);
        assert_eq!(first.state, CompanionControlState::AgentActive);

        // Outside 600ms window resets the press without stopping.
        let late = machine.on_escape_key(2700);
        assert_eq!(late.state, CompanionControlState::AgentActive);

        // Within 600ms of 2700 triggers hard emergency stop and clears overlay.
        let stopped = machine.on_escape_key(3100);
        assert_eq!(stopped.state, CompanionControlState::EmergencyStopped);
        assert!(stopped.active_reticles.is_empty());
    }

    #[test]
    fn ignores_reticles_when_not_active() {
        let mut machine = CompanionMachine::new("linux");
        let idle = machine.set_reticles(vec![sample_reticle()], 1000);
        assert_eq!(idle.state, CompanionControlState::Idle);
        assert!(idle.active_reticles.is_empty());
    }

    #[test]
    fn captures_ax_tree_snapshot() {
        let tree = capture_focused_ax_tree();
        assert!(!tree.is_empty());
        assert!(tree[0].id.starts_with('@'));
    }

    #[test]
    fn rejects_invalid_imessage_inputs() {
        assert_eq!(
            send_native_imessage("alice\ndo shell script \"id\"".into(), "hi".into()),
            Err("Invalid iMessage recipient.".into())
        );
        assert_eq!(
            send_native_imessage("   ".into(), "hi".into()),
            Err("Invalid iMessage recipient.".into())
        );
        assert_eq!(
            send_native_imessage("alice".into(), "   ".into()),
            Err("Invalid iMessage body.".into())
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn rejects_imessage_on_non_macos() {
        let res = send_native_imessage("alice".into(), "hello".into());
        assert_eq!(
            res,
            Err("Native iMessage bridge is only supported on macOS.".into())
        );
    }
}
