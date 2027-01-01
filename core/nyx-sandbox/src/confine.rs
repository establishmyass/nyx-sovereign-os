use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(target_arch = "aarch64")]
const O_NOFOLLOW: i32 = 0x10000;
#[cfg(not(target_arch = "aarch64"))]
const O_NOFOLLOW: i32 = 0x20000;

const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// Blocked relative path prefixes/names to prevent Git hook RCE and secret tampering.
fn is_forbidden_rel(rel: &Path, allow_git_meta: bool, for_write: bool) -> Option<&'static str> {
    let parts: Vec<String> = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_string()),
            _ => None,
        })
        .collect();
    if parts.is_empty() {
        return None;
    }
    if !allow_git_meta && parts.iter().any(|p| p == ".git") {
        // Allow read-only inspection of non-sensitive git metadata only if explicitly permitted;
        // always block .git/hooks and .git/config writes.
        if for_write
            || parts.iter().any(|p| {
                p == "hooks"
                    || p == "config"
                    || p == "credentials"
                    || p.eq_ignore_ascii_case("git-credentials")
            })
        {
            return Some("access to protected .git metadata/hooks is blocked");
        }
    }
    if let Some(last) = parts.last() {
        let lower = last.to_ascii_lowercase();
        let is_env_example =
            lower == ".env.example" || lower == ".env.sample" || lower == ".env.template";
        if !is_env_example
            && (lower == ".env"
                || lower.starts_with(".env.")
                || lower == ".master.key"
                || lower == ".identity.mldsa87"
                || lower == ".kem.mlkem1024"
                || lower == "vault.pq.json"
                || lower == ".npmrc"
                || lower == ".netrc"
                || lower == ".pypirc"
                || lower == "credentials.json"
                || lower == "id_rsa"
                || lower == "id_rsa.pub"
                || lower == "id_ed25519"
                || lower == "id_ed25519.pub"
                || lower == "id_ecdsa"
                || lower == "id_ecdsa.pub"
                || lower.ends_with(".pem")
                || lower.ends_with(".key")
                || lower.ends_with(".p12")
                || lower.ends_with(".pfx")
                || lower.ends_with(".jks")
                || lower.ends_with(".kdbx")
                || lower.ends_with(".agekey")
                || lower.ends_with(".keystore"))
        {
            return Some("access to protected secret/key file is blocked");
        }
    }
    None
}

/// Canonicalize `root` and verify that `candidate` stays strictly confined within `root`
/// without traversing any symlink pointing outside `root` or into blocked `.git` metadata.
pub fn resolve_confined_path(
    root: &Path,
    candidate: &str,
    allow_git_meta: bool,
    for_write: bool,
) -> Result<PathBuf, String> {
    if candidate.contains('\0') {
        return Err("null byte in path".to_string());
    }
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("cannot canonicalize workspace root: {e}"))?;
    if !canon_root.is_dir() {
        return Err("workspace root is not a directory".to_string());
    }

    let trimmed = candidate.trim();
    if trimmed.is_empty() || trimmed == "." {
        if for_write {
            return Err("cannot write directly to workspace root directory".to_string());
        }
        return Ok(canon_root);
    }

    let raw = Path::new(trimmed);
    if raw.is_absolute() {
        return Err("absolute paths are not permitted; use workspace-relative path".to_string());
    }

    let mut cur = canon_root.clone();
    let mut rel_clean = PathBuf::new();

    for comp in raw.components() {
        match comp {
            Component::CurDir => continue,
            Component::ParentDir => {
                return Err("parent directory traversal ('..') is not permitted".to_string());
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err("absolute path component is not permitted".to_string());
            }
            Component::Normal(seg) => {
                let next = cur.join(seg);
                rel_clean.push(seg);

                if let Some(reason) = is_forbidden_rel(&rel_clean, allow_git_meta, for_write) {
                    return Err(reason.to_string());
                }

                match fs::symlink_metadata(&next) {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() {
                            // Resolve symlink and verify target stays strictly inside canon_root
                            // AND does not point into blocked .git metadata or secrets.
                            let resolved = fs::canonicalize(&next).map_err(|_| {
                                "dangling or unresolvable symlink is not permitted".to_string()
                            })?;
                            if !resolved.starts_with(&canon_root) {
                                return Err(
                                    "symlink target escapes workspace boundary".to_string()
                                );
                            }
                            let resolved_rel = resolved
                                .strip_prefix(&canon_root)
                                .map_err(|_| "symlink boundary check failed".to_string())?;
                            if let Some(reason) =
                                is_forbidden_rel(resolved_rel, allow_git_meta, for_write)
                            {
                                return Err(format!("symlink points to forbidden target: {reason}"));
                            }
                            if for_write {
                                return Err(
                                    "writing through symlinks is not permitted".to_string()
                                );
                            }
                            cur = resolved;
                        } else {
                            let ft = meta.file_type();
                            if !ft.is_file() && !ft.is_dir() {
                                return Err(
                                    "special files (FIFO/device/socket) are not permitted"
                                        .to_string(),
                                );
                            }
                            if for_write && ft.is_file() && meta.nlink() > 1 {
                                return Err("writing to hardlinked files is not permitted".to_string());
                            }
                            cur = next;
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        if !for_write {
                            return Err(format!("path not found: {}", rel_clean.display()));
                        }
                        cur = next;
                    }
                    Err(e) => return Err(format!("stat failed: {e}")),
                }
            }
        }
    }

    if !cur.starts_with(&canon_root) {
        return Err("resolved path escaped workspace root".to_string());
    }
    Ok(cur)
}

