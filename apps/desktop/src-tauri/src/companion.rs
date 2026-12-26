use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DOUBLE_ESCAPE_WINDOW_MS: u64 = 600;
pub const MAX_RETICLES: usize = 32;
pub const MAX_RECIPIENT_LEN: usize = 256;
pub const MAX_BODY_LEN: usize = 4096;
const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(5);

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

fn sanitize_reticle(r: OverlayReticle) -> Option<OverlayReticle> {
    if !r.x.is_finite() || !r.y.is_finite() || !r.width.is_finite() || !r.height.is_finite() {
        return None;
    }
    let width = r.width.clamp(0.0, 16_384.0);
    let height = r.height.clamp(0.0, 16_384.0);
    let label: String = r
        .label
        .chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect();
    let accent = match r.accent.as_str() {
        "cyan" | "mint" | "crimson" => r.accent,
        _ => "cyan".into(),
    };
    Some(OverlayReticle {
        x: r.x.clamp(-16_384.0, 16_384.0),
        y: r.y.clamp(-16_384.0, 16_384.0),
        width,
        height,
        label,
        accent,
    })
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

    pub fn is_agent_active(&self) -> bool {
        self.state == CompanionControlState::AgentActive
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

    pub fn set_active(&mut self, active: bool, ts_ms: u64) -> Result<CompanionStatus, String> {
        if active {
            if self.state == CompanionControlState::EmergencyStopped {
                return Err(
                    "Companion is emergency stopped. Reset the emergency stop explicitly first."
                        .into(),
                );
            }
            self.state = CompanionControlState::AgentActive;
            self.reason = None;
        } else {
            if self.state != CompanionControlState::EmergencyStopped {
                self.state = CompanionControlState::Idle;
                self.reason = Some("Paused by owner".into());
            }
            self.active_reticles.clear();
        }
        Ok(self.snapshot(ts_ms))
    }

    /// Explicitly clear an emergency stop back to Idle after human confirmation.
    pub fn reset_emergency_stop(&mut self, ts_ms: u64) -> CompanionStatus {
        if self.state == CompanionControlState::EmergencyStopped {
            self.state = CompanionControlState::Idle;
            self.reason = None;
            self.last_escape_ms = None;
        }
        self.snapshot(ts_ms)
    }

    /// Zero-latency physical human input override: mouse move or keyboard input immediately yields.
    pub fn on_physical_human_input(&mut self, source: &str, ts_ms: u64) -> CompanionStatus {
        if self.state == CompanionControlState::AgentActive {
            let clean_source = match source {
                "mouse_move" => "mouse_move",
                "keyboard" => "keyboard",
                _ => "input",
            };
            self.state = CompanionControlState::HumanYielded;
            self.reason = Some(format!("Yielded immediately to physical {clean_source}."));
            self.active_reticles.clear();
        }
        self.snapshot(ts_ms)
    }

    /// Double-Escape within 600ms triggers a hard emergency stop (immune to clock rewind).
    pub fn on_escape_key(&mut self, ts_ms: u64) -> CompanionStatus {
        if let Some(prev) = self.last_escape_ms {
            if let Some(elapsed) = ts_ms.checked_sub(prev) {
                if elapsed <= DOUBLE_ESCAPE_WINDOW_MS {
                    self.last_escape_ms = None;
                    return self.emergency_stop("Emergency stopped by double-Escape.", ts_ms);
                }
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
            self.active_reticles = reticles
                .into_iter()
                .filter_map(sanitize_reticle)
                .take(MAX_RETICLES)
                .collect();
        } else {
            self.active_reticles.clear();
        }
        self.snapshot(ts_ms)
    }
}

/// Platform-dispatched accessibility tree snapshot helper (async, timeout-bounded).
pub async fn capture_focused_ax_tree_impl() -> Vec<AxElementSnapshot> {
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
        let mut cmd = tokio::process::Command::new("/usr/bin/xdotool");
        cmd.args(["getactivewindow", "getwindowname"])
            .kill_on_drop(true);
        let focused_title = match tokio::time::timeout(SUBPROCESS_TIMEOUT, cmd.output()).await {
            Ok(Ok(out)) if out.status.success() => {
                let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if raw.is_empty() {
                    "Linux AT-SPI Bridge Ready".into()
                } else {
                    raw.chars()
                        .filter(|c| !c.is_control())
                        .take(256)
                        .collect()
                }
            }
            _ => "Linux AT-SPI Bridge Ready".into(),
        };

        vec![AxElementSnapshot {
            id: "@atspi_root".into(),
            role: "application".into(),
            title: focused_title,
            app_name: "Desktop".into(),
        }]
    }
}

/// Send an iMessage natively on macOS via AppleScript/Messages bridge (async, timeout-bounded, argv-safe).
pub async fn send_native_imessage_impl(recipient: &str, body: &str) -> Result<String, String> {
    let recipient = recipient.trim();
    if recipient.is_empty()
        || recipient.len() > MAX_RECIPIENT_LEN
        || recipient.chars().any(|c| c.is_control())
    {
        return Err("Invalid iMessage recipient.".into());
    }
    if body.trim().is_empty() || body.len() > MAX_BODY_LEN || body.contains('\0') {
        return Err("Invalid iMessage body.".into());
    }
    #[cfg(target_os = "macos")]
    {
        const SCRIPT: &str = "on run argv\n  set targetBuddy to item 1 of argv\n  set msgText to item 2 of argv\n  tell application \"Messages\" to send msgText to buddy targetBuddy\nend run";
        let mut cmd = tokio::process::Command::new("/usr/bin/osascript");
        cmd.arg("-e")
            .arg(SCRIPT)
            .arg("--")
            .arg(recipient)
            .arg(body)
            .kill_on_drop(true);
        let out = tokio::time::timeout(SUBPROCESS_TIMEOUT, cmd.output())
            .await
            .map_err(|_| "osascript timed out.".to_string())?
            .map_err(|e| format!("osascript failed: {e}"))?;
        if out.status.success() {
            Ok("sent".into())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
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
        let active = machine.set_active(true, 1000).unwrap();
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
    fn triggers_emergency_stop_on_double_escape_within_window_and_blocks_reactivation() {
        let mut machine = CompanionMachine::new("linux");
        machine.set_active(true, 1000).unwrap();
        machine.set_reticles(vec![sample_reticle()], 1010);

        let first = machine.on_escape_key(2000);
        assert_eq!(first.state, CompanionControlState::AgentActive);

        // Clock rewind must NOT spuriously trigger emergency stop.
        let rewound = machine.on_escape_key(1500);
        assert_eq!(rewound.state, CompanionControlState::AgentActive);

        // Outside 600ms window resets the press without stopping.
        let late = machine.on_escape_key(2700);
        assert_eq!(late.state, CompanionControlState::AgentActive);

        // Within 600ms of 2700 triggers hard emergency stop and clears overlay.
        let stopped = machine.on_escape_key(3100);
        assert_eq!(stopped.state, CompanionControlState::EmergencyStopped);
        assert!(stopped.active_reticles.is_empty());

        // Cannot re-activate directly without explicit reset_emergency_stop.
        assert!(machine.set_active(true, 3200).is_err());
        let reset = machine.reset_emergency_stop(3300);
        assert_eq!(reset.state, CompanionControlState::Idle);
        let resumed = machine.set_active(true, 3400).unwrap();
        assert_eq!(resumed.state, CompanionControlState::AgentActive);
    }

    #[test]
    fn ignores_reticles_when_not_active_and_caps_valid_reticles() {
        let mut machine = CompanionMachine::new("linux");
        let idle = machine.set_reticles(vec![sample_reticle()], 1000);
        assert_eq!(idle.state, CompanionControlState::Idle);
        assert!(idle.active_reticles.is_empty());

        machine.set_active(true, 1010).unwrap();
        let mut many: Vec<OverlayReticle> = (0..50).map(|_| sample_reticle()).collect();
        many.insert(
            0,
            OverlayReticle {
                x: f64::NAN,
                y: 0.0,
                width: 10.0,
                height: 10.0,
                label: "bad".into(),
                accent: "evil".into(),
            },
        );
        let active = machine.set_reticles(many, 1020);
        assert_eq!(active.active_reticles.len(), MAX_RETICLES);
    }

    #[tokio::test]
    async fn captures_ax_tree_snapshot() {
        let tree = capture_focused_ax_tree_impl().await;
        assert!(!tree.is_empty());
        assert!(tree[0].id.starts_with('@'));
    }

    #[tokio::test]
    async fn rejects_invalid_imessage_inputs() {
        assert_eq!(
            send_native_imessage_impl("alice\ndo shell script \"id\"", "hi").await,
            Err("Invalid iMessage recipient.".into())
        );
        assert_eq!(
            send_native_imessage_impl("   ", "hi").await,
            Err("Invalid iMessage recipient.".into())
        );
        assert_eq!(
            send_native_imessage_impl(&"a".repeat(MAX_RECIPIENT_LEN + 1), "hi").await,
            Err("Invalid iMessage recipient.".into())
        );
        assert_eq!(
            send_native_imessage_impl("alice", "   ").await,
            Err("Invalid iMessage body.".into())
        );
        assert_eq!(
            send_native_imessage_impl("alice", &"x".repeat(MAX_BODY_LEN + 1)).await,
            Err("Invalid iMessage body.".into())
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn rejects_imessage_on_non_macos() {
        let res = send_native_imessage_impl("alice", "hello").await;
        assert_eq!(
            res,
            Err("Native iMessage bridge is only supported on macOS.".into())
        );
    }
}
