//! The few libc calls std does not wrap, plus supervised child processes.

use std::ffi::{c_char, c_int, c_short, c_ulong, c_void, CString};
use std::io::{Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[repr(C)]
pub struct PollFd {
    pub fd: c_int,
    pub events: c_short,
    pub revents: c_short,
}
pub const POLLIN: c_short = 1;

#[repr(C)]
#[derive(Clone, Copy)]
struct Termios {
    iflag: u32,
    oflag: u32,
    cflag: u32,
    lflag: u32,
    line: u8,
    cc: [u8; 32],
    ispeed: u32,
    ospeed: u32,
}

// Before glibc 2.34 dlopen lives in libdl; later versions and musl ship an empty libdl.
#[link(name = "dl")]
extern "C" {
    fn dlopen(path: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, name: *const c_char) -> *mut c_void;
}

extern "C" {
    fn poll(fds: *mut PollFd, n: c_ulong, timeout: c_int) -> c_int;
    fn isatty(fd: c_int) -> c_int;
    fn tcgetattr(fd: c_int, t: *mut Termios) -> c_int;
    fn tcsetattr(fd: c_int, when: c_int, t: *const Termios) -> c_int;
    fn signal(sig: c_int, handler: usize) -> usize;
}

/// A shared library opened at run time, so the agent starts on systems without X11.
pub struct Library(*mut c_void);

impl Library {
    pub fn open(names: &[&str]) -> Option<Library> {
        names.iter().find_map(|n| {
            let c = CString::new(*n).ok()?;
            let h = unsafe { dlopen(c.as_ptr(), 2 /* RTLD_NOW */) };
            (!h.is_null()).then_some(Library(h))
        })
    }

    /// Returns the address of a symbol. The caller transmutes it to the right function type.
    pub fn symbol(&self, name: &str) -> Option<*mut c_void> {
        let c = CString::new(name).ok()?;
        let p = unsafe { dlsym(self.0, c.as_ptr()) };
        (!p.is_null()).then_some(p)
    }
}

/// Waits until one of fds is readable. Returns false on timeout, interruption or error.
pub fn wait_readable(fds: &mut [PollFd], timeout_ms: i32) -> bool {
    unsafe { poll(fds.as_mut_ptr(), fds.len() as c_ulong, timeout_ms) > 0 }
}

static QUIT: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: c_int) {
    QUIT.store(true, Ordering::SeqCst);
}

/// Turns Ctrl-C and SIGTERM into a flag, so the terminal and temporary files are restored on exit.
pub fn install_signal_handlers() {
    for sig in [1 /* HUP */, 2 /* INT */, 15 /* TERM */] {
        unsafe { signal(sig, on_signal as extern "C" fn(c_int) as usize) };
    }
}

pub fn quit_requested() -> bool {
    QUIT.load(Ordering::SeqCst)
}

/// Puts the terminal on stdin into non-canonical mode, so single key presses arrive without Enter.
/// Ctrl-C keeps working. The old mode is restored on drop.
pub struct RawTerminal(Termios);

impl RawTerminal {
    pub fn enable() -> Option<RawTerminal> {
        unsafe {
            if isatty(0) != 1 {
                return None;
            }
            let mut t = std::mem::zeroed::<Termios>();
            if tcgetattr(0, &mut t) != 0 {
                return None;
            }
            let saved = t;
            t.lflag &= !(0o2 | 0o10); // ICANON, ECHO
            t.cc[6] = 1; // VMIN
            t.cc[5] = 0; // VTIME
            (tcsetattr(0, 0, &t) == 0).then_some(RawTerminal(saved))
        }
    }
}

impl Drop for RawTerminal {
    fn drop(&mut self) {
        unsafe { tcsetattr(0, 0, &self.0) };
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

/// A private (0700) directory for request bodies and screenshots, removed on drop.
pub struct PrivateDir(PathBuf);

impl PrivateDir {
    pub fn create() -> Result<PrivateDir, String> {
        let base = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .unwrap_or_else(std::env::temp_dir);
        // Remove what a killed earlier run left behind (its last screenshot, at most).
        for e in std::fs::read_dir(&base).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let pid = name.strip_prefix("nyx-skydive-").and_then(|r| r.split('-').next()?.parse::<u32>().ok());
            if pid.is_some_and(|p| !Path::new(&format!("/proc/{p}")).exists()) {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let dir = base.join(format!("nyx-skydive-{}-{:x}", std::process::id(), nanos));
        // create() fails if the name exists, so a directory planted by somebody else is never used.
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| format!("cannot create private directory {}: {}", dir.display(), e))?;
        Ok(PrivateDir(dir))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn in_path(tool: &str) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::env::var_os("PATH").is_some_and(|p| {
        std::env::split_paths(&p).any(|d| {
            std::fs::metadata(d.join(tool)).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
    })
}

/// Runs a program without a shell and returns its stdout. The child is killed as soon as abort()
/// returns true or the timeout passes.
pub fn run(cmd: &mut Command, input: &[u8], timeout: Duration, abort: &dyn Fn() -> bool) -> Result<Vec<u8>, String> {
    let name = cmd.get_program().to_string_lossy().to_string();
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot start {}: {}", name, e))?;
    let mut stdin = child.stdin.take();
    let input = input.to_vec();
    let writer = thread::spawn(move || {
        if let Some(s) = stdin.as_mut() {
            let _ = s.write_all(&input);
        }
    });
    fn collect(src: Option<impl Read + Send + 'static>, limit: u64) -> thread::JoinHandle<Vec<u8>> {
        thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(s) = src {
                let _ = s.take(limit).read_to_end(&mut buf);
            }
            buf
        })
    }
    let out = collect(child.stdout.take(), 64 << 20);
    let err = collect(child.stderr.take(), 64 << 10);
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) if abort() => break Err("stopped".to_string()),
            Ok(None) if Instant::now() > deadline => break Err(format!("{} timed out", name)),
            Ok(None) => thread::sleep(Duration::from_millis(5)),
            Err(e) => break Err(e.to_string()),
        }
    };
    if status.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let status = status?;
    let _ = writer.join();
    let out = out.join().unwrap_or_default();
    let err = err.join().unwrap_or_default();
    if status.success() {
        return Ok(out);
    }
    let msg = String::from_utf8_lossy(&err).trim().chars().take(200).collect::<String>();
    Err(if msg.is_empty() { format!("{} failed ({})", name, status) } else { msg })
}
