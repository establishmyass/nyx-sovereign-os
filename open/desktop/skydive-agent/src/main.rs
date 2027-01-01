// Nyx Sovereign OS 6.0 — Skydive Linux Desktop Co-Pilot Agent (MIT License, zero external crates)
// Features: 6-digit pairing, Observe & Annotate default, TLS 1.3 transport via system curl,
// and hardware Esc x2 (<= 400ms) physical supremacy emergency stop (P7).

use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const VERSION: &str = "8.0.0";
const DOUBLE_ESC_WINDOW_MS: u64 = 400;

/// Deterministic Esc x2 physical kill-switch detector (P7: Owner physical control always wins).
#[derive(Debug, Default)]
struct DoubleEscapeDetector {
    last_esc_ms: Option<u64>,
}

impl DoubleEscapeDetector {
    fn new() -> Self {
        Self { last_esc_ms: None }
    }

    fn record_key(&mut self, is_escape: bool, now_ms: u64) -> bool {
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

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn config_path() -> PathBuf {
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("nyx-desktop").join("skydive.conf");
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home)
        .join(".config")
        .join("nyx-desktop")
        .join("skydive.conf")
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn extract_json_string(body: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\":", key);
    let idx = body.find(&needle)?;
    let rest = body[idx + needle.len()..].trim_start();
    if !rest.starts_with('"') {
        return None;
    }
    let mut out = String::new();
    let mut esc = false;
    for ch in rest[1..].chars() {
        if esc {
            out.push(ch);
            esc = false;
            continue;
        }
        if ch == '\\' {
            esc = true;
            continue;
        }
        if ch == '"' {
            return Some(out);
        }
        out.push(ch);
    }
    None
}

fn curl_post_json(url: &str, bearer: Option<&str>, body: &str) -> Result<String, String> {
    // Write JSON body to a 0600 temp file and feed sensitive Authorization header via `curl --config -` stdin,
    // so the Bearer token NEVER appears in /proc/*/cmdline argv and NEVER touches disk!
    let tmp_body = env::temp_dir().join(format!(
        "nyx-skydive-body-{}-{}.json",
        std::process::id(),
        now_ms()
    ));
    {
        let mut f = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&tmp_body)
            .map_err(|e| format!("failed to stage request body: {}", e))?;
        let _ = fs::set_permissions(&tmp_body, fs::Permissions::from_mode(0o600));
        f.write_all(body.as_bytes())
            .map_err(|e| format!("failed to write request body: {}", e))?;
    }

    let mut cfg = String::new();
    cfg.push_str("silent\nshow-error\nfail\nmax-time = 10\nrequest = \"POST\"\n");
    cfg.push_str("header = \"Content-Type: application/json\"\n");
    if url.starts_with("https://") {
        cfg.push_str("proto = \"=https\"\ntlsv1.3\n");
    }
    if let Some(tok) = bearer {
        let clean = tok.replace(['\r', '\n', '"', '\\'], "");
        cfg.push_str(&format!("header = \"Authorization: Bearer {}\"\n", clean));
    }
    cfg.push_str(&format!(
        "data-binary = \"@{}\"\n",
        tmp_body.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"")
    ));
    cfg.push_str(&format!(
        "url = \"{}\"\n",
        url.replace('\\', "\\\\").replace('"', "\\\"")
    ));

    let mut cmd = Command::new("curl");
    cmd.args(["--config", "-"]);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let spawn_res = cmd.spawn();
    let res = match spawn_res {
        Ok(mut child) => {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(cfg.as_bytes());
            }
            match child.wait_with_output() {
                Ok(output) => {
                    if !output.status.success() {
                        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
                    } else {
                        Ok(String::from_utf8_lossy(&output.stdout).to_string())
                    }
                }
                Err(e) => Err(format!("curl wait failed: {}", e)),
            }
        }
        Err(e) => Err(format!("failed to launch curl: {}", e)),
    };
    let _ = fs::remove_file(&tmp_body);
    res
}

