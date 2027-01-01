//! Nyx Sovereign OS — Zero-FUSE SHA3-512 Self-Verifying AppImage Runtime (MIT License)
//!
//! Trailer layout appended at EOF of the .AppImage executable (88 bytes total):
//!   [8 bytes: payload_offset u64 LE]
//!   [8 bytes: payload_len    u64 LE]
//!   [64 bytes: SHA3-512 digest of payload]
//!   [8 bytes: magic b"NYXAPP6\0"]

mod sha3;

use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const MAGIC: &[u8; 8] = b"NYXAPP6\0";
const TRAILER_LEN: u64 = 88;
const VERSION: &str = "8.0.0";

struct Trailer {
    offset: u64,
    len: u64,
    sha3: [u8; 64],
}

fn read_trailer(file: &mut File) -> io::Result<Trailer> {
    let total = file.metadata()?.len();
    if total < TRAILER_LEN {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "file smaller than AppImage trailer"));
    }
    file.seek(SeekFrom::End(-(TRAILER_LEN as i64)))?;
    let mut buf = [0u8; TRAILER_LEN as usize];
    file.read_exact(&mut buf)?;
    if &buf[80..88] != MAGIC {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not a packed Nyx AppImage"));
    }
    let offset = u64::from_le_bytes(buf[0..8].try_into().unwrap());
    let len = u64::from_le_bytes(buf[8..16].try_into().unwrap());
    if offset.saturating_add(len) + TRAILER_LEN != total {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "corrupt AppImage payload bounds"));
    }
    let mut sha3 = [0u8; 64];
    sha3.copy_from_slice(&buf[16..80]);
    Ok(Trailer { offset, len, sha3 })
}

fn verify_and_extract_tar_gz(file: &mut File, tr: &Trailer, dest: &Path) -> io::Result<()> {
    file.seek(SeekFrom::Start(tr.offset))?;
    let mut hasher = sha3::Sha3_512::new();
    let mut buf = [0u8; 65536];
    let mut rem = tr.len;
    while rem > 0 {
        let want = (buf.len() as u64).min(rem) as usize;
        let n = file.read(&mut buf[..want])?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated AppImage payload"));
        }
        hasher.update(&buf[..n]);
        rem -= n as u64;
    }
    let actual = hasher.finalize();
    if actual != tr.sha3 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "SHA3-512 integrity verification FAILED (AppImage corrupted or tampered)",
        ));
    }

    fs::create_dir_all(dest)?;
    let _ = fs::set_permissions(dest, fs::Permissions::from_mode(0o700));

    file.seek(SeekFrom::Start(tr.offset))?;
    let mut child = Command::new("tar")
        .arg("-xzf")
        .arg("-")
        .arg("-C")
        .arg(dest)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()?;

    if let Some(mut stdin) = child.stdin.take() {
        let mut rem = tr.len;
        while rem > 0 {
            let want = (buf.len() as u64).min(rem) as usize;
            let n = file.read(&mut buf[..want])?;
            if n == 0 {
                break;
            }
            stdin.write_all(&buf[..n])?;
            rem -= n as u64;
        }
    }
    let status = child.wait()?;
    if !status.success() {
        return Err(io::Error::new(io::ErrorKind::Other, "tar extraction failed"));
    }
    Ok(())
}

fn pack_appimage(stub_path: &str, payload_path: &str, out_path: &str) -> io::Result<()> {
    let stub = fs::read(stub_path)?;
    let payload = fs::read(payload_path)?;
    let mut hasher = sha3::Sha3_512::new();
    hasher.update(&payload);
    let digest = hasher.finalize();

    let mut out = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(out_path)?;
    out.write_all(&stub)?;
    out.write_all(&payload)?;
    out.write_all(&(stub.len() as u64).to_le_bytes())?;
    out.write_all(&(payload.len() as u64).to_le_bytes())?;
    out.write_all(&digest)?;
    out.write_all(MAGIC)?;
    out.flush()?;
    fs::set_permissions(out_path, fs::Permissions::from_mode(0o755))?;
    println!(
        "Packed {} ({} bytes, SHA3-512={})",
        out_path,
        stub.len() + payload.len() + TRAILER_LEN as usize,
        sha3::to_hex(&digest)
    );
    Ok(())
}

