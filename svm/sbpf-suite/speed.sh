#!/usr/bin/env bash
# How fast Blood Client's JIT is, on the benchmark that the crate `solana-sbpf` has itself (benches/vm_execution.rs and
# benches/jit_compile.rs), and on real programs (real_programs.rs). For the same program it measures
#
#   interpreter   the interpreter of the crate
#   agave         the JIT of the crate, with its default settings, which are those of a validator
#   agave plain   the same without its two precautions, which ours does not have: random no-ops, and constants that are
#                 not in the machine code as they are
#   blood         Blood Client's JIT
#
# Everything on one core, one after the other, and all of it in several rounds. The table has the best round, because
# other work on the machine can only make a round slower, and behind it the median of the rounds. The factors are best
# round against best round.
#
# Usage: bash svm/sbpf-suite/speed.sh [core] [rounds]
# Needs what run.sh needs. Works in $SBPF_SUITE_WORK/speed, by default ~/.cache/blood-sbpf-suite/speed.
set -euo pipefail

CRATE=https://github.com/anza-xyz/sbpf
COMMIT=d7b943f619c94482bf0c04779f2635919c8d6b4b
CORE="${1:-0}"
ROUNDS="${2:-5}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SVM="$(dirname "$HERE")"
WORK="${SBPF_SUITE_WORK:-$HOME/.cache/blood-sbpf-suite}/speed"
export PATH="$HOME/.blood/bin:$HOME/.cargo/bin:$PATH" CARGO_TERM_COLOR=never REAL_PROGRAMS="$SVM/fixtures/real.bin"
BENCHES=(--bench vm_execution --bench jit_compile --bench real_programs)

rm -rf "$WORK"
mkdir -p "$WORK/log"
say() { printf '\n==> %s\n' "$*"; }

say "The crate, twice, and Blood Client's JIT"
git init -q "$WORK/crate"
cd "$WORK/crate"
git fetch -q --depth 1 "$CRATE" "$COMMIT"
git -c advice.detachedHead=false checkout -q FETCH_HEAD
cp "$HERE/blood_jit.rs" src/blood_jit.rs
cp "$HERE/real_programs.rs" benches/real_programs.rs
git apply "$HERE/hooks.patch"
printf '\n[[bench]]\nname = "real_programs"\nharness = false\n' >> Cargo.toml
cp -r "$WORK/crate" "$WORK/plain"
sed -i 's/noop_instruction_rate: 256,/noop_instruction_rate: 0,/; s/sanitize_user_provided_values: true,/sanitize_user_provided_values: false,/' "$WORK/plain/src/vm.rs"
[[ "$(diff "$WORK/crate/src/vm.rs" "$WORK/plain/src/vm.rs" | grep -c '^>')" == 2 ]]
SVM_WORK="$WORK/blood" bash "$SVM/compat/build.sh" > "$WORK/log/build.log" 2>&1 || { tail -20 "$WORK/log/build.log"; exit 1; }
export BLOOD_SVM_LIB="$WORK/blood/compat-out/libblood_svm.so"
for crate in crate plain; do
    (cd "$WORK/$crate" && CARGO_TARGET_DIR="$WORK/target-$crate" cargo bench --locked "${BENCHES[@]}" --no-run) \
        > "$WORK/log/build-$crate.log" 2>&1 || { tail -20 "$WORK/log/build-$crate.log"; exit 1; }
done

# One round of one column: its name, the crate, the JIT, and which of the benchmarks.
measure() {
    local column="$1" crate="$2" backend="$3" only="$4"
    (cd "$WORK/$crate" && CARGO_TARGET_DIR="$WORK/target-$crate" CRITERION_HOME="$WORK/rounds/$round/$column" \
        SBPF_JIT_BACKEND="$backend" taskset -c "$CORE" cargo bench --locked "${BENCHES[@]}" -- \
        --warm-up-time 0.1 --measurement-time 0.3 --sample-size 20 "$only") > "$WORK/log/$round-$column.log" 2>&1 \
        || { grep -A6 -E "panicked|^error" "$WORK/log/$round-$column.log" >&2; exit 1; }
}

say "$ROUNDS rounds on core $CORE: $(sed -n 's/^model name.*: //p' /proc/cpuinfo | head -1)"
for round in $(seq "$ROUNDS"); do
    measure interpreter crate agave '/interpreter$'
    measure agave crate agave '/jit$'
    measure plain plain agave '/jit$'
    measure blood crate blood '/jit$'
    echo "round $round done after $((SECONDS / 60)) min $((SECONDS % 60)) s, load $(cut -d ' ' -f 1 /proc/loadavg)"
done

python3 - "$WORK/rounds" <<'PYTHON' | tee "$WORK/table.txt"
import glob, json, math, statistics, sys

times = {}
for path in glob.glob(sys.argv[1] + "/*/*/**/new/benchmark.json", recursive=True):
    column = path[len(sys.argv[1]) + 1:].split("/")[1]
    name = json.load(open(path))["full_id"].rsplit("/", 1)[0]
    median = json.load(open(path.replace("benchmark.json", "estimates.json")))["median"]["point_estimate"]
    times.setdefault(name, {}).setdefault(column, []).append(median)

def time(values):
    best = min(values)
    size, unit = (1, "ns") if best < 1e3 else (1e3, "us") if best < 1e6 else (1e6, "ms")
    number = lambda x: f"{x / size:.{0 if x / size >= 100 else 1 if x / size >= 10 else 2}f}"
    return f"{number(best)} {unit} ({number(statistics.median(values))})"

def factor(row, column):
    return min(row[column]) / min(row["blood"])

def cell(row, column):
    return f"{factor(row, column):.2f}x" if column in row else "-"

for title, wanted in [("One run", lambda n: not n.startswith("compile/")), ("To compile", lambda n: n.startswith("compile/"))]:
    print(f"\n{title:34}" + "".join(f"{c:>26}" for c in ["interpreter", "agave", "agave plain", "blood"])
          + f"{'blood is faster than: interpreter':>38}{'agave':>9}{'plain':>9}")
    for name in sorted(filter(wanted, times)):
        row = times[name]
        print(f"{name:34}" + "".join(f"{time(row[c]) if c in row else '-':>26}" for c in ["interpreter", "agave", "plain", "blood"])
              + f"{cell(row, 'interpreter'):>38}{cell(row, 'agave'):>9}{cell(row, 'plain'):>9}")

own = [row for name, row in times.items() if not name.startswith(("compile/", "real/"))]
print(f"\nBlood Client's JIT in the {len(own)} benchmarks of the crate's vm_execution.rs:")
for column, what in [("agave", "the crate's JIT"), ("plain", "that without its two precautions"), ("interpreter", "the crate's interpreter")]:
    factors = [factor(row, column) for row in own]
    faster, slower = sum(f > 1.1 for f in factors), sum(f < 0.9 for f in factors)
    print(f"  against {what}: faster in {faster}, within 10% in {len(own) - faster - slower}, slower in {slower}, "
          f"from {min(factors):.2f}x to {max(factors):.2f}x, geometric mean {math.exp(statistics.fmean(map(math.log, factors))):.2f}x")
PYTHON
