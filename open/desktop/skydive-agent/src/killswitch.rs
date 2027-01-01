//! Esc pressed twice within 400 ms stops everything, whichever window has the focus (P7).

use crate::evdev::Keyboards;
use crate::sys::{now_ms, wait_readable, PollFd, RawTerminal, POLLIN};
use crate::x11::{KeySource, Listener, OWN_ESCAPES};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

const DOUBLE_ESC_WINDOW_MS: u64 = 400;

/// Deterministic Esc x2 detector.
#[derive(Debug, Default)]
pub struct DoubleEscapeDetector {
    last_esc_ms: Option<u64>,
}

impl DoubleEscapeDetector {
    pub fn record_key(&mut self, is_escape: bool, now_ms: u64) -> bool {
        if !is_escape {
            self.last_esc_ms = None;
            return false;
        }
        if let Some(prev) = self.last_esc_ms {
            if now_ms >= prev && now_ms - prev <= DOUBLE_ESC_WINDOW_MS {
                self.last_esc_ms = None;
                return true;
            }
        }
        self.last_esc_ms = Some(now_ms);
        false
    }
}

/// Which desktop this process may act on. Chosen once, so that an unset WAYLAND_DISPLAY can never lead
/// a helper program to some other session.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Session {
    X11,
    Wayland,
    None,
}

impl Session {
    pub fn detect() -> Session {
        let set = |k: &str| std::env::var(k).is_ok_and(|v| !v.is_empty());
        if set("WAYLAND_DISPLAY") {
            Session::Wayland
        } else if set("DISPLAY") {
            Session::X11
        } else {
            Session::None
        }
    }
}

#[derive(Default)]
pub struct State {
    /// Set once by the kill switch and never cleared: this run is over.
    pub halted: AtomicBool,
    /// The listener ended unexpectedly; control must stop.
    pub lost: Mutex<Option<String>>,
    echo: AtomicBool,
}

impl State {
    pub fn halted(&self) -> bool {
        self.halted.load(Ordering::SeqCst)
    }

    fn key(&self, det: &mut DoubleEscapeDetector, esc: bool, ms: u64) {
        if det.record_key(esc, ms) {
            self.halted.store(true, Ordering::SeqCst);
        }
    }

    fn x11_key(&self, det: &mut DoubleEscapeDetector, src: KeySource, esc: bool, ms: u64) {
        if let KeySource::Synthetic = src {
            self.echo.store(true, Ordering::SeqCst);
            if !esc {
                return; // our own typing between two presses must not disarm the switch
            }
            // Only listener threads subtract, and only one of them runs.
            if OWN_ESCAPES.load(Ordering::SeqCst) > 0 {
                OWN_ESCAPES.fetch_sub(1, Ordering::SeqCst);
                return;
            }
        }
        self.key(det, esc, ms);
    }
}

pub struct KillSwitch {
    pub name: &'static str,
    /// Sees keys in every window. Without that, control is refused.
    pub global: Result<(), String>,
}

/// Starts the best listener available. The terminal is always watched as well when there is one.
pub fn start(state: &Arc<State>, session: Session) -> KillSwitch {
    let stdin = watch_terminal(state);
    let global = match session {
        Session::X11 => watch_x11(state).or_else(|e| watch_evdev(state).map_err(|e2| format!("{}; {}", e, e2))),
        Session::Wayland => watch_evdev(state),
        Session::None => Err("no graphical session (neither WAYLAND_DISPLAY nor DISPLAY is set)".to_string()),
    };
    match global {
        Ok(name) => KillSwitch { name, global: Ok(()) },
        Err(e) => KillSwitch { name: if stdin { "terminal" } else { "none" }, global: Err(e) },
    }
}

fn watch_x11(state: &Arc<State>) -> Result<&'static str, String> {
    let listener = Listener::open()?;
    let name = listener.name();
    let st = state.clone();
    thread::spawn(move || {
        let mut det = DoubleEscapeDetector::default();
        listener.run(&|| st.halted(), &mut |src, esc, ms| st.x11_key(&mut det, src, esc, ms));
    });
    Ok(name)
}

