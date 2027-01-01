//! Global key listener on /dev/input for Wayland, where no client may see other windows' keys.

use crate::sys::{wait_readable, PollFd, POLLIN};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const EV_KEY: u16 = 1;
const KEY_ESC: u16 = 1;
const EVENT_SIZE: usize = 2 * std::mem::size_of::<std::ffi::c_long>() + 8;
const O_NONBLOCK: i32 = 0o4000;

pub struct Keyboards {
    sys: PathBuf,
    dev: PathBuf,
    open: Vec<(String, File)>,
}

/// Parses /sys/class/input/eventN/device/capabilities/key: hexadecimal longs, most significant first.
fn has_keys(caps: &str, keys: &[usize]) -> bool {
    let bits = std::ffi::c_long::BITS as usize;
    let words: Vec<u64> = caps.split_whitespace().rev().map(|w| u64::from_str_radix(w, 16).unwrap_or(0)).collect();
    keys.iter().all(|k| words.get(k / bits).is_some_and(|w| w >> (k % bits) & 1 == 1))
}

/// Names (eventN) of the devices that are keyboards. This needs no permission, unlike opening them.
/// ydotool's own virtual keyboard is left out: what it types comes from us.
fn keyboards(sys: &Path) -> Vec<String> {
    let mut out: Vec<String> = fs::read_dir(sys)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.starts_with("event"))
        .filter(|n| {
            let d = sys.join(n).join("device");
            let name = fs::read_to_string(d.join("name")).unwrap_or_default().to_lowercase();
            let caps = fs::read_to_string(d.join("capabilities/key")).unwrap_or_default();
            !name.contains("ydotool") && has_keys(&caps, &[1 /* Esc */, 28 /* Enter */, 30 /* A */, 57 /* Space */])
        })
        .collect();
    out.sort();
    out
}

impl Keyboards {
    /// Opens every keyboard. One that cannot be read would be a dead kill switch, so that is an error.
    pub fn open(sys: &Path, dev: &Path) -> Result<Keyboards, String> {
        let mut k = Keyboards { sys: sys.into(), dev: dev.into(), open: Vec::new() };
        let names = keyboards(sys);
        if names.is_empty() {
            return Err("no keyboard found under /sys/class/input".into());
        }
        for n in names {
            k.add(&n).map_err(|e| {
                format!("cannot read keyboard {}: {} (add your user to the \"input\" group and sign in again)", dev.join(&n).display(), e)
            })?;
        }
        Ok(k)
    }

    fn add(&mut self, name: &str) -> std::io::Result<()> {
        let f = OpenOptions::new().read(true).custom_flags(O_NONBLOCK).open(self.dev.join(name))?;
        self.open.push((name.to_string(), f));
        Ok(())
    }

    /// Calls on_key(is_escape, time_ms) for every physical key press. Returns an error as soon as a
    /// keyboard is present that cannot be listened to.
    pub fn run(mut self, stop: &dyn Fn() -> bool, on_key: &mut dyn FnMut(bool, u64)) -> Result<(), String> {
        let mut last_scan = Instant::now();
        while !stop() {
            let mut fds: Vec<PollFd> = self.open.iter().map(|(_, f)| PollFd { fd: f.as_raw_fd(), events: POLLIN, revents: 0 }).collect();
            if wait_readable(&mut fds, 50) {
                let mut gone = Vec::new();
                for (i, p) in fds.iter().enumerate() {
                    if p.revents != 0 && !drain(&mut self.open[i].1, on_key) {
                        gone.push(i);
                    }
                }
                for i in gone.into_iter().rev() {
                    self.open.remove(i);
                }
            }
            if last_scan.elapsed() > Duration::from_secs(1) {
                last_scan = Instant::now();
                // Keyboards come and go (docking, Bluetooth).
                for n in keyboards(&self.sys) {
                    if !self.open.iter().any(|(have, _)| *have == n) {
                        self.add(&n).map_err(|e| format!("cannot read new keyboard {}: {}", n, e))?;
                    }
                }
                if self.open.is_empty() {
                    return Err("no keyboard is connected any more".into());
                }
            }
        }
        Ok(())
    }
}

