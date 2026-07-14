#!/usr/bin/env bash
set -euo pipefail

ROOT=/home/openclaw/Code/memecoin-lab
DATABASE_PATH="$ROOT/data/memecoin-lab.sqlite"
SNAPSHOT_DIR="$ROOT/data/snapshots"
TEMPORARY_PATH="$SNAPSHOT_DIR/.memecoin-lab-confirmatory.sqlite.tmp"
REMOTE_DIR=/mnt/t7/Code/robinhood-memecoin-lab/data/snapshots
REMOTE_PARTIAL="$REMOTE_DIR/.memecoin-lab-confirmatory.sqlite.partial"
REMOTE_FINAL="$REMOTE_DIR/memecoin-lab-confirmatory.sqlite"

mkdir -p "$SNAPSHOT_DIR"
exec 9>"$SNAPSHOT_DIR/.confirmatory-backup.lock"
flock -n 9 || exit 0
trap 'rm -f "$TEMPORARY_PATH"' EXIT
rm -f "$TEMPORARY_PATH"

sqlite3 "$DATABASE_PATH" ".timeout 60000" ".backup '$TEMPORARY_PATH'"
test "$(sqlite3 "$TEMPORARY_PATH" 'PRAGMA quick_check;')" = ok
chmod 0600 "$TEMPORARY_PATH"

ssh rpi "mkdir -p '$REMOTE_DIR'"
rsync -a --partial "$TEMPORARY_PATH" "rpi:$REMOTE_PARTIAL"
ssh rpi "mv -f '$REMOTE_PARTIAL' '$REMOTE_FINAL' && sha256sum '$REMOTE_FINAL'"
