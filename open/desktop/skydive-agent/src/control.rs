//! Executes desktop actions. Text from the model is passed on stdin or key by key, never through a shell.

use crate::json::Json;
use crate::killswitch::Session;
use crate::sys;
use crate::x11::{key_alias, split_combo, Injector};
use std::process::Command;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq)]
pub struct Action {
    pub id: String,
    pub kind: String,
    pub x: i32,
    pub y: i32,
    pub dx: i32,
    pub dy: i32,
    pub text: String,
    pub key: String,
    pub ttl: Duration,
}

const MAX_TTL_MS: i64 = 5000;
const MAX_TEXT: usize = 1000;
const MAX_SCROLL: i64 = 20;

impl Action {
    /// Checks everything again on this side; the server is not trusted to have done it.
    pub fn parse(j: &Json) -> Result<Action, (String, String)> {
        let id = j.str("id").unwrap_or_default().to_string();
        let fail = |why: &str| Err((id.clone(), why.to_string()));
        let coord = |k| j.int(k).clamp(0, 100_000) as i32;
        let step = |k| j.int(k).clamp(-MAX_SCROLL, MAX_SCROLL) as i32;
        let a = Action {
            id: id.clone(),
            kind: j.str("kind").unwrap_or_default().to_string(),
            x: coord("x"),
            y: coord("y"),
            dx: step("deltaX"),
            dy: step("deltaY"),
            text: j.str("text").unwrap_or_default().to_string(),
            key: j.str("key").unwrap_or_default().to_string(),
            // Without a time limit from the server the action could be arbitrarily old.
            ttl: Duration::from_millis(j.int("ttlMs").clamp(0, MAX_TTL_MS) as u64),
        };
        match a.kind.as_str() {
            "click" | "double_click" | "move" | "scroll" => {}
            "type" if a.text.is_empty() || a.text.chars().count() > MAX_TEXT => return fail("invalid text length"),
            "type" if a.text.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) => {
                return fail("control characters cannot be typed")
            }
            "type" => {}
            "key" if !valid_combo(&a.key) => return fail("invalid key name"),
            "key" => {}
            _ => return fail("unsupported action"),
        }
        Ok(a)
    }
}

fn valid_combo(k: &str) -> bool {
    let name = |s: &str| !s.is_empty() && s.len() <= 24 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    let (mods, last) = split_combo(k);
    mods.len() <= 4 && mods.iter().all(|m| name(m)) && (name(&last) || (last.len() == 1 && last.as_bytes()[0].is_ascii_graphic()))
}

pub enum Backend {
    Xtest(Box<Injector>),
    /// Helper programs, each used for what it can do.
    Tools { xdotool: bool, wtype: bool, ydotool: bool },
}

const POINTER: [&str; 4] = ["click", "double_click", "move", "scroll"];
const KEYBOARD: [&str; 2] = ["type", "key"];

impl Backend {
    pub fn open(session: Session) -> Result<Backend, String> {
        match session {
            Session::None => Err("no graphical session".into()),
            Session::X11 => match Injector::open() {
                Ok(i) => Ok(Backend::Xtest(Box::new(i))),
                Err(_) if sys::in_path("xdotool") => Ok(Backend::Tools { xdotool: true, wtype: false, ydotool: false }),
                Err(e) => Err(format!("{}, and xdotool is not installed", e)),
            },
            Session::Wayland => {
                // "wtype -s 1" types nothing; it fails if the compositor does not allow virtual keyboards.
                let wtype = sys::in_path("wtype") && sys::run(Command::new("wtype").args(["-s", "1"]), b"", Duration::from_secs(3), &|| false).is_ok();
                let ydotool = sys::in_path("ydotool") && ydotool_socket();
                if !wtype && !ydotool {
                    return Err("Wayland needs ydotool with a running ydotoold (pointer and keyboard) or wtype on a compositor that supports it (keyboard only)".into());
                }
                Ok(Backend::Tools { xdotool: false, wtype, ydotool })
            }
        }
    }

