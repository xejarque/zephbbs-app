#!/bin/sh
# Regenera rules.jsonl con el motor de reglas real del firmware ZephCore.
# Uso: packages/bbs-core/rules-fixtures/generate.sh /ruta/a/zephcore/helpers/bbs
set -eu
BBS_DIR="${1:?ruta a zephcore/helpers/bbs}"
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
c++ -std=c++17 -O2 -I"$BBS_DIR" "$HERE/generate.cpp" "$BBS_DIR/BbsChess.cpp" "$BBS_DIR/BbsCheckers.cpp" -o "$TMP/gen"
"$TMP/gen" > "$HERE/rules.jsonl"
echo "rules.jsonl: $(wc -l < "$HERE/rules.jsonl") posiciones (firmware $(git -C "$BBS_DIR" rev-parse --short HEAD 2>/dev/null || echo desconocido))"
