use std::ffi::{c_char, c_int, c_long, c_ulong, c_void, CString};
use std::fs;
use std::io::{self, Read};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::FromRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::confine::resolve_confined_path;

// Linux x86_64/aarch64 syscall & prctl constants
const CLONE_NEWNS: c_int = 0x0002_0000;
const CLONE_NEWIPC: c_int = 0x0800_0000;
const CLONE_NEWUTS: c_int = 0x0400_0000;
const CLONE_NEWUSER: c_int = 0x1000_0000;
const CLONE_NEWPID: c_int = 0x2000_0000;
const CLONE_NEWNET: c_int = 0x4000_0000;

const MS_RDONLY: c_ulong = 1;
const MS_NOSUID: c_ulong = 2;
const MS_NODEV: c_ulong = 4;
const MS_NOEXEC: c_ulong = 8;
const MS_BIND: c_ulong = 4096;
const MS_REC: c_ulong = 16384;
const MS_PRIVATE: c_ulong = 1 << 18;
const MNT_DETACH: c_int = 2;

const AT_FDCWD: c_int = -100;
const AT_RECURSIVE: c_int = 0x8000;
const MOUNT_ATTR_RDONLY: u64 = 0x1;
const MOUNT_ATTR_NOSUID: u64 = 0x2;
const MOUNT_ATTR_NODEV: u64 = 0x4;
// mount_setattr(2) uses the same number on every architecture that got it after Linux 5.12.
const SYS_MOUNT_SETATTR: c_long = 442;
#[cfg(target_arch = "x86_64")]
const SYS_PIVOT_ROOT: c_long = 155;
#[cfg(target_arch = "aarch64")]
const SYS_PIVOT_ROOT: c_long = 41;

const PR_SET_PDEATHSIG: c_int = 1;
const PR_SET_SECCOMP: c_int = 22;
const PR_SET_CHILD_SUBREAPER: c_int = 36;
const PR_SET_NO_NEW_PRIVS: c_int = 38;
const SECCOMP_MODE_FILTER: c_ulong = 2;

const RLIMIT_CPU: c_int = 0;
const RLIMIT_FSIZE: c_int = 1;
const RLIMIT_DATA: c_int = 2;
const RLIMIT_CORE: c_int = 4;
const RLIMIT_NPROC: c_int = 6;
const RLIMIT_NOFILE: c_int = 7;

/// Default ceiling for writable private memory of one sandboxed process.
pub const DEFAULT_MEM_MB: u64 = 2048;
/// Default ceiling for processes and threads of one sandbox. A parallel `go test` needs a few hundred.
pub const DEFAULT_MAX_PIDS: u64 = 512;
/// Private writable area for HOME, TMPDIR and toolchain caches. Unlike /tmp it allows execution,
/// because `go test`, `go run` and cargo run the programs they build from their temp directory.
const RUN_DIR: &str = "/run/sandbox";

const AF_NETLINK: c_int = 16;
const SOCK_RAW: c_int = 3;
const SOCK_CLOEXEC: c_int = 0o2000000;
const NETLINK_ROUTE: c_int = 0;
const RTM_NEWLINK: u16 = 16;
const NLM_F_REQUEST: u16 = 0x0001;
const NLM_F_ACK: u16 = 0x0004;
const IFF_UP: u32 = 1;

const SYS_CLOSE_RANGE: c_long = 436;

const SIGKILL: c_int = 9;
const WNOHANG: c_int = 1;

const F_DUPFD: c_int = 0;
const F_SETFD: c_int = 2;
const FD_CLOEXEC: c_int = 1;
/// Descriptor on which the child reports a failed isolation step. It closes on a successful exec.
const SETUP_FD: c_int = 3;

const MAX_CAPTURE_BYTES: usize = 512 * 1024;

