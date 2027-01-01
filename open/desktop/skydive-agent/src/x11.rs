//! X11 through libX11, libXtst and libXi, loaded at run time: screen size, input and the global key
//! listener. Every user opens its own connection and stays on one thread.

use crate::sys::{now_ms, wait_readable, Library, PollFd, POLLIN};
use std::ffi::{c_char, c_int, c_long, c_uchar, c_uint, c_ulong, c_void, CStr, CString};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::OnceLock;
use std::thread;
use std::time::Duration;

type Dpy = *mut c_void;

macro_rules! api {
    ($name:ident { $($f:ident : fn($($a:ty),*) $(-> $r:ty)?;)* }) => {
        #[allow(non_snake_case)]
        struct $name { $($f: unsafe extern "C" fn($($a),*) $(-> $r)?,)* }
        impl $name {
            fn load(names: &[&str]) -> Option<$name> {
                let lib = Library::open(names)?;
                // The signatures above follow Xlib.h, XTest.h and XInput2.h.
                Some($name { $($f: unsafe { std::mem::transmute::<*mut c_void, unsafe extern "C" fn($($a),*) $(-> $r)?>(lib.symbol(stringify!($f))?) },)* })
            }
        }
    };
}

api!(X {
    XInitThreads: fn() -> c_int;
    XSetErrorHandler: fn(Option<unsafe extern "C" fn(Dpy, *mut c_void) -> c_int>) -> *mut c_void;
    XOpenDisplay: fn(*const c_char) -> Dpy;
    XCloseDisplay: fn(Dpy) -> c_int;
    XConnectionNumber: fn(Dpy) -> c_int;
    XDefaultScreen: fn(Dpy) -> c_int;
    XDisplayWidth: fn(Dpy, c_int) -> c_int;
    XDisplayHeight: fn(Dpy, c_int) -> c_int;
    XDefaultRootWindow: fn(Dpy) -> c_ulong;
    XSync: fn(Dpy, c_int) -> c_int;
    XPending: fn(Dpy) -> c_int;
    XNextEvent: fn(Dpy, *mut c_void) -> c_int;
    XGetEventData: fn(Dpy, *mut c_void) -> c_int;
    XFreeEventData: fn(Dpy, *mut c_void);
    XRefreshKeyboardMapping: fn(*mut c_void) -> c_int;
    XQueryExtension: fn(Dpy, *const c_char, *mut c_int, *mut c_int, *mut c_int) -> c_int;
    XQueryKeymap: fn(Dpy, *mut u8) -> c_int;
    XStringToKeysym: fn(*const c_char) -> c_ulong;
    XDisplayKeycodes: fn(Dpy, *mut c_int, *mut c_int) -> c_int;
    XGetKeyboardMapping: fn(Dpy, c_uchar, c_int, *mut c_int) -> *mut c_ulong;
    XChangeKeyboardMapping: fn(Dpy, c_int, c_int, *const c_ulong, c_int) -> c_int;
    XkbKeycodeToKeysym: fn(Dpy, c_uchar, c_int, c_int) -> c_ulong;
    XkbGetState: fn(Dpy, c_uint, *mut c_uchar) -> c_int;
    XFree: fn(*mut c_void) -> c_int;
});

api!(Xtst {
    XTestQueryExtension: fn(Dpy, *mut c_int, *mut c_int, *mut c_int, *mut c_int) -> c_int;
    XTestFakeMotionEvent: fn(Dpy, c_int, c_int, c_int, c_ulong) -> c_int;
    XTestFakeButtonEvent: fn(Dpy, c_uint, c_int, c_ulong) -> c_int;
    XTestFakeKeyEvent: fn(Dpy, c_uint, c_int, c_ulong) -> c_int;
});

api!(Xi {
    XIQueryVersion: fn(Dpy, *mut c_int, *mut c_int) -> c_int;
    XISelectEvents: fn(Dpy, c_ulong, *mut XIEventMask, c_int) -> c_int;
    XIQueryDevice: fn(Dpy, c_int, *mut c_int) -> *mut XIDeviceInfo;
    XIFreeDeviceInfo: fn(*mut XIDeviceInfo);
});

