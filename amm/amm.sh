#!/usr/bin/env bash
# Checks, tests and builds the AMM from a copy on the Linux disk, where the compiler is many times faster than under
# /mnt/c. Usage: amm/amm.sh check | lint | build | test | chain | figures | serve | verify
#   test   Blood's own tests of the formulas, then the built program in a Solana in memory
#   chain  deploys the built program to a chain of its own with mainnet's features, and uses it there
#   figures  measures the built program and writes the numbers the docs show
#   serve  the same chain with a few pools on it, for as long as it is wanted: the site reads it with RPC_URL
#   verify  whether mainnet holds exactly the program that is built from this code. Wants an RPC in RPC_URL
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${BLOOD_CLIENT_WORK:-$HOME/.cache/blood-client}/amm"
export PATH="$HOME/.blood/bin:$HOME/.local/node/bin:$PATH" BUILD="$work/build"

command -v blood >/dev/null || { echo "Blood is not installed. See https://blood-lang.org" >&2; exit 1; }
mkdir -p "$work/src" "$work/tests/amm" "$work/tests/web/src/lib"
rsync -a --delete --exclude test --exclude node_modules "$here/" "$work/src/"

# The tests drive the program with the site's own client.
tests() {
  rsync -a --delete "$here/test" "$here/tsconfig.json" "$work/tests/amm/"
  cp "$here/../web/src/lib/"{amm,curve}.ts "$work/tests/web/src/lib/"
  cp "$here/package.json" "$work/tests/"
  cd "$work/tests"
  [ -d node_modules ] || npm install --no-audit --no-fund
}

tools() { bin="$(dirname "$(command -v solana || ls -d "$HOME"/.local/share/solana/install/releases/*/solana-release/bin/solana | head -1)")"; }

mainnet() { "$bin/solana" -u "${RPC_URL:?put the address of a Solana RPC into RPC_URL}" "$@"; }

start() {
  local port=18899 chain="$work/chain" off
  tools
  mkdir -p "$chain"
  # What mainnet has not switched on yet stays off here too.
  off="$(mainnet feature status --output json | node -e '
    const all = JSON.parse(require("fs").readFileSync(0, "utf8")).features;
    console.log(all.filter((f) => f.status !== "active").map((f) => "--deactivate-feature " + f.id).join(" "));')"
  echo "features mainnet does not have yet: $(wc -w <<<"$off" | awk '{ print $1 / 2 }')"
  # shellcheck disable=SC2086
  "$bin/solana-test-validator" --ledger "$chain/ledger" --reset --quiet --bind-address 127.0.0.1 --rpc-port "$port" \
    --faucet-port 19900 --gossip-port 18001 --dynamic-port-range 18002-18040 $off >"$chain/log" 2>&1 &
  trap "kill $! 2>/dev/null; wait $! 2>/dev/null || true" EXIT
  export RPC="http://127.0.0.1:$port"
  for _ in $(seq 60); do "$bin/solana" -u "$RPC" cluster-version >/dev/null 2>&1 && break; sleep 0.5; done
  local key
  for key in payer program; do [ -f "$chain/$key.json" ] || "$bin/solana-keygen" new --no-bip39-passphrase --silent --outfile "$chain/$key.json" >/dev/null; done
  export PROGRAM="$("$bin/solana-keygen" pubkey "$chain/program.json")"
  local ask=("$bin/solana" -u "$RPC" --keypair "$chain/payer.json")
  "${ask[@]}" airdrop 10 >/dev/null
  echo "before: $("${ask[@]}" balance)"
  "${ask[@]}" program deploy --use-rpc --program-id "$chain/program.json" "$BUILD/plasmamm.so"
  echo "after: $("${ask[@]}" balance)"
  tests
}

cd "$work/src"
case "${1:-test}" in
  build) OUT="$BUILD" node build.mjs ;;
  test) blood test && tests && node --test "amm/test/${2:-*}.test.ts" ;;
  types) tests && npx tsc -p amm ;;
  chain) start && node amm/test/chain.ts ;;
  figures) tests && node amm/test/figures.ts "$here/../web/src/lib/docs/amm.json" ;;
  serve) start && node amm/test/stage.ts && wait ;;
  verify)
    tools
    mainnet program dump PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm "$work/dump.so"
    sha256sum "$work/dump.so" "$BUILD/plasmamm.so"
    cmp "$work/dump.so" "$BUILD/plasmamm.so" && echo "mainnet holds exactly this file"
    ;;
  *) blood "$@" ;;
esac
