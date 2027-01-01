use std::ffi::{c_char, c_int, c_long, c_ulong, c_void, CString};
use std::fs;
use std::io::{self, Read};
use std::net::{Shutdown, TcpListener, TcpStream};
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

const MS_NOSUID: c_ulong = 2;
const MS_NODEV: c_ulong = 4;
const MS_NOEXEC: c_ulong = 8;
const MS_BIND: c_ulong = 4096;
const MS_REC: c_ulong = 16384;
const MS_PRIVATE: c_ulong = 1 << 18;
const MNT_DETACH: c_int = 2;

const PR_SET_PDEATHSIG: c_int = 1;
const PR_SET_SECCOMP: c_int = 22;
const PR_SET_CHILD_SUBREAPER: c_int = 36;
const PR_SET_NO_NEW_PRIVS: c_int = 38;
const SECCOMP_MODE_FILTER: c_ulong = 2;

const RLIMIT_CPU: c_int = 0;
const RLIMIT_FSIZE: c_int = 1;
const RLIMIT_NPROC: c_int = 6;
const RLIMIT_NOFILE: c_int = 7;
const RLIMIT_AS: c_int = 9;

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
    fn setrlimit(resource: c_int, rlim: *const RLimit) -> c_int;
    fn chdir(path: *const c_char) -> c_int;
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

fn collect_secret_mask_dirs(root_canon: &Path, extra_mask: Option<&Path>) -> Vec<PathBuf> {
    let mut targets: Vec<PathBuf> = Vec::new();
    let mut push_if_dir = |p: PathBuf| {
        if let Ok(c) = fs::canonicalize(&p) {
            if c.is_dir() && !targets.contains(&c) {
                targets.push(c);
            }
        }
    };
    push_if_dir(PathBuf::from("/var/lib/nyx"));
    push_if_dir(PathBuf::from("/run/nyx"));
    if let Some(ex) = extra_mask {
        push_if_dir(ex.to_path_buf());
    }
    if let Ok(extra) = std::env::var("NYX_MASK_DIR") {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            push_if_dir(PathBuf::from(trimmed));
        }
    }
    // Also auto-detect any ancestor of root_canon containing Nyx vault secrets (.master.key or vault.pq.json).
    let mut cur = root_canon.parent();
    while let Some(anc) = cur {
        if anc.join(".master.key").exists() || anc.join("vault.pq.json").exists() {
            push_if_dir(anc.to_path_buf());
        }
        cur = anc.parent();
    }
    // Sort shortest path first so parent mounts happen before any nested mounts.
    targets.sort_by_key(|p| p.as_os_str().len());
    targets
}

/// Mask Nyx daemon data, socket, and proxy-bridge directories inside the child's private mount
/// namespace while preserving bind-mounted access to `root_canon`. Returns false on any mount failure
/// so the caller fails closed.
fn mask_sensitive_mounts(root_canon: &Path, ws_stage: &Path, mask_targets: &[PathBuf]) -> bool {
    let Ok(c_root_slash) = CString::new("/") else {
        return false;
    };
    let Ok(c_root_canon) = CString::new(root_canon.to_string_lossy().as_bytes()) else {
        return false;
    };
    let Ok(c_stage) = CString::new(ws_stage.to_string_lossy().as_bytes()) else {
        return false;
    };
    let Ok(c_tmpfs) = CString::new("tmpfs") else {
        return false;
    };
    let Ok(c_opts_rw) = CString::new("size=64k,mode=0755") else {
        return false;
    };
    let Ok(c_opts_zero) = CString::new("size=4k,mode=0000") else {
        return false;
    };

    unsafe {
        // Always detach mount propagation from host namespace so private mounts never leak.
        if mount(
            std::ptr::null(),
            c_root_slash.as_ptr(),
            std::ptr::null(),
            MS_REC | MS_PRIVATE,
            std::ptr::null(),
        ) != 0
        {
            return false;
        }
        if mask_targets.is_empty() {
            return true;
        }
        let need_rebind = mask_targets.iter().any(|t| root_canon.starts_with(t));
        if need_rebind {
            if mount(
                c_root_canon.as_ptr(),
                c_stage.as_ptr(),
                std::ptr::null(),
                MS_BIND | MS_REC,
                std::ptr::null(),
            ) != 0
            {
                return false;
            }
        }
        for target in mask_targets {
            let Ok(c_target) = CString::new(target.to_string_lossy().as_bytes()) else {
                return false;
            };
            let contains_ws = root_canon.starts_with(target);
            let opts = if contains_ws {
                c_opts_rw.as_ptr()
            } else {
                c_opts_zero.as_ptr()
            };
            if mount(
                c_tmpfs.as_ptr(),
                c_target.as_ptr(),
                c_tmpfs.as_ptr(),
                MS_NOSUID | MS_NODEV | MS_NOEXEC,
                opts,
            ) != 0
            {
                return false;
            }
            if contains_ws {
                if fs::create_dir_all(root_canon).is_err() {
                    return false;
                }
                if mount(
                    c_stage.as_ptr(),
                    c_root_canon.as_ptr(),
                    std::ptr::null(),
                    MS_BIND | MS_REC,
                    std::ptr::null(),
                ) != 0
                {
                    return false;
                }
            }
        }
        if need_rebind {
            let _ = umount2(c_stage.as_ptr(), MNT_DETACH);
            let _ = fs::remove_dir(ws_stage);
        }
    }
    true
}

