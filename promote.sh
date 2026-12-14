#!/bin/bash
# Promoção atômica: valida no staging, faz backup do vivo e copia.
# NÃO é executado automaticamente. Só rode quando o usuário pedir.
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

echo "promovido para $DST"
echo "REINICIE o opencode antes de usar. Para voltar: rm -rf \"$DST\" && mv \"$BAK\" \"$DST\""