#[repr(C)]
struct RLimit {
    rlim_cur: u64,
    rlim_max: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct SockFilter {
    code: u16,
    jt: u8,
    jf: u8,
    k: u32,
}

#[repr(C)]
struct MountAttr {
    attr_set: u64,
    attr_clr: u64,
    propagation: u64,
    userns_fd: u64,
}

#[repr(C)]
struct SockFprog {
    len: u16,
    filter: *const SockFilter,
}

#[repr(C)]
struct NlLinkUpReq {
    nlmsg_len: u32,
    nlmsg_type: u16,
    nlmsg_flags: u16,
    nlmsg_seq: u32,
    nlmsg_pid: u32,
    ifi_family: u8,
    ifi_pad: u8,
    ifi_type: u16,
    ifi_index: i32,
    ifi_flags: u32,
    ifi_change: u32,
}

extern "C" {
    fn fork() -> c_int;
    fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
    fn kill(pid: c_int, sig: c_int) -> c_int;
    fn pipe(fds: *mut c_int) -> c_int;
    fn dup2(oldfd: c_int, newfd: c_int) -> c_int;
    fn close(fd: c_int) -> c_int;
    fn setsid() -> c_int;
    fn getuid() -> u32;
    fn getgid() -> u32;
    fn unshare(flags: c_int) -> c_int;
    fn socket(domain: c_int, ty: c_int, protocol: c_int) -> c_int;
    fn send(fd: c_int, buf: *const c_void, len: usize, flags: c_int) -> isize;
    fn recv(fd: c_int, buf: *mut c_void, len: usize, flags: c_int) -> isize;
    fn syscall(num: c_long, ...) -> c_long;
    fn mount(
        source: *const c_char,
        target: *const c_char,
        filesystemtype: *const c_char,
        mountflags: c_ulong,
        data: *const c_char,
    ) -> c_int;
    fn umount2(target: *const c_char, flags: c_int) -> c_int;
    fn prctl(option: c_int, arg2: c_ulong, arg3: c_ulong, arg4: c_ulong, arg5: c_ulong) -> c_int;
    fn getrlimit(resource: c_int, rlim: *mut RLimit) -> c_int;
    fn setrlimit(resource: c_int, rlim: *const RLimit) -> c_int;
    fn chdir(path: *const c_char) -> c_int;
    fn fcntl(fd: c_int, cmd: c_int, ...) -> c_int;
    fn sethostname(name: *const c_char, len: usize) -> c_int;
    fn execvpe(
        file: *const c_char,
        argv: *const *const c_char,
        envp: *const *const c_char,
    ) -> c_int;
    fn _exit(status: c_int) -> !;
}

#[derive(Debug, Clone)]
pub struct Capabilities {
    pub userns: bool,
    pub mntns: bool,
    pub pidns: bool,
    pub netns: bool,
    pub loopback_only: bool,
    pub offline_capable: bool,
    pub no_new_privs: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NetMode {
    Offline,
    Proxy(String),
}

#[derive(Debug, Clone)]
pub struct ExecOptions {
    pub root: PathBuf,
    pub cwd: String,
    pub mode: NetMode,
    pub timeout_ms: u64,
    pub mem_mb: u64,
    pub max_pids: u64,
    pub command: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ExecResult {
    pub exit_code: i32,
    pub timed_out: bool,
    pub isolated_namespaces: bool,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub duration_ms: u64,
}

/// Returns true if the current network namespace has only `lo` (no external NICs).
pub fn is_loopback_only() -> bool {
    let Ok(entries) = fs::read_dir("/sys/class/net") else {
        return false;
    };
    let mut names = Vec::new();
    for e in entries.flatten() {
        names.push(e.file_name().to_string_lossy().to_string());
    }
    !names.is_empty() && names.iter().all(|n| n == "lo")
}

/// Probe namespace isolation in a forked child so the parent process is unaffected.
fn probe_unshare(flags: c_int) -> bool {
    unsafe {
        let pid = fork();
        if pid < 0 {
            return false;
        }
        if pid == 0 {
            let rc = unshare(flags);
            _exit(if rc == 0 { 0 } else { 1 });
        }
        let mut status: c_int = 0;
        let _ = waitpid(pid, &mut status, 0);
        (status & 0x7f) == 0 && ((status >> 8) & 0xff) == 0
    }
}

pub fn probe_capabilities() -> Capabilities {
    let userns = probe_unshare(CLONE_NEWUSER);
    let mntns = userns && probe_unshare(CLONE_NEWUSER | CLONE_NEWNS);
    let pidns = userns && probe_unshare(CLONE_NEWUSER | CLONE_NEWPID);
    let netns = userns && probe_unshare(CLONE_NEWUSER | CLONE_NEWNET);
    let loopback_only = is_loopback_only();
    let no_new_privs = unsafe {
        let pid = fork();
        if pid == 0 {
            let rc = prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
            _exit(if rc == 0 { 0 } else { 1 });
        } else if pid > 0 {
            let mut st = 0;
            let _ = waitpid(pid, &mut st, 0);
            (st & 0x7f) == 0 && ((st >> 8) & 0xff) == 0
        } else {
            false
        }
    };
    Capabilities {
        userns,
        mntns,
        pidns,
        netns,
        loopback_only,
        offline_capable: userns && mntns && pidns && netns && no_new_privs,
        no_new_privs,
    }
}

/// Files and directories of /etc that programs need. Everything else in /etc stays invisible.
const ETC_ESSENTIALS: &[&str] = &[
    "alternatives",
    "ca-certificates",
    "crypto-policies",
    "gai.conf",
    "host.conf",
    "ld.so.cache",
    "ld.so.conf",
    "ld.so.conf.d",
    "localtime",
    "mime.types",
    "nsswitch.conf",
    "os-release",
    "perl",
    "pki/ca-trust",
    "pki/tls",
    "protocols",
    "python3",
    "services",
    "ssl/cert.pem",
    "ssl/certs",
    "ssl/openssl.cnf",
    "timezone",
];

/// Common homes of toolchains installed outside /usr. Their `bin` joins PATH when it exists.
const TOOLCHAIN_ROOTS: &[&str] = &["/opt/go", "/opt/node", "/opt/nodejs", "/opt/rust"];

fn os_err(what: &str) -> String {
    format!("{what}: {}", io::Error::last_os_error())
}

/// Reports a failed isolation step to the parent and ends the child before any workload can start.
fn setup_failed(msg: &str) -> ! {
    let mut pipe = unsafe { fs::File::from_raw_fd(SETUP_FD) };
    let _ = io::Write::write_all(&mut pipe, msg.as_bytes());
    unsafe { _exit(126) }
}

fn c_path(p: &Path) -> Result<CString, String> {
    CString::new(p.as_os_str().as_bytes()).map_err(|_| "null byte in mount path".to_string())
}

fn mount_fs(fstype: &str, target: &Path, flags: c_ulong, data: &str) -> Result<(), String> {
    let (c_type, c_data) = (
        CString::new(fstype).map_err(|e| e.to_string())?,
        CString::new(data).map_err(|e| e.to_string())?,
    );
    let c_target = c_path(target)?;
    let rc = unsafe {
        mount(c_type.as_ptr(), c_target.as_ptr(), c_type.as_ptr(), flags, c_data.as_ptr())
    };
    if rc != 0 {
        return Err(os_err(&format!("mount {fstype} on {}", target.display())));
    }
    Ok(())
}

/// Adds mount attributes to a whole mount tree. Unlike MS_REMOUNT this keeps the flags that the
/// kernel locks for unprivileged user namespaces, and it reaches every submount.
fn set_mount_attrs(target: &Path, attrs: u64, recursive: bool) -> Result<(), String> {
    let c_target = c_path(target)?;
    let attr = MountAttr { attr_set: attrs, attr_clr: 0, propagation: 0, userns_fd: 0 };
    let rc = unsafe {
        syscall(
            SYS_MOUNT_SETATTR,
            AT_FDCWD,
            c_target.as_ptr(),
            if recursive { AT_RECURSIVE } else { 0 },
            &attr as *const MountAttr,
            std::mem::size_of::<MountAttr>(),
        )
    };
    if rc != 0 {
        return Err(os_err(&format!("mount_setattr on {} (Linux 5.12+ is required)", target.display())));
    }
    Ok(())
}

fn bind(source: &Path, target: &Path) -> Result<(), String> {
    let (c_source, c_target) = (c_path(source)?, c_path(target)?);
    let rc = unsafe {
        mount(
            c_source.as_ptr(),
            c_target.as_ptr(),
            std::ptr::null(),
            MS_BIND | MS_REC,
            std::ptr::null(),
        )
    };
    if rc != 0 {
        return Err(os_err(&format!("bind {}", source.display())));
    }
    Ok(())
}

fn make_dir(p: &Path) -> Result<(), String> {
    fs::create_dir_all(p).map_err(|e| format!("mkdir {}: {e}", p.display()))
}

/// Location of an absolute host path below the new root.
fn under(stage: &Path, abs: &Path) -> PathBuf {
    stage.join(abs.strip_prefix("/").unwrap_or(abs))
}

/// Shows one host path read-only at the same place in the new root. Missing paths are skipped and
/// symlinks are copied as symlinks, so merged-/usr layouts keep working.
fn expose_read_only(stage: &Path, host: &Path) -> Result<(), String> {
    let Ok(meta) = fs::symlink_metadata(host) else {
        return Ok(());
    };
    let target = under(stage, host);
    if let Some(parent) = target.parent() {
        make_dir(parent)?;
    }
    if meta.file_type().is_symlink() {
        let link = fs::read_link(host).map_err(|e| format!("readlink {}: {e}", host.display()))?;
        return std::os::unix::fs::symlink(link, &target)
            .map_err(|e| format!("symlink {}: {e}", target.display()));
    }
    if meta.is_dir() {
        make_dir(&target)?;
    } else {
        fs::write(&target, b"").map_err(|e| format!("create {}: {e}", target.display()))?;
    }
    bind(host, &target)?;
    set_mount_attrs(&target, MOUNT_ATTR_RDONLY | MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV, true)
}

/// What the new root shows besides the fixed system directories. Computed before the fork.
#[derive(Debug)]
struct RootLayout {
    toolchains: Vec<PathBuf>,
    path_dirs: Vec<PathBuf>,
    /// Nyx data directories that lie inside the workspace and must be hidden there.
    masked: Vec<PathBuf>,
}

impl RootLayout {
    fn plan(root: &Path) -> Result<Self, String> {
        // Binding one of these as the workspace would bring back the host paths (and the sockets in
        // /tmp or /run) that the private root exists to hide.
        for shared in ["/tmp", "/var/tmp", "/run", "/etc", "/usr", "/dev", "/proc", "/sys", "/home"] {
            if Path::new(shared).starts_with(root) {
                return Err(format!("workspace root {} is or contains {shared}", root.display()));
            }
        }
        for kernel in ["/dev", "/proc", "/sys"] {
            if root.starts_with(kernel) {
                return Err(format!("workspace root must not be inside {kernel}"));
            }
        }
        for secret in [".master.key", "vault.pq.json"] {
            if root.join(secret).exists() {
                return Err("workspace root is a Nyx data directory".to_string());
            }
        }

        let mut toolchains: Vec<PathBuf> = Vec::new();
        let mut path_dirs: Vec<PathBuf> =
            ["/usr/local/bin", "/usr/bin", "/bin"].iter().map(PathBuf::from).collect();
        if Path::new("/usr/local/go/bin").is_dir() {
            path_dirs.push(PathBuf::from("/usr/local/go/bin"));
        }
        for dir in TOOLCHAIN_ROOTS.iter().map(PathBuf::from) {
            if dir.join("bin").is_dir() {
                path_dirs.push(dir.join("bin"));
                toolchains.push(dir);
            }
        }
        // Commands in /usr/local/bin are often links into /opt/<package>.
        for entry in fs::read_dir("/usr/local/bin").into_iter().flatten().flatten() {
            let Ok(real) = fs::canonicalize(entry.path()) else {
                continue;
            };
            let Ok(rest) = real.strip_prefix("/opt") else {
                continue;
            };
            let Some(package) = rest.components().next() else {
                continue;
            };
            if package.as_os_str().to_string_lossy().starts_with("nyx") {
                continue;
            }
            let dir = Path::new("/opt").join(package);
            if dir.is_dir() && !toolchains.contains(&dir) {
                toolchains.push(dir);
            }
        }

        let mut candidates = vec![PathBuf::from("/var/lib/nyx"), PathBuf::from("/opt/nyx/core")];
        if let Some(extra) = std::env::var_os("NYX_MASK_DIR").filter(|v| !v.is_empty()) {
            candidates.push(PathBuf::from(extra));
        }
        let mut masked = Vec::new();
        for dir in candidates {
            if let Ok(real) = fs::canonicalize(&dir) {
                if real == root {
                    return Err("workspace root is a masked directory".to_string());
                }
                if real.is_dir() && real.starts_with(root) {
                    masked.push(real);
                }
            }
        }
        Ok(RootLayout { toolchains, path_dirs, masked })
    }

