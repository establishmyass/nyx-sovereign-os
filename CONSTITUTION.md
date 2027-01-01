# Nyx Constitution — Open-Core Post-Quantum Security & Engineering OS

## 1. Open-Core Architecture (Half-Open, Half-Closed)
Nyx is cleanly separated by an explicit HTTP/SSE + JSON-RPC wire boundary:
- **Open-Source Home Platform (`open/`, MIT License)**: Unified Web Console (EN / 简体中文), `nyx` CLI client, OpenAPI/SSE/MCP/`SKILL.md` specifications. Zero imports from `core/`.
- **Closed-Source Core Engine (`core/`, Proprietary Native Binaries)**:
  - **`core/nyxd` (Go 1.27 static binary, zero external runtime dependencies)**: Auth, Post-Quantum Vault v4-PQ, Multi-Provider LLM SSE Gateway & Spend Router, Antigravity-style Plan-Execute Orchestrator, Native Cairn Fact-Intent Hypergraph Blackboard Engine, Concurrent Multi-Sandbox Coding & Auto-Patch Engine, Sentinel Policy Gate, and Fail-Closed Target Egress Proxy.
  - **`core/nyx-sandbox` (Rust 1.100 native binary, zero external crate dependencies)**: Linux namespace (`user/mount/pid/ipc/uts/net`) & `PR_SET_NO_NEW_PRIVS` execution sandbox, `O_NOFOLLOW` symlink-confined file IO, and high-speed static security/secret recon scanner.

## 2. Post-Quantum Cryptography Everywhere (CNSA 2.0 / NIST Category 5)
No classical-only asymmetric cryptography (`RSA`, `ECDSA`, `Ed25519`, `X25519`-only) is permitted anywhere in Nyx:
- **Asymmetric KEM**: NIST FIPS 203 `ML-KEM-1024` + `HKDF-SHA3-512` + `AES-256-GCM` for `.nyxpqbak` recovery archives and sealed envelopes.
- **Digital Signatures**: NIST FIPS 204 `ML-DSA-87` for signed verification receipts, patch manifests, audit checkpoints, and CLI approvals.
- **Browser Device-Signed Approvals**: Non-exportable 512-bit WebCrypto `HMAC-SHA-512` per-device keys (immune to Shor's algorithm, >= 256-bit Grover resistance), cryptographically verified server-side.
- **Symmetric Encryption at Rest**: `AES-256-GCM` with per-write 256-bit random salt and `HKDF-SHA3-512` subkeys (`Vault v4-PQ`).
- **Password & Passphrase KDF**: Memory-hard RFC 7914 `scrypt` (`N=131072, r=8, p=1`, 128 MiB) -> `PBKDF2-HMAC-SHA3-512`.
- **Hashing & Audit Chains**: NIST FIPS 202 `SHA3-512` for session tokens, recovery codes, Sentinel tamper-evident audit chains, and file digests.
- **Transport TLS**: TLS 1.3 only with post-quantum hybrid `X25519MLKEM768` key exchange.

## 3. Model-First Orchestration & Cache Preservation
- **Fast Path**: Direct queries execute in one turn with zero extra planning calls and immediate live SSE streaming.
- **Plan-Execute Orchestrator**: Complex engineering/security work runs read-only planning (`planner` role) to emit a persisted `PlanArtifact` with steps, verification criteria, and `replan_if` conditions, then hands off to `executor` without mutating message prefixes or appending synthetic trailing `{role:"user"}` messages—preserving 100% of `providerParts` (thinking signatures / encrypted reasoning) and provider prefix caches.
- **Finite Safeguards**: Always maintain independent step limits, active wall-clock caps, loop detectors, and accurate prompt-token `SpendHold` reservations released deterministically via `defer`.

## 4. Cairn Fact-Intent Blackboard + Coding Auto-Remediation Loop
- Unknown attack surfaces and deep audits run as a directed hypergraph (`Origin`, immutable `Fact` stones, hyperedge `Intent`s with heartbeat leases, commander `Hint`s) driven by concurrent isolated OODA workers (`Bootstrap`, `Reason`, `Explore`).
- Authorized live target probing requires explicit owner target-scope approval and routes strictly through the fail-closed `nyx-egress` per-task `ScopeLease` allowlist—blocking all unauthorized hosts, RFC1918/IMDS SSRF, and silent datacenter IP fallback.
- Confirmed vulnerability `Fact`s hand off directly into the concurrent Coding Engine to synthesize, offline-verify, and `ML-DSA-87`-sign remediation patches.

## 5. Clean-Room Sovereignty & Fail-Closed Security
- Zero runtime dependencies in `core/nyxd` (Go 1.27 stdlib) and `core/nyx-sandbox` (Rust stdlib). Zero AGPLv3 code copied from external projects.
- If namespace/network isolation cannot be verified when offline mode is requested, execution fails closed (`exit 126`).
- Single-owner server; restoring a backup revokes all prior device sessions and pending approvals.