/// Reads all pending events. Returns false if the device is gone.
fn drain(f: &mut File, on_key: &mut dyn FnMut(bool, u64)) -> bool {
    let mut buf = [0u8; EVENT_SIZE * 32];
    loop {
        match f.read(&mut buf) {
            Ok(0) => return false,
            Ok(n) => {
                for ev in buf[..n].chunks_exact(EVENT_SIZE) {
                    if let Some((esc, ms)) = key_press(ev) {
                        on_key(esc, ms);
                    }
                }
            }
            Err(e) => return e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::Interrupted,
        }
    }
}

/// Decodes one struct input_event; only the initial press counts, not release (0) or auto-repeat (2).
fn key_press(ev: &[u8]) -> Option<(bool, u64)> {
    let w = std::mem::size_of::<std::ffi::c_long>();
    let long = |b: &[u8]| std::ffi::c_long::from_ne_bytes(b.try_into().unwrap()) as u64;
    let (sec, usec) = (long(&ev[..w]), long(&ev[w..2 * w]));
    let t = &ev[2 * w..];
    let kind = u16::from_ne_bytes([t[0], t[1]]);
    let code = u16::from_ne_bytes([t[2], t[3]]);
    let value = i32::from_ne_bytes([t[4], t[5], t[6], t[7]]);
    (kind == EV_KEY && value == 1).then_some((code == KEY_ESC, sec * 1000 + usec / 1000))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn event(ms: u64, kind: u16, code: u16, value: i32) -> Vec<u8> {
        let mut v = ((ms / 1000) as std::ffi::c_long).to_ne_bytes().to_vec();
        v.extend(((ms % 1000 * 1000) as std::ffi::c_long).to_ne_bytes());
        v.extend(kind.to_ne_bytes());
        v.extend(code.to_ne_bytes());
        v.extend(value.to_ne_bytes());
        v
    }

    /// Fake /sys and /dev trees with FIFOs; the real keyboards of the machine are never opened.
    #[test]
    fn finds_keyboards_and_reads_only_initial_presses() {
        let root = crate::sys::PrivateDir::create().unwrap();
        let (sys, dev) = (root.path().join("sys"), root.path().join("dev"));
        fs::create_dir_all(&dev).unwrap();
        let add = |n: &str, name: &str, caps: &str| {
            let d = sys.join(n).join("device/capabilities");
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("key"), caps).unwrap();
            fs::write(d.parent().unwrap().join("name"), name).unwrap();
            assert!(std::process::Command::new("mkfifo").arg(dev.join(n)).status().unwrap().success());
        };
        const FULL: &str = "1000000000007 ff9f207ac14057ff febeffdfffefffff fffffffffffffffe\n";
        add("event0", "Laptop keyboard", FULL);
        add("event1", "Power Button", "10000000000000 0\n");
        add("event2", "ydotoold virtual device", FULL);
        add("event3", "Mouse", "1f0000 0 0 0 0\n");
        assert_eq!(keyboards(&sys), ["event0"]);

        let k = Keyboards::open(&sys, &dev).unwrap();
        let mut w = OpenOptions::new().write(true).open(dev.join("event0")).unwrap();
        for e in [event(5000, 1, 1, 1), event(5050, 1, 1, 0), event(5100, 1, 1, 2), event(5150, 4, 4, 1), event(5200, 1, 30, 1)] {
            w.write_all(&e).unwrap();
        }
        let seen = std::cell::RefCell::new(Vec::new());
        k.run(&|| seen.borrow().len() >= 2, &mut |esc, ms| seen.borrow_mut().push((esc, ms))).unwrap();
        assert_eq!(*seen.borrow(), [(true, 5000), (false, 5200)]);

        fs::remove_file(dev.join("event0")).unwrap();
        let err = Keyboards::open(&sys, &dev).err().unwrap();
        assert!(err.contains("event0") && err.contains("input"), "{err}");
    }
}
