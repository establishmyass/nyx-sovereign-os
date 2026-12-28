#!/usr/bin/env bash
# Starts a new server to try the one line setup on: a whole Ubuntu or Debian in a container, with SSH and nothing else.
#
#   scripts/check-one-line/server.sh debian:13 root /tmp/check-key new
#
# The last word says what kind of server it is: "new", "other-ssh-port" (2222), "own-rules" (its firewall is already on)
# or "older" (it first gets a version of Nyx from before the firewall). On each one another program listens on port 9000.
# It listens on 10.77.0.2 and fd77::2, and knows itself as nyx.test.example. It may do everything with this machine, so use it only on one that is thrown away.
set -euo pipefail

system="$1" user="$2" key="$3" kind="$4"
[ -f "$key" ] || ssh-keygen -q -t ed25519 -N '' -f "$key"

docker build -q -t nyx-check-server --build-arg "SYSTEM=$system" - <<'EOF'
ARG SYSTEM
FROM $SYSTEM
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd systemd-sysv openssh-server sudo curl iproute2 >/dev/null
CMD ["/sbin/init"]
EOF
docker network inspect nyx-check >/dev/null 2>&1 || docker network create --ipv6 --subnet 10.77.0.0/24 --subnet fd77::/64 nyx-check
docker run -d --name nyx-check-server --hostname my-server --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock \
  -v /var/lib --network nyx-check --ip 10.77.0.2 --ip6 fd77::2 \
  --add-host nyx.test.example:10.77.0.2 nyx-check-server

docker exec -i -e "NEW_USER=$user" nyx-check-server sh -c '
  if [ "$NEW_USER" != root ]; then
    id "$NEW_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$NEW_USER"
    echo "$NEW_USER ALL=(ALL) NOPASSWD:ALL" >"/etc/sudoers.d/$NEW_USER"
  fi
  home="$(getent passwd "$NEW_USER" | cut -d: -f6)"
  mkdir -p "$home/.ssh" && cat >"$home/.ssh/authorized_keys"
  chown -R "$NEW_USER" "$home/.ssh" && chmod 700 "$home/.ssh" && chmod 600 "$home/.ssh/authorized_keys"
' <"$key.pub"

docker exec -i -e "KIND=$kind" nyx-check-server sh -e <<'EOF'
for try in $(seq 30); do
  if systemctl list-units >/dev/null 2>&1; then break; fi
  sleep 1
done
# Model a pending DNS record through both attempts in setup. Podman can
# inherit the guest's /etc/hosts when it creates the setup container.
# Keep --add-host above so the guest still knows its name after a reboot.
cp /etc/hosts /run/nyx-check-hosts
awk '$2 != "nyx.test.example"' /run/nyx-check-hosts >/etc/hosts
if [ "$KIND" != older ]; then
  # With pasta the rootless network can have the guest's primary IP too.
  # Give just the ACME fixture a separate route back to the guest's public
  # sockets. The external SSH and HTTPS tests still use the primary IPs.
  cat >/etc/systemd/system/test-ca-address.service <<UNIT
[Unit]
Description=Test CA callback address
[Service]
Type=oneshot
ExecStart=$(command -v ip) address replace 192.0.2.77/32 dev lo
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now -q test-ca-address.service
fi
# Programs of the owner that have nothing to do with Nyx.
listen() {
  printf '[Socket]\nListenStream=%s\nAccept=yes\n[Install]\nWantedBy=sockets.target\n' "$2" >"/etc/systemd/system/$1.socket"
  printf '[Service]\nExecStart=/bin/true\n' >"/etc/systemd/system/$1@.service"
  systemctl daemon-reload
  systemctl enable --now -q "$1.socket"
}
listen other 9000
case "$KIND" in
  other-ssh-port)
    echo 'Port 2222' >/etc/ssh/sshd_config.d/port.conf
    systemctl daemon-reload
    if systemctl is-active -q ssh.socket; then systemctl restart ssh.socket; fi
    systemctl restart ssh
    ;;
  own-rules)
    listen shop 8443
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ufw >/dev/null
    ufw allow 22/tcp
    ufw allow 8443/tcp comment 'my shop'
    ufw --force enable
    ;;
esac
EOF
