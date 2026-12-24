#!/usr/bin/env bash
# Packs the terminal client with its own Bun, so it runs with nothing installed.
#   .ci/package-tui.sh <name>        writes out/<name>.tar.gz, or .zip on Windows
set -euo pipefail

name=$1
dir="out/$name"
mkdir -p "$dir/apps/tui" "$dir/packages"
cp -R apps/tui/src apps/tui/package.json apps/tui/bun.lock apps/tui/tsconfig.json apps/tui/README.md "$dir/apps/tui/"
cp -R packages/bbs-core "$dir/packages/"
cp LICENSE "$dir/"
find "$dir" -name '*.test.ts' -delete
(cd "$dir/apps/tui" && bun install --frozen-lockfile --production)

if [ "${RUNNER_OS:-}" = Windows ]; then
  cp "$(cygpath -u "$(bun -e 'console.log(process.execPath)')")" "$dir/bun.exe"
  printf '@echo off\r\n"%%~dp0bun.exe" "%%~dp0apps\\tui\\src\\main.ts" %%*\r\n' >"$dir/zbbs.cmd"
  (cd "$dir" && cmd //c zbbs.cmd --help)
  (cd out && 7z a -bso0 "$name.zip" "$name")
else
  cp "$(bun -e 'console.log(process.execPath)')" "$dir/bun"
  cat >"$dir/zbbs" <<'LAUNCHER'
#!/bin/sh
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
here=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd)
exec "$here/bun" "$here/apps/tui/src/main.ts" "$@"
LAUNCHER
  chmod +x "$dir/zbbs" "$dir/bun"
  "$dir/zbbs" --help
  tar -czf "out/$name.tar.gz" -C out "$name"
fi
rm -rf "$dir"
