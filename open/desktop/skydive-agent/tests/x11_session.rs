//! Runs the real agent against an Xvfb server and a fake Nyx server started by this test. It never
//! touches the desktop session of the person running it: DISPLAY points to the Xvfb started here,
//! WAYLAND_DISPLAY is unset and XDG_RUNTIME_DIR is a private directory. Skipped without Xvfb or curl.

#[path = "../src/json.rs"]
#[allow(dead_code)]
mod json;
#[path = "../src/sys.rs"]
#[allow(dead_code)]
mod sys;
#[path = "../src/x11.rs"]
#[allow(dead_code)]
mod x11;

use json::Json;
use std::collections::VecDeque;
use std::ffi::{c_char, c_int, c_long, c_uint, c_ulong, c_void};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

struct Xvfb(Child);

impl Xvfb {
    fn start() -> Option<Xvfb> {
        let mut c = Command::new("Xvfb")
            .args(["-displayfd", "1", "-screen", "0", "1000x700x24", "-nolisten", "tcp", "-noreset"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut line = String::new();
        BufReader::new(c.stdout.take().unwrap()).read_line(&mut line).ok()?;
        let x = Xvfb(c);
        let num: u32 = line.trim().parse().ok()?;
        std::env::set_var("DISPLAY", format!(":{num}"));
        std::env::remove_var("WAYLAND_DISPLAY");
        std::env::remove_var("XAUTHORITY");
        Some(x)
    }
}

impl Drop for Xvfb {
    fn drop(&mut self) {
        // SIGTERM lets the server remove its lock and socket.
        let _ = Command::new("kill").args(["-TERM", &self.0.id().to_string()]).status();
        let _ = self.0.wait();
    }
}

#[derive(Default)]
struct Server {
    requests: Vec<(Instant, String, Json)>,
    actions: VecDeque<String>,
    armed: bool,
    suspended: bool,
    stall: bool,
}

fn serve(st: Arc<Mutex<Server>>) -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = format!("http://{}", l.local_addr().unwrap());
    thread::spawn(move || {
        for conn in l.incoming().flatten() {
            let st = st.clone();
            thread::spawn(move || {
                let mut out = conn.try_clone().unwrap();
                let mut r = BufReader::new(conn);
                let (mut path, mut len) = (String::new(), 0);
                loop {
                    let mut line = String::new();
                    if r.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    let low = line.to_lowercase();
                    if path.is_empty() {
                        path = line.split(' ').nth(1).unwrap_or_default().to_string();
                    } else if let Some(v) = low.strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap();
                    } else if low.starts_with("expect:") {
                        out.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").unwrap();
                    }
                }
                let mut body = vec![0; len];
                if r.read_exact(&mut body).is_err() {
                    return;
                }
                let j = Json::parse(&String::from_utf8(body).unwrap()).expect("agent sent invalid JSON");
                let (reply, stall) = {
                    let mut s = st.lock().unwrap();
                    s.requests.push((Instant::now(), path, j));
                    let acts = s.actions.drain(..).collect::<Vec<_>>().join(",");
                    (format!("{{\"ok\":true,\"armed\":{},\"suspended\":{},\"actions\":[{}]}}", s.armed, s.suspended, acts), s.stall)
                };
                if stall {
                    thread::sleep(Duration::from_secs(4));
                }
                let _ = write!(out, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", reply.len(), reply);
            });
        }
    });
    addr
}

/// A focused window that records what it receives, like an ordinary application.
struct Window {
    keys: Arc<Mutex<String>>,
    buttons: Arc<Mutex<Vec<u32>>>,
}

fn open_window() -> Window {
    let w = Window { keys: Default::default(), buttons: Default::default() };
    let (keys, buttons) = (w.keys.clone(), w.buttons.clone());
    let (tx, rx) = std::sync::mpsc::channel();
    thread::spawn(move || unsafe {
        let lib = sys::Library::open(&["libX11.so.6"]).unwrap();
        macro_rules! f {
            ($n:literal, $t:ty) => {
                std::mem::transmute::<*mut c_void, $t>(lib.symbol($n).unwrap())
            };
        }
        type D = *mut c_void;
        // Xlib ends the process when its server goes away; this thread may just stop instead.
        unsafe extern "C" fn park(_: D) -> c_int {
            loop {
                thread::park();
            }
        }
        f!("XSetIOErrorHandler", unsafe extern "C" fn(unsafe extern "C" fn(D) -> c_int) -> D)(park);
        let d = f!("XOpenDisplay", unsafe extern "C" fn(*const c_char) -> D)(std::ptr::null());
        let root = f!("XDefaultRootWindow", unsafe extern "C" fn(D) -> c_ulong)(d);
        #[allow(clippy::type_complexity)]
        let create = f!("XCreateSimpleWindow", unsafe extern "C" fn(D, c_ulong, c_int, c_int, c_uint, c_uint, c_uint, c_ulong, c_ulong) -> c_ulong);
        let win = create(d, root, 0, 0, 1000, 700, 0, 0, 0);
        f!("XSelectInput", unsafe extern "C" fn(D, c_ulong, c_long) -> c_int)(d, win, 1 | 4 | 0x8000);
        f!("XMapWindow", unsafe extern "C" fn(D, c_ulong) -> c_int)(d, win);
        let next = f!("XNextEvent", unsafe extern "C" fn(D, *mut c_long) -> c_int);
        let lookup = f!("XLookupString", unsafe extern "C" fn(*mut c_long, *mut c_char, c_int, *mut c_ulong, *mut c_void) -> c_int);
        let refresh = f!("XRefreshKeyboardMapping", unsafe extern "C" fn(*mut c_long) -> c_int);
        let focus = f!("XSetInputFocus", unsafe extern "C" fn(D, c_ulong, c_int, c_ulong) -> c_int);
        let sync = f!("XSync", unsafe extern "C" fn(D, c_int) -> c_int);
        loop {
            let mut ev = [0 as c_long; 24];
            next(d, ev.as_mut_ptr());
            let words = ev.as_ptr() as *const c_uint;
            match *words {
                34 => drop(refresh(ev.as_mut_ptr())),
                12 => {
                    focus(d, win, 1, 0);
                    sync(d, 0);
                    let _ = tx.send(());
                }
                // XKeyEvent and XButtonEvent: state at byte 80, keycode or button at byte 84.
                4 => buttons.lock().unwrap().push(*words.add(21)),
                2 => {
                    let (mut sym, mut buf) = (0, [0 as c_char; 8]);
                    lookup(ev.as_mut_ptr(), buf.as_mut_ptr(), 8, &mut sym, std::ptr::null_mut());
                    let c = match sym as u32 {
                        0xff0d => Some('\n'),
                        0xff1b => Some('␛'),
                        u @ 0x20..=0xff => char::from_u32(u),
                        u if u >> 24 == 1 => char::from_u32(u & 0xff_ffff),
                        0x20ac => Some('€'),
                        _ => None, // modifiers
                    };
                    let ctrl = *words.add(20) & 4 != 0;
                    let mut k = keys.lock().unwrap();
                    if let Some(c) = c {
                        if ctrl {
                            k.push('^');
                        }
                        k.push(c);
                    }
                }
                _ => {}
            }
        }
    });
    rx.recv_timeout(Duration::from_secs(5)).expect("window did not appear");
    w
}

fn until(what: &str, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !ok() {
        assert!(Instant::now() < end, "timed out waiting for: {what}");
        thread::sleep(Duration::from_millis(5));
    }
}

struct Agent(Child);

impl Drop for Agent {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn agent(home: &std::path::Path, args: &[&str], display: bool) -> Agent {
    let mut c = Command::new(env!("CARGO_BIN_EXE_nyx-skydive"));
    c.args(args)
        .env("XDG_CONFIG_HOME", home)
        .env("XDG_RUNTIME_DIR", home)
        .env_remove("WAYLAND_DISPLAY")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if !display {
        c.env_remove("DISPLAY");
    }
    Agent(c.spawn().unwrap())
}

/// Two Esc presses from another program, e.g. a remote desktop server the owner is using.
fn press_escape_twice() {
    let lib = sys::Library::open(&["libX11.so.6"]).unwrap();
    let tst = sys::Library::open(&["libXtst.so.6"]).unwrap();
    unsafe {
        let open: unsafe extern "C" fn(*const c_char) -> *mut c_void = std::mem::transmute(lib.symbol("XOpenDisplay").unwrap());
        let sync: unsafe extern "C" fn(*mut c_void, c_int) -> c_int = std::mem::transmute(lib.symbol("XSync").unwrap());
        let code: unsafe extern "C" fn(*mut c_void, c_ulong) -> u8 = std::mem::transmute(lib.symbol("XKeysymToKeycode").unwrap());
        let key: unsafe extern "C" fn(*mut c_void, c_uint, c_int, c_ulong) -> c_int = std::mem::transmute(tst.symbol("XTestFakeKeyEvent").unwrap());
        let d = open(std::ptr::null());
        let esc = code(d, x11::XK_ESCAPE) as c_uint;
        for _ in 0..2 {
            key(d, esc, 1, 0);
            sync(d, 0);
            thread::sleep(Duration::from_millis(30));
            key(d, esc, 0, 0);
            sync(d, 0);
            thread::sleep(Duration::from_millis(60));
        }
    }
}

#[test]
fn control_kill_switch_and_suspension_on_a_private_x_server() {
    if !sys::in_path("Xvfb") || !sys::in_path("curl") || sys::Library::open(&["libXtst.so.6"]).is_none() {
        eprintln!("skipped: needs Xvfb, curl and libXtst");
        return;
    }
    let home = sys::PrivateDir::create().unwrap();
    std::env::set_var("XDG_RUNTIME_DIR", home.path());
    let Some(_xvfb) = Xvfb::start() else {
        eprintln!("skipped: Xvfb does not start here");
        return;
    };
    let can_capture = sys::in_path("import");
    let win = open_window();
    let st = Arc::new(Mutex::new(Server { armed: true, ..Default::default() }));
    let addr = serve(st.clone());
    let conf = home.path().join("nyx-desktop");
    std::fs::create_dir_all(&conf).unwrap();
    std::fs::write(conf.join("skydive.conf"), format!("server={addr}\ndevice_id=sky_1\ntoken=skydive_x\n")).unwrap();

    let acked = |id: &str| {
        st.lock().unwrap().requests.iter().flat_map(|r| r.2.items("acks").to_vec()).find(|a| a.str("id") == Some(id))
    };
    let beats = || st.lock().unwrap().requests.iter().filter(|r| r.1.ends_with("/heartbeat")).count();
    let push = |a: &str| st.lock().unwrap().actions.push_back(a.to_string());

    // 1. View only: a server that is armed and sends actions anyway gets nothing executed.
    push(r#"{"id":"v1","kind":"type","text":"no","ttlMs":5000}"#);
    let viewer = agent(home.path(), &["run"], true);
    until("view-only heartbeats", || beats() >= 3);
    {
        let s = st.lock().unwrap();
        let hb = &s.requests.last().unwrap().2;
        let control = hb.get("control").unwrap();
        assert!(!control.bool("available"));
        assert!(control.str("reason").unwrap().contains("--allow-control"));
        assert_eq!((hb.int("width"), hb.int("height")), (1000, 700), "the real screen size must be reported");
        if can_capture {
            assert!(hb.str("frameBase64").unwrap().starts_with("/9j/"), "expected a JPEG frame");
        }
    }
    drop(viewer);
    assert_eq!(*win.keys.lock().unwrap(), "");

    // 2. Without any display there is no kill switch and no control.
    let mut none = agent(home.path(), &["run", "--allow-control"], false);
    assert!(!none.0.wait().unwrap().success());
    let mut msg = String::new();
    none.0.stderr.take().unwrap().read_to_string(&mut msg).unwrap();
    assert!(msg.contains("control refused") && msg.contains("kill switch"), "{msg}");

    // 3. Control: every kind of action arrives in the application and is acknowledged.
    let text = "Héllo, Wörld! @#~ €日 $(id)\n";
    push(r#"{"id":"m","kind":"move","x":321,"y":123,"ttlMs":5000}"#);
    push(r#"{"id":"c","kind":"click","x":10,"y":20,"ttlMs":5000}"#);
    push(r#"{"id":"d","kind":"double_click","x":11,"y":21,"ttlMs":5000}"#);
    push(r#"{"id":"s","kind":"scroll","x":12,"y":22,"deltaY":-2,"deltaX":1,"ttlMs":5000}"#);
    push(&format!(r#"{{"id":"t","kind":"type","text":"{}","ttlMs":5000}}"#, json::escape(text)));
    push(r#"{"id":"k","kind":"key","key":"ctrl+a","ttlMs":5000}"#);
    push(r#"{"id":"e1","kind":"key","key":"Escape","ttlMs":5000}"#);
    push(r#"{"id":"e2","kind":"key","key":"Escape","ttlMs":5000}"#);
    push(r#"{"id":"bad","kind":"key","key":"NoSuchKey","ttlMs":5000}"#);
    push(r#"{"id":"old","kind":"click","x":1,"y":1,"ttlMs":0}"#);
    let mut ctl = agent(home.path(), &["run", "--allow-control"], true);
    until("acknowledgements", || acked("old").is_some());
    for id in ["m", "c", "d", "s", "t", "k", "e1", "e2"] {
        let a = acked(id).unwrap_or_else(|| panic!("{id} not acknowledged"));
        assert!(a.bool("ok"), "{id}: {a:?}");
    }
    assert!(acked("bad").unwrap().str("error").unwrap().contains("unknown key"));
    assert!(acked("old").unwrap().str("error").unwrap().contains("too old"));
    thread::sleep(Duration::from_millis(100));
    assert_eq!(*win.buttons.lock().unwrap(), [1, 1, 1, 4, 4, 7]);
    assert_eq!(*win.keys.lock().unwrap(), format!("{text}^a␛␛"));
    assert!(ctl.0.try_wait().unwrap().is_none(), "Escapes typed for the model must not trip the kill switch");
    {
        let s = st.lock().unwrap();
        let control = s.requests.last().unwrap().2.get("control").unwrap().clone();
        assert!(control.bool("available"));
        assert_eq!(control.str("backend"), Some("xtest"));
        assert_eq!(control.str("killSwitch"), Some("x11-xi2"));
    }

    // 4. Suspended by the owner in the web console: no more frames, actions are refused; then resumed.
    st.lock().unwrap().suspended = true;
    let n = beats();
    until("the agent to notice the suspension", || beats() > n + 1);
    let n = beats();
    push(r#"{"id":"susp","kind":"click","x":5,"y":5,"ttlMs":5000}"#);
    until("a status poll while suspended", || beats() > n);
    for (_, _, hb) in &st.lock().unwrap().requests[n..] {
        assert_eq!(hb.str("frameBase64"), Some(""), "a suspended agent must not send the screen");
    }
    assert_eq!(win.buttons.lock().unwrap().len(), 6);
    st.lock().unwrap().suspended = false;
    if can_capture {
        until("frames after the stop was lifted", || {
            st.lock().unwrap().requests.last().unwrap().2.str("frameBase64").is_some_and(|f| !f.is_empty())
        });
    }

    // 5. Esc x2 in another window, in the middle of typing and while the server does not answer.
    win.keys.lock().unwrap().clear();
    push(&format!(r#"{{"id":"long","kind":"type","text":"{}","ttlMs":5000}}"#, "x".repeat(1000)));
    until("typing to start", || win.keys.lock().unwrap().len() > 20);
    st.lock().unwrap().stall = true;
    let n = beats();
    until("a heartbeat the server does not answer", || beats() > n);
    assert!(win.keys.lock().unwrap().len() < 1000, "test too slow: typing already finished");
    let at = Instant::now();
    press_escape_twice();
    until("the emergency stop", || st.lock().unwrap().requests.iter().any(|r| r.1.ends_with("/emergency-stop")));
    assert!(at.elapsed() < Duration::from_secs(1), "emergency stop took {:?}", at.elapsed());
    let typed = win.keys.lock().unwrap().matches('x').count();
    let sent = beats();
    until("the agent to exit", || ctl.0.try_wait().unwrap().is_some());
    thread::sleep(Duration::from_millis(300));
    assert!(typed < 1000, "typing went on after the emergency stop");
    assert_eq!(win.keys.lock().unwrap().matches('x').count(), typed);
    assert_eq!(beats(), sent, "the screen was still sent after the emergency stop");
    let left: Vec<_> = std::fs::read_dir(home.path()).unwrap().flatten().map(|e| e.file_name()).collect();
    assert!(!left.iter().any(|n| n.to_string_lossy().starts_with("nyx-skydive-")), "temporary files left, also from the killed viewer: {left:?}");
}
