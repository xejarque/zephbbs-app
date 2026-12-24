#!/bin/sh
# Monta la web del proyecto (landing + demo) lista para GitHub Pages.
# Uso: bun exact.mjs web-build --out dist && sh tools/landing/build.sh <carpeta-de-salida>
set -eu
cd "$(dirname "$0")/../.."
out=${1:?"indica la carpeta de salida"}
[ -f dist/index.html ] || { echo "Falta dist/: ejecuta antes bun exact.mjs web-build --out dist" >&2; exit 1; }
mkdir -p "$out/demo"
cp -R landing/. "$out/"
cp -R dist/. "$out/demo/"
rm -rf "$out/demo/.gen" "$out/demo/.exact"
touch "$out/.nojekyll"
# La app enruta desde "/": en una subcarpeta necesita una base para los recursos y la ruta raíz.
for page in index.html shell.html; do
	[ -f "$out/demo/$page" ] || continue
	perl -0pi -e 's|<base href="/">|<base href="/zephbbs-app/demo/"><script>history.replaceState(null,"","/")</script>|' "$out/demo/$page"
done
