# shellcheck shell=bash
# The addresses of the server itself. They stay closed to her programs, and the containers can't find them out alone.
# sovereignctl and install.sh load this file.
NYX_SERVER_ADDRESSES="$(ip -o addr show scope global 2>/dev/null | awk '$2 !~ /^(docker|br-|veth)/ && !/temporary/ { sub(/\/.*/, "", $4); print $4 }' | sort -u | tr '\n' ' ' || true)"
export NYX_SERVER_ADDRESSES
