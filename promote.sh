#!/bin/bash
# Atomic promotion: validates in staging, backs up the live path and copies.
# NOT run automatically. Only run it when the user asks.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
DST="/Users/toneves/.config/opencode/plugins/fleet-live"
STAMP="$(date +%Y%m%d%H%M%S)"
BAK="${DST}.bak.${STAMP}"

cd "$SRC"
npm run check
npm run build

if [ -e "$DST" ]; then
  cp -a "$DST" "$BAK"
  echo "backup: $BAK"
fi

mkdir -p "$DST"
rsync -a --delete --exclude='.git' "$SRC/" "$DST/"

echo "promoted to $DST"
echo "RESTART OpenCode before use. To roll back: rm -rf \"$DST\" && mv \"$BAK\" \"$DST\""
