#!/usr/bin/env bash
# Prepares a clean CI machine to build one platform: the Exact commit that exact.mjs
# records (or EXACT_REF), its pinned Rust, and the Hermes bundle of each target named.
#   .ci/prepare.sh <rust-target>...
set -euo pipefail

ref=${EXACT_REF:-$(sed -n 's/^const commit = "\([0-9a-f]\{40\}\)";$/\1/p' exact.mjs)}
[ -n "$ref" ] || { echo "exact.mjs no indica el commit de Exact" >&2; exit 1; }

root=$PWD
command -v cygpath >/dev/null && root=$(cygpath -m "$PWD")
exact="$(dirname "$root")/exact"

git -c core.autocrlf=false clone --quiet --filter=blob:none --no-checkout https://github.com/expo/exact.git "$exact"
git -C "$exact" config core.autocrlf false
git -C "$exact" checkout --quiet --detach "$ref"
bun install --frozen-lockfile --cwd "$exact"
bun install --frozen-lockfile

pin=$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$exact/rust-toolchain.toml")
targets=()
for triple in "$@"; do targets+=(--target "$triple"); done
rustup toolchain install "$pin" --profile minimal "${targets[@]}"
for triple in "$@"; do
  cargo "+$pin" run --locked --manifest-path "$exact/vendor/ibex/crates/hermes-lean-sys-installer/Cargo.toml" -- --target "$triple"
done
cargo "+$pin" fetch --locked --manifest-path "$exact/Cargo.toml"

echo "EXACT=$exact" >>"$GITHUB_ENV"
