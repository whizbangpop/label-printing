#!/bin/sh
# Starts as root only long enough to make the state folder writable (Docker
# creates a missing bind-mount folder such as ./data/state owned by root),
# then drops to an unprivileged user (PUID/PGID, default 1000:1000, the image's
# "node" user) to run the server.
set -e

STATE_DIR="${STATE_DIR:-/data/state}"

if [ "$(id -u)" = "0" ]; then
  PUID="${PUID:-1000}"
  PGID="${PGID:-1000}"
  mkdir -p "$STATE_DIR"
  # Only touch files that aren't already owned correctly (cheap on restarts)
  find "$STATE_DIR" \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown "$PUID:$PGID" {} +
  chmod 700 "$STATE_DIR"
  exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups "$@"
fi

exec "$@"
