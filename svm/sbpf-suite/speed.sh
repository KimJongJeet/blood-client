#!/usr/bin/env bash
# How fast Blood Client's JIT is, on the benchmark that the crate `solana-sbpf` has itself (benches/vm_execution.rs and
# benches/jit_compile.rs), and on real programs (real_programs.rs). The JIT that it stands against is the crate's own, in two
# versions. One is the commit of run.sh, which ours is built into: its sources are those that were published as 0.29.0. The other
# is 0.32.0, the newest one when this was written. The programs of the benchmark are the same in both. For each program it measures
#
#   interpreter   the interpreter of the crate
#   jit           the JIT of the crate, with its default settings, which are those of a validator
#   plain         the same without its two precautions, which ours does not have: random no-ops, and constants that are
#                 not in the machine code as they are
#   parrot        the second JIT of 0.32.0, an experiment that a validator only runs if it is told to
#   blood         Blood Client's JIT
#
# Everything on one core, one after the other, and all of it in several rounds. The table has the fastest sample of all rounds,
# because other work on the machine can only make a sample slower. A sample is the mean of runs after each other, for up to
# some milliseconds. How far the numbers can be trusted is in the last line: the fastest samples of the odd rounds against those of
# the even ones.
#
# Usage: bash svm/sbpf-suite/speed.sh [core] [rounds]
# Needs what run.sh needs. Works in $SBPF_SUITE_WORK/speed, by default ~/.cache/blood-sbpf-suite/speed. The numbers of the
# table are also in table.json there, in nanoseconds.
set -euo pipefail

CRATE=https://github.com/anza-xyz/sbpf
# What was published as 0.29.0, and 0.32.0.
PINNED=d7b943f619c94482bf0c04779f2635919c8d6b4b
NEWEST=d4c63c045e87c6dd0cbd9de31d2bb1689f687a18
CORE="${1:-0}"
ROUNDS="${2:-6}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SVM="$(dirname "$HERE")"
WORK="${SBPF_SUITE_WORK:-$HOME/.cache/blood-sbpf-suite}/speed"
export PATH="${BLOOD_BIN:-$HOME/.blood/bin}:$HOME/.cargo/bin:$PATH" CARGO_TERM_COLOR=never REAL_PROGRAMS="$SVM/fixtures/real.bin"

rm -rf "$WORK"
mkdir -p "$WORK/log"
say() { printf '\n==> %s\n' "$*"; }

# A version of the crate, with the benchmark of the real programs.
fetch() {
    git init -q "$WORK/$1"
    cd "$WORK/$1"
    git fetch -q --depth 1 "$CRATE" "$2"
    git -c advice.detachedHead=false checkout -q FETCH_HEAD
    cp "$HERE/real_programs.rs" benches/real_programs.rs
    printf '\n[[bench]]\nname = "real_programs"\nharness = false\n' >> Cargo.toml
}

# The same version without the two precautions of its JIT.
without_precautions() {
    cp -r "$WORK/$1" "$WORK/$1-plain"
    sed -i 's/noop_instruction_rate: 256,/noop_instruction_rate: 0,/; s/sanitize_user_provided_values: true,/sanitize_user_provided_values: false,/' \
        "$WORK/$1-plain/src/vm.rs"
    [[ "$(diff "$WORK/$1/src/vm.rs" "$WORK/$1-plain/src/vm.rs" | grep -c '^>')" == 2 ]]
}

# cargo bench in one of the crates. Only 0.32.0 has the feature, which its benchmarks ask for. Each crate builds into a folder of
# its own: cargo takes two copies of one version for the same.
bench() {
    local crate="$1" feature=()
    shift
    [[ "$crate" == pinned* ]] || feature=(--features dev-context-only-utils)
    cd "$WORK/$crate"
    CARGO_TARGET_DIR="$WORK/target-$crate" cargo bench --locked "${feature[@]}" --bench vm_execution --bench jit_compile --bench real_programs "$@"
}

say "The two versions of the crate, and Blood Client's JIT"
fetch pinned "$PINNED"
cp "$HERE/blood_jit.rs" src/blood_jit.rs
git apply "$HERE/hooks.patch"
fetch newest "$NEWEST"
# This version makes the memory map from one argument less.
sed -i 's/&mut heap, regions, None)/\&mut heap, regions)/' benches/real_programs.rs
without_precautions pinned
without_precautions newest
SVM_WORK="$WORK/blood" bash "$SVM/compat/build.sh" > "$WORK/log/build.log" 2>&1 || { tail -20 "$WORK/log/build.log"; exit 1; }
export BLOOD_SVM_LIB="$WORK/blood/compat-out/libblood_svm.so"
for crate in pinned pinned-plain newest newest-plain; do
    (bench "$crate" --no-run) > "$WORK/log/build-$crate.log" 2>&1 || { tail -20 "$WORK/log/build-$crate.log"; exit 1; }
done

