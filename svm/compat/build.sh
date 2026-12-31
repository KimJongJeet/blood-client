#!/usr/bin/env bash
# Builds the native Firedancer `solana-conformance` C-ABI shared library (`libblood_svm.so`),
# generated C header (`blood_svm.h`), and C `dlopen` verification + benchmark binary (`test_dlopen`).
#
# Usage:
#   SVM_WORK="$HOME/.cache/blood-svm-compat" bash svm/compat/build.sh [--test] [--bench-iters N]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SVM_DIR="$(cd "$HERE/.." && pwd)"
WORK="${SVM_WORK:-$HOME/.cache/blood-svm-a10}"
WS="$WORK/compat-ws"
OUT_DIR="$WORK/compat-out"
export PATH="${BLOOD_BIN:-$HOME/.blood/bin}:$PATH"
export BLOOD_JOBS="${BLOOD_JOBS:-6}"

RUN_TEST=0
BENCH_ITERS=2000
FIXTURES_DIR=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --test) RUN_TEST=1; shift ;;
        --bench-iters) BENCH_ITERS="$2"; shift 2 ;;
        --fixtures) FIXTURES_DIR="$2"; shift 2 ;;
        *) echo "Unknown arg: $1" >&2; exit 2 ;;
    esac
done

command -v blood >/dev/null || { echo "blood compiler not found in PATH" >&2; exit 1; }
command -v gcc >/dev/null || { echo "gcc not found in PATH" >&2; exit 1; }

mkdir -p "$WS/svm" "$WS/compat" "$OUT_DIR"

# Stage svm sources on Linux filesystem (read-only mirror of unmodified svm/*.blood).
rsync -a --delete \
    --exclude .blood \
    --exclude compare/ \
    --exclude measure/ \
    --exclude compat/ \
    --exclude conformance/ \
    --exclude '*_tests.blood' \
    --include '*.blood' \
    --include 'package.lock' \
    --exclude '*' \
    "$SVM_DIR/" "$WS/svm/"

# Move `grants` and `toolchain` out of staged `svm/package.blood` into `workspace.blood` (Blood workspace rule)
# without ever modifying the repository's `svm/package.blood`.
python3 - "$SVM_DIR/package.blood" "$WS/svm/package.blood" "$WS/workspace.blood" <<'PY'
import re, sys
src_path, dst_pkg, dst_ws = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(src_path, "r", encoding="utf-8").read()
m = re.search(r"grants:\s*\[", text)
grants_block = ""
pkg_clean = text
if m:
    start = m.start()
    idx = m.end() - 1
    depth = 0
    end = idx
    while idx < len(text):
        ch = text[idx]
        if ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
            if depth == 0:
                end = idx + 1
                break
        idx += 1
    grants_block = text[start:end]
    line_start = text.rfind("\n", 0, start)
    cut_start = line_start if line_start != -1 else start
    pkg_clean = text[:cut_start] + text[end:]
pin = re.search(r'^[ \t]*toolchain: "[\d.]+"\n', pkg_clean, re.M)
if pin:
    pkg_clean = pkg_clean.replace(pin.group(0), "")
open(dst_pkg, "w", encoding="utf-8").write(pkg_clean)
ws = 'Workspace {\n    members: ["svm", "compat"]\n'
if grants_block:
    ws += f"    {grants_block}\n"
if pin:
    ws += pin.group(0)
ws += "}\n"
open(dst_ws, "w", encoding="utf-8").write(ws)
PY

cp "$HERE/package.blood" "$WS/compat/package.blood"
cp "$HERE/compat_ffi.blood" "$WS/compat/compat_ffi.blood"
cp "$HERE/jit_ffi.blood" "$WS/compat/jit_ffi.blood"
if [[ -f "$SVM_DIR/package.lock" ]]; then
    cp "$SVM_DIR/package.lock" "$WS/package.lock"
fi

echo "==> Building libblood_svm.so + blood_svm.h (release cdylib)..."
(
    # The packages of package.lock, for a machine that does not have them yet.
    cd "$WS"
    blood pkg fetch
    cd "$WS/compat"
    blood build blood_svm --release --emit cdylib \
        --emit-header "$OUT_DIR/blood_svm.h" \
        -o "$OUT_DIR/libblood_svm.so"
)

echo "==> Compiling C dlopen harness (test_dlopen)..."
gcc -O2 -Wall -Wextra -std=c11 -D_POSIX_C_SOURCE=200809L \
    -o "$OUT_DIR/test_dlopen" "$HERE/test_dlopen.c" -ldl

echo "==> Built artifacts:"
ls -lh "$OUT_DIR/libblood_svm.so" "$OUT_DIR/blood_svm.h" "$OUT_DIR/test_dlopen"
echo "==> Exported symbols:"
nm -D "$OUT_DIR/libblood_svm.so" | grep -E ' T (sol_compat|blood_jit)_' || true

if [[ "$RUN_TEST" -eq 1 ]]; then
    echo "==> Running C dlopen verification & benchmark..."
    if [[ -n "$FIXTURES_DIR" ]]; then
        "$OUT_DIR/test_dlopen" "$OUT_DIR/libblood_svm.so" "$FIXTURES_DIR" "$BENCH_ITERS"
    else
        "$OUT_DIR/test_dlopen" "$OUT_DIR/libblood_svm.so" "" "$BENCH_ITERS"
    fi
fi