pub fn read_confined(root: &Path, rel: &str) -> Result<Vec<u8>, String> {
    let target = resolve_confined_path(root, rel, false, false)?;
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(O_NOFOLLOW)
        .open(&target)
        .map_err(|e| format!("open failed: {e}"))?;
    let meta = file.metadata().map_err(|e| format!("fstat failed: {e}"))?;
    if !meta.is_file() {
        return Err("target is not a regular file".to_string());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(format!("file exceeds maximum size ({} bytes)", MAX_FILE_BYTES));
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.read_to_end(&mut buf)
        .map_err(|e| format!("read failed: {e}"))?;
    Ok(buf)
}

pub fn write_confined(root: &Path, rel: &str, data: &[u8]) -> Result<PathBuf, String> {
    if data.len() as u64 > MAX_FILE_BYTES {
        return Err(format!("payload exceeds maximum size ({} bytes)", MAX_FILE_BYTES));
    }
    let target = resolve_confined_path(root, rel, false, true)?;
    let parent = target
        .parent()
        .ok_or_else(|| "missing parent directory".to_string())?;
    let canon_root = fs::canonicalize(root).map_err(|e| e.to_string())?;

    // Create missing parent directories safely without traversing symlinks.
    if !parent.exists() {
        let rel_parent = parent
            .strip_prefix(&canon_root)
            .map_err(|_| "parent escapes root".to_string())?;
        let mut walk = canon_root.clone();
        for comp in rel_parent.components() {
            if let Component::Normal(seg) = comp {
                walk.push(seg);
                if let Ok(m) = fs::symlink_metadata(&walk) {
                    if m.file_type().is_symlink() || !m.is_dir() {
                        return Err("cannot create directory through symlink or file".to_string());
                    }
                } else {
                    fs::create_dir(&walk).map_err(|e| format!("mkdir failed: {e}"))?;
                }
            }
        }
    }

    // Re-verify parent canonical path is inside canon_root.
    let canon_parent = fs::canonicalize(parent).map_err(|e| format!("parent check failed: {e}"))?;
    if !canon_parent.starts_with(&canon_root) {
        return Err("parent directory escaped workspace root".to_string());
    }

    // Write atomically to a sibling temp file with O_NOFOLLOW + O_EXCL, fsync, then rename.
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pid = std::process::id();
    let tmp_name = format!(".nyx-tmp-{pid}-{stamp}");
    let tmp_path = canon_parent.join(tmp_name);

    let mut tmp: File = OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(O_NOFOLLOW)
        .mode(0o600)
        .open(&tmp_path)
        .map_err(|e| format!("create temp file failed: {e}"))?;

    if let Err(e) = tmp.write_all(data).and_then(|_| tmp.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("write failed: {e}"));
    }
    drop(tmp);

    // Ensure regular file permissions (0644) unless existing file had mode.
    let mode = fs::symlink_metadata(&target)
        .map(|m| m.permissions().mode() & 0o777)
        .unwrap_or(0o644);
    let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode));

    // Re-verify destination is not a symlink or hardlink before rename.
    if let Ok(m) = fs::symlink_metadata(&target) {
        if m.file_type().is_symlink() || !m.is_file() || m.nlink() > 1 {
            let _ = fs::remove_file(&tmp_path);
            return Err("destination changed to unsafe file type".to_string());
        }
    }

    fs::rename(&tmp_path, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("atomic rename failed: {e}")
    })?;

    Ok(target)
}