    pub fn name(&self) -> String {
        match self {
            Backend::Xtest(_) => "xtest".into(),
            Backend::Tools { xdotool, wtype, ydotool } => {
                [(*xdotool, "xdotool"), (*wtype, "wtype"), (*ydotool, "ydotool")].iter().filter(|t| t.0).map(|t| t.1).collect::<Vec<_>>().join("+")
            }
        }
    }

    pub fn kinds(&self) -> Vec<&'static str> {
        match self {
            Backend::Tools { xdotool: false, ydotool: false, .. } => KEYBOARD.to_vec(),
            _ => POINTER.iter().chain(&KEYBOARD).copied().collect(),
        }
    }

    /// Runs one action. stop() is checked between the steps of an action and ends helper programs.
    pub fn execute(&mut self, a: &Action, stop: &dyn Fn() -> bool) -> Result<(), String> {
        if stop() {
            return Err("stopped".into());
        }
        match self {
            Backend::Xtest(x) => match a.kind.as_str() {
                "move" => Ok(x.move_to(a.x, a.y)),
                "click" | "double_click" => {
                    x.move_to(a.x, a.y);
                    Ok(x.click(1, if a.kind == "click" { 1 } else { 2 }))
                }
                "scroll" => {
                    x.move_to(a.x, a.y);
                    for (n, back, fwd) in [(a.dy, 4, 5), (a.dx, 6, 7)] {
                        for _ in 0..n.unsigned_abs() {
                            if stop() {
                                return Err("stopped".into());
                            }
                            x.click(if n < 0 { back } else { fwd }, 1);
                        }
                    }
                    Ok(())
                }
                "type" => x.type_text(&a.text, stop),
                _ => x.key(&a.key),
            },
            Backend::Tools { xdotool, wtype, .. } => {
                for (program, args, input) in tool_commands(a, *xdotool, *wtype)? {
                    sys::run(Command::new(program).args(&args), input.as_bytes(), Duration::from_secs(30), stop)?;
                }
                Ok(())
            }
        }
    }
}

fn ydotool_socket() -> bool {
    let mut paths = Vec::new();
    if let Some(p) = std::env::var_os("YDOTOOL_SOCKET") {
        paths.push(std::path::PathBuf::from(p));
    }
    if let Some(p) = std::env::var_os("XDG_RUNTIME_DIR") {
        paths.push(std::path::PathBuf::from(p).join(".ydotool_socket"));
    }
    paths.push("/tmp/.ydotool_socket".into());
    paths.iter().any(|p| p.exists())
}

