mod confine;
mod recon;
mod sandbox;

use std::env;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::process;

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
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
    out.push('"');
    out
}

fn usage() -> ! {
    eprintln!(
        "nyx-sandbox {}\n\
         Usage:\n\
           nyx-sandbox check [--root <dir>]\n\
           nyx-sandbox read <root> <relpath>\n\
           nyx-sandbox write <root> <relpath>\n\
           nyx-sandbox list <root> [relpath]\n\
           nyx-sandbox audit <root> [relpath]\n\
           nyx-sandbox exec --root <dir> [--cwd <rel>] [--mode offline|proxy] [--proxy <url>] [--timeout-ms <ms>] [--mem-mb <mb>] [--max-pids <n>] -- <cmd> [args...]",
        env!("CARGO_PKG_VERSION")
    );
    process::exit(2);
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        usage();
    }
    match args[0].as_str() {
        "check" => {
            let mut root_opt: Option<PathBuf> = None;
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--root" && i + 1 < args.len() {
                    root_opt = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                } else {
                    usage();
                }
            }
            let mut caps = sandbox::probe_capabilities();
            let mut setup_json = String::new();
            if caps.offline_capable {
                // The namespaces can be available while a mount inside them is refused (for example
                // a fresh /proc under systemd's ProtectKernelTunables=), so run the real thing once.
                if let Err(err) = sandbox::self_test() {
                    caps.offline_capable = false;
                    setup_json = format!(",\"setup_error\":{}", json_escape(&err));
                }
            }
            let ws_json = if let Some(ref root) = root_opt {
                match sandbox::workspace_identity(root) {
                    Ok((path, dev, ino)) => format!(
                        ",\"workspace\":{{\"root\":{},\"dev\":{},\"ino\":{}}}",
                        json_escape(&path),
                        dev,
                        ino
                    ),
                    Err(err) => format!(",\"workspace_error\":{}", json_escape(&err)),
                }
            } else {
                String::new()
            };
            println!(
                "{{\"ok\":true,\"version\":\"{}\",\"userns\":{},\"pidns\":{},\"netns\":{},\"loopback_only\":{},\"offline_capable\":{},\"no_new_privs\":{}{}{}}}",
                env!("CARGO_PKG_VERSION"),
                caps.userns,
                caps.pidns,
                caps.netns,
                caps.loopback_only,
                caps.offline_capable,
                caps.no_new_privs,
                setup_json,
                ws_json
            );
        }
        "read" => {
            if args.len() != 3 {
                usage();
            }
            match confine::read_confined(&PathBuf::from(&args[1]), &args[2]) {
                Ok(bytes) => {
                    let _ = io::stdout().write_all(&bytes);
                }
                Err(e) => {
                    eprintln!("nyx-sandbox read: {e}");
                    process::exit(1);
                }
            }
        }
        "write" => {
            if args.len() != 3 {
                usage();
            }
            let mut data = Vec::new();
            if let Err(e) = io::stdin().read_to_end(&mut data) {
                eprintln!("nyx-sandbox write stdin: {e}");
                process::exit(1);
            }
            match confine::write_confined(&PathBuf::from(&args[1]), &args[2], &data) {
                Ok(path) => {
                    println!(
                        "{{\"ok\":true,\"path\":{},\"bytes\":{}}}",
                        json_escape(&path.to_string_lossy()),
                        data.len()
                    );
                }
                Err(e) => {
                    eprintln!("nyx-sandbox write: {e}");
                    process::exit(1);
                }
            }
        }
        "list" => {
            if args.len() < 2 || args.len() > 3 {
                usage();
            }
            let rel = args.get(2).map(|s| s.as_str()).unwrap_or(".");
            match confine::list_confined(&PathBuf::from(&args[1]), rel) {
                Ok(entries) => {
                    print!("{{\"ok\":true,\"entries\":[");
                    for (idx, (path, is_dir, size)) in entries.iter().enumerate() {
                        if idx > 0 {
                            print!(",");
                        }
                        print!(
                            "{{\"path\":{},\"dir\":{},\"size\":{}}}",
                            json_escape(path),
                            is_dir,
                            size
                        );
                    }
                    println!("]}}");
                }
                Err(e) => {
                    eprintln!("nyx-sandbox list: {e}");
                    process::exit(1);
                }
            }
        }
        "audit" => {
            if args.len() < 2 || args.len() > 3 {
                usage();
            }
            let root = PathBuf::from(&args[1]);
            let rel = args.get(2).map(|s| s.as_str()).unwrap_or(".");
            let target = match confine::resolve_confined_path(&root, rel, false, false) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("nyx-sandbox audit: {e}");
                    process::exit(1);
                }
            };
            match recon::audit_repo(&target) {
                Ok((files, findings)) => {
                    print!("{{\"ok\":true,\"files_scanned\":{},\"findings\":[", files);
                    for (idx, f) in findings.iter().enumerate() {
                        if idx > 0 {
                            print!(",");
                        }
                        print!(
                            "{{\"file\":{},\"line\":{},\"category\":{},\"severity\":{},\"rule\":{},\"snippet\":{}}}",
                            json_escape(&f.file),
                            f.line,
                            json_escape(f.category),
                            json_escape(f.severity),
                            json_escape(f.rule),
                            json_escape(&f.snippet)
                        );
                    }
                    println!("]}}");
                }
                Err(e) => {
                    eprintln!("nyx-sandbox audit: {e}");
                    process::exit(1);
                }
            }
        }
        "exec" => {
            let mut root: Option<PathBuf> = None;
            let mut cwd = ".".to_string();
            let mut mode_str = "offline".to_string();
            let mut proxy_url = String::new();
            let mut timeout_ms: u64 = 60_000;
            let mut mem_mb: u64 = sandbox::DEFAULT_MEM_MB;
            let mut max_pids: u64 = sandbox::DEFAULT_MAX_PIDS;
            let mut cmd: Vec<String> = Vec::new();

            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--" => {
                        cmd = args[i + 1..].to_vec();
                        break;
                    }
                    "--root" if i + 1 < args.len() => {
                        root = Some(PathBuf::from(&args[i + 1]));
                        i += 2;
                    }
                    "--cwd" if i + 1 < args.len() => {
                        cwd = args[i + 1].clone();
                        i += 2;
                    }
                    "--mode" if i + 1 < args.len() => {
                        mode_str = args[i + 1].clone();
                        i += 2;
                    }
                    "--proxy" if i + 1 < args.len() => {
                        proxy_url = args[i + 1].clone();
                        i += 2;
                    }
                    "--timeout-ms" if i + 1 < args.len() => {
                        timeout_ms = args[i + 1].parse().unwrap_or(60_000);
                        i += 2;
                    }
                    "--mem-mb" if i + 1 < args.len() => {
                        mem_mb = args[i + 1].parse().unwrap_or(sandbox::DEFAULT_MEM_MB);
                        i += 2;
                    }
                    "--max-pids" if i + 1 < args.len() => {
                        max_pids = args[i + 1].parse().unwrap_or(sandbox::DEFAULT_MAX_PIDS);
                        i += 2;
                    }
                    _ => usage(),
                }
            }
            let Some(root) = root else {
                usage();
            };
            let mode = match mode_str.as_str() {
                "offline" => sandbox::NetMode::Offline,
                "proxy" => {
                    if proxy_url.is_empty() {
                        eprintln!("nyx-sandbox exec: --proxy is required when --mode proxy");
                        process::exit(2);
                    }
                    sandbox::NetMode::Proxy(proxy_url)
                }
                _ => usage(),
            };
            let opts = sandbox::ExecOptions {
                root,
                cwd,
                mode,
                timeout_ms,
                mem_mb,
                max_pids,
                command: cmd,
            };
            match sandbox::exec_sandboxed(&opts) {
                Ok(res) => {
                    println!(
                        "{{\"ok\":{},\"exit_code\":{},\"timed_out\":{},\"isolated_namespaces\":{},\"duration_ms\":{},\"truncated\":{},\"stdout\":{},\"stderr\":{}}}",
                        res.exit_code == 0 && !res.timed_out,
                        res.exit_code,
                        res.timed_out,
                        res.isolated_namespaces,
                        res.duration_ms,
                        res.truncated,
                        json_escape(&res.stdout),
                        json_escape(&res.stderr)
                    );
                }
                Err(e) => {
                    eprintln!("nyx-sandbox exec: {e}");
                    process::exit(1);
                }
            }
        }
        _ => usage(),
    }
}
