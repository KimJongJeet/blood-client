#!/usr/bin/env bash
# Runs the Blood compiler on this package from a copy on the Linux disk, where it is many times
# faster than under /mnt/c. Usage: svm/blood.sh test | check | lint | build
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${SVM_WORK:-$HOME/.cache/blood-svm/runtime}"
export PATH="${BLOOD_BIN:-$HOME/.blood/bin}:$PATH" BLOOD_JOBS="${BLOOD_JOBS:-6}"

command -v blood >/dev/null || { echo "Blood is not installed. See https://blood-lang.org" >&2; exit 1; }
mkdir -p "$work/svm" "$work/bin"
rsync -a --delete --exclude .blood --exclude compare/ --exclude measure/ --include '*/' --include '*.blood' --include '*.bin' --include package.lock --exclude '*' "$here/" "$work/svm/"
cd "$work/svm"
# The packages of package.lock, for a machine that does not have them yet.
blood pkg fetch > /dev/null

case "${1:-test}" in
  build) shift || true; blood build svm.main -o "$work/bin/svm" --release "$@" ;;
  *) blood "$@" ;;
esac