type ToolCall = (&'static str, Vec<String>, String);

/// The helper program calls for an action: program, arguments, stdin.
fn tool_commands(a: &Action, xdotool: bool, wtype: bool) -> Result<Vec<ToolCall>, String> {
    let v = |args: &[&str]| args.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let (x, y) = (a.x.to_string(), a.y.to_string());
    let call = |p: &'static str, args: Vec<String>| (p, args, String::new());
    Ok(match (a.kind.as_str(), xdotool) {
        ("type", true) => vec![("xdotool", v(&["type", "--file", "-"]), a.text.clone())],
        ("type", false) if wtype => vec![("wtype", v(&["-"]), a.text.clone())],
        ("type", false) => vec![("ydotool", v(&["type", "--file", "-"]), a.text.clone())],
        ("key", _) => {
            let (mods, last) = split_combo(&a.key);
            let last = if last.len() == 1 { punctuation_name(&last) } else { key_alias(&last) };
            if xdotool {
                let combo = mods.iter().map(|m| m.to_lowercase()).chain([last]).collect::<Vec<_>>().join("+");
                vec![call("xdotool", v(&["key", "--", &combo]))]
            } else if wtype {
                let mods: Vec<String> = mods.iter().map(|m| match m.to_lowercase().as_str() {
                    "control" => "ctrl".into(),
                    "super" | "win" | "meta" | "cmd" => "logo".into(),
                    o => o.to_string(),
                }).collect();
                let mut args = Vec::new();
                mods.iter().for_each(|m| args.extend(["-M".to_string(), m.clone()]));
                args.extend(["-k".to_string(), last]);
                mods.iter().rev().for_each(|m| args.extend(["-m".to_string(), m.clone()]));
                vec![call("wtype", args)]
            } else {
                let codes = mods.iter().chain([&last]).map(|k| linux_keycode(k).ok_or_else(|| format!("ydotool: unknown key {:?}", k))).collect::<Result<Vec<_>, _>>()?;
                let mut args = vec!["key".to_string()];
                args.extend(codes.iter().map(|c| format!("{}:1", c)));
                args.extend(codes.iter().rev().map(|c| format!("{}:0", c)));
                vec![call("ydotool", args)]
            }
        }
        (kind, true) => {
            let mut out = vec![call("xdotool", v(&["mousemove", "--sync", &x, &y]))];
            match kind {
                "click" => out.push(call("xdotool", v(&["click", "1"]))),
                "double_click" => out.push(call("xdotool", v(&["click", "--repeat", "2", "--delay", "50", "1"]))),
                "scroll" => {
                    for (n, back, fwd) in [(a.dy, "4", "5"), (a.dx, "6", "7")] {
                        if n != 0 {
                            out.push(call("xdotool", v(&["click", "--repeat", &n.unsigned_abs().to_string(), if n < 0 { back } else { fwd }])));
                        }
                    }
                }
                _ => {}
            }
            out
        }
        (kind, false) => {
            let mut out = vec![call("ydotool", v(&["mousemove", "--absolute", "-x", &x, "-y", &y]))];
            match kind {
                "click" => out.push(call("ydotool", v(&["click", "0xC0"]))),
                "double_click" => out.push(call("ydotool", v(&["click", "--repeat", "2", "--next-delay", "50", "0xC0"]))),
                // The kernel's wheel axis is positive upwards, ours downwards.
                "scroll" => out.push(call("ydotool", v(&["mousemove", "--wheel", "-x", &a.dx.to_string(), "-y", &(-a.dy).to_string()]))),
                _ => {}
            }
            out
        }
    })
}

/// X keysym names for printable ASCII characters that are not their own name.
fn punctuation_name(c: &str) -> String {
    const NAMES: [(&str, &str); 32] = [
        ("!", "exclam"), ("\"", "quotedbl"), ("#", "numbersign"), ("$", "dollar"), ("%", "percent"), ("&", "ampersand"),
        ("'", "apostrophe"), ("(", "parenleft"), (")", "parenright"), ("*", "asterisk"), ("+", "plus"), (",", "comma"),
        ("-", "minus"), (".", "period"), ("/", "slash"), (":", "colon"), (";", "semicolon"), ("<", "less"), ("=", "equal"),
        (">", "greater"), ("?", "question"), ("@", "at"), ("[", "bracketleft"), ("\\", "backslash"), ("]", "bracketright"),
        ("^", "asciicircum"), ("_", "underscore"), ("`", "grave"), ("{", "braceleft"), ("|", "bar"), ("}", "braceright"), ("~", "asciitilde"),
    ];
    NAMES.iter().find(|n| n.0 == c).map_or(c, |n| n.1).to_string()
}

/// Linux input event codes (US positions) for ydotool, which knows no key names.
fn linux_keycode(name: &str) -> Option<u32> {
    const ROWS: [(u32, &str); 4] = [(2, "1234567890"), (16, "qwertyuiop"), (30, "asdfghjkl"), (44, "zxcvbnm")];
    let n = name.to_lowercase();
    if n.len() == 1 {
        return ROWS.iter().find_map(|(base, row)| row.find(n.as_str()).map(|i| base + i as u32));
    }
    if let Some(f) = n.strip_prefix('f').and_then(|d| d.parse::<u32>().ok()) {
        return match f {
            1..=10 => Some(58 + f),
            11 | 12 => Some(76 + f),
            _ => None,
        };
    }
    Some(match n.as_str() {
        "escape" => 1, "minus" => 12, "equal" => 13, "backspace" => 14, "tab" => 15, "bracketleft" => 26, "bracketright" => 27,
        "return" => 28, "ctrl" | "control" => 29, "semicolon" => 39, "apostrophe" => 40, "grave" => 41, "shift" => 42, "backslash" => 43,
        "comma" => 51, "period" => 52, "slash" => 53, "alt" => 56, "space" => 57, "altgr" => 100, "home" => 102, "up" => 103, "page_up" => 104,
        "left" => 105, "right" => 106, "end" => 107, "down" => 108, "page_down" => 109, "insert" => 110, "delete" => 111,
        "super" | "win" | "meta" | "cmd" | "logo" => 125,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn act(json: &str) -> Result<Action, (String, String)> {
        Action::parse(&Json::parse(json).unwrap())
    }

    #[test]
    fn refuses_malformed_actions() {
        for bad in [
            r#"{"id":"a","kind":"exec","text":"x"}"#,
            r#"{"id":"a","kind":"type","text":""}"#,
            r#"{"id":"a","kind":"type","text":"\u001b[2J"}"#,
            r#"{"id":"a","kind":"key","key":"--help"}"#,
            r#"{"id":"a","kind":"key","key":"a;reboot"}"#,
            r#"{"id":"a","kind":"key","key":"$(id)"}"#,
        ] {
            assert_eq!(act(bad).unwrap_err().0, "a", "{bad}");
        }
        assert_eq!(act(r#"{"id":"a","kind":"move"}"#).unwrap().ttl, Duration::ZERO);
        assert!(act(r#"{"id":"a","kind":"key","key":"ctrl++"}"#).is_ok());
        assert_eq!(act(r#"{"id":"a","kind":"scroll","deltaY":9999,"ttlMs":1e12}"#).unwrap().dy, 20);
    }

    /// Only the argument lists are checked here; these programs need a live Wayland session.
    #[test]
    fn helper_programs_never_see_text_as_arguments() {
        let evil = r#"{"id":"a","kind":"type","text":"--file /etc/passwd; $(reboot)"}"#;
        for (xdotool, wtype, want) in [(true, false, "xdotool"), (false, true, "wtype"), (false, false, "ydotool")] {
            let calls = tool_commands(&act(evil).unwrap(), xdotool, wtype).unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].0, want);
            assert!(!calls[0].1.iter().any(|a| a.contains("passwd")), "{:?}", calls[0].1);
            assert_eq!(calls[0].2, "--file /etc/passwd; $(reboot)");
        }
        let key = |k: &str, x, w| tool_commands(&act(&format!(r#"{{"id":"a","kind":"key","key":"{k}"}}"#)).unwrap(), x, w).unwrap()[0].1.join(" ");
        assert_eq!(key("Ctrl+Enter", true, false), "key -- ctrl+Return");
        assert_eq!(key("-", true, false), "key -- minus");
        assert_eq!(key("super+l", false, true), "-M logo -k l -m logo");
        assert_eq!(key("ctrl+shift+F12", false, false), "key 29:1 42:1 88:1 88:0 42:0 29:0");
        assert_eq!(key("Escape", false, false), "key 1:1 1:0");
        let scroll = tool_commands(&act(r#"{"id":"a","kind":"scroll","x":5,"y":6,"deltaY":3}"#).unwrap(), false, true).unwrap();
        assert_eq!(scroll[1].1.join(" "), "mousemove --wheel -x 0 -y -3");
    }
}