    fn path_env(&self) -> String {
        let dirs: Vec<String> =
            self.path_dirs.iter().map(|p| p.to_string_lossy().to_string()).collect();
        dirs.join(":")
    }
}

/// Builds a minimal root on `stage` and pivots into it. The workload sees read-only system
/// directories, a private /tmp, /var/tmp, /dev and /proc, and its workspace at the usual path.
/// Nothing else of the host is mounted, so there is no list of secrets that could be incomplete.
fn enter_private_root(workspace: &Path, stage: &Path, layout: &RootLayout) -> Result<(), String> {
    let rc = unsafe {
        mount(std::ptr::null(), b"/\0".as_ptr() as *const c_char, std::ptr::null(), MS_REC | MS_PRIVATE, std::ptr::null())
    };
    if rc != 0 {
        return Err(os_err("detach mount propagation"));
    }
    let strict = MS_NOSUID | MS_NODEV | MS_NOEXEC;
    mount_fs("tmpfs", stage, MS_NOSUID | MS_NODEV, "size=1m,mode=0755")?;

    if !Path::new("/usr/bin").is_dir() {
        return Err("host has no /usr/bin".to_string());
    }
    for dir in ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"] {
        expose_read_only(stage, Path::new(dir))?;
    }
    for dir in &layout.toolchains {
        expose_read_only(stage, dir)?;
    }

    let etc = stage.join("etc");
    make_dir(&etc)?;
    for name in ETC_ESSENTIALS {
        expose_read_only(stage, &Path::new("/etc").join(name))?;
    }
    // Generated, so that account names and host names of the server stay private.
    for (name, text) in [
        ("passwd", format!("root:x:0:0:root:/:/usr/sbin/nologin\nsandbox:x:1000:1000:sandbox:{RUN_DIR}/home:/bin/sh\n")),
        ("group", "root:x:0:\nsandbox:x:1000:\n".to_string()),
        ("hosts", "127.0.0.1 localhost sandbox\n::1 localhost\n".to_string()),
    ] {
        fs::write(etc.join(name), text).map_err(|e| format!("write /etc/{name}: {e}"))?;
    }

    let dev = stage.join("dev");
    make_dir(&dev)?;
    for node in ["null", "zero", "full", "random", "urandom", "tty"] {
        let target = dev.join(node);
        fs::write(&target, b"").map_err(|e| format!("create /dev/{node}: {e}"))?;
        bind(&Path::new("/dev").join(node), &target)?;
    }
    for (name, target) in [
        ("fd", "/proc/self/fd"),
        ("stdin", "/proc/self/fd/0"),
        ("stdout", "/proc/self/fd/1"),
        ("stderr", "/proc/self/fd/2"),
        ("ptmx", "pts/ptmx"),
    ] {
        std::os::unix::fs::symlink(target, dev.join(name)).map_err(|e| format!("/dev/{name}: {e}"))?;
    }
    make_dir(&dev.join("shm"))?;
    mount_fs("tmpfs", &dev.join("shm"), strict, "size=256m,mode=1777")?;
    make_dir(&dev.join("pts"))?;
    mount_fs("devpts", &dev.join("pts"), MS_NOSUID | MS_NOEXEC, "newinstance,ptmxmode=0666,mode=0620")?;

    // The host /proc must still be mounted here: the kernel only allows a fresh procfs in a user
    // namespace while a fully visible one exists.
    let proc_dir = stage.join("proc");
    make_dir(&proc_dir)?;
    // Read-only, because under systemd's ProtectKernelTunables= the only uncovered view is the read-only one that
    // nyxd.service provides, and a new procfs must not be less strict than it. Without that view, newer kernels
    // (not 7.0, but 7.4) still allow a procfs that shows processes only.
    let proc_flags = strict | MS_RDONLY;
    mount_fs("proc", &proc_dir, proc_flags, "")
        .or_else(|full| mount_fs("proc", &proc_dir, proc_flags, "subset=pid").map_err(|_| full))?;

    // A shared /tmp exposes host sockets, such as Chromium's SingletonSocket, to an offline workload.
    for tmp in ["tmp", "var/tmp"] {
        make_dir(&stage.join(tmp))?;
        mount_fs("tmpfs", &stage.join(tmp), strict, "size=256m,mode=1777")?;
    }
    let run = under(stage, Path::new(RUN_DIR));
    make_dir(&run)?;
    mount_fs("tmpfs", &run, MS_NOSUID | MS_NODEV, "size=1g,mode=0700")?;
    make_dir(&run.join("home"))?;
    make_dir(&run.join("tmp"))?;

    let ws = under(stage, workspace);
    make_dir(&ws)?;
    bind(workspace, &ws)?;
    set_mount_attrs(&ws, MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV, true)?;
    for dir in &layout.masked {
        mount_fs("tmpfs", &under(stage, dir), strict, "size=4k,mode=0000")?;
    }
    set_mount_attrs(stage, MOUNT_ATTR_RDONLY, false)?;