#[repr(C)]
struct XIEventMask {
    deviceid: c_int,
    mask_len: c_int,
    mask: *mut c_uchar,
}

#[repr(C)]
struct XIDeviceInfo {
    deviceid: c_int,
    name: *mut c_char,
    usage: c_int,
    attachment: c_int,
    enabled: c_int,
    num_classes: c_int,
    classes: *mut *mut c_void,
}

#[repr(C)]
struct Cookie {
    kind: c_int,
    serial: c_ulong,
    send_event: c_int,
    display: Dpy,
    extension: c_int,
    evtype: c_int,
    cookie: c_uint,
    data: *mut c_void,
}

#[repr(C)]
struct XIRawEvent {
    kind: c_int,
    serial: c_ulong,
    send_event: c_int,
    display: Dpy,
    extension: c_int,
    evtype: c_int,
    time: c_ulong,
    deviceid: c_int,
    sourceid: c_int,
    detail: c_int,
    flags: c_int,
}

/// XEvent is a union padded to 24 longs.
#[repr(C)]
union XEvent {
    kind: c_int,
    cookie: std::mem::ManuallyDrop<Cookie>,
    pad: [c_long; 24],
}

const GENERIC_EVENT: c_int = 35;
const MAPPING_NOTIFY: c_int = 34;
const XI_RAW_KEY_PRESS: c_int = 13;
const XI_KEY_REPEAT: c_int = 1 << 16;
pub const XK_ESCAPE: c_ulong = 0xff1b;
const XK_RETURN: c_ulong = 0xff0d;
const XK_TAB: c_ulong = 0xff09;
const XK_SHIFT_L: c_ulong = 0xffe1;
const XK_ISO_LEVEL3_SHIFT: c_ulong = 0xfe03;

/// Escape presses we are about to inject ourselves. The listener skips that many, so an Escape typed
/// for the model is not taken for the owner's kill switch.
pub static OWN_ESCAPES: AtomicU32 = AtomicU32::new(0);

unsafe extern "C" fn ignore_error(_: Dpy, _: *mut c_void) -> c_int {
    0 // a failed request (e.g. a window that just closed) must not end the process
}

fn xlib() -> Option<&'static X> {
    static LIB: OnceLock<Option<X>> = OnceLock::new();
    LIB.get_or_init(|| {
        let x = X::load(&["libX11.so.6", "libX11.so"])?;
        unsafe {
            (x.XInitThreads)();
            (x.XSetErrorHandler)(Some(ignore_error));
        }
        Some(x)
    })
    .as_ref()
}

pub struct Conn {
    x: &'static X,
    d: Dpy,
}

// A Conn is moved to the one thread that uses it; XInitThreads makes that legal.
unsafe impl Send for Conn {}

impl Drop for Conn {
    fn drop(&mut self) {
        unsafe { (self.x.XCloseDisplay)(self.d) };
    }
}

impl Conn {
    /// Connects to $DISPLAY. Fails on Xwayland, where neither input nor the key listener would reach
    /// Wayland windows.
    pub fn open() -> Result<Conn, String> {
        if std::env::var("DISPLAY").unwrap_or_default().is_empty() {
            return Err("DISPLAY is not set".into());
        }
        let x = xlib().ok_or("libX11 is not installed")?;
        let d = unsafe { (x.XOpenDisplay)(std::ptr::null()) };
        if d.is_null() {
            return Err("cannot connect to the X11 display".into());
        }
        let c = Conn { x, d };
        if c.extension("XWAYLAND").is_some() {
            return Err("this X11 display is Xwayland".into());
        }
        Ok(c)
    }

    fn extension(&self, name: &str) -> Option<c_int> {
        let n = CString::new(name).ok()?;
        let (mut op, mut ev, mut er) = (0, 0, 0);
        (unsafe { (self.x.XQueryExtension)(self.d, n.as_ptr(), &mut op, &mut ev, &mut er) } != 0).then_some(op)
    }