fn cache_base_dir() -> PathBuf {
    if let Ok(xdg) = env::var("XDG_CACHE_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("nyx-appimage");
        }
    }
    if let Ok(home) = env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home).join(".cache").join("nyx-appimage");
        }
    }
    env::temp_dir().join("nyx-appimage")
}

fn main() {
    let args: Vec<String> = env::args().collect();

    // Build-time packer mode
    if args.len() == 5 && args[1] == "--nyx-pack-appimage" {
        if let Err(e) = pack_appimage(&args[2], &args[3], &args[4]) {
            eprintln!("nyx-appimage pack error: {}", e);
            std::process::exit(1);
        }
        return;
    }

    let exe = match env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("nyx-appimage: cannot locate self executable: {}", e);
            std::process::exit(1);
        }
    };

    let mut file = match File::open(&exe) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("nyx-appimage: cannot open self: {}", e);
            std::process::exit(1);
        }
    };

    let tr = match read_trailer(&mut file) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("nyx-appimage: {}", e);
            std::process::exit(1);
        }
    };
    let digest_hex = sha3::to_hex(&tr.sha3);

    if args.len() >= 2 {
        match args[1].as_str() {
            "--appimage-help" => {
                println!("Nyx Sovereign OS Desktop AppImage {} (Zero-FUSE SHA3-512 Runtime)", VERSION);
                println!("  --appimage-version   Verify SHA3-512 digest and print version");
                println!("  --appimage-extract   Extract verified AppDir into ./squashfs-root");
                println!("  --toggle             Toggle window visibility on running instance");
                println!("  --switch-server      Open Nocturne Connect dialog to change server");
                return;
            }
            "--appimage-version" => {
                // Verify payload integrity before reporting version
                file.seek(SeekFrom::Start(tr.offset)).unwrap();
                let mut h = sha3::Sha3_512::new();
                let mut buf = [0u8; 65536];
                let mut rem = tr.len;
                while rem > 0 {
                    let want = (buf.len() as u64).min(rem) as usize;
                    let n = file.read(&mut buf[..want]).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    h.update(&buf[..n]);
                    rem -= n as u64;
                }
                if h.finalize() != tr.sha3 {
                    eprintln!("SHA3-512 verification FAILED");
                    std::process::exit(2);
                }
                println!("Nyx Desktop AppImage {} (Zero-FUSE, SHA3-512={})", VERSION, digest_hex);
                return;
            }
            "--appimage-extract" => {
                let target = PathBuf::from("squashfs-root");
                if let Err(e) = verify_and_extract_tar_gz(&mut file, &tr, &target) {
                    eprintln!("nyx-appimage extract failed: {}", e);
                    std::process::exit(1);
                }
                println!("Extracted verified AppDir into ./squashfs-root");
                return;
            }
            _ => {}
        }
    }

    let appdir = cache_base_dir().join(&digest_hex[..16]);
    let marker = appdir.join(".nyx-verified");
    if !marker.exists() {
        let stage = cache_base_dir().join(format!(".stage-{}", std::process::id()));
        let _ = fs::remove_dir_all(&stage);
        if let Err(e) = verify_and_extract_tar_gz(&mut file, &tr, &stage) {
            let _ = fs::remove_dir_all(&stage);
            eprintln!("nyx-appimage verification/extraction error: {}", e);
            std::process::exit(1);
        }
        let _ = fs::write(&stage.join(".nyx-verified"), &digest_hex);
        let _ = fs::remove_dir_all(&appdir);
        if fs::rename(&stage, &appdir).is_err() {
            // Concurrent launch won the race; clean our stage
            let _ = fs::remove_dir_all(&stage);
        }
    }

    let apprun = appdir.join("AppRun");
    let err = Command::new(&apprun)
        .args(&args[1..])
        .env("APPDIR", &appdir)
        .env("APPIMAGE", &exe)
        .exec();
    eprintln!("nyx-appimage: failed to exec {:?}: {}", apprun, err);
    std::process::exit(127);
}
