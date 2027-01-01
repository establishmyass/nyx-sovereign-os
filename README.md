# Nyx Sovereign OS 8.0 (Open-Core · Post-Quantum · Sovereign Personal AI OS)

[中文文档](README.zh-CN.md)

Nyx Sovereign OS is a native **Go 1.27 + Rust** single-owner post-quantum personal AI operating system with **Nyx Herself** as the sovereign main body — unifying her interactive living Orb & quiet film aesthetic, Personal Blind-Fill Safe, Post-Quantum Sovereign Drive (WebDAV), Sovereign Mail, AI Isolated Browser with Owner Take-Over, Nyx Skydive Real-Time Desktop Co-Pilot (`Esc × 2` physical kill-switch), Autonomous Pulse & Long-Horizon Goals, 1-Click Memory Rollback, plus clean-room **Cairn Fact-Intent Hypergraph** and **Isolated Concurrent Coding** specialist engines.

## Open-Core Licensing Boundary

| Layer | Directory | License | Stack & Footprint |
| --- | --- | --- | --- |
| **Application Home Platform** | `open/web/`, `open/cli/`, `open/desktop/`, `open/android/`, `open/protocol/` | **MIT** | Quiet old-film bilingual Web Console (EN / 简体中文, zero external JS deps, 12 film colorways, Light/Dark paper themes, interactive living Nyx Orb, `⌘K` Command Palette, `/download` studio), static Go `nyx` CLI, Zero-FUSE `SHA3-512` Linux `.AppImage` + `.deb` (bundling GTK+WebKit shell + Rust `nyx-skydive`), zero-FCM Android `.apk`, OpenAPI 3.1 contract. Zero imports of `core/`. |
| **Sovereign Core Server** | `core/nyxd/` | **Proprietary** | Pure Go 1.27 stdlib static binary (`CGO_ENABLED=0`, ~10 MB, ~10–15 MB idle RSS, zero external modules). |
| **High-Assurance Sandbox Kernel** | `core/nyx-sandbox/` | **Proprietary** | Pure Rust stdlib stripped binary (~450 KB, zero crates): `CLONE_NEWUSER\|CLONE_NEWNET\|CLONE_NEWPID`, symlink confinement, `setsid` timeout kill, fail-closed offline exec, static vulnerability & non-PQ crypto scanner. |

## Post-Quantum Cryptography Suite (CNSA 2.0 / NIST Category 5)

Zero classical-only asymmetric algorithms (`RSA`, `ECDSA`, `Ed25519`, `X25519`/`age`) exist anywhere in application code.

- **Backup Key Encapsulation**: `ML-KEM-1024` (FIPS 203) + `HKDF-SHA3-512` + `AES-256-GCM` chunked `.nyxpqbak` archives
- **Digital Signatures**: `ML-DSA-87` (FIPS 204) for tamper-evident audit chains, archive headers, client manifests, Drive share links, and Coding verification receipts
- **Browser Device Approvals**: Non-exportable 512-bit WebCrypto `HMAC-SHA-512` keys stored in IndexedDB
- **Vault v4-PQ, Personal Safe & Cloud Drive**: `AES-256-GCM` with per-write/per-64KiB-chunk random salt + `HKDF-SHA3-512`
- **Password KDF**: RFC 7914 `scrypt` (`N=131072, r=8, p=1`, 128 MiB) + `PBKDF2-HMAC-SHA3-512`
- **Hashing & Transport**: `SHA3-512` (FIPS 202) and TLS 1.3 (`X25519MLKEM768` hybrid PQ key exchange)

## Complete Product Capabilities (Waves 1–5)

