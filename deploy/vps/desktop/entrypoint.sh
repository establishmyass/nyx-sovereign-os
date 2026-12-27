#!/bin/sh
# Starts the container of her desktop. Root only sets who owns the folders, and everything else runs without any rights.
set -eu
chown 10003:10003 /data/desktop /workspace
# The socket in this folder belongs to the group of the app. Only the owner of a folder may set its rights, so root takes
# it back for that.
chown 0:0 /run/nyx-desktop
chmod 2750 /run/nyx-desktop
chown 10003:10001 /run/nyx-desktop
# Her programs begin where her files are. What they keep for themselves goes into the other folder.
export HOME=/workspace XDG_CONFIG_HOME=/data/desktop/config XDG_DATA_HOME=/data/desktop/data XDG_STATE_HOME=/data/desktop/state XDG_CACHE_HOME=/tmp/cache
exec setpriv --reuid 10003 --regid 10003 --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- node --disable-sigusr1 /app/deploy/vps/desktop/keeper.js