    let c_stage = c_path(stage)?;
    unsafe {
        // pivot_root(".", ".") stacks the old root on top of the new one, so one unmount removes it.
        if chdir(c_stage.as_ptr()) != 0 {
            return Err(os_err("chdir to the new root"));
        }
        if syscall(SYS_PIVOT_ROOT, b".\0".as_ptr() as *const c_char, b".\0".as_ptr() as *const c_char) != 0 {
            return Err(os_err("pivot_root"));
        }
        if umount2(b".\0".as_ptr() as *const c_char, MNT_DETACH) != 0 {
            return Err(os_err("detach the host root"));
        }
        if chdir(b"/\0".as_ptr() as *const c_char) != 0 {
            return Err(os_err("chdir /"));
        }
    }
    Ok(())
}

/// Runs a trivial command through the complete isolation path.
pub fn self_test() -> Result<(), String> {
    let dir = std::env::temp_dir().join(format!("nyx-sb-check-{}", process::id()));
    fs::create_dir_all(&dir).map_err(|e| format!("self-test directory: {e}"))?;
    let res = exec_sandboxed(&ExecOptions {
        root: dir.clone(),
        cwd: ".".to_string(),
        mode: NetMode::Offline,
        timeout_ms: 5000,
        mem_mb: DEFAULT_MEM_MB,
        max_pids: DEFAULT_MAX_PIDS,
        command: vec!["/bin/sh".to_string(), "-c".to_string(), "exit 0".to_string()],
    });
    let _ = fs::remove_dir(&dir);
    match res? {
        r if r.exit_code == 0 => Ok(()),
        r if r.timed_out => Err("self-test timed out".to_string()),
        r => Err(r.stderr),
    }
}

/// Brings up `lo` (interface index 1) inside a fresh CLONE_NEWNET via rtnetlink RTM_NEWLINK.
fn bring_loopback_up() -> bool {
    unsafe {
        let fd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_ROUTE);
        if fd < 0 {
            return false;
        }
        let req = NlLinkUpReq {
            nlmsg_len: std::mem::size_of::<NlLinkUpReq>() as u32,
            nlmsg_type: RTM_NEWLINK,
            nlmsg_flags: NLM_F_REQUEST | NLM_F_ACK,
            nlmsg_seq: 1,
            nlmsg_pid: 0,
            ifi_family: 0,
            ifi_pad: 0,
            ifi_type: 0,
            ifi_index: 1,
            ifi_flags: IFF_UP,
            ifi_change: IFF_UP,
        };
        let sent = send(
            fd,
            &req as *const NlLinkUpReq as *const c_void,
            std::mem::size_of::<NlLinkUpReq>(),
            0,
        );
        if sent != std::mem::size_of::<NlLinkUpReq>() as isize {
            close(fd);
            return false;
        }
        let mut ack = [0u8; 256];
        let recvd = recv(fd, ack.as_mut_ptr() as *mut c_void, ack.len(), 0);
        close(fd);
        if recvd < 20 {
            return false;
        }
        let err_code = i32::from_ne_bytes([ack[16], ack[17], ack[18], ack[19]]);
        err_code == 0
    }
}

/// Syscall numbers the filter needs for one architecture.
struct SeccompArch {
    audit_arch: u32,
    clone: u32,
    /// x86_64 also accepts x32 calls: same audit arch, numbers offset by 0x4000_0000.
    has_x32: bool,
    denied: &'static [u32],
}

#[cfg(any(target_arch = "x86_64", test))]
const SECCOMP_X86_64: SeccompArch = SeccompArch {
    audit_arch: 0xc000_003e,
    clone: 56,
    has_x32: true,
    denied: &[
        101, // ptrace
        155, // pivot_root
        161, // chroot
        165, // mount
        166, // umount2
        246, // kexec_load
        248, // add_key
        249, // request_key
        250, // keyctl
        272, // unshare
        298, // perf_event_open
        304, // open_by_handle_at
        308, // setns
        310, // process_vm_readv
        311, // process_vm_writev
        320, // kexec_file_load
        321, // bpf
        323, // userfaultfd
    ],
};

#[cfg(any(target_arch = "aarch64", test))]
const SECCOMP_AARCH64: SeccompArch = SeccompArch {
    audit_arch: 0xc000_00b7,
    clone: 220,
    has_x32: false,
    denied: &[
        39,  // umount2
        40,  // mount
        41,  // pivot_root
        51,  // chroot
        97,  // unshare
        104, // kexec_load
        117, // ptrace
        217, // add_key
        218, // request_key
        219, // keyctl
        241, // perf_event_open
        265, // open_by_handle_at
        268, // setns
        270, // process_vm_readv
        271, // process_vm_writev
        280, // bpf
        282, // userfaultfd
        294, // kexec_file_load
    ],
};

/// Calls added after the syscall tables were unified: one number on both architectures.
const DENIED_COMMON: &[u32] = &[
    425, // io_uring_setup
    426, // io_uring_enter
    427, // io_uring_register
    428, // open_tree
    429, // move_mount
    430, // fsopen
    431, // fsconfig
    432, // fsmount
    433, // fspick
    438, // pidfd_getfd
    442, // mount_setattr
];
const NR_CLONE3: u32 = 435;
/// CLONE_NEWNS | NEWCGROUP | NEWUTS | NEWIPC | NEWUSER | NEWPID | NEWNET
const CLONE_NS_MASK: u32 = 0x7e02_0000;

const BPF_LD_W_ABS: u16 = 0x20;
const BPF_JEQ_K: u16 = 0x15;
const BPF_JGE_K: u16 = 0x35;
const BPF_JSET_K: u16 = 0x45;
const BPF_RET_K: u16 = 0x06;

const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
const SECCOMP_RET_EPERM: u32 = 0x0005_0001;
const SECCOMP_RET_ENOSYS: u32 = 0x0005_0026;

/// Builds the seccomp-bpf program that blocks kernel escape and namespace nesting.
///
/// `clone` keeps its flags in the first argument on both architectures, so namespace flags can be
/// refused there. `clone3` passes them through a pointer that BPF cannot follow, so the call reports
/// ENOSYS and libc falls back to `clone`.
fn build_seccomp_filter(arch: &SeccompArch) -> Vec<SockFilter> {
    let op = |code: u16, jt: u8, jf: u8, k: u32| SockFilter { code, jt, jf, k };
    let denied: Vec<u32> = arch.denied.iter().chain(DENIED_COMMON).copied().collect();

    let mut f = vec![
        op(BPF_LD_W_ABS, 0, 0, 4), // seccomp_data.arch
        op(BPF_JEQ_K, 1, 0, arch.audit_arch),
        op(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
        op(BPF_LD_W_ABS, 0, 0, 0), // seccomp_data.nr
        op(BPF_JEQ_K, 0, 1, NR_CLONE3),
        op(BPF_RET_K, 0, 0, SECCOMP_RET_ENOSYS),
    ];
    // The tail after the last comparison is: ld args[0], jset, ALLOW, EPERM.
    if arch.has_x32 {
        f.push(op(BPF_JGE_K, (denied.len() + 4) as u8, 0, 0x4000_0000));
    }
    for (i, &nr) in denied.iter().enumerate() {
        f.push(op(BPF_JEQ_K, (denied.len() - i + 3) as u8, 0, nr));
    }
    f.push(op(BPF_JEQ_K, 0, 2, arch.clone));
    f.push(op(BPF_LD_W_ABS, 0, 0, 16)); // low half of seccomp_data.args[0], little endian
    f.push(op(BPF_JSET_K, 1, 0, CLONE_NS_MASK));
    f.push(op(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
    f.push(op(BPF_RET_K, 0, 0, SECCOMP_RET_EPERM));
    f
}

fn install_seccomp_filter() -> bool {
    #[cfg(target_arch = "x86_64")]
    let filter = build_seccomp_filter(&SECCOMP_X86_64);
    #[cfg(target_arch = "aarch64")]
    let filter = build_seccomp_filter(&SECCOMP_AARCH64);

    let prog = SockFprog {
        len: filter.len() as u16,
        filter: filter.as_ptr(),
    };
    unsafe {
        prctl(
            PR_SET_SECCOMP,
            SECCOMP_MODE_FILTER,
            &prog as *const SockFprog as c_ulong,
            0,
            0,
        ) == 0
    }
}

fn write_proc_map(outer_uid: u32, outer_gid: u32) -> bool {
    fs::write("/proc/self/setgroups", "deny\n").is_ok()
        && fs::write("/proc/self/uid_map", format!("1000 {outer_uid} 1\n")).is_ok()
        && fs::write("/proc/self/gid_map", format!("1000 {outer_gid} 1\n")).is_ok()
}

fn close_extra_fds(keep_max: c_int) {
    let first = (keep_max + 1) as c_ulong;
    let rc = unsafe { syscall(SYS_CLOSE_RANGE, first, u32::MAX as c_ulong, 0 as c_ulong) };
    if rc != 0 {
        for fd in (keep_max + 1)..4096 {
            unsafe {
                close(fd);
            }
        }
    }
}

/// Per-process limits. Memory is limited through RLIMIT_DATA, which counts writable private memory.
/// RLIMIT_AS is left alone on purpose: Go and V8 reserve many GiB of address space that they never
/// touch, so an address-space limit breaks them without saving any memory.
fn apply_rlimits(timeout_ms: u64, mem_mb: u64, max_pids: u64) -> bool {
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get() as u64);
    let cpu_secs = timeout_ms.div_ceil(1000).max(1).saturating_mul(cpus) + 5;
    let limits = [
        (RLIMIT_CPU, cpu_secs),
        (RLIMIT_FSIZE, 256 * 1024 * 1024),
        (RLIMIT_DATA, mem_mb.max(256).saturating_mul(1024 * 1024)),
        (RLIMIT_CORE, 0),
        (RLIMIT_NPROC, max_pids.max(64)),
        (RLIMIT_NOFILE, 1024),
    ];
    limits.iter().all(|&(res, val)| {
        // A lower hard limit set by the caller stays in force.
        let mut cur = RLimit { rlim_cur: 0, rlim_max: 0 };
        let hard = if unsafe { getrlimit(res, &mut cur) } == 0 {
            val.min(cur.rlim_max)
        } else {
            val
        };
        let rl = RLimit { rlim_cur: hard, rlim_max: hard };
        unsafe { setrlimit(res, &rl) == 0 }
    })
}

fn reap_descendants_under(root_pid: c_int) {
    let mut to_kill = Vec::new();
    if let Ok(entries) = fs::read_dir("/proc") {
        let mut children_map: std::collections::HashMap<c_int, Vec<c_int>> =
            std::collections::HashMap::new();
        for e in entries.flatten() {
            let Ok(pid) = e.file_name().to_string_lossy().parse::<c_int>() else {
                continue;
            };
            let stat_path = e.path().join("stat");
            let Ok(stat) = fs::read_to_string(stat_path) else {
                continue;
            };
            if let Some(rparen) = stat.rfind(')') {
                let rest: Vec<&str> = stat[rparen + 1..].split_whitespace().collect();
                if rest.len() >= 2 {
                    if let Ok(ppid) = rest[1].parse::<c_int>() {
                        children_map.entry(ppid).or_default().push(pid);
                    }
                }
            }
        }
        let mut stack = vec![root_pid];
        while let Some(cur) = stack.pop() {
            if let Some(kids) = children_map.get(&cur) {
                for &k in kids {
                    to_kill.push(k);
                    stack.push(k);
                }
            }
        }
    }
    for pid in to_kill {
        unsafe {
            let _ = kill(pid, SIGKILL);
        }
    }
}

fn read_fd_bounded(fd: c_int) -> (String, bool) {
    let mut file = unsafe { fs::File::from_raw_fd(fd) };
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut truncated = false;
    loop {
        match file.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() < MAX_CAPTURE_BYTES {
                    let take = n.min(MAX_CAPTURE_BYTES - buf.len());
                    buf.extend_from_slice(&chunk[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    (String::from_utf8_lossy(&buf).to_string(), truncated)
}

/// Parses `http://[user:pass@]host:port` into `(userinfo_opt, host_port)` for the netns proxy bridge.
fn parse_proxy_url(raw: &str) -> Result<(Option<String>, String), String> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(trimmed);
    let authority = rest.split('/').next().unwrap_or(rest);
    if authority.is_empty() {
        return Err("empty proxy URL authority".to_string());
    }
    let (userinfo, hostport) = match authority.rfind('@') {
        Some(idx) => (Some(authority[..idx].to_string()), authority[idx + 1..].to_string()),
        None => (None, authority.to_string()),
    };
    if !hostport.contains(':') {
        return Err(format!("proxy URL missing port: {hostport}"));
    }
    Ok((userinfo, hostport))
}

fn relay_unix_to_tcp(mut unix: UnixStream, host_tcp_addr: String) {
    let Ok(mut tcp) = TcpStream::connect(&host_tcp_addr) else {
        return;
    };
    let (Ok(mut u_r), Ok(mut t_w)) = (unix.try_clone(), tcp.try_clone()) else {
        return;
    };
    let h = std::thread::spawn(move || {
        let _ = io::copy(&mut u_r, &mut t_w);
        let _ = t_w.shutdown(Shutdown::Write);
    });
    let _ = io::copy(&mut tcp, &mut unix);
    let _ = unix.shutdown(Shutdown::Write);
    let _ = h.join();
}

fn relay_tcp_to_unix(mut tcp: TcpStream, sock_path: PathBuf) {
    let Ok(mut unix) = UnixStream::connect(&sock_path) else {
        return;
    };
    let (Ok(mut t_r), Ok(mut u_w)) = (tcp.try_clone(), unix.try_clone()) else {
        return;
    };
    let h = std::thread::spawn(move || {
        let _ = io::copy(&mut t_r, &mut u_w);
        let _ = u_w.shutdown(Shutdown::Write);
    });
    let _ = io::copy(&mut unix, &mut tcp);
    let _ = tcp.shutdown(Shutdown::Write);
    let _ = h.join();
}

pub fn exec_sandboxed(opts: &ExecOptions) -> Result<ExecResult, String> {
    if opts.command.is_empty() {
        return Err("missing command".to_string());
    }
    let work_dir = resolve_confined_path(&opts.root, &opts.cwd, false, false)?;
    if !work_dir.is_dir() {
        return Err("working directory does not exist".to_string());
    }

    let caps = probe_capabilities();

    // Principle P4: 100% Fail-Closed — BOTH Offline and Proxy modes require full user/mount/pid/net
    // namespace isolation + PR_SET_NO_NEW_PRIVS. Unsandboxed fallback is strictly forbidden.
    if !(caps.userns && caps.mntns && caps.pidns && caps.netns && caps.no_new_privs) {
        return Ok(ExecResult {
            exit_code: 126,
            timed_out: false,
            isolated_namespaces: false,
            stdout: String::new(),
            stderr: "fail-closed: full Linux user/mount/pid/net namespace isolation is required"
                .to_string(),
            truncated: false,
            duration_ms: 0,
        });
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let root_canon = fs::canonicalize(&opts.root)
        .map_err(|e| format!("failed to canonicalize root: {e}"))?;
    let layout = RootLayout::plan(&root_canon)?;
    // Empty host directory on which the child mounts its new root. Nothing is ever written to it.
    let stage = std::env::temp_dir().join(format!("nyx-sb-{}-{}", process::id(), stamp));
    fs::create_dir_all(&stage).map_err(|e| format!("failed to create sandbox stage: {e}"))?;
    let _ = fs::set_permissions(&stage, fs::Permissions::from_mode(0o700));

    // In Proxy mode, run a host-netns AF_UNIX -> host egress TCP relay outside the child's CLONE_NEWNET.
    // The bridge directory does not exist in the child's private root, so the sandboxed workload can
    // ONLY reach the single approved egress proxy through supervisor's in-netns 127.0.0.1!
    let mut bridge_dir: Option<PathBuf> = None;
    let mut bridge_sock: Option<PathBuf> = None;
    let mut bridge_listener: Option<(UnixListener, String)> = None;
    let mut proxy_userinfo: Option<String> = None;
    let bridge_stop = Arc::new(AtomicBool::new(false));

    if let NetMode::Proxy(ref proxy_url) = opts.mode {
        let (uinfo, host_addr) = parse_proxy_url(proxy_url)?;
        proxy_userinfo = uinfo;
        let bdir = std::env::temp_dir().join(format!("nyx-sbb-{}-{}", process::id(), stamp));
        fs::create_dir_all(&bdir).map_err(|e| format!("failed to create proxy bridge dir: {e}"))?;
        let _ = fs::set_permissions(&bdir, fs::Permissions::from_mode(0o700));
        let spath = bdir.join("egress.sock");
        let ulistener = UnixListener::bind(&spath)
            .map_err(|e| format!("failed to bind proxy bridge socket: {e}"))?;
        let _ = fs::set_permissions(&spath, fs::Permissions::from_mode(0o600));
        bridge_dir = Some(bdir);
        bridge_sock = Some(spath);
        bridge_listener = Some((ulistener, host_addr));
    }

    let mut base_env = vec![
        format!("HOME={RUN_DIR}/home"),
        format!("TMPDIR={RUN_DIR}/tmp"),
        format!("GOTMPDIR={RUN_DIR}/tmp"),
        "GOTOOLCHAIN=local".to_string(),
        "GOTELEMETRY=off".to_string(),
        format!("PATH={}", layout.path_env()),
        "LANG=C.UTF-8".to_string(),
        "TERM=dumb".to_string(),
        "PYTHONUNBUFFERED=1".to_string(),
        "GIT_TERMINAL_PROMPT=0".to_string(),
        "GIT_CONFIG_NOSYSTEM=1".to_string(),
        "GIT_CONFIG_GLOBAL=/dev/null".to_string(),
        "NYX_SANDBOX=1".to_string(),
    ];
    if opts.mode == NetMode::Offline {
        base_env.push("GOPROXY=off".to_string());
    }

    let c_cmd = CString::new(opts.command[0].as_str()).map_err(|_| "invalid command")?;
    let c_args: Vec<CString> = opts
        .command
        .iter()
        .map(|s| CString::new(s.as_str()).map_err(|_| "invalid arg".to_string()))
        .collect::<Result<_, _>>()?;
    let mut argv_ptrs: Vec<*const c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
    argv_ptrs.push(std::ptr::null());

    let c_cwd = CString::new(work_dir.to_string_lossy().as_bytes())
        .map_err(|_| "invalid working directory")?;

    let cleanup = |bridge_dir: &Option<PathBuf>| {
        if let Some(bd) = bridge_dir {
            let _ = fs::remove_dir_all(bd);
        }
        let _ = fs::remove_dir(&stage);
    };

    // stdout, stderr, setup report
    let mut pipes = [[-1 as c_int; 2]; 3];
    for i in 0..pipes.len() {
        if unsafe { pipe(pipes[i].as_mut_ptr()) } != 0 {
            for fd in pipes.iter().take(i).flatten() {
                unsafe { close(*fd) };
            }
            drop(bridge_listener);
            cleanup(&bridge_dir);
            return Err("pipe failed".to_string());
        }
    }
    let [out_pipe, err_pipe, setup_pipe] = pipes;

    let outer_uid = unsafe { getuid() };
    let outer_gid = unsafe { getgid() };
    let started = Instant::now();

    let supervisor_pid = unsafe { fork() };
    if supervisor_pid < 0 {
        for fd in pipes.iter().flatten() {
            unsafe { close(*fd) };
        }
        drop(bridge_listener);
        cleanup(&bridge_dir);
        return Err("fork failed".to_string());
    }

    if supervisor_pid == 0 {
        // Child supervisor process (single-threaded after fork)
        unsafe {
            let _ = prctl(PR_SET_PDEATHSIG, SIGKILL as c_ulong, 0, 0, 0);
            let _ = prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
            let _ = setsid();
            // Move the three write ends to 1, 2 and SETUP_FD. Go through high numbers first, so no
            // dup2 can overwrite an end that is still needed.
            let high = [
                fcntl(out_pipe[1], F_DUPFD, 64 as c_int),
                fcntl(err_pipe[1], F_DUPFD, 64 as c_int),
                fcntl(setup_pipe[1], F_DUPFD, 64 as c_int),
            ];
            if high.iter().any(|&fd| fd < 0)
                || dup2(high[0], 1) < 0
                || dup2(high[1], 2) < 0
                || dup2(high[2], SETUP_FD) < 0
                || fcntl(SETUP_FD, F_SETFD, FD_CLOEXEC) != 0
            {
                _exit(126);
            }
            close_extra_fds(SETUP_FD);

            // Step 1: Enter isolated user/IPC/UTS/network namespaces (ALWAYS CLONE_NEWNET!).
            // Note: CLONE_NEWPID is unshared AFTER spawning proxy_relay because Linux forbids
            // creating threads inside a process after unshare(CLONE_NEWPID).
            let flags = CLONE_NEWUSER | CLONE_NEWIPC | CLONE_NEWUTS | CLONE_NEWNET;
            if unshare(flags) != 0 {
                setup_failed(&os_err("unshare user/ipc/uts/net namespaces"));
            }
            if !write_proc_map(outer_uid, outer_gid) {
                setup_failed("writing the uid/gid map failed");
            }
            if !bring_loopback_up() {
                setup_failed("bringing up loopback failed");
            }
            let _ = sethostname(b"sandbox\0".as_ptr() as *const c_char, 7);

            let mut env_vec = base_env;
            let mut proxy_relay_pid: c_int = -1;
            if let Some(ref spath) = bridge_sock {
                let Ok(listener) = TcpListener::bind("127.0.0.1:0") else {
                    _exit(126);
                };
                let Ok(local_addr) = listener.local_addr() else {
                    _exit(126);
                };
                let inner_proxy = match proxy_userinfo {
                    Some(ref ui) if !ui.is_empty() => {
                        format!("http://{}@127.0.0.1:{}", ui, local_addr.port())
                    }
                    _ => format!("http://127.0.0.1:{}", local_addr.port()),
                };
                env_vec.push(format!("HTTP_PROXY={inner_proxy}"));
                env_vec.push(format!("HTTPS_PROXY={inner_proxy}"));
                env_vec.push(format!("ALL_PROXY={inner_proxy}"));
                env_vec.push(format!("http_proxy={inner_proxy}"));
                env_vec.push(format!("https_proxy={inner_proxy}"));
                env_vec.push(format!("all_proxy={inner_proxy}"));
                env_vec.push("NO_PROXY=".to_string());
                env_vec.push("no_proxy=".to_string());
                env_vec.push("NODE_USE_ENV_PROXY=1".to_string());

                // Fork dedicated proxy_relay child inside this isolated CLONE_NEWNET before unshare(CLONE_NEWPID).
                let rpid = fork();
                if rpid < 0 {
                    _exit(126);
                }
                if rpid == 0 {
                    let _ = prctl(PR_SET_PDEATHSIG, SIGKILL as c_ulong, 0, 0, 0);
                    // Close the pipes so proxy_relay never blocks parent's pipe EOF.
                    close(0);
                    close(1);
                    close(2);
                    close(SETUP_FD);
                    for incoming in listener.incoming() {
                        if let Ok(tcp) = incoming {
                            let sp = spath.clone();
                            std::thread::spawn(move || relay_tcp_to_unix(tcp, sp));
                        }
                    }
                    _exit(0);
                }
                proxy_relay_pid = rpid;
                drop(listener);
            }

            // Step 2: Now enter a fresh PID namespace so `inner` runs as PID 1.
            if unshare(CLONE_NEWPID) != 0 {
                if proxy_relay_pid > 0 {
                    let _ = kill(proxy_relay_pid, SIGKILL);
                }
                _exit(126);
            }

            let Ok(c_envs) = env_vec
                .iter()
                .map(|s| CString::new(s.as_str()))
                .collect::<Result<Vec<_>, _>>()
            else {
                if proxy_relay_pid > 0 {
                    let _ = kill(proxy_relay_pid, SIGKILL);
                }
                _exit(126);
            };
            let mut envp_ptrs: Vec<*const c_char> = c_envs.iter().map(|s| s.as_ptr()).collect();
            envp_ptrs.push(std::ptr::null());

            // Fork into the new PID namespace as PID 1; killing supervisor kills PID 1
            // which atomically destroys every descendant including `setsid` daemons.
            let inner = fork();
            if inner < 0 {
                if proxy_relay_pid > 0 {
                    let _ = kill(proxy_relay_pid, SIGKILL);
                }
                _exit(126);
            }
            if inner == 0 {
                let _ = prctl(PR_SET_PDEATHSIG, SIGKILL as c_ulong, 0, 0, 0);
                // Under memory pressure the kernel must pick the workload, never nyxd.
                let _ = fs::write("/proc/self/oom_score_adj", "1000");
                // The mount namespace is private to inner, so proxy_relay can still dial the bridge
                // socket, which does not exist in the new root.
                if unshare(CLONE_NEWNS) != 0 {
                    setup_failed(&os_err("unshare mount namespace"));
                }
                if let Err(e) = enter_private_root(&root_canon, &stage, &layout) {
                    setup_failed(&e);
                }
                if chdir(c_cwd.as_ptr()) != 0 {
                    setup_failed(&os_err("chdir to the working directory"));
                }
                if prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                    setup_failed(&os_err("no_new_privs"));
                }
                if !apply_rlimits(opts.timeout_ms, opts.mem_mb, opts.max_pids) {
                    setup_failed(&os_err("setrlimit"));
                }
                if !install_seccomp_filter() {
                    setup_failed(&os_err("seccomp filter"));
                }
                execvpe(c_cmd.as_ptr(), argv_ptrs.as_ptr(), envp_ptrs.as_ptr());
                let msg = format!("nyx-sandbox: {}\n", os_err(&opts.command[0]));
                let _ = io::Write::write_all(&mut io::stderr(), msg.as_bytes());
                _exit(127);
            }
            // Only inner may hold the report pipe open now.
            close(SETUP_FD);

            let mut st: c_int = 0;
            while waitpid(inner, &mut st, 0) < 0 {}
            if proxy_relay_pid > 0 {
                let _ = kill(proxy_relay_pid, SIGKILL);
                let mut rst: c_int = 0;
                let _ = waitpid(proxy_relay_pid, &mut rst, 0);
            }
            let code = if (st & 0x7f) == 0 {
                (st >> 8) & 0xff
            } else {
                128 + (st & 0x7f)
            };
            _exit(code);
        }
    }

    // Spawn host-netns bridge relay thread AFTER fork() so child never inherits thread state.
    let bridge_thread = bridge_listener.map(|(ulistener, host_addr)| {
        let stop_flag = Arc::clone(&bridge_stop);
        std::thread::spawn(move || {
            for incoming in ulistener.incoming() {
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                if let Ok(stream) = incoming {
                    let target = host_addr.clone();
                    std::thread::spawn(move || relay_unix_to_tcp(stream, target));
                }
            }
        })
    });

    // Parent process: close write ends, read pipes on two helper threads while enforcing timeout.
    unsafe {
        close(out_pipe[1]);
        close(err_pipe[1]);
        close(setup_pipe[1]);
    }
    let out_fd = out_pipe[0];
    let err_fd = err_pipe[0];
    let setup_fd = setup_pipe[0];

    let t_out = std::thread::spawn(move || read_fd_bounded(out_fd));
    let t_err = std::thread::spawn(move || read_fd_bounded(err_fd));
    let t_setup = std::thread::spawn(move || read_fd_bounded(setup_fd));

    let deadline = Duration::from_millis(opts.timeout_ms.max(100));
    let mut timed_out = false;
    let mut status: c_int = 0;

    loop {
        let rc = unsafe { waitpid(supervisor_pid, &mut status, WNOHANG) };
        if rc == supervisor_pid {
            break;
        }
        if started.elapsed() >= deadline {
            timed_out = true;
            unsafe {
                reap_descendants_under(supervisor_pid);
                let _ = kill(-supervisor_pid, SIGKILL);
                let _ = kill(supervisor_pid, SIGKILL);
                let _ = waitpid(supervisor_pid, &mut status, 0);
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }

    unsafe {
        let _ = kill(-supervisor_pid, SIGKILL);
    }

    if let Some(ref sp) = bridge_sock {
        bridge_stop.store(true, Ordering::SeqCst);
        let _ = UnixStream::connect(sp);
    }
    if let Some(h) = bridge_thread {
        let _ = h.join();
    }
    cleanup(&bridge_dir);

    let (stdout, out_trunc) = t_out.join().unwrap_or_default();
    let (stderr, err_trunc) = t_err.join().unwrap_or_default();
    let (setup_error, _) = t_setup.join().unwrap_or_default();
    if !setup_error.is_empty() {
        return Ok(ExecResult {
            exit_code: 126,
            timed_out: false,
            isolated_namespaces: false,
            stdout: String::new(),
            stderr: format!("fail-closed: sandbox setup failed: {setup_error}"),
            truncated: false,
            duration_ms: started.elapsed().as_millis() as u64,
        });
    }

    let exit_code = if timed_out {
        124
    } else if (status & 0x7f) == 0 {
        (status >> 8) & 0xff
    } else {
        128 + (status & 0x7f)
    };

    Ok(ExecResult {
        exit_code,
        timed_out,
        isolated_namespaces: true,
        stdout,
        stderr,
        truncated: out_trunc || err_trunc,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

pub fn workspace_identity(root: &Path) -> Result<(String, u64, u64), String> {
    use std::os::unix::fs::MetadataExt;
    let canon = fs::canonicalize(root).map_err(|e| format!("workspace stat failed: {e}"))?;
    let meta = fs::metadata(&canon).map_err(|e| format!("workspace metadata failed: {e}"))?;
    if !meta.is_dir() {
        return Err("workspace root is not a directory".to_string());
    }
    Ok((canon.to_string_lossy().to_string(), meta.dev(), meta.ino()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn strips_secrets_and_kills_setsid_child_on_timeout() {
        let dir = std::env::temp_dir().join(format!("nyx-sb-test-{}", process::id()));
        let _ = fs::create_dir_all(&dir);
        std::env::set_var("NYX_TEST_SECRET_TOKEN", "SUPER_SECRET_DO_NOT_LEAK");

        let caps = probe_capabilities();
        let offline = exec_sandboxed(&ExecOptions {
            root: dir.clone(),
            cwd: ".".to_string(),
            mode: NetMode::Offline,
            timeout_ms: 5000,
            mem_mb: 512,
            max_pids: 64,
            command: vec!["/bin/sh".to_string(), "-c".to_string(), "echo OK".to_string()],
        })
        .unwrap();
        if !caps.offline_capable {
            assert_eq!(offline.exit_code, 126);
            assert!(offline.stderr.contains("fail-closed"));
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        assert_eq!(offline.exit_code, 0, "stderr: {}", offline.stderr);
        assert_eq!(offline.stdout.trim(), "OK");

        // Exercise secret stripping and in-netns proxy env injection.
        let res = exec_sandboxed(&ExecOptions {
            root: dir.clone(),
            cwd: ".".to_string(),
            mode: NetMode::Proxy("http://nyx-task:tok@127.0.0.1:18080".to_string()),
            timeout_ms: 5000,
            mem_mb: 512,
            max_pids: 64,
            command: vec![
                "/bin/sh".to_string(),
                "-c".to_string(),
                "printf '%s|%s' \"${NYX_TEST_SECRET_TOKEN:-CLEAN}\" \"$HTTPS_PROXY\"".to_string(),
            ],
        })
        .unwrap();
        assert_eq!(res.exit_code, 0, "stderr: {}", res.stderr);
        assert!(
            res.stdout.starts_with("CLEAN|http://nyx-task:tok@127.0.0.1:"),
            "unexpected stdout: {}",
            res.stdout
        );

        // Exercise setsid background child termination unconditionally on timeout.
        let marker = dir.join("escaped.txt");
        let res_to = exec_sandboxed(&ExecOptions {
            root: dir.clone(),
            cwd: ".".to_string(),
            mode: NetMode::Proxy("http://127.0.0.1:18080".to_string()),
            timeout_ms: 250,
            mem_mb: 512,
            max_pids: 64,
            command: vec![
                "/bin/sh".to_string(),
                "-c".to_string(),
                format!(
                    "setsid /bin/sh -c 'sleep 0.5; echo LEAK > {}' >/dev/null 2>&1 & sleep 5",
                    marker.display()
                ),
            ],
        })
        .unwrap();
        assert!(res_to.timed_out);
        assert_eq!(res_to.exit_code, 124);
        std::thread::sleep(Duration::from_millis(650));
        assert!(
            !marker.exists(),
            "setsid background daemon survived sandbox timeout!"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn masks_nyx_secrets_while_preserving_workspace() {
        let caps = probe_capabilities();
        if !caps.offline_capable {
            return;
        }
        let base = std::env::temp_dir().join(format!("nyx-mntmask-test-{}", process::id()));
        let ws = base.join("workspace").join("demo");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&ws).unwrap();
        fs::write(base.join(".master.key"), "TOP_SECRET_MASTER_KEY_HEX").unwrap();
        fs::write(base.join("vault.pq.json"), "{\"secret\":\"vault\"}").unwrap();
        fs::write(ws.join("hello.txt"), "WORKSPACE_VISIBLE_OK").unwrap();

        let script = format!(
            "if [ -e '{}/{}' ]; then echo LEAK_MASTER_KEY; exit 9; fi; cat hello.txt",
            base.display(),
            ".master.key"
        );
        let res = exec_sandboxed(&ExecOptions {
            root: base.join("workspace"),
            cwd: "demo".to_string(),
            mode: NetMode::Proxy("http://127.0.0.1:18080".to_string()),
            timeout_ms: 5000,
            mem_mb: 512,
            max_pids: 64,
            command: vec!["/bin/sh".to_string(), "-c".to_string(), script],
        })
        .unwrap();
        let _ = fs::remove_dir_all(&base);
        assert_eq!(res.exit_code, 0, "stdout={} stderr={}", res.stdout, res.stderr);
        assert_eq!(res.stdout.trim(), "WORKSPACE_VISIBLE_OK");
    }

    #[test]
    fn proxy_mode_enforces_netns_and_forwards_only_proxy() {
        let caps = probe_capabilities();
        if !caps.offline_capable {
            return;
        }
        let dir = std::env::temp_dir().join(format!("nyx-netns-proxy-test-{}", process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // 1. Secret host loopback listener (simulates host nyxd/CDP) — MUST be unreachable inside sandbox!
        let secret_ln = TcpListener::bind("127.0.0.1:0").unwrap();
        let secret_port = secret_ln.local_addr().unwrap().port();

        // 2. Approved mock egress proxy listener — MUST be reachable via $HTTP_PROXY bridge!
        let proxy_ln = TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_port = proxy_ln.local_addr().unwrap().port();
        let proxy_done = Arc::new(AtomicBool::new(false));
        let proxy_done_bg = Arc::clone(&proxy_done);
        let proxy_srv = std::thread::spawn(move || {
            if let Ok((mut s, _)) = proxy_ln.accept() {
                if proxy_done_bg.load(Ordering::SeqCst) {
                    return;
                }
                let mut buf = [0u8; 512];
                let _ = s.read(&mut buf);
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nPROXY_OK!\n");
            }
        });

        let py_script = format!(
            "import os, socket, urllib.request\n\
pids = [x for x in os.listdir('/proc') if x.isdigit()]\n\
assert len(pids) <= 5, f'host /proc leaked: {{len(pids)}} pids'\n\
s = socket.socket()\n\
s.settimeout(1.0)\n\
try:\n\
\x20\x20s.connect(('127.0.0.1', {secret_port}))\n\
\x20\x20raise SystemExit('HOST_LOOPBACK_LEAK')\n\
except OSError:\n\
\x20\x20pass\n\
finally:\n\
\x20\x20s.close()\n\
opener = urllib.request.build_opener(urllib.request.ProxyHandler({{'http': os.environ['HTTP_PROXY']}}))\n\
body = opener.open('http://example.invalid/test', timeout=3).read().decode().strip()\n\
print(f'PIDS={{len(pids)}}|BODY={{body}}')\n"
        );

        let res = exec_sandboxed(&ExecOptions {
            root: dir.clone(),
            cwd: ".".to_string(),
            mode: NetMode::Proxy(format!("http://127.0.0.1:{proxy_port}")),
            timeout_ms: 8000,
            mem_mb: 512,
            max_pids: 64,
            command: vec!["python3".to_string(), "-c".to_string(), py_script],
        })
        .unwrap();

        proxy_done.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(format!("127.0.0.1:{proxy_port}"));
        drop(secret_ln);
        let _ = proxy_srv.join();
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(res.exit_code, 0, "stdout={} stderr={}", res.stdout, res.stderr);
        assert!(res.stdout.contains("BODY=PROXY_OK!"), "stdout={}", res.stdout);
    }

    fn test_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("nyx-sbt-{label}-{}", process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Runs a shell script offline in `root`, or returns None on hosts without user namespaces.
    fn run_offline(root: &Path, timeout_ms: u64, script: &str) -> Option<ExecResult> {
        if !probe_capabilities().offline_capable {
            return None;
        }
        let opts = ExecOptions {
            root: root.to_path_buf(),
            cwd: ".".to_string(),
            mode: NetMode::Offline,
            timeout_ms,
            mem_mb: DEFAULT_MEM_MB,
            max_pids: DEFAULT_MAX_PIDS,
            command: vec!["/bin/sh".to_string(), "-c".to_string(), script.to_string()],
        };
        Some(exec_sandboxed(&opts).unwrap())
    }

    #[test]
    fn private_tmp_hides_host_files_and_sockets() {
        let dir = test_dir("tmp");
        // Stands in for Chromium's SingletonSocket, which a network namespace does not block.
        let sock_dir = test_dir("sock");
        let _listener = UnixListener::bind(sock_dir.join("SingletonSocket")).unwrap();
        let var_tmp = PathBuf::from(format!("/var/tmp/nyx-sbt-{}", process::id()));
        fs::write(&var_tmp, "host").unwrap();
        let leak = PathBuf::from(format!("/tmp/nyx-sbt-leak-{}", process::id()));

        let script = format!(
            "[ -e '{sock}' ] && echo SOCKET_VISIBLE\n\
             [ -e '{var_tmp}' ] && echo VAR_TMP_VISIBLE\n\
             echo x > '{leak}' || echo TMP_NOT_WRITABLE\n\
             echo x > /var/tmp/a || echo VAR_TMP_NOT_WRITABLE\n\
             printf '#!/bin/sh\\necho TMP_EXEC_ALLOWED\\n' > /tmp/x; chmod +x /tmp/x; /tmp/x 2>/dev/null\n\
             printf '#!/bin/sh\\necho TMPDIR_EXEC_OK\\n' > $TMPDIR/x; chmod +x $TMPDIR/x; $TMPDIR/x\n",
            sock = sock_dir.join("SingletonSocket").display(),
            var_tmp = var_tmp.display(),
            leak = leak.display(),
        );
        let res = run_offline(&dir, 5000, &script);
        let leaked = leak.exists();
        let _ = fs::remove_file(&leak);
        let _ = fs::remove_file(&var_tmp);
        let _ = fs::remove_dir_all(&sock_dir);
        let _ = fs::remove_dir_all(&dir);
        let Some(res) = res else { return };
        assert_eq!(res.stdout.trim(), "TMPDIR_EXEC_OK", "stderr={}", res.stderr);
        assert!(!leaked, "a write to /tmp reached the host");
    }

    #[test]
    fn root_shows_only_system_directories_and_workspace() {
        let dir = test_dir("root");
        fs::write(dir.join("in.txt"), "input").unwrap();
        let Some(res) = run_offline(
            &dir,
            5000,
            "ls / | tr '\\n' ' '; echo\n\
             for p in /home /root /boot /sys /srv /mnt /var/lib /var/log /opt/nyx /run/user /run/dbus \
                      /etc/shadow /etc/hostname /etc/machine-id /etc/ssh /etc/nyx; do\n\
               [ -e $p ] && echo VISIBLE $p\n\
             done\n\
             touch /usr/nyx-probe /etc/nyx-probe /nyx-probe 2>/dev/null && echo SYSTEM_WRITABLE\n\
             cp in.txt out.txt && echo DONE",
        ) else {
            return;
        };
        let copied = fs::read_to_string(dir.join("out.txt")).unwrap_or_default();
        let _ = fs::remove_dir_all(&dir);
        let lines: Vec<&str> = res.stdout.trim().lines().collect();
        assert_eq!(lines.len(), 2, "stdout={} stderr={}", res.stdout, res.stderr);
        for name in lines[0].split_whitespace() {
            assert!(
                ["bin", "dev", "etc", "lib", "lib32", "lib64", "libx32", "opt", "proc", "run", "sbin", "tmp", "usr", "var"]
                    .contains(&name),
                "unexpected root entry {name}"
            );
        }
        assert_eq!(lines[1], "DONE");
        assert_eq!(copied, "input");
    }

    #[test]
    fn go_and_node_run_under_sandbox_limits() {
        let dir = test_dir("tools");
        fs::write(dir.join("go.mod"), "module probe\n\ngo 1.21\n").unwrap();
        fs::write(
            dir.join("a_test.go"),
            "package probe\n\nimport \"testing\"\n\nfunc TestAlloc(t *testing.T) {\n\tif b := make([]byte, 64<<20); len(b) == 0 {\n\t\tt.Fatal()\n\t}\n}\n",
        )
        .unwrap();
        fs::write(
            dir.join("n.js"),
            "const {Worker}=require('worker_threads');Buffer.alloc(64<<20,1);\
             new Worker('1',{eval:true}).on('exit',c=>console.log('NODE_OK',c));",
        )
        .unwrap();
        for (tool, script, want) in [
            ("go", "go test ./...", "ok"),
            ("node", "node n.js", "NODE_OK 0"),
        ] {
            let Some(found) = run_offline(&dir, 5000, &format!("command -v {tool}")) else {
                break;
            };
            if found.exit_code != 0 {
                eprintln!("{tool} is not installed in a system directory; not tested");
                continue;
            }
            let res = run_offline(&dir, 180_000, script).unwrap();
            assert!(
                res.exit_code == 0 && res.stdout.contains(want),
                "{tool}: exit={} stdout={} stderr={}",
                res.exit_code,
                res.stdout,
                res.stderr
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn nested_namespaces_are_refused_but_threads_work() {
        let dir = test_dir("nest");
        let clone_nr = if cfg!(target_arch = "aarch64") { 220 } else { 56 };
        let script = format!(
            "python3 - <<'EOF'\n\
import ctypes, threading\n\
libc = ctypes.CDLL(None, use_errno=True)\n\
for name, flag in (('user', 0x10000000), ('mnt', 0x20000), ('net', 0x40000000), ('pid', 0x20000000)):\n\
\x20\x20rc = libc.syscall({clone_nr}, flag | 17, 0, 0, 0, 0)\n\
\x20\x20if rc == 0: libc._exit(0)\n\
\x20\x20print(name, rc, ctypes.get_errno())\n\
print('clone3', libc.syscall(435, 0, 0), ctypes.get_errno())\n\
t = threading.Thread(target=lambda: print('thread ok')); t.start(); t.join()\n\
EOF"
        );
        let res = run_offline(&dir, 8000, &script);
        let _ = fs::remove_dir_all(&dir);
        let Some(res) = res else { return };
        assert_eq!(
            res.stdout.trim(),
            "user -1 1\nmnt -1 1\nnet -1 1\npid -1 1\nclone3 -1 38\nthread ok",
            "stderr={}",
            res.stderr
        );
    }

    /// Interprets the few BPF instructions that the filter uses.
    fn eval_filter(f: &[SockFilter], arch: u32, nr: u32, arg0: u64) -> u32 {
        let (mut pc, mut acc) = (0usize, 0u32);
        loop {
            let i = f[pc];
            pc += 1;
            let hit = match i.code {
                BPF_RET_K => return i.k,
                BPF_LD_W_ABS => {
                    acc = match i.k {
                        0 => nr,
                        4 => arch,
                        16 => arg0 as u32,
                        other => panic!("unexpected load offset {other}"),
                    };
                    continue;
                }
                BPF_JEQ_K => acc == i.k,
                BPF_JGE_K => acc >= i.k,
                BPF_JSET_K => acc & i.k != 0,
                other => panic!("unexpected opcode {other:#x}"),
            };
            pc += if hit { i.jt } else { i.jf } as usize;
        }
    }

    #[test]
    fn seccomp_filter_decides_correctly_on_both_architectures() {
        for (arch, read_nr) in [(&SECCOMP_X86_64, 0), (&SECCOMP_AARCH64, 63)] {
            let f = build_seccomp_filter(arch);
            let run = |nr: u32, arg0: u64| eval_filter(&f, arch.audit_arch, nr, arg0);
            assert_eq!(eval_filter(&f, 0x4000_0003, read_nr, 0), SECCOMP_RET_KILL_PROCESS);
            assert_eq!(run(read_nr, u64::MAX), SECCOMP_RET_ALLOW);
            assert_eq!(run(NR_CLONE3, 0), SECCOMP_RET_ENOSYS);
            for &nr in arch.denied.iter().chain(DENIED_COMMON) {
                assert_eq!(run(nr, 0), SECCOMP_RET_EPERM, "syscall {nr}");
            }
            // fork, and the flags glibc uses for threads
            assert_eq!(run(arch.clone, 17), SECCOMP_RET_ALLOW);
            assert_eq!(run(arch.clone, 0x003d_0f00), SECCOMP_RET_ALLOW);
            for ns in [CLONE_NEWNS, CLONE_NEWIPC, CLONE_NEWUTS, CLONE_NEWUSER, CLONE_NEWPID, CLONE_NEWNET, 0x0200_0000] {
                assert_eq!(run(arch.clone, ns as u64 | 17), SECCOMP_RET_EPERM, "flag {ns:#x}");
            }
        }
        let f = build_seccomp_filter(&SECCOMP_X86_64);
        let x32_mount = 0x4000_0000 | 165;
        assert_eq!(eval_filter(&f, SECCOMP_X86_64.audit_arch, x32_mount, 0), SECCOMP_RET_EPERM);
    }

    #[test]
    fn refuses_workspace_roots_that_would_expose_the_host() {
        for root in ["/", "/tmp", "/var", "/run", "/home", "/proc/self"] {
            assert!(RootLayout::plan(Path::new(root)).is_err(), "{root} accepted");
        }
        let dir = test_dir("vault");
        fs::write(dir.join(".master.key"), "k").unwrap();
        assert!(RootLayout::plan(&dir).is_err());
        fs::create_dir(dir.join("workspace")).unwrap();
        assert!(RootLayout::plan(&dir.join("workspace")).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }
}
