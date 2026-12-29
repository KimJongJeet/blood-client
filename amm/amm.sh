#!/usr/bin/env bash
# Builds and tests the AMM from a copy on the Linux disk, where the compiler is many times faster than under /mnt/c.
# Usage: amm/amm.sh build | test | verify | figures | chain | serve | types | check | lint
#   build    turns the code into a Solana program
#   test     Blood's own tests of the formulas, then the built program in a Solana in memory
#   verify   whether mainnet holds exactly the program that this code builds. Wants an RPC of mainnet in RPC_URL
#   figures  measures the built program and writes the numbers that the docs show
#   chain    puts the program on a chain of its own with mainnet's features, and uses it there. Wants RPC_URL as well
#   serve    the same chain with three pools on it, on port 18899, for as long as it is wanted
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${BLOOD_CLIENT_WORK:-$HOME/.cache/blood-client}/amm"
program=PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm
export PATH="$HOME/.blood/bin:$HOME/.local/node/bin:$PATH" BUILD="$work/build"

command -v blood >/dev/null || { echo "Blood is not installed. See https://blood-lang.org" >&2; exit 1; }
mkdir -p "$work/src" "$work/tests/amm" "$work/tests/web/src/lib"
rsync -a --delete --exclude test --exclude node_modules "$here/" "$work/src/"

build() { OUT="$BUILD" node "$work/src/build.mjs"; }

# The tests drive the program with the site's own client.
tests() {
  rsync -a --delete "$here/test" "$here/tsconfig.json" "$work/tests/amm/"
  cp "$here/../web/src/lib/"{amm,curve}.ts "$work/tests/web/src/lib/"
  cp "$here/package.json" "$here/package-lock.json" "$work/tests/"
  cd "$work/tests"
  [ -d node_modules ] || npm ci --no-audit --no-fund
}

# Solana's own tools, for `verify`, `chain` and `serve` only.
tools() {
  bin="${SOLANA_BIN:-$(dirname "$(command -v solana || echo "$HOME/.local/share/solana/install/active_release/bin/solana")")}"
  [ -x "$bin/solana" ] || { echo "Solana's command line tools are not here. SOLANA_BIN can name their folder." >&2; exit 1; }
  [ -n "${RPC_URL:-}" ] || { echo "Put the address of a mainnet RPC into RPC_URL." >&2; exit 1; }
}

start() {
  local port=18899 chain="$work/chain" off
  tools
  mkdir -p "$chain"
  # What mainnet has not switched on yet stays off here too.
  off="$("$bin/solana" -u "$RPC_URL" feature status --output json | node -e '
    const all = JSON.parse(require("fs").readFileSync(0, "utf8")).features;
    console.log(all.filter((f) => f.status !== "active").map((f) => "--deactivate-feature " + f.id).join(" "));')"
  # shellcheck disable=SC2086
  "$bin/solana-test-validator" --ledger "$chain/ledger" --reset --quiet --bind-address 127.0.0.1 --rpc-port "$port" \
    --faucet-port 19900 --gossip-port 18001 --dynamic-port-range 18002-18040 \
    --upgradeable-program "$program" "$BUILD/plasmamm.so" none $off >"$chain/log" 2>&1 &
  trap "kill $! 2>/dev/null; wait $! 2>/dev/null || true" EXIT
  export RPC="http://127.0.0.1:$port"
  for _ in $(seq 60); do "$bin/solana" -u "$RPC" cluster-version >/dev/null 2>&1 && break; sleep 0.5; done
}

cd "$work/src"
case "${1:-test}" in
  build) build ;;
  test) blood test; build; tests; node --test "amm/test/${2:-*}.test.ts" ;;
  types) tests; npx tsc -p amm ;;
  figures) build; tests; node amm/test/figures.ts "$here/../web/src/lib/docs/amm.json" ;;
  bench) [ -f "$BUILD/plasmamm.so" ] || build; tests; node amm/test/bench-compare.ts "${@:2}" ;;
  verify)
    tools
    build
    "$bin/solana" -u "$RPC_URL" program dump "$program" "$work/mainnet.so"
    (cd "$work" && sha256sum mainnet.so build/plasmamm.so)
    cmp "$work/mainnet.so" "$BUILD/plasmamm.so" && echo "Mainnet holds exactly this program."
    ;;
  chain) build; start; tests; node amm/test/chain.ts ;;
  serve) build; start; tests; node amm/test/stage.ts; echo "The chain runs on $RPC until you stop it."; wait ;;
  *) blood "$@" ;;
esac
