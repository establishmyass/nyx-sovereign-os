// Nyx Sovereign OS — Skydive Linux Desktop Co-Pilot Agent (MIT License, zero external crates)
// 6-digit pairing, view-only by default, TLS 1.3 transport via system curl. Input is executed only when
// started with --allow-control AND armed in the web console AND a global Esc x2 kill switch works (P7).

mod control;
mod evdev;
mod json;
mod killswitch;
mod sys;
mod x11;

use control::{Action, Backend};
use json::{escape, Json};
use killswitch::{Session, State};
use std::collections::VecDeque;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use sys::PrivateDir;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_QUEUE: usize = 16;
const MAX_FRAME: usize = 2_200_000;
const FRAME_PAUSE: Duration = Duration::from_millis(600);
const SUSPENDED_PAUSE: Duration = Duration::from_secs(3);

fn config_path() -> PathBuf {
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("nyx-desktop").join("skydive.conf");
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home).join(".config").join("nyx-desktop").join("skydive.conf")
}

/// The token and the screen travel to this address, so it has to be HTTPS. Plain HTTP is accepted only
/// for this very computer.
fn check_origin(raw: &str) -> Result<String, String> {
    let origin = raw.trim().trim_end_matches('/');
    let (scheme, rest) = origin.split_once("://").ok_or("the server address must start with https://")?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b)) {
        return Err("the server address must look like https://nyx.example.com".into());
    }
    let host = match rest.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or_default(),
        None => rest.split(':').next().unwrap_or_default(),
    };
    let loopback = host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
    match scheme.to_ascii_lowercase().as_str() {
        "https" => Ok(format!("https://{}", rest)),
        "http" if loopback => Ok(format!("http://{}", rest)),
        "http" => Err("refusing http://: the pairing token and your screen would be sent unencrypted; use https://".into()),
        _ => Err("the server address must start with https://".into()),
    }
}

fn curl_post_json(dir: &Path, url: &str, bearer: Option<&str>, body: &str, abort: &dyn Fn() -> bool) -> Result<String, String> {
    // The body goes through a 0600 file in our private 0700 directory and the Authorization header
    // through curl's config on stdin, so neither shows up in any process list.
    let tmp = dir.join("body.json");
    let _ = fs::remove_file(&tmp);
    let staged = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| f.write_all(body.as_bytes()));
    if let Err(e) = staged {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed to stage request body: {}", e));
    }
    let quote = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let mut cfg = String::from("silent\nshow-error\nfail\nmax-time = 10\nrequest = \"POST\"\nheader = \"Content-Type: application/json\"\n");
    if url.starts_with("https://") {
        cfg.push_str("proto = \"=https\"\ntlsv1.3\n");
    } else {
        cfg.push_str("proto = \"=http\"\nnoproxy = \"*\"\n");
    }
    if let Some(tok) = bearer {
        cfg.push_str(&format!("header = \"Authorization: Bearer {}\"\n", tok.replace(['\r', '\n', '"', '\\'], "")));
    }
    cfg.push_str(&format!("data-binary = \"@{}\"\nurl = \"{}\"\n", quote(&tmp.to_string_lossy()), quote(url)));
    let res = sys::run(Command::new("curl").args(["-q", "--config", "-"]), cfg.as_bytes(), Duration::from_secs(12), abort);
    let _ = fs::remove_file(&tmp);
    res.map(|out| String::from_utf8_lossy(&out).into_owned())
}

fn save_config(server: &str, device_id: &str, token: &str) -> Result<PathBuf, String> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    if device_id.contains(['\r', '\n']) || token.contains(['\r', '\n']) {
        return Err("server sent an invalid pairing response".into());
    }
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| e.to_string())?;
    // mode() only applies to new files.
    file.set_permissions(fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    file.write_all(format!("server={}\ndevice_id={}\ntoken={}\n", server, device_id, token).as_bytes())
        .map_err(|e| e.to_string())?;
    Ok(path)
}

