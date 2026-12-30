#!/usr/bin/env bash
# Builds, tests, disassembles, and benchmarks Blood Prop-AMM from a fast Linux work directory.
# Usage: bash propamm/propamm.sh [test | build | disasm | bench | check]
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${PROPAMM_WORK:-$HOME/.cache/propamm-a7}"
export PATH="$HOME/.blood/bin:$HOME/.local/node/bin:$PATH"
export BUILD="$work/build"
export SOLANA_LLVM_BIN="${SOLANA_LLVM_BIN:-$HOME/.cache/solana/v1.57/platform-tools/llvm/bin}"

command -v blood >/dev/null || { echo "Blood is not installed in PATH" >&2; exit 1; }
mkdir -p "$work/src" "$work/tests/propamm"
rsync -a --delete --exclude test --exclude bench --exclude node_modules "$here/" "$work/src/"

setup_tests() {
  rsync -a --delete "$here/test" "$work/tests/propamm/"
  cp "$here/../amm/package.json" "$here/../amm/package-lock.json" "$work/tests/"
  if [ ! -d "$work/tests/node_modules" ]; then
    if [ -d "$HOME/.cache/plasma/amm/tests/node_modules" ]; then
      ln -s "$HOME/.cache/plasma/amm/tests/node_modules" "$work/tests/node_modules"
    else
      (cd "$work/tests" && npm ci --no-audit --no-fund)
    fi
  fi
}

cd "$work/src"
case "${1:-test}" in
  check)
    blood check
    ;;
  build)
    OUT="$BUILD" node build.mjs
    ;;
  disasm)
    [ -f "$BUILD/propamm.so" ] || OUT="$BUILD" node build.mjs
    echo "=== ELF Sections ==="
    "$SOLANA_LLVM_BIN/llvm-readelf" -S "$BUILD/propamm.so"
    echo "=== Disassembly (propamm.o) ==="
    "$SOLANA_LLVM_BIN/llvm-objdump" -d "$BUILD/propamm.o"
    ;;
  bench)
    [ -f "$BUILD/propamm.so" ] || OUT="$BUILD" node build.mjs
    setup_tests
    cd "$work/tests"
    BUILD="$BUILD" PROPAMMSRC="$work/src" node propamm/test/bench-propamm.ts "${@:2}"
    ;;
  test)
    blood test
    OUT="$BUILD" node build.mjs
    setup_tests
    cd "$work/tests"
    BUILD="$BUILD" PROPAMMSRC="$work/src" node propamm/test/bench-propamm.ts
    ;;
  *)
    blood "$@"
    ;;
esac