    pub fn screen_size(&self) -> (i32, i32) {
        unsafe {
            let s = (self.x.XDefaultScreen)(self.d);
            ((self.x.XDisplayWidth)(self.d, s), (self.x.XDisplayHeight)(self.d, s))
        }
    }

    fn keysym(&self, code: c_int, group: c_int, level: c_int) -> c_ulong {
        unsafe { (self.x.XkbKeycodeToKeysym)(self.d, code as c_uchar, group, level) }
    }

    fn keycodes(&self) -> std::ops::RangeInclusive<c_int> {
        let (mut lo, mut hi) = (8, 255);
        unsafe { (self.x.XDisplayKeycodes)(self.d, &mut lo, &mut hi) };
        lo..=hi
    }

    fn sync(&self) {
        unsafe { (self.x.XSync)(self.d, 0) };
    }
}

// ---------------------------------------------------------------- input

pub struct Injector {
    c: Conn,
    t: Xtst,
    spare: Option<c_int>, // a keycode without any symbol, borrowed for characters not on the keyboard
    borrowed: bool,
}

unsafe impl Send for Injector {}

impl Drop for Injector {
    fn drop(&mut self) {
        self.give_back();
    }
}

impl Injector {
    pub fn open() -> Result<Injector, String> {
        let c = Conn::open()?;
        let t = Xtst::load(&["libXtst.so.6", "libXtst.so"]).ok_or("libXtst is not installed")?;
        let (mut a, mut b, mut e, mut f) = (0, 0, 0, 0);
        if unsafe { (t.XTestQueryExtension)(c.d, &mut a, &mut b, &mut e, &mut f) } == 0 {
            return Err("the X server has no XTEST extension".into());
        }
        let spare = c.keycodes().rev().find(|&k| {
            let mut per = 0;
            unsafe {
                let m = (c.x.XGetKeyboardMapping)(c.d, k as c_uchar, 1, &mut per);
                if m.is_null() {
                    return false;
                }
                let empty = (0..per as usize).all(|i| *m.add(i) == 0);
                (c.x.XFree)(m.cast());
                empty
            }
        });
        Ok(Injector { c, t, spare, borrowed: false })
    }

    /// Notices layout changes the user made since the last action.
    fn refresh(&self) {
        unsafe {
            while (self.c.x.XPending)(self.c.d) > 0 {
                let mut ev = XEvent { pad: [0; 24] };
                let p: *mut c_void = (&mut ev as *mut XEvent).cast();
                (self.c.x.XNextEvent)(self.c.d, p);
                if ev.kind == MAPPING_NOTIFY {
                    (self.c.x.XRefreshKeyboardMapping)(p);
                }
            }
        }
    }

    fn group(&self) -> (c_int, bool) {
        let mut st = [0u8; 64]; // XkbStateRec: group at 0, locked_mods at 9
        unsafe { (self.c.x.XkbGetState)(self.c.d, 0x100, st.as_mut_ptr()) };
        (st[0] as c_int, st[9] & 2 != 0)
    }

    fn press(&self, code: c_int, down: bool) {
        if down && self.c.keysym(code, 0, 0) == XK_ESCAPE {
            OWN_ESCAPES.fetch_add(1, Ordering::SeqCst);
        }
        unsafe { (self.t.XTestFakeKeyEvent)(self.c.d, code as c_uint, down as c_int, 0) };
    }

    pub fn move_to(&self, x: i32, y: i32) {
        unsafe { (self.t.XTestFakeMotionEvent)(self.c.d, -1, x, y, 0) };
        self.c.sync();
    }

    pub fn click(&self, button: u32, times: u32) {
        for i in 0..times {
            if i > 0 {
                thread::sleep(Duration::from_millis(50));
            }
            unsafe {
                (self.t.XTestFakeButtonEvent)(self.c.d, button, 1, 0);
                (self.t.XTestFakeButtonEvent)(self.c.d, button, 0, 0);
            }
            self.c.sync();
        }
    }

