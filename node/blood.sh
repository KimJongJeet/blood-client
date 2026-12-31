#!/usr/bin/env bash
# Runs the Blood compiler on this package from a copy on the Linux disk, where it is many times
# faster than under /mnt/c. Usage: node/blood.sh test | check | lint | build | knock | dig | shelf | bench
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${BLOOD_CLIENT_WORK:-$HOME/.cache/blood-client}"
export PATH="$HOME/.blood/bin:$PATH"

command -v blood >/dev/null || { echo "Blood is not installed. See https://blood-lang.org" >&2; exit 1; }
mkdir -p "$work/node" "$work/bin"
rsync -a --delete --exclude .blood --include '*/' --include '*.blood' --include '*.hex' --include '*.bin' --exclude '*' "$here/" "$work/node/"
cd "$work/node"

case "${1:-test}" in
  build) shift || true; blood build bloodclient.main -o "$work/bin/bloodclient" "$@" ;;
  knock) shift; blood build bloodclient.knock.main -o "$work/bin/knock" --release "$@" ;;
  dig) shift; blood build bloodclient.dig.main -o "$work/bin/dig" --release "$@" ;;
  shelf) shift; blood build bloodclient.shelf.main -o "$work/bin/shelf" --release "$@" ;;
  bench) shift
    # The bench runs inside the whole node, whose main gets a way into it in this copy only: the compiler cuts a program into
    # parts, and the same function can cost several times as much in one program as in another.
    rm -rf "$work/bench"; cp -r "$work/node" "$work/bench"; cd "$work/bench"
    sed -i 's/^pub fn main() -> u8 needs.*{$/&\n    if std.sys.Env.var_non_empty("BENCH") is .Some(_) { return bench_main() }/' main.blood
    blood build bloodclient.main -o "$work/bin/bench" --release "$@"
    BENCH=1 "$work/bin/bench" ;;
  *) blood "$@" ;;
esac