pub fn list_confined(root: &Path, rel: &str) -> Result<Vec<(String, bool, u64)>, String> {
    let target = resolve_confined_path(root, rel, false, false)?;
    if !target.is_dir() {
        return Err("target is not a directory".to_string());
    }
    let canon_root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    let rd = fs::read_dir(&target).map_err(|e| format!("readdir failed: {e}"))?;
    for entry in rd {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let rel_path = match path.strip_prefix(&canon_root) {
            Ok(p) => p,
            Err(_) => continue,
        };
        if is_forbidden_rel(rel_path, false, false).is_some() {
            continue;
        }
        entries.push((
            rel_path.to_string_lossy().to_string(),
            meta.is_dir(),
            meta.len(),
        ));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn make_temp_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "nyx-confine-test-{}-{}-{}",
            label,
            std::process::id(),
            stamp
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn blocks_symlink_escape_and_git_hooks() {
        let ws = make_temp_dir("ws");
        let outside = make_temp_dir("outside");
        fs::write(outside.join("secret.txt"), b"top-secret").unwrap();
        fs::create_dir_all(ws.join(".git/hooks")).unwrap();

        // Symlink pointing outside workspace
        symlink(&outside, ws.join("escape")).unwrap();
        assert!(resolve_confined_path(&ws, "escape/secret.txt", false, false).is_err());
        assert!(write_confined(&ws, "escape/pwn.txt", b"bad").is_err());

        // Symlink pointing into .git/hooks inside workspace
        symlink(ws.join(".git/hooks"), ws.join("hooklink")).unwrap();
        assert!(write_confined(&ws, "hooklink/post-checkout", b"#!/bin/sh").is_err());
        assert!(write_confined(&ws, ".git/hooks/pre-commit", b"#!/bin/sh").is_err());

        // Parent traversal blocked
        assert!(resolve_confined_path(&ws, "../outside/secret.txt", false, false).is_err());

        // Protected secret & private key files blocked
        assert!(write_confined(&ws, ".env", b"API_KEY=123").is_err());
        assert!(write_confined(&ws, ".npmrc", b"//registry.npmjs.org/:_authToken=secret").is_err());
        assert!(write_confined(&ws, ".netrc", b"machine example.com password secret").is_err());
        assert!(write_confined(&ws, "id_rsa", b"PRIVATE KEY").is_err());
        assert!(write_confined(&ws, "certs/server.pem", b"PRIVATE KEY").is_err());
        assert!(write_confined(&ws, "tls/app.key", b"PRIVATE KEY").is_err());
        // .env.example allowed
        assert!(write_confined(&ws, ".env.example", b"API_KEY=placeholder").is_ok());

        // Normal file read/write works
        write_confined(&ws, "src/hello.txt", b"hello nyx").unwrap();
        assert_eq!(read_confined(&ws, "src/hello.txt").unwrap(), b"hello nyx");

        let _ = fs::remove_dir_all(&ws);
        let _ = fs::remove_dir_all(&outside);
    }
}