fn load_config() -> Result<(String, String, String), String> {
    let path = config_path();
    let raw = fs::read_to_string(&path)
        .map_err(|_| format!("not paired yet ({} missing); run: nyx-skydive pair <ORIGIN> <CODE>", path.display()))?;
    let field = |name: &str| {
        raw.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix('=')).unwrap_or_default().trim().to_string()
    };
    let (server, token) = (field("server"), field("token"));
    if server.is_empty() || token.is_empty() {
        return Err("incomplete skydive.conf; re-run pairing".to_string());
    }
    Ok((check_origin(&server)?, field("device_id"), token))
}

fn base64_encode(input: &[u8]) -> String {
    const TBL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b = |i: usize| chunk.get(i).copied().unwrap_or(0) as u32;
        let n = (b(0) << 16) | (b(1) << 8) | b(2);
        for i in 0..4 {
            out.push(if i <= chunk.len() { TBL[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

/// Captures the chosen session only. grim without WAYLAND_DISPLAY would fall back to "wayland-0", which
/// may be a different session than the one this process was started for.
fn capture_screen(session: Session, abort: &dyn Fn() -> bool) -> Option<Vec<u8>> {
    for quality in ["72", "40"] {
        let mut cmd;
        match session {
            Session::Wayland => {
                cmd = Command::new("grim");
                cmd.args(["-t", "jpeg", "-q", quality, "-"]);
            }
            Session::X11 => {
                cmd = Command::new("import");
                cmd.args(["-silent", "-window", "root", "-quality", quality, "jpeg:-"]);
            }
            Session::None => return None,
        }
        let img = sys::run(&mut cmd, b"", Duration::from_secs(8), abort).ok()?;
        if !img.is_empty() && img.len() < MAX_FRAME {
            return Some(img);
        }
    }
    None
}

/// Reads width and height from a JPEG's start-of-frame segment.
fn jpeg_size(data: &[u8]) -> Option<(i32, i32)> {
    let mut i = 2;
    while data.get(i) == Some(&0xff) {
        let marker = *data.get(i + 1)?;
        let len = u16::from_be_bytes([*data.get(i + 2)?, *data.get(i + 3)?]) as usize;
        if matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
            let at = |o: usize| data.get(i + o).map(|&b| b as i32);
            return Some((at(7)? << 8 | at(8)?, at(5)? << 8 | at(6)?));
        }
        i += 2 + len;
    }
    None
}

fn cmd_pair(args: &[String]) -> Result<(), String> {
    if args.len() < 2 {
        return Err("usage: nyx-skydive pair <https://your-nyx-server> <6_DIGIT_CODE> [--name NAME]".to_string());
    }
    let origin = check_origin(&args[0])?;
    let code = args[1].trim();
    if code.len() != 6 || !code.chars().all(|c| c.is_ascii_digit()) {
        return Err("pairing code must be 6 digits".to_string());
    }
    let mut name = env::var("HOSTNAME").unwrap_or_else(|_| "Linux Desktop".to_string());
    if args.len() >= 4 && args[2] == "--name" {
        name = args[3].clone();
    }
    let dir = PrivateDir::create()?;
    let body = format!("{{\"code\":\"{}\",\"deviceName\":\"{}\",\"platform\":\"linux\"}}", escape(code), escape(&name));
    let resp = curl_post_json(dir.path(), &format!("{}/api/v1/skydive/pair/claim", origin), None, &body, &sys::quit_requested)?;
    let resp = Json::parse(&resp).ok_or("server sent an invalid response")?;
    let token = resp.str("token").ok_or("server response missing pairing token")?;
    let dev_id = resp.str("id").unwrap_or("paired");
    let path = save_config(&origin, dev_id, token)?;
    println!("Paired Nyx Skydive desktop {} ({})", name, dev_id);
    println!("Credentials saved (0600): {}", path.display());
    println!("Share the screen, view only:         nyx-skydive run");
    println!("Also let Nyx use mouse and keyboard: nyx-skydive run --allow-control");
    println!("Press Esc twice quickly at any time to stop.");
    Ok(())
}

/// Actions waiting to be executed and answers waiting to be sent.
#[derive(Default)]
struct Work {
    queue: Mutex<VecDeque<(Action, Instant)>>,
    wake: Condvar,
    acks: Mutex<Vec<String>>,
    /// Cleared whenever the last server answer did not say "armed and not suspended".
    permitted: AtomicBool,
}

impl Work {
    fn ack(&self, id: &str, res: Result<(), String>) {
        let a = match res {
            Ok(()) => format!("{{\"id\":\"{}\",\"ok\":true}}", escape(id)),
            Err(e) => format!("{{\"id\":\"{}\",\"ok\":false,\"error\":\"{}\"}}", escape(id), escape(&e)),
        };
        self.acks.lock().unwrap().push(a);
    }

    fn revoke(&self) {
        self.permitted.store(false, Ordering::SeqCst);
        for (a, _) in self.queue.lock().unwrap().drain(..) {
            self.ack(&a.id, Err("stopped before it was executed".into()));
        }
    }

    fn enqueue(&self, j: &Json) {
        match Action::parse(j) {
            Err((id, why)) => self.ack(&id, Err(why)),
            Ok(a) => {
                let mut q = self.queue.lock().unwrap();
                if q.len() >= MAX_QUEUE {
                    drop(q);
                    return self.ack(&a.id, Err("too many actions waiting on this computer".into()));
                }
                let deadline = Instant::now() + a.ttl;
                q.push_back((a, deadline));
                self.wake.notify_one();
            }
        }
    }

    /// Executes actions one after another until the run ends.
    fn execute(&self, mut backend: Backend, state: &State) {
        let over = || state.halted() || sys::quit_requested();
        let stop = || over() || !self.permitted.load(Ordering::SeqCst) || state.lost.lock().unwrap().is_some();
        while !over() {
            let next = {
                let mut q = self.queue.lock().unwrap();
                if q.is_empty() {
                    q = self.wake.wait_timeout(q, Duration::from_millis(50)).unwrap().0;
                }
                q.pop_front()
            };
            let Some((a, deadline)) = next else { continue };
            let res = if Instant::now() >= deadline {
                Err("too old, not executed".to_string())
            } else {
                backend.execute(&a, &stop)
            };
            self.ack(&a.id, res);
        }
    }
}

fn cmd_run(args: &[String]) -> Result<(), String> {
    let allow = match args {
        [] => false,
        [a] if a == "--allow-control" => true,
        _ => return Err("usage: nyx-skydive run [--allow-control]".into()),
    };
    let (server, dev_id, token) = load_config()?;
    let dir = PrivateDir::create()?;
    let session = Session::detect();
    let state = Arc::new(State::default());
    let switch = killswitch::start(&state, session);
    struct Restore;
    impl Drop for Restore {
        fn drop(&mut self) {
            killswitch::restore_terminal();
        }
    }
    let _restore = Restore;

    let mut backend = None;
    if allow {
        if let Err(e) = &switch.global {
            return Err(format!(
                "control refused: no global Esc x2 kill switch could be set up: {}.\nWithout --allow-control the screen can still be shared, view only.",
                e
            ));
        }
        let b = Backend::open(session).map_err(|e| format!("control refused: {}", e))?;
        if switch.name.starts_with("x11") {
            let probe = x11::Injector::open();
            if let Ok(i) = &probe {
                killswitch::verify_echo(&state, || i.probe()).map_err(|e| format!("control refused: {}", e))?;
            }
        }
        backend = Some(b);
    }

    println!("Nyx Skydive Co-Pilot {} connected to {} (device {})", VERSION, server, dev_id);
    match &backend {
        Some(b) => println!("Control allowed through {} once you arm it in the web console.", b.name()),
        None => println!("View only. Start with --allow-control to let Nyx use mouse and keyboard."),
    }
    println!("Press Esc twice within 400 ms to stop everything (listening: {}).", switch.name);
    if let (false, Err(e)) = (allow, &switch.global) {
        println!("Note: Esc x2 works only in this terminal: {}", e);
    }

    let report = match &backend {
        Some(b) => format!(
            "{{\"available\":true,\"backend\":\"{}\",\"killSwitch\":\"{}\",\"kinds\":[{}]}}",
            b.name(),
            switch.name,
            b.kinds().iter().map(|k| format!("\"{}\"", k)).collect::<Vec<_>>().join(",")
        ),
        None => control_unavailable("the owner started nyx-skydive without --allow-control"),
    };

    let screen = if session == Session::X11 { x11::Conn::open().ok() } else { None };
    let work = Arc::new(Work::default());
    let executor = backend.map(|b| {
        let (w, st) = (work.clone(), state.clone());
        thread::spawn(move || w.execute(b, &st))
    });

    let over = || state.halted() || sys::quit_requested();
    let heartbeat = format!("{}/api/v1/skydive/agent/heartbeat", server);
    let mut suspended = false;
    let mut size = (0, 0);
    let mut result = Ok(());
    while !over() {
        let frame = if suspended { None } else { capture_screen(session, &over) };
        if over() {
            break;
        }
        if let Some(s) = screen.as_ref().map(|c| c.screen_size()).or_else(|| frame.as_deref().and_then(jpeg_size)) {
            size = s;
        }
        let lost = state.lost.lock().unwrap().clone();
        let control = match &lost {
            Some(e) => {
                work.revoke();
                control_unavailable(&format!("the Esc x2 listener stopped: {}", e))
            }
            None => report.clone(),
        };
        let acks = std::mem::take(&mut *work.acks.lock().unwrap());
        let body = format!(
            "{{\"mimeType\":\"{}\",\"frameBase64\":\"{}\",\"width\":{},\"height\":{},\"windowTitle\":\"Linux Desktop\",\"agentVersion\":\"{}\",\"control\":{},\"acks\":[{}]}}",
            if frame.is_some() { "image/jpeg" } else { "" },
            frame.map(|f| base64_encode(&f)).unwrap_or_default(),
            size.0,
            size.1,
            VERSION,
            control,
            acks.join(",")
        );
        match curl_post_json(dir.path(), &heartbeat, Some(&token), &body, &over) {
            Ok(text) => {
                let Some(resp) = Json::parse(&text).filter(|r| r.get("suspended").is_some()) else {
                    work.revoke();
                    eprintln!("[Skydive] Unexpected answer from the server.");
                    wait(FRAME_PAUSE, &over);
                    continue;
                };
                let now = resp.bool("suspended");
                if now != suspended {
                    eprintln!("{}", if now {
                        "[Skydive] Stopped by the owner: nothing is captured or sent until the stop is lifted in the web console."
                    } else {
                        "[Skydive] The stop was lifted; sharing the screen again."
                    });
                }
                suspended = now;
                if suspended || !resp.bool("armed") {
                    work.revoke();
                } else if executor.is_some() && lost.is_none() {
                    work.permitted.store(true, Ordering::SeqCst);
                    resp.items("actions").iter().for_each(|a| work.enqueue(a));
                }
            }
            Err(_) if over() => break,
            Err(e) => {
                // Without an answer we cannot know whether we were stopped.
                work.revoke();
                work.acks.lock().unwrap().splice(0..0, acks);
                if e.contains(" 401") {
                    result = Err("this computer is no longer paired; run: nyx-skydive pair <ORIGIN> <CODE>".into());
                    break;
                }
                eprintln!("[Skydive] Heartbeat warning: {}", e);
            }
        }
        // Report results without waiting for the next regular frame.
        let pause = if suspended { SUSPENDED_PAUSE } else { FRAME_PAUSE };
        wait(pause, &|| over() || !work.acks.lock().unwrap().is_empty());
    }

    let halted = state.halted();
    if halted {
        killswitch::restore_terminal();
        eprintln!("\n[P7 EMERGENCY STOP] Esc x2 detected — screen capture and automation halted.");
        let url = format!("{}/api/v1/skydive/agent/emergency-stop", server);
        let sent = (0..3).any(|i| {
            if i > 0 {
                thread::sleep(Duration::from_secs(1));
            }
            curl_post_json(dir.path(), &url, Some(&token), "{\"source\":\"esc-double-tap\"}", &|| false).is_ok()
        });
        if !sent {
            eprintln!("[Skydive] The server could not be told, but this computer no longer sends or executes anything.");
        }
    }
    work.permitted.store(false, Ordering::SeqCst);
    if let (Some(t), true) = (executor, over()) {
        let _ = t.join(); // releases borrowed keys before the process ends
    }
    result
}

fn control_unavailable(reason: &str) -> String {
    format!("{{\"available\":false,\"reason\":\"{}\"}}", escape(reason))
}

fn wait(d: Duration, until: &dyn Fn() -> bool) {
    let end = Instant::now() + d;
    while Instant::now() < end && !until() {
        thread::sleep(Duration::from_millis(10));
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || args[0] == "--help" || args[0] == "-h" {
        println!("Nyx Skydive Co-Pilot Agent {} (MIT License)", VERSION);
        println!("  nyx-skydive pair <SERVER_URL> <6_DIGIT_CODE> [--name NAME]");
        println!("  nyx-skydive run                   share the screen, view only");
        println!("  nyx-skydive run --allow-control   also allow mouse and keyboard, once armed in the web console");
        println!("  nyx-skydive --version");
        println!("Control needs libXtst or xdotool on X11; ydotool (with ydotoold) or wtype on Wayland, plus read");
        println!("access to /dev/input there so that Esc x2 works in every window.");
        return;
    }
    if args[0] == "--version" {
        println!("nyx-skydive {} (Zero-Crate Rust Skydive Agent)", VERSION);
        return;
    }
    sys::install_signal_handlers();
    let res = match args[0].as_str() {
        "pair" => cmd_pair(&args[1..]),
        "run" => cmd_run(&args[1..]),
        other => Err(format!("unknown subcommand: {}", other)),
    };
    if let Err(e) = res {
        eprintln!("error: {}", e);
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_encode_works() {
        for (raw, want) in [("nyx-pq", "bnl4LXBx"), ("a", "YQ=="), ("ab", "YWI="), ("", "")] {
            assert_eq!(base64_encode(raw.as_bytes()), want);
        }
    }

    #[test]
    fn only_https_or_this_computer() {
        for ok in ["https://nyx.example.com/", "https://nyx.example.com:8443", "http://localhost:3080", "http://127.0.0.1:1", "http://[::1]:3080"] {
            assert_eq!(check_origin(ok).as_deref(), Ok(ok.trim_end_matches('/')));
        }
        for bad in [
            "http://nyx.example.com", "http://192.168.1.5:3080", "http://127.0.0.1.evil.com", "http://localhost@evil.com",
            "https://user:pw@nyx.example.com", "https://x/\nurl", "ftp://localhost", "nyx.example.com", "https://",
        ] {
            assert!(check_origin(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn reads_jpeg_dimensions() {
        let jpg = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 11, 8, 0x04, 0x38, 0x07, 0x80, 1, 0, 0, 0];
        assert_eq!(jpeg_size(&jpg), Some((1920, 1080)));
        assert_eq!(jpeg_size(b"\xff\xd8\xff"), None);
        assert_eq!(jpeg_size(b"not a jpeg"), None);
    }

    #[test]
    fn stale_and_excess_actions_are_answered_not_executed() {
        let w = Work::default();
        for i in 0..=MAX_QUEUE {
            w.enqueue(&Json::parse(&format!("{{\"id\":\"a{i}\",\"kind\":\"move\",\"ttlMs\":1000}}")).unwrap());
        }
        assert_eq!(w.queue.lock().unwrap().len(), MAX_QUEUE);
        assert!(w.acks.lock().unwrap()[0].contains("too many"));
        w.revoke();
        assert!(w.queue.lock().unwrap().is_empty());
        assert_eq!(w.acks.lock().unwrap().len(), MAX_QUEUE + 1);
    }
}
