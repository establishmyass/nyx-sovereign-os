#!/bin/sh
# Starts the container of her workspace: first the way out is limited, then the right to change that goes away for good.
set -eu
NYX_NETWORK_PROBLEM="$(/usr/local/lib/nyx/close-network || echo 'the network rules could not be set')"
export NYX_NETWORK_PROBLEM
exec setpriv --clear-groups --bounding-set=-net_admin,-setpcap --inh-caps=-all -- node --disable-sigusr1 /app/packages/workspace/dist/door/keeper.js