1. **Nyx Core, Living Interactive Orb, Quiet Film Aesthetic & Prompt Studio**: Hand-drawn organic Orb (`12` shapes, `12` quiet old-film colorways, `8` accessories, gaze tracking, poke/double-tap/long-press/rub physics, Quiet Charcoal Dark & Warm Paper Light themes), synced cross-device preferences, **Prompt & Persona Studio** (authoritative owner Global / Coding / Security prompts strictly isolated from external untrusted data), and P3 progressive tool disclosure (`tool_search`).
2. **24/7 Unattended Autonomy, Task-Lifecycle Leases & Persistent P4 Taint Guard**: 3-mode Sentinel workspace authority (`Ask First`, `Timed 1h/8h/24h`, and device-signed `24/7 Autonomous`) with automatic in-flight task leases so overnight Goals never lock out mid-job, paired with persistent CaMeL-style P4 taint guards that halt workspace/memory/exfiltration triggers after ingesting untrusted web or mail text.
3. **C++ Fingerprint-Kernel AI Browser (`fingerprint-chromium` + `Xvfb`) & Nyx Skydive Co-Pilot**: Headful `Xvfb` C++ anti-detect Chromium engine (`--fingerprint`, platform/brand/cores/timezone/locale spoofing, `AutoGeoAlign`, WebRTC/QUIC/local-DNS lockdown, multi-profile storage, multi-tab control, Set-of-Marks annotated vision, batched trusted CDP actions, host-bound Personal Safe Blind-Fill, and mandatory Owner Take-Over for CAPTCHA/2FA/payments); plus Nyx Skydive desktop co-pilot (`Esc × 2` physical kill-switch).
4. **Personal Blind-Fill Safe, PQ Sovereign Drive & Sovereign Mail**: Encrypted logins + live TOTP, identity profiles, cards & private notes; 64 KiB chunk-encrypted Cloud Drive with RFC 4918 WebDAV mounting (`/webdav/`) and `ML-DSA-87` signed share links; pure-Go TLS IMAP/SMTP Sovereign Mail with untrusted content shielding and P5 duplicate-send guards.
5. **Autonomous Pulse, Long-Horizon Goals & Memory 1-Click Rollback**: Recurring scheduled briefs, crash-resumable multi-checkpoint Goals with budget caps and `SHA3-512` deliverable receipts, and append-only Markdown memory revisions with 1-click rollback (`P6`).
6. **Cairn Fact-Intent Hypergraph & Isolated Coding**: Concurrent OODA security investigation blackboard (including scoped `browser_recon`) + 4-way isolated Rust-sandbox auto-patching with `ML-DSA-87` signed verification receipts.
7. **Dynamic Model Discovery & 4-Vendor Native Code Plans**: Zero hardcoded stale model lists — live `/v1/models` & CLI catalog syncing (`POST /api/v1/models/discover`) across Anthropic, OpenAI Chat/Responses, xAI Grok, Google Gemini, DeepSeek, OpenRouter, and Local Ollama/vLLM, PLUS native \$0-incremental-cost Code Plan subscriptions (`cc-plan/*`, `codex-plan/*`, `grokbuild-plan/*`, `antigravity-plan/*`) with isolated `0700` homes and automatic API-key stripping.
8. **Kokoro-Inspired Smart Outbound Proxy (`preset:ai` + `preset:high-risk` + 100% Browser Proxy)**: Fail-closed SOCKS5/HTTP/HTTPS routing with UDP/QUIC blocking, dedicated 100%-proxied remote-DNS browser loopback channel (eliminating IP-vs-timezone leaks), Vault v4-PQ write-only proxy credentials scrubbed from `.nyxpqbak` backups, and live Exit-IP verification.

## CLI Quick Reference

```bash
nyx status
nyx link
nyx plan list
nyx plan install cc && nyx plan login cc
nyx proxy status
printf '%s' 'PASS' | nyx proxy set --host <IP> --port <PORT> --protocol socks5 --user <USER> --password-stdin
nyx proxy test
nyx safe list
nyx drive list /
nyx browser status
nyx skydive pair "Workstation"
nyx pulse list
nyx memory revisions
nyx audit verify
nyx backup --out nyx-backup.nyxpqbak              # asks for a recovery passphrase
nyx restore nyx-backup.nyxpqbak --allow-foreign-identity   # on a new server
```
