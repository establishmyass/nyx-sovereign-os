#!/usr/bin/env bash
# Start a real mail server (Dovecot) and a real calendar server (Radicale) on this computer, for check.mjs.
#
#   sudo scripts/check-mail/servers.sh <empty folder> <path of radicale>
#
# Both listen only on 127.0.0.1 and know one user with the password "app-pass".
set -euo pipefail
D=$1 RADICALE=$2
mkdir -p "$D/run" "$D/mail" "$D/calendars"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$D/key.pem" -out "$D/cert.pem" -days 2 -subj /CN=localhost 2>/dev/null
id nyxmail >/dev/null 2>&1 || useradd --system --home-dir "$D/mail" nyxmail
chown nyxmail "$D/mail"
cat > "$D/dovecot.conf" <<C
base_dir = $D/run
log_path = $D/dovecot.log
protocols = imap
listen = 127.0.0.1
ssl = yes
ssl_cert = <$D/cert.pem
ssl_key = <$D/key.pem
mail_location = maildir:$D/mail/%u:LAYOUT=fs
disable_plaintext_auth = yes
passdb {
  driver = static
  args = password=app-pass
}
userdb {
  driver = static
  args = uid=$(id -u nyxmail) gid=$(id -g nyxmail) home=$D/mail/%u
}
first_valid_uid = 100
service imap-login {
  inet_listener imap {
    port = 1143
  }
  inet_listener imaps {
    port = 0
  }
}
namespace inbox {
  inbox = yes
  separator = /
  mailbox Sent {
    auto = subscribe
    special_use = \Sent
  }
  mailbox Trash {
    auto = subscribe
    special_use = \Trash
  }
}
C
dovecot -c "$D/dovecot.conf"
echo 'owner@nyx.test:app-pass' > "$D/users"
nohup "$RADICALE" --server-hosts 127.0.0.1:5232 --auth-type htpasswd --auth-htpasswd-filename "$D/users" --auth-htpasswd-encryption plain --storage-filesystem-folder "$D/calendars" > "$D/radicale.log" 2>&1 &
for _ in $(seq 40); do curl -s -o /dev/null --noproxy '*' http://127.0.0.1:5232/ && break; sleep 0.25; done
curl -fsS --noproxy '*' -u owner@nyx.test:app-pass -X MKCALENDAR http://127.0.0.1:5232/owner@nyx.test/home/
