#!/bin/bash
# Atomic promotion: validates in staging, backs up outside plugins/, swaps by rename.
# NOT run automatically. Only run it when the user asks.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
PLUGINS="$HOME/.config/opencode/plugins"
DST="$PLUGINS/fleet-live"
BACKUPS="$HOME/.config/opencode/plugin-backups"
STAMP="$(date +%Y%m%d%H%M%S)"
STAGE="$HOME/.config/opencode/.fleet-live.stage.$STAMP"

cd "$SRC"
npm run check
node --check gui/init.js

mkdir -p "$BACKUPS"

# 1. Back up the current live source (no node_modules, no .git) as a small tarball.
if [ -d "$DST" ]; then
  tar -czf "$BACKUPS/fleet-live-$STAMP.tar.gz" -C "$PLUGINS" \
    --exclude='fleet-live/node_modules' --exclude='fleet-live/.git' fleet-live
  echo "backup: $BACKUPS/fleet-live-$STAMP.tar.gz"
fi

# 2. Stage the new copy OUTSIDE plugins/, so nothing half-copied is ever loaded.
rm -rf "$STAGE"
mkdir -p "$STAGE"
rsync -a --exclude='.git' --exclude='node_modules' "$SRC/" "$STAGE/"

# node_modules never changes between promotions: clone it from the live copy
# (APFS copy-on-write when possible), else copy from staging.
if [ -d "$DST/node_modules" ]; then
  cp -cR "$DST/node_modules" "$STAGE/node_modules" 2>/dev/null || rsync -a "$DST/node_modules" "$STAGE/"
elif [ -d "$SRC/node_modules" ]; then
  cp -cR "$SRC/node_modules" "$STAGE/node_modules" 2>/dev/null || rsync -a "$SRC/node_modules" "$STAGE/"
fi

# 3. Swap by rename: exactly two directory events, never a partial tree.
if [ -d "$DST" ]; then
  mv "$DST" "$BACKUPS/fleet-live-old-$STAMP"
fi
mv "$STAGE" "$DST"

# 4. Keep only the two most recent old-live directories.
for old in $(ls -dt "$BACKUPS"/fleet-live-old-* 2>/dev/null | tail -n +3); do rm -rf "$old"; done

echo "promoted to $DST"
echo "RESTART OpenCode before use. Roll back: rm -rf \"$DST\" && mv \"$BACKUPS/fleet-live-old-$STAMP\" \"$DST\""