fn watch_evdev(state: &Arc<State>) -> Result<&'static str, String> {
    let keyboards = Keyboards::open(Path::new("/sys/class/input"), Path::new("/dev/input"))?;
    let st = state.clone();
    thread::spawn(move || {
        let mut det = DoubleEscapeDetector::default();
        if let Err(e) = keyboards.run(&|| st.halted(), &mut |esc, ms| st.key(&mut det, esc, ms)) {
            *st.lost.lock().unwrap() = Some(e);
        }
    });
    Ok("evdev")
}

/// Watches the terminal key by key. Arrow and function keys start with an Esc byte, but the byte after
/// it resets the detector.
fn watch_terminal(state: &Arc<State>) -> bool {
    let Some(raw) = RawTerminal::enable() else { return false };
    *TERMINAL.lock().unwrap() = Some(raw);
    let st = state.clone();
    thread::spawn(move || {
        let mut det = DoubleEscapeDetector::default();
        let mut buf = [0u8; 64];
        while !st.halted() {
            if !wait_readable(&mut [PollFd { fd: 0, events: POLLIN, revents: 0 }], 50) {
                continue;
            }
            match std::io::stdin().lock().read(&mut buf) {
                Ok(n) if n > 0 => buf[..n].iter().for_each(|&b| st.key(&mut det, b == 0x1b, now_ms())),
                _ => return,
            }
        }
    });
    true
}

static TERMINAL: Mutex<Option<RawTerminal>> = Mutex::new(None);

/// Restores the terminal. Threads may still hold references, so this cannot rely on their exit.
pub fn restore_terminal() {
    TERMINAL.lock().unwrap().take();
}

/// Confirms that an X11 listener really receives global key events before control is allowed.
pub fn verify_echo(state: &State, inject: impl Fn() -> bool) -> Result<(), String> {
    for _ in 0..20 {
        if !inject() {
            return Ok(()); // no meaningless key to test with
        }
        for _ in 0..10 {
            if state.echo.load(Ordering::SeqCst) {
                return Ok(());
            }
            thread::sleep(std::time::Duration::from_millis(5));
        }
    }
    Err("the global Esc x2 listener does not receive key events".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn double_escape_triggers_within_400ms_and_resets() {
        let mut d = DoubleEscapeDetector::default();
        assert!(!d.record_key(true, 1000));
        assert!(d.record_key(true, 1350)); // 350ms <= 400ms triggers emergency stop
        assert!(!d.record_key(true, 1400)); // reset after trigger
    }

    #[test]
    fn slow_or_interrupted_escape_does_not_false_trigger() {
        let mut d = DoubleEscapeDetector::default();
        assert!(!d.record_key(true, 1000));
        assert!(!d.record_key(true, 1500)); // 500ms > 400ms
        assert!(!d.record_key(false, 1600)); // other key clears state
        assert!(!d.record_key(true, 1650));
        assert!(d.record_key(true, 2050)); // exactly 400ms triggers
    }

    #[test]
    fn own_typing_neither_triggers_nor_masks_the_switch() {
        let st = State::default();
        let mut d = DoubleEscapeDetector::default();
        // Two Escapes typed for the model.
        OWN_ESCAPES.store(2, Ordering::SeqCst);
        st.x11_key(&mut d, KeySource::Synthetic, true, 10);
        st.x11_key(&mut d, KeySource::Synthetic, true, 20);
        assert!(!st.halted());
        // The owner hits Esc twice while letters are being typed for the model.
        st.x11_key(&mut d, KeySource::Hardware, true, 100);
        st.x11_key(&mut d, KeySource::Synthetic, false, 110);
        st.x11_key(&mut d, KeySource::Hardware, true, 200);
        assert!(st.halted());
        // A remote desktop server also injects through XTEST: the owner's Esc x2 there counts.
        let st = State::default();
        st.x11_key(&mut d, KeySource::Synthetic, true, 300);
        st.x11_key(&mut d, KeySource::Synthetic, true, 400);
        assert!(st.halted());
    }
}