# One round of one column: its name, the crate, the JIT, and which of the benchmarks.
measure() {
    local column="$1" crate="$2" backend="$3" only="$4"
    (export CRITERION_HOME="$WORK/rounds/$round/$column" SBPF_JIT_BACKEND="$backend"
        taskset -cp "$CORE" "$BASHPID" > /dev/null
        bench "$crate" -- --warm-up-time 0.05 --measurement-time 0.2 --sample-size 100 --nresamples 1000 --noplot "$only") \
        > "$WORK/log/$round-$column.log" 2>&1 \
        || { grep -A6 -E "panicked|^error" "$WORK/log/$round-$column.log" >&2; exit 1; }
}

say "$ROUNDS rounds on core $CORE: $(sed -n 's/^model name.*: //p' /proc/cpuinfo | head -1)"
for round in $(seq "$ROUNDS"); do
    measure interpreter pinned agave '/interpreter$'
    measure jit pinned agave '/jit$'
    measure plain pinned-plain agave '/jit$'
    measure blood pinned blood '/jit$'
    measure new_interpreter newest agave '/interpreter$'
    measure new_jit newest agave '/jit$'
    measure new_plain newest-plain agave '/jit$'
    measure new_parrot newest agave '/(parrot_jit|parrot)$'
    echo "round $round done after $((SECONDS / 60)) min $((SECONDS % 60)) s, load $(cut -d ' ' -f 1 /proc/loadavg)"
done

python3 - "$WORK" <<'PYTHON' | tee "$WORK/table.txt"
import glob, json, math, statistics, sys

rounds = {}
for path in glob.glob(sys.argv[1] + "/rounds/*/*/**/new/benchmark.json", recursive=True):
    number, column = path[len(sys.argv[1]) + 8:].split("/")[:2]
    name = json.load(open(path))["full_id"].rsplit("/", 1)[0]
    sample = json.load(open(path.replace("benchmark.json", "sample.json")))
    fastest = min(time / runs for time, runs in zip(sample["times"], sample["iters"]))
    rounds.setdefault(name, {}).setdefault(column, {})[int(number)] = fastest
times = {name: {column: min(all.values()) for column, all in row.items()} for name, row in sorted(rounds.items())}
json.dump(times, open(sys.argv[1] + "/table.json", "w"), indent=1)

COLUMNS = {"interpreter": "interpreter", "jit": "0.29.0 jit", "plain": "0.29.0 plain", "new_jit": "0.32.0 jit", "new_plain": "0.32.0 plain"}

def time(x):
    size, unit = (1, "ns") if x < 1e3 else (1e3, "us") if x < 1e6 else (1e6, "ms")
    return f"{x / size:.{0 if x / size >= 100 else 1 if x / size >= 10 else 2}f} {unit}"

def factor(row, column):
    return row[column] / row["blood"]

for title, wanted in [("One run", lambda n: not n.startswith("compile/")), ("To compile", lambda n: n.startswith("compile/"))]:
    print(f"\n{title:34}" + "".join(f"{what:>14}" for what in [*COLUMNS.values(), "blood"]) + "   blood is faster than:"
          + "".join(f"{what:>14}" for what in COLUMNS.values()))
    for name in filter(wanted, times):
        row = times[name]
        if "blood" not in row:
            continue
        print(f"{name:34}" + "".join(f"{time(row[c]) if c in row else '-':>14}" for c in [*COLUMNS, "blood"]) + " " * 24
              + "".join(f"{f'{factor(row, c):.2f}x' if c in row else '-':>14}" for c in COLUMNS))

own = [row for name, row in times.items() if not name.startswith(("compile/", "real/"))]
print(f"\nBlood Client's JIT in the {len(own)} benchmarks of the crate's vm_execution.rs:")
for column, what in [("jit", "the JIT of 0.29.0"), ("plain", "the JIT of 0.29.0 without its two precautions"),
                     ("interpreter", "the interpreter of 0.29.0"), ("new_jit", "the JIT of 0.32.0"),
                     ("new_plain", "the JIT of 0.32.0 without its two precautions"),
                     ("new_parrot", "the second JIT of 0.32.0, an experiment"), ("new_interpreter", "the interpreter of 0.32.0")]:
    factors = [factor(row, column) for row in own]
    faster, slower = sum(f > 1.1 for f in factors), sum(f < 0.9 for f in factors)
    print(f"  against {what}: faster in {faster}, within 10% in {len(own) - faster - slower}, slower in {slower}, "
          f"from {min(factors):.2f}x to {max(factors):.2f}x, geometric mean {math.exp(statistics.fmean(map(math.log, factors))):.2f}x")

apart = []
for row in rounds.values():
    for all in row.values():
        odd, even = ([all[n] for n in all if n % 2 == rest] for rest in (1, 0))
        if odd and even:
            apart.append(abs(min(odd) / min(even) - 1))
if apart:
    apart.sort()
    print(f"\nOdd rounds against even ones: half of the {len(apart)} numbers are within {apart[len(apart) // 2]:.1%} of each other, "
          f"nine of ten within {apart[len(apart) * 9 // 10]:.1%}, all within {apart[-1]:.1%}")
PYTHON