fn save_config(server: &str, device_id: &str, token: &str) -> Result<PathBuf, String> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let content = format!(
        "server={}\ndevice_id={}\ntoken={}\n",
        server.trim_end_matches('/'),
        device_id,
        token
    );
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    file.write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    Ok(path)
}

fn load_config() -> Result<(String, String, String), String> {
    let path = config_path();
    let raw = fs::read_to_string(&path)
        .map_err(|_| format!("not paired yet ({} missing); run: nyx-skydive pair <ORIGIN> <CODE>", path.display()))?;
    let mut server = String::new();
    let mut dev_id = String::new();
    let mut token = String::new();
    for line in raw.lines() {
        if let Some(v) = line.strip_prefix("server=") {
            server = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("device_id=") {
            dev_id = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("token=") {
            token = v.trim().to_string();
        }
    }
    if server.is_empty() || token.is_empty() {
        return Err("incomplete skydive.conf; re-run pairing".to_string());
    }
    Ok((server, dev_id, token))
}

fn base64_encode(input: &[u8]) -> String {
    const TBL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TBL[((n >> 18) & 63) as usize] as char);
        out.push(TBL[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TBL[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TBL[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn capture_screen_frame() -> Option<(String, String)> {
    // Prefer Wayland `grim`, then X11 ImageMagick `import`, gracefully returning None on headless boxes.
    if let Ok(out) = Command::new("grim").args(["-t", "jpeg", "-q", "72", "-"]).output() {
        if out.status.success() && !out.stdout.is_empty() && out.stdout.len() < 2_200_000 {
            return Some(("image/jpeg".to_string(), base64_encode(&out.stdout)));
        }
    }
    if let Ok(out) = Command::new("import")
        .args(["-window", "root", "-quality", "72", "jpeg:-"])
        .output()
    {
        if out.status.success() && !out.stdout.is_empty() && out.stdout.len() < 2_200_000 {
            return Some(("image/jpeg".to_string(), base64_encode(&out.stdout)));
        }
    }
    None
}

fn cmd_pair(args: &[String]) -> Result<(), String> {
    if args.len() < 2 {
        return Err("usage: nyx-skydive pair <https://your-nyx-server> <6_DIGIT_CODE> [--name NAME]".to_string());
    }
    let origin = args[0].trim_end_matches('/');
    let code = args[1].trim();
    if code.len() != 6 || !code.chars().all(|c| c.is_ascii_digit()) {
        return Err("pairing code must be 6 digits".to_string());
    }
    let mut name = env::var("HOSTNAME").unwrap_or_else(|_| "Linux Desktop".to_string());
    if args.len() >= 4 && args[2] == "--name" {
        name = args[3].clone();
    }
    let body = format!(
        "{{\"code\":\"{}\",\"deviceName\":\"{}\",\"platform\":\"linux\"}}",
        json_escape(code),
        json_escape(&name)
    );
    let url = format!("{}/api/v1/skydive/pair/claim", origin);
    let resp = curl_post_json(&url, None, &body)?;
    let token = extract_json_string(&resp, "token")
        .ok_or_else(|| "server response missing pairing token".to_string())?;
    let dev_id = extract_json_string(&resp, "id").unwrap_or_else(|| "paired".to_string());
    let path = save_config(origin, &dev_id, &token)?;
    println!("Paired Nyx Skydive desktop {} ({})", name, dev_id);
    println!("Credentials saved (0600): {}", path.display());
    println!("Start co-pilot session with: nyx-skydive run  (press Esc twice quickly at any time for instant kill-switch)");
    Ok(())
}

fn cmd_run() -> Result<(), String> {
    let (server, dev_id, token) = load_config()?;
    println!("Nyx Skydive Co-Pilot {} connected to {} (device {})", VERSION, server, dev_id);
    println!("Safety: Observe & Annotate default. Press Esc twice within 400ms to immediately halt automation.");

    let halted = Arc::new(AtomicBool::new(false));
    let halted_kbd = Arc::clone(&halted);
    let srv_kbd = server.clone();
    let tok_kbd = token.clone();

    // Background Esc x2 physical kill-switch watcher on stdin
    thread::spawn(move || {
        let mut detector = DoubleEscapeDetector::new();
        let mut buf = [0u8; 1];
        let stdin = io::stdin();
        let mut lock = stdin.lock();
        while !halted_kbd.load(Ordering::Relaxed) {
            match lock.read(&mut buf) {
                Ok(1) => {
                    if detector.record_key(buf[0] == 0x1b, now_ms()) {
                        halted_kbd.store(true, Ordering::SeqCst);
                        let stop_url = format!("{}/api/v1/skydive/agent/emergency-stop", srv_kbd);
                        let _ = curl_post_json(&stop_url, Some(&tok_kbd), "{\"source\":\"esc-double-tap\"}");
                        eprintln!("\n[P7 EMERGENCY STOP] Esc x2 detected — Skydive automation immediately halted.");
                        break;
                    }
                }
                _ => break,
            }
        }
    });

    let hb_url = format!("{}/api/v1/skydive/agent/heartbeat", server);
    while !halted.load(Ordering::SeqCst) {
        let (mime, b64) = capture_screen_frame().unwrap_or_else(|| (String::new(), String::new()));
        let payload = format!(
            "{{\"mimeType\":\"{}\",\"frameBase64\":\"{}\",\"width\":1280,\"height\":800,\"windowTitle\":\"Linux Desktop\"}}",
            json_escape(&mime),
            b64
        );
        match curl_post_json(&hb_url, Some(&token), &payload) {
            Ok(resp) => {
                if resp.contains("\"suspended\":true") {
                    eprintln!("[Skydive] Server reports session suspended by owner.");
                }
            }
            Err(e) => {
                eprintln!("[Skydive] Heartbeat warning: {}", e);
            }
        }
        thread::sleep(Duration::from_millis(600));
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || args[0] == "--help" || args[0] == "-h" {
        println!("Nyx Skydive Co-Pilot Agent {} (MIT License)", VERSION);
        println!("  nyx-skydive pair <SERVER_URL> <6_DIGIT_CODE> [--name NAME]");
        println!("  nyx-skydive run");
        println!("  nyx-skydive --version");
        return;
    }
    if args[0] == "--version" {
        println!("nyx-skydive {} (Zero-Crate Rust Skydive Agent)", VERSION);
        return;
    }
    let res = match args[0].as_str() {
        "pair" => cmd_pair(&args[1..]),
        "run" => cmd_run(),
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
    fn double_escape_triggers_within_400ms_and_resets() {
        let mut d = DoubleEscapeDetector::new();
        assert!(!d.record_key(true, 1000));
        assert!(d.record_key(true, 1350)); // 350ms <= 400ms triggers emergency stop
        assert!(!d.record_key(true, 1400)); // reset after trigger
    }

    #[test]
    fn slow_or_interrupted_escape_does_not_false_trigger() {
        let mut d = DoubleEscapeDetector::new();
        assert!(!d.record_key(true, 1000));
        assert!(!d.record_key(true, 1500)); // 500ms > 400ms
        assert!(!d.record_key(false, 1600)); // other key clears state
        assert!(!d.record_key(true, 1650));
        assert!(d.record_key(true, 2050)); // exactly 400ms triggers
    }

    #[test]
    fn json_helper_and_base64_encode_work() {
        assert_eq!(base64_encode(b"nyx-pq"), "bnl4LXBx");
        assert_eq!(
            extract_json_string("{\"id\":\"sky_12\",\"token\":\"skydive_abc\"}", "token").as_deref(),
            Some("skydive_abc")
        );
    }
}