    /// Finds the key that produces sym in the current layout, and the modifier keys it needs.
    fn find(&self, sym: c_ulong, group: c_int) -> Option<(c_int, Vec<c_int>)> {
        for level in 0..4 {
            for code in self.c.keycodes() {
                if Some(code) == self.spare || self.c.keysym(code, group, level) != sym {
                    continue;
                }
                let mut mods = Vec::new();
                if level & 1 != 0 {
                    mods.push(self.plain(XK_SHIFT_L)?);
                }
                if level & 2 != 0 {
                    match self.plain(XK_ISO_LEVEL3_SHIFT) {
                        Some(k) => mods.push(k),
                        None => continue,
                    }
                }
                return Some((code, mods));
            }
        }
        None
    }

    fn plain(&self, sym: c_ulong) -> Option<c_int> {
        self.c.keycodes().find(|&k| self.c.keysym(k, 0, 0) == sym)
    }

    /// Puts sym on the spare keycode. Applications need a moment to notice the new mapping.
    fn borrow(&mut self, sym: c_ulong) -> Option<c_int> {
        let k = self.spare?;
        let syms = [sym, sym];
        self.borrowed = true;
        unsafe { (self.c.x.XChangeKeyboardMapping)(self.c.d, k, 2, syms.as_ptr(), 1) };
        self.c.sync();
        thread::sleep(Duration::from_millis(30));
        Some(k)
    }

    fn give_back(&mut self) {
        if let (true, Some(k)) = (self.borrowed, self.spare) {
            thread::sleep(Duration::from_millis(30));
            unsafe { (self.c.x.XChangeKeyboardMapping)(self.c.d, k, 2, [0, 0].as_ptr(), 1) };
            self.c.sync();
            self.borrowed = false;
        }
    }

    fn tap(&self, code: c_int, mods: &[c_int]) {
        for &m in mods {
            self.press(m, true);
        }
        self.press(code, true);
        self.press(code, false);
        for &m in mods.iter().rev() {
            self.press(m, false);
        }
        self.c.sync();
    }

    /// Types text key by key and gives up between two characters as soon as stop() says so.
    pub fn type_text(&mut self, text: &str, stop: &dyn Fn() -> bool) -> Result<(), String> {
        self.refresh();
        let res = self.type_inner(text, stop);
        self.give_back();
        res
    }

    fn type_inner(&mut self, text: &str, stop: &dyn Fn() -> bool) -> Result<(), String> {
        for ch in text.chars() {
            if stop() {
                return Err("stopped".into());
            }
            let sym = match ch {
                '\n' => XK_RETURN,
                '\r' => continue,
                '\t' => XK_TAB,
                c if (c as u32) < 0x20 => return Err("control characters cannot be typed".into()),
                c => char_keysym(c),
            };
            let (group, caps) = self.group();
            let (code, mut mods) = match self.find(sym, group) {
                Some(hit) => hit,
                None => (self.borrow(sym).ok_or("no free key to type this character with")?, Vec::new()),
            };
            if caps && ch.is_alphabetic() && Some(code) != self.spare {
                // Caps Lock inverts Shift for letters.
                if let Some(shift) = self.plain(XK_SHIFT_L) {
                    match mods.iter().position(|&m| m == shift) {
                        Some(i) => drop(mods.remove(i)),
                        None => mods.push(shift),
                    }
                }
            }
            self.tap(code, &mods);
            thread::sleep(Duration::from_millis(3));
        }
        Ok(())
    }

    /// Presses a key name or combination such as "ctrl+shift+Tab".
    pub fn key(&mut self, combo: &str) -> Result<(), String> {
        self.refresh();
        let (mods, last) = split_combo(combo);
        let mut held = Vec::new();
        for m in mods {
            let sym = match m.to_ascii_lowercase().as_str() {
                "ctrl" | "control" => 0xffe3,
                "shift" => XK_SHIFT_L,
                "alt" => 0xffe9,
                "super" | "win" | "meta" | "cmd" | "logo" => 0xffeb,
                "altgr" => XK_ISO_LEVEL3_SHIFT,
                _ => return Err(format!("unknown modifier {:?}", m)),
            };
            held.push(self.plain(sym).ok_or_else(|| format!("this keyboard layout has no {} key", m))?);
        }
        let sym = self.keysym_by_name(&last).ok_or_else(|| format!("unknown key {:?}", last))?;
        let (code, need) = match self.find(sym, self.group().0) {
            Some(hit) => hit,
            None => (self.borrow(sym).ok_or("this keyboard layout has no such key")?, Vec::new()),
        };
        held.extend(need.into_iter().filter(|k| !held.contains(k)).collect::<Vec<_>>());
        self.tap(code, &held);
        self.give_back();
        Ok(())
    }

