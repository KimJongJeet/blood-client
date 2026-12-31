#!/usr/bin/env bash
# Builds the checks of a served proof for the browser, with the node's own signature check in them, and tries them on the fixtures.
# Needs Blood, Node and a linker for wasm: `wasm-ld` (Ubuntu's package lld), or the path of one in BLOOD_WASM_LD.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${VERIFY_WASM_WORK:-$HOME/.cache/plasma/verify-wasm}"
export PATH="$HOME/.blood/bin:$HOME/.local/node/bin:$PATH" PROOF_WASM="$work/proof.wasm"

command -v "${BLOOD_WASM_LD:-wasm-ld}" >/dev/null || { echo "There is no linker for wasm here: install lld, or set BLOOD_WASM_LD" >&2; exit 1; }
mkdir -p "$work"
cp "$here/package.blood" "$here/check.blood" "$here/../../../node/ed25519.blood" "$work/"
cd "$work"
# Into an empty cache a build alone takes ten times as long as a check and then the build.
blood check
blood build plasma.proof --target wasm32-unknown-unknown --emit cdylib --release --opt z --lto full -o proof.wasm
echo "$(stat -c %s proof.wasm) bytes, $(gzip -9c proof.wasm | wc -c) compressed"
node --test "$here/check.test.ts"
