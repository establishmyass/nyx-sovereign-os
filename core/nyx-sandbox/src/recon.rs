use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct AuditFinding {
    pub file: String,
    pub line: usize,
    pub category: &'static str,
    pub severity: &'static str,
    pub rule: &'static str,
    pub snippet: String,
}

struct Rule {
    category: &'static str,
    severity: &'static str,
    name: &'static str,
    needles: &'static [&'static str],
    require_all: bool,
}

const RULES: &[Rule] = &[
    Rule {
        category: "secret-exposure",
        severity: "critical",
        name: "private-key-material",
        needles: &["-----BEGIN ", "PRIVATE KEY-----"],
        require_all: true,
    },
    Rule {
        category: "secret-exposure",
        severity: "high",
        name: "hardcoded-aws-key",
        needles: &["AKIA"],
        require_all: true,
    },
    Rule {
        category: "secret-exposure",
        severity: "high",
        name: "hardcoded-github-token",
        needles: &["ghp_"],
        require_all: true,
    },
    Rule {
        category: "command-injection",
        severity: "high",
        name: "shell-true-exec",
        needles: &["shell=True"],
        require_all: true,
    },
    Rule {
        category: "command-injection",
        severity: "high",
        name: "os-system-call",
        needles: &["os.system("],
        require_all: true,
    },
    Rule {
        category: "code-injection",
        severity: "high",
        name: "dynamic-eval",
        needles: &["eval("],
        require_all: true,
    },
    Rule {
        category: "xss",
        severity: "medium",
        name: "raw-innerhtml",
        needles: &[".innerHTML ="],
        require_all: true,
    },
    Rule {
        category: "sql-injection",
        severity: "high",
        name: "concat-sql-query",
        needles: &["SELECT ", " + "],
        require_all: true,
    },
    Rule {
        category: "non-pq-crypto",
        severity: "medium",
        name: "classical-asymmetric-crypto",
        needles: &["crypto/rsa", "crypto/ecdsa", "crypto/ed25519", "age-keygen", "namedCurve: 'P-256'"],
        require_all: false,
    },
    Rule {
        category: "weak-hash",
        severity: "medium",
        name: "weak-md5-sha1",
        needles: &["createHash('md5')", "createHash(\"md5\")", "hashlib.md5(", "md5.New("],
        require_all: false,
    },
];

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "vendor",
    ".venv",
    "__pycache__",
];

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<PathBuf>, max_files: usize) {
    if out.len() >= max_files {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        if out.len() >= max_files {
            break;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if SKIP_DIRS.iter().any(|skip| *skip == s) {
                continue;
            }
            collect_files(root, &path, out, max_files);
        } else if meta.is_file() && meta.len() > 0 && meta.len() <= 512 * 1024 {
            out.push(path);
        }
    }
}

fn scan_file(root: &Path, path: &Path) -> Vec<AuditFinding> {
    let Ok(bytes) = fs::read(path) else {
        return Vec::new();
    };
    // Skip binary files
    if bytes.iter().take(4096).any(|&b| b == 0) {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    let rel = path
        .strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .to_string();
    let mut findings = Vec::new();

    for (idx, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        for rule in RULES {
            let matched = if rule.require_all {
                rule.needles.iter().all(|n| trimmed.contains(n))
            } else {
                rule.needles.iter().any(|n| trimmed.contains(n))
            };
            if matched {
                // Extra specificity for AWS key prefix (AKIA + 16 uppercase alnum)
                if rule.name == "hardcoded-aws-key" {
                    if let Some(pos) = trimmed.find("AKIA") {
                        let rest = &trimmed[pos + 4..];
                        let ok = rest.len() >= 16
                            && rest
                                .bytes()
                                .take(16)
                                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
                        if !ok {
                            continue;
                        }
                    }
                }
                findings.push(AuditFinding {
                    file: rel.clone(),
                    line: idx + 1,
                    category: rule.category,
                    severity: rule.severity,
                    rule: rule.name,
                    snippet: trimmed.chars().take(160).collect(),
                });
                if findings.len() >= 32 {
                    return findings;
                }
            }
        }
    }
    findings
}

pub fn audit_repo(root: &Path) -> Result<(usize, Vec<AuditFinding>), String> {
    let canon = fs::canonicalize(root).map_err(|e| format!("cannot open root: {e}"))?;
    let mut files = Vec::new();
    collect_files(&canon, &canon, &mut files, 5000);
    let file_count = files.len();
    if files.is_empty() {
        return Ok((0, Vec::new()));
    }

    let workers = std::thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(2)
        .min(files.len());
    let chunk_size = (files.len() + workers - 1) / workers;
    let mut all = Vec::new();

    std::thread::scope(|s| {
        let mut handles = Vec::new();
        for chunk in files.chunks(chunk_size) {
            let root_ref = &canon;
            handles.push(s.spawn(move || {
                let mut local = Vec::new();
                for path in chunk {
                    local.extend(scan_file(root_ref, path));
                }
                local
            }));
        }
        for h in handles {
            if let Ok(part) = h.join() {
                all.extend(part);
            }
        }
    });

    all.sort_by(|a, b| a.file.cmp(&b.file).then(a.line.cmp(&b.line)));
    all.truncate(500);
    Ok((file_count, all))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn detects_seeded_vulns_and_non_pq_crypto() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("nyx-recon-test-{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("vuln.py"),
            "import os, hashlib\nos.system(user_cmd)\nh = hashlib.md5(b'pw')\nkey = 'AKIA1234567890ABCDEF'\n",
        )
        .unwrap();
        fs::write(
            dir.join("old.go"),
            "package main\nimport \"crypto/ecdsa\"\n",
        )
        .unwrap();

        let (count, findings) = audit_repo(&dir).unwrap();
        assert_eq!(count, 2);
        let rules: Vec<&str> = findings.iter().map(|f| f.rule).collect();
        assert!(rules.contains(&"os-system-call"));
        assert!(rules.contains(&"weak-md5-sha1"));
        assert!(rules.contains(&"hardcoded-aws-key"));
        assert!(rules.contains(&"classical-asymmetric-crypto"));

        let _ = fs::remove_dir_all(&dir);
    }
}
