#!/usr/bin/env bash
# Runs the Blood compiler on this package from a copy on the Linux disk, where it is many times
# faster than under /mnt/c. Usage: node/blood.sh test | check | lint | build | knock | dig | shelf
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
  *) blood "$@" ;;
esac
