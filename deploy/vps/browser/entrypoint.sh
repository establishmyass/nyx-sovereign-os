#!/bin/sh
# Starts the container of her browser: first the way out is limited to the internet, then everything runs as a user
# without rights. If something is missing, the browser stays off and the log says why. Nyx works without it.
set -eu
as_user() { setpriv --reuid 10002 --regid 10002 --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- "$@"; }

chown 10002:10002 /data/browser-profile
as_user chmod 0700 /data/browser-profile /data/files
# The socket in this folder belongs to the group of the app. Only the owner of a folder may set its rights, so root takes
# it back for that.
chown 0:0 /run/nyx-browser
chmod 2750 /run/nyx-browser
chown 10002:10001 /run/nyx-browser

# The keeper pins each Chromium to its own port on the private router.
# Machine-wide proxy settings would silently override all of those ports.
# close-network below independently denies traffic outside the router.
if [ -n "${NYX_EGRESS:-}" ]; then
  python3 -I - <<'PY'
import json

path = '/etc/chromium/policies/managed/nyx.json'
with open(path) as file:
    policies = json.load(file)
policies['QuicAllowed'] = False
with open(path, 'w') as file:
    json.dump(policies, file)
PY
fi

problem="$(/usr/local/lib/nyx/close-network || echo 'the network rules could not be set')"
if [ -z "$problem" ]; then
  tried="$(as_user /usr/local/lib/nyx/try-network 2>&1 | tail -n 1 || true)"
  if [ "$tried" != closed ]; then problem="from here it could reach $tried"; fi
fi
if ! as_user unshare --user true 2>/dev/null; then
  if [ "${BROWSER_ALLOW_NO_SANDBOX:-false}" = true ]; then
    export NYX_BROWSER_NO_SANDBOX=1
  else
    problem="this server doesn't let Chromium lock its pages in. Allow user namespaces on the server, or set BROWSER_ALLOW_NO_SANDBOX=true in .env to go without that protection"
  fi
fi
export NYX_NETWORK_PROBLEM="$problem" HOME=/data/browser-profile
exec setpriv --reuid 10002 --regid 10002 --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- node --disable-sigusr1 /app/packages/browser/dist/door/keeper.js