/// Remounts `/proc` inside the child's private PID + mount namespace so host PIDs are invisible.
fn mount_private_proc() -> bool {
    let Ok(c_proc) = CString::new("proc") else {
        return false;
    };
    let Ok(c_proc_dir) = CString::new("/proc") else {
        return false;
    };
    unsafe {
        mount(
            c_proc.as_ptr(),
            c_proc_dir.as_ptr(),
            c_proc.as_ptr(),
            MS_NOSUID | MS_NODEV | MS_NOEXEC,
            std::ptr::null(),
        ) == 0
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

/// Installs a baseline seccomp-bpf filter blocking kernel escape & namespace-nesting syscalls.
fn install_seccomp_filter() -> bool {
    const BPF_LD: u16 = 0x00;
    const BPF_W: u16 = 0x00;
    const BPF_ABS: u16 = 0x20;
    const BPF_JMP: u16 = 0x05;
    const BPF_JEQ: u16 = 0x10;
    const BPF_K: u16 = 0x00;
    const BPF_RET: u16 = 0x06;

    const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
    const SECCOMP_RET_ERRNO_EPERM: u32 = 0x0005_0001;
    const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;

    #[cfg(target_arch = "x86_64")]
    const AUDIT_ARCH: u32 = 0xc000_003e;
    #[cfg(target_arch = "x86_64")]
    const DENIED: &[u32] = &[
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
        425, // io_uring_setup
        426, // io_uring_enter
        427, // io_uring_register
    ];

    #[cfg(target_arch = "aarch64")]
    const AUDIT_ARCH: u32 = 0xc000_00b7;
    #[cfg(target_arch = "aarch64")]
    const DENIED: &[u32] = &[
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
        425, // io_uring_setup
        426, // io_uring_enter
        427, // io_uring_register
    ];

    let n = DENIED.len();
    let mut filter = Vec::with_capacity(n + 6);
    // 0: load seccomp_data.arch (offset 4)
    filter.push(SockFilter {
        code: BPF_LD | BPF_W | BPF_ABS,
        jt: 0,
        jf: 0,
        k: 4,
    });
    // 1: if arch == AUDIT_ARCH skip kill
    filter.push(SockFilter {
        code: BPF_JMP | BPF_JEQ | BPF_K,
        jt: 1,
        jf: 0,
        k: AUDIT_ARCH,
    });
    // 2: kill compat/foreign arch attempts
    filter.push(SockFilter {
        code: BPF_RET | BPF_K,
        jt: 0,
        jf: 0,
        k: SECCOMP_RET_KILL_PROCESS,
    });
    // 3: load seccomp_data.nr (offset 0)
    filter.push(SockFilter {
        code: BPF_LD | BPF_W | BPF_ABS,
        jt: 0,
        jf: 0,
        k: 0,
    });
    // 4..4+n: check denied syscalls; jt jumps directly to index 4+n+1 (DENY)
    for (i, &nr) in DENIED.iter().enumerate() {
        filter.push(SockFilter {
            code: BPF_JMP | BPF_JEQ | BPF_K,
            jt: (n - i) as u8,
            jf: 0,
            k: nr,
        });
    }
    // 4+n: allow
    filter.push(SockFilter {
        code: BPF_RET | BPF_K,
        jt: 0,
        jf: 0,
        k: SECCOMP_RET_ALLOW,
    });
    // 4+n+1: deny with EPERM
    filter.push(SockFilter {
        code: BPF_RET | BPF_K,
        jt: 0,
        jf: 0,
        k: SECCOMP_RET_ERRNO_EPERM,
    });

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

fn apply_rlimits(timeout_ms: u64, mem_mb: u64, max_pids: u64, in_userns: bool) {
    let cpu_secs = ((timeout_ms + 999) / 1000).max(1) + 5;
    let limits = [
        (RLIMIT_CPU, cpu_secs),
        (RLIMIT_FSIZE, 256 * 1024 * 1024),
        (RLIMIT_NOFILE, 256),
        (RLIMIT_AS, mem_mb.max(256) * 1024 * 1024),
    ];
    for (res, val) in limits {
        let rl = RLimit {
            rlim_cur: val,
            rlim_max: val,
        };
        unsafe {
            let _ = setrlimit(res, &rl);
        }
    }
    if in_userns {
        let rl = RLimit {
            rlim_cur: max_pids.max(64),
            rlim_max: max_pids.max(64),
        };
        unsafe {
            let _ = setrlimit(RLIMIT_NPROC, &rl);
        }
    }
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
    let ephemeral_home = std::env::temp_dir().join(format!(
        "nyx-sb-{}-{}",
        process::id(),
        stamp
    ));
    fs::create_dir_all(&ephemeral_home)
        .map_err(|e| format!("failed to create ephemeral sandbox home: {e}"))?;
    let _ = fs::set_permissions(&ephemeral_home, fs::Permissions::from_mode(0o700));

    let root_canon = fs::canonicalize(&opts.root)
        .map_err(|e| format!("failed to canonicalize root: {e}"))?;
    let ws_stage = ephemeral_home.join(".ws_stage");
    fs::create_dir_all(&ws_stage)
        .map_err(|e| format!("failed to create sandbox mount stage: {e}"))?;
    let _ = fs::set_permissions(&ws_stage, fs::Permissions::from_mode(0o700));

    // In Proxy mode, run a host-netns AF_UNIX -> host egress TCP relay outside the child's CLONE_NEWNET.
    // The bridge directory is mounted over with a mode=0000 tmpfs inside the child's CLONE_NEWNS so the
    // sandboxed workload can ONLY reach the single approved egress proxy through supervisor's in-netns 127.0.0.1!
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

    let mask_targets = collect_secret_mask_dirs(&root_canon, bridge_dir.as_deref());

    let base_env = vec![
        format!("HOME={}", ephemeral_home.display()),
        format!("TMPDIR={}", ephemeral_home.display()),
        "PATH=/usr/local/bin:/usr/bin:/bin".to_string(),
        "LANG=C.UTF-8".to_string(),
        "TERM=dumb".to_string(),
        "PYTHONUNBUFFERED=1".to_string(),
        "GIT_TERMINAL_PROMPT=0".to_string(),
        "GIT_CONFIG_NOSYSTEM=1".to_string(),
        "GIT_CONFIG_GLOBAL=/dev/null".to_string(),
        "NYX_SANDBOX=1".to_string(),
    ];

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

    let mut out_pipe = [0 as c_int; 2];
    let mut err_pipe = [0 as c_int; 2];
    unsafe {
        if pipe(out_pipe.as_mut_ptr()) != 0 {
            drop(bridge_listener);
            if let Some(ref bd) = bridge_dir {
                let _ = fs::remove_dir_all(bd);
            }
            let _ = fs::remove_dir_all(&ephemeral_home);
            return Err("stdout pipe failed".to_string());
        }
        if pipe(err_pipe.as_mut_ptr()) != 0 {
            close(out_pipe[0]);
            close(out_pipe[1]);
            drop(bridge_listener);
            if let Some(ref bd) = bridge_dir {
                let _ = fs::remove_dir_all(bd);
            }
            let _ = fs::remove_dir_all(&ephemeral_home);
            return Err("stderr pipe failed".to_string());
        }
    }

    let outer_uid = unsafe { getuid() };
    let outer_gid = unsafe { getgid() };
    let started = Instant::now();

    let supervisor_pid = unsafe { fork() };
    if supervisor_pid < 0 {
        unsafe {
            close(out_pipe[0]);
            close(out_pipe[1]);
            close(err_pipe[0]);
            close(err_pipe[1]);
        }
        drop(bridge_listener);
        if let Some(ref bd) = bridge_dir {
            let _ = fs::remove_dir_all(bd);
        }
        let _ = fs::remove_dir_all(&ephemeral_home);
        return Err("fork failed".to_string());
    }

    if supervisor_pid == 0 {
        // Child supervisor process (single-threaded after fork)
        unsafe {
            let _ = prctl(PR_SET_PDEATHSIG, SIGKILL as c_ulong, 0, 0, 0);
            let _ = prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
            let _ = setsid();
            close(out_pipe[0]);
            close(err_pipe[0]);
            let _ = dup2(out_pipe[1], 1);
            let _ = dup2(err_pipe[1], 2);
            close(out_pipe[1]);
            close(err_pipe[1]);
            close_extra_fds(2);

            // Step 1: Enter isolated user/IPC/UTS/network namespaces (ALWAYS CLONE_NEWNET!).
            // Note: CLONE_NEWPID is unshared AFTER spawning proxy_relay because Linux forbids
            // creating threads inside a process after unshare(CLONE_NEWPID).
            let flags = CLONE_NEWUSER | CLONE_NEWIPC | CLONE_NEWUTS | CLONE_NEWNET;
            if unshare(flags) != 0 {
                _exit(126);
            }
            if !write_proc_map(outer_uid, outer_gid) {
                _exit(126);
            }
            if !bring_loopback_up() {
                _exit(126);
            }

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
                    // Close stdout/stderr pipes so proxy_relay never blocks parent's pipe EOF.
                    close(0);
                    close(1);
                    close(2);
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
                // Isolate mount namespace inside inner (so bridge_dir can be masked away from inner
                // while proxy_relay still dials bridge_dir/egress.sock).
                if unshare(CLONE_NEWNS) != 0 {
                    _exit(126);
                }
                if !mask_sensitive_mounts(&root_canon, &ws_stage, &mask_targets) {
                    _exit(126);
                }
                if !mount_private_proc() {
                    _exit(126);
                }
                close_extra_fds(2);
                if prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                    _exit(126);
                }
                apply_rlimits(opts.timeout_ms, opts.mem_mb, opts.max_pids, true);
                if !install_seccomp_filter() {
                    _exit(126);
                }
                if chdir(c_cwd.as_ptr()) != 0 {
                    _exit(126);
                }
                execvpe(c_cmd.as_ptr(), argv_ptrs.as_ptr(), envp_ptrs.as_ptr());
                _exit(127);
            }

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
    }
    let out_fd = out_pipe[0];
    let err_fd = err_pipe[0];

    let t_out = std::thread::spawn(move || read_fd_bounded(out_fd));
    let t_err = std::thread::spawn(move || read_fd_bounded(err_fd));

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
    if let Some(ref bd) = bridge_dir {
        let _ = fs::remove_dir_all(bd);
    }

    let (stdout, out_trunc) = t_out.join().unwrap_or_default();
    let (stderr, err_trunc) = t_err.join().unwrap_or_default();
    let _ = fs::remove_dir_all(&ephemeral_home);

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
}