    fn keysym_by_name(&self, name: &str) -> Option<c_ulong> {
        let mut it = name.chars();
        if let (Some(c), None) = (it.next(), it.next()) {
            return Some(char_keysym(c));
        }
        let c = CString::new(key_alias(name)).ok()?;
        let s = unsafe { (self.c.x.XStringToKeysym)(c.as_ptr()) };
        (s != 0).then_some(s)
    }

    /// Sends a key without meaning, to check that the listener really sees global key events.
    pub fn probe(&self) -> bool {
        let Some(k) = self.spare else { return false };
        self.press(k, true);
        self.c.sync();
        thread::sleep(Duration::from_millis(15)); // long enough for the polling listener
        self.press(k, false);
        self.c.sync();
        true
    }
}

fn char_keysym(c: char) -> c_ulong {
    match c as u32 {
        u @ (0x20..=0x7e | 0xa0..=0xff) => u as c_ulong,
        u => (0x0100_0000 | u) as c_ulong,
    }
}

pub fn split_combo(combo: &str) -> (Vec<String>, String) {
    // "ctrl++" means Ctrl and the plus key.
    let (head, last) = match combo.strip_suffix("++") {
        Some(h) => (h, "+"),
        None => combo.rsplit_once('+').filter(|(h, _)| !h.is_empty()).unwrap_or(("", combo)),
    };
    (head.split('+').filter(|s| !s.is_empty()).map(str::to_string).collect(), last.to_string())
}

/// Maps browser-style and common names to X keysym names, which xdotool and wtype also use.
pub fn key_alias(name: &str) -> String {
    match name.to_ascii_lowercase().as_str() {
        "enter" | "return" => "Return",
        "esc" | "escape" => "Escape",
        "backspace" => "BackSpace",
        "del" | "delete" => "Delete",
        "ins" | "insert" => "Insert",
        "tab" => "Tab",
        "space" => "space",
        "pageup" | "page_up" => "Page_Up",
        "pagedown" | "page_down" => "Page_Down",
        "home" => "Home",
        "end" => "End",
        "arrowup" | "up" => "Up",
        "arrowdown" | "down" => "Down",
        "arrowleft" | "left" => "Left",
        "arrowright" | "right" => "Right",
        _ => return name.to_string(),
    }
    .to_string()
}

// ---------------------------------------------------------------- global key listener

pub enum KeySource {
    Hardware,
    /// Injected through XTEST by us or by another program such as a remote desktop server.
    Synthetic,
}

/// Calls on_key(source, is_escape, time_ms) for every key press in the whole X session, whichever
/// window has the focus. Returns when stop() becomes true.
pub struct Listener {
    c: Conn,
    xi: Option<(Xi, c_int, Vec<c_int>)>, // XInput2, its opcode, XTEST device ids
}

unsafe impl Send for Listener {}

impl Listener {
    pub fn open() -> Result<Listener, String> {
        let c = Conn::open()?;
        let xi = Self::select(&c);
        Ok(Listener { c, xi })
    }

