#!/usr/bin/env bash
# Runs inside the computer for a trial day: starts the mail and the calendar server, then plays the day.
#   start.sh <folder for the notes> <name of the day>
set -euo pipefail
readonly NOTES="$1" DAY="$2" MAIL=/srv/mail
mkdir -p "$MAIL/run" "$MAIL/boxes" "$MAIL/calendars"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$MAIL/tls.key" -out "$MAIL/tls.crt" -days 2 -subj /CN=localhost 2>/dev/null
echo 'owner@nyx.test:app-pass' > "$MAIL/users"
chown -R mailbox "$MAIL/boxes"

cat > "$MAIL/dovecot.conf" <<EOF
dovecot_config_version = 2.4.0
dovecot_storage_version = 2.4.0
base_dir = $MAIL/run
log_path = $MAIL/dovecot.log
protocols = imap
listen = 127.0.0.1
ssl = yes
ssl_server_cert_file = $MAIL/tls.crt
ssl_server_key_file = $MAIL/tls.key
mail_driver = maildir
mail_path = %{home}
mailbox_list_layout = fs
passdb static {
  fields {
    password = {PLAIN}app-pass
  }
}
userdb static {
  fields {
    uid = mailbox
    gid = nogroup
    home = $MAIL/boxes/%{user}
  }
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
EOF
dovecot -c "$MAIL/dovecot.conf"
radicale --server-hosts 127.0.0.1:5232 --auth-type htpasswd --auth-htpasswd-filename "$MAIL/users" --auth-htpasswd-encryption plain \
  --storage-filesystem-folder "$MAIL/calendars" >"$MAIL/radicale.log" 2>&1 &
sleep 2
exec node /repo/scripts/try-day/day.mjs "$NOTES" "$DAY"
