#!/bin/sh
set -e

DATA_DIR="$(dirname "${DB_PATH:-/app/data/bar.db}")"
UPLOADS_DIR="${UPLOADS_DIR:-/app/uploads}"

mkdir -p "$DATA_DIR" "$UPLOADS_DIR"

# Runs as a normal user (1000:1000 unless PUID/PGID say otherwise), not root,
# so a bad photo can't hand over the whole container. Files left owned by root
# by older versions are handed over first, so existing data keeps working.
if [ "$(id -u)" = "0" ]; then
    uid="${PUID:-1000}"
    gid="${PGID:-1000}"

    chown -R "$uid:$gid" "$DATA_DIR" "$UPLOADS_DIR"

    exec setpriv --reuid="$uid" --regid="$gid" --clear-groups "$@"
fi

exec "$@"
