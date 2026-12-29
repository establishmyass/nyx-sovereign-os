# Security Policy

Nyx Sovereign OS is a single-owner personal AI server. Security and privacy are first-class boundaries, and we appreciate responsible disclosure from researchers and testers.

## Supported Versions

| Version | Supported |
| --- | --- |
| `5.0.x` (`main`) | Yes |
| `4.2.x` and earlier | No (upgrade to `5.0.x`) |

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Use GitHub's private vulnerability reporting channel:

1. Open the repository's **Security** tab on GitHub and choose **Advisories → Report a vulnerability**:
   `https://github.com/establishmyass/nyx-sovereign-os/security/advisories/new`
2. Include:
   - The affected component, commit SHA, or release tag.
   - A clear reproduction or proof of concept (minimized, without real personal secrets).
   - Impact assessment (e.g., isolation bypass, cross-bot leak, secret exposure, authentication bypass, or unauthorized external effect).

We will acknowledge reports and coordinate remediation and disclosure through the private advisory.

## Security Model & Scope

Key boundaries enforced by Nyx 5.0:

- **Deployment isolation:** VPS installations run rootless Podman under a dedicated unprivileged `nyx-podman` account (`install.sh`), separating the app, workspace, Chromium browser, optional server desktop, and Go egress router. Local Linux installations use Bubblewrap; without verified isolation, workspace actions degrade to explicit confirmation.
- **Encrypted local vault (v3):** Saved API keys, website logins, payment cards, contact profiles, and sealed files use `AES-256-GCM` with per-write 256-bit `HKDF-SHA512` subkeys and `scrypt (N=131072, 128 MiB)` passphrase KDF (128-bit post-quantum symmetric security). For full-disk threat models, supply `NYX_MASTER_KEY` via environment/systemd credentials and store data on an encrypted host volume.
- **Explicit authority & blind autofill:** Irreversible external actions (messages, payments, server mutations) require owner approval; host maintenance (`server-care`) requires per-action device-signed approvals over a Unix socket with no arbitrary host shell. Browser `sign_in` and `fill_card` inject credentials and payment details directly into verified HTTPS forms without exposing secrets to AI models or auto-submitting.
- **Fail-closed outbound routing:** When enabled (`nyx egress on`), proxy failures block assigned traffic instead of falling back to the server IP, and UDP/QUIC is blocked past the router.
- **Untrusted external content:** Text from web pages, mail, files, and webhooks is marked across turns and restarts; MCP tool schemas are SHA-256 pinned and classified for financial/crypto/messaging risk.

### Out of Scope / Honest Limits

- Vulnerabilities in third-party AI model providers, upstream Chromium, or external websites themselves.
- Attacks requiring existing root access on the host VPS (including reading an unencrypted disk image where `.master.key` resides beside `vault.enc.json`).
- Semantic prompt injection that succeeds solely via paraphrasing without breaking Nyx's deterministic tool, approval, or exfiltration boundaries (still welcome as defense-in-depth hardening reports).