    pub fn name(&self) -> &'static str {
        if self.xi.is_some() { "x11-xi2" } else { "x11-keymap" }
    }

    fn select(c: &Conn) -> Option<(Xi, c_int, Vec<c_int>)> {
        let op = c.extension("XInputExtension")?;
        let xi = Xi::load(&["libXi.so.6", "libXi.so"])?;
        unsafe {
            let (mut major, mut minor) = (2, 2);
            if (xi.XIQueryVersion)(c.d, &mut major, &mut minor) != 0 || (major, minor) < (2, 1) {
                return None; // raw events during grabs and their source device need 2.1
            }
            let mut bits = [0u8; 4];
            bits[(XI_RAW_KEY_PRESS >> 3) as usize] |= 1 << (XI_RAW_KEY_PRESS & 7);
            let mut mask = XIEventMask { deviceid: 1 /* XIAllMasterDevices */, mask_len: 4, mask: bits.as_mut_ptr() };
            if (xi.XISelectEvents)(c.d, (c.x.XDefaultRootWindow)(c.d), &mut mask, 1) != 0 {
                return None;
            }
            let mut n = 0;
            let list = (xi.XIQueryDevice)(c.d, 0, &mut n);
            let mut synthetic = Vec::new();
            if !list.is_null() {
                for i in 0..n as usize {
                    let dev = &*list.add(i);
                    if !dev.name.is_null() && CStr::from_ptr(dev.name).to_string_lossy().contains("XTEST") {
                        synthetic.push(dev.deviceid);
                    }
                }
                (xi.XIFreeDeviceInfo)(list);
            }
            c.sync();
            Some((xi, op, synthetic))
        }
    }

    pub fn run(self, stop: &dyn Fn() -> bool, on_key: &mut dyn FnMut(KeySource, bool, u64)) {
        match &self.xi {
            Some((_, op, synthetic)) => self.run_events(*op, synthetic, stop, on_key),
            None => self.run_polling(stop, on_key),
        }
    }

    fn run_events(&self, op: c_int, synthetic: &[c_int], stop: &dyn Fn() -> bool, on_key: &mut dyn FnMut(KeySource, bool, u64)) {
        let x = self.c.x;
        let fd = unsafe { (x.XConnectionNumber)(self.c.d) };
        while !stop() {
            if unsafe { (x.XPending)(self.c.d) } == 0 {
                wait_readable(&mut [PollFd { fd, events: POLLIN, revents: 0 }], 50);
                continue;
            }
            let mut ev = XEvent { pad: [0; 24] };
            let p: *mut c_void = (&mut ev as *mut XEvent).cast();
            unsafe {
                (x.XNextEvent)(self.c.d, p);
                if ev.kind == MAPPING_NOTIFY {
                    (x.XRefreshKeyboardMapping)(p);
                    continue;
                }
                if ev.kind != GENERIC_EVENT || ev.cookie.extension != op || (x.XGetEventData)(self.c.d, p) == 0 {
                    continue;
                }
                if ev.cookie.evtype == XI_RAW_KEY_PRESS && !ev.cookie.data.is_null() {
                    let raw = &*(ev.cookie.data as *const XIRawEvent);
                    if raw.flags & XI_KEY_REPEAT == 0 {
                        let src = if synthetic.contains(&raw.sourceid) { KeySource::Synthetic } else { KeySource::Hardware };
                        on_key(src, self.c.keysym(raw.detail, 0, 0) == XK_ESCAPE, raw.time as u64);
                    }
                }
                (x.XFreeEventData)(self.c.d, p);
            }
        }
    }

    fn run_polling(&self, stop: &dyn Fn() -> bool, on_key: &mut dyn FnMut(KeySource, bool, u64)) {
        let mut prev = [0u8; 32];
        unsafe { (self.c.x.XQueryKeymap)(self.c.d, prev.as_mut_ptr()) };
        while !stop() {
            let mut cur = [0u8; 32];
            unsafe { (self.c.x.XQueryKeymap)(self.c.d, cur.as_mut_ptr()) };
            for code in 8..256usize {
                let bit = 1 << (code % 8);
                if cur[code / 8] & bit != 0 && prev[code / 8] & bit == 0 {
                    let esc = self.c.keysym(code as c_int, 0, 0) == XK_ESCAPE;
                    // Without XInput2 the source is unknown, so keys other than Escape must not
                    // reset the detector: they may be our own typing.
                    on_key(KeySource::Synthetic, esc, now_ms());
                }
            }
            prev = cur;
            thread::sleep(Duration::from_millis(5));
        }
    }
}

const _: () = assert!(std::mem::size_of::<XEvent>() == 24 * std::mem::size_of::<c_long>());
