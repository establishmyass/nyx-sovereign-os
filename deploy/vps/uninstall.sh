#!/usr/bin/env bash
set -euo pipefail

PURGE=0
if [[ "${1:-}" == "--purge" ]]; then
  PURGE=1
fi

if [[ $EUID -ne 0 ]]; then
  echo "Please run as root." >&2
  exit 1
fi

systemctl disable --now nyxd.service 2>/dev/null || true
rm -f /etc/systemd/system/nyxd.service
systemctl daemon-reload

rm -f /usr/local/bin/nyxd /usr/local/bin/nyx /usr/local/bin/nyx-sandbox
if [[ -f /etc/apparmor.d/nyx-sandbox ]]; then
  apparmor_parser -R /etc/apparmor.d/nyx-sandbox 2>/dev/null || true
  rm -f /etc/apparmor.d/nyx-sandbox
fi

if [[ "$PURGE" -eq 1 ]]; then
  rm -rf /var/lib/nyx /etc/nyx /run/nyx /opt/nyx
  userdel nyx 2>/dev/null || true
  echo "Nyx Sovereign OS purged completely."
else
  echo "Nyx binaries and systemd service removed. State preserved in /var/lib/nyx (use --purge to wipe)."
fi
