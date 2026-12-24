#!/usr/bin/env bash
# Starts a new server to try the one line setup on: a whole Ubuntu or Debian in a container, with SSH and nothing else.
#
#   scripts/check-one-line/server.sh debian:13 root /tmp/check-key
#
# It listens on 10.77.0.2. It may do everything with this machine, so use it only on one that is thrown away.
set -euo pipefail

system="$1" user="$2" key="$3"
[ -f "$key" ] || ssh-keygen -q -t ed25519 -N '' -f "$key"

docker build -q -t nyx-check-server --build-arg "SYSTEM=$system" - <<'EOF'
ARG SYSTEM
FROM $SYSTEM
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd systemd-sysv openssh-server sudo curl iproute2 >/dev/null
CMD ["/sbin/init"]
EOF
docker network inspect nyx-check >/dev/null 2>&1 || docker network create --subnet 10.77.0.0/24 nyx-check
docker run -d --name nyx-check-server --hostname my-server --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock \
  -v /var/lib/docker -v /var/lib/containerd --network nyx-check --ip 10.77.0.2 nyx-check-server

docker exec -i -e "NEW_USER=$user" nyx-check-server sh -c '
  if [ "$NEW_USER" != root ]; then
    id "$NEW_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$NEW_USER"
    echo "$NEW_USER ALL=(ALL) NOPASSWD:ALL" >"/etc/sudoers.d/$NEW_USER"
  fi
  home="$(getent passwd "$NEW_USER" | cut -d: -f6)"
  mkdir -p "$home/.ssh" && cat >"$home/.ssh/authorized_keys"
  chown -R "$NEW_USER" "$home/.ssh" && chmod 700 "$home/.ssh" && chmod 600 "$home/.ssh/authorized_keys"
' <"$key.pub"
