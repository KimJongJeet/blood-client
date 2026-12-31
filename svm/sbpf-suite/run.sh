#!/usr/bin/env bash
# Puts the JIT of Blood Client through the test suite of Solana's own virtual machine, the crate `solana-sbpf`
# (github.com/anza-xyz/sbpf), at one commit and from a fresh clone. Every row is the same `cargo test --release`:
#
#   untouched   the crate as it is
#   agave       the crate with blood_jit.rs and hooks.patch, on its own JIT
#   blood       the same build on Blood Client's JIT
#   broken      the same build on a copy of Blood Client's JIT whose add64 subtracts: here the suite has to fail
#
# Then the two tests that make up their programs run again with other seeds than the one that the suite has in it,
# and at the end a test of our own with the same seeds: random programs that get past the verifier, SBPF_PROGRAMS of
# them for each version of the format, by default 50,000.
#
# Usage: bash svm/sbpf-suite/run.sh [seed ...]
# Needs Linux on x86-64, git, Rust, gcc, python3, rsync and Blood 0.0.28.
# It works in $SBPF_SUITE_WORK, by default ~/.cache/blood-sbpf-suite, and begins with throwing away what it left
# there the last time. Prints a table; the whole output of every row is in the folder `log` there.
set -euo pipefail

CRATE=https://github.com/anza-xyz/sbpf
COMMIT=d7b943f619c94482bf0c04779f2635919c8d6b4b
SEEDS=("$@")
[[ ${#SEEDS[@]} -gt 0 ]] || SEEDS=(1 2 3)

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SVM="$(dirname "$HERE")"
WORK="${SBPF_SUITE_WORK:-$HOME/.cache/blood-sbpf-suite}"
LOG="$WORK/log"
export PATH="${BLOOD_BIN:-$HOME/.blood/bin}:$HOME/.cargo/bin:$PATH" CARGO_TERM_COLOR=never CARGO_TARGET_DIR="$WORK/target"
# Every test on a thread of its own, also on a machine with one processor: the threads have the names of the tests.
export RUST_TEST_THREADS="${RUST_TEST_THREADS:-$(($(nproc) > 1 ? $(nproc) : 2))}"
unset SBPF_JIT_BACKEND SBPF_JIT_COUNTS BLOOD_SVM_LIB

[[ "$(uname -sm)" == "Linux x86_64" ]] || { echo "This is a test of machine code for Linux on x86-64." >&2; exit 2; }
for tool in git cargo gcc python3 rsync blood; do
    command -v "$tool" > /dev/null || { echo "$tool is missing." >&2; exit 2; }
done

mkdir -p "$WORK"
rm -rf "$WORK/crate" "$WORK/target" "$WORK/blood" "$WORK/broken" "$LOG"
mkdir -p "$LOG"

declare -A PASSED FAILED IGNORED CODE COMPILED REFUSED RUNS BEGAN ENDED USED

# Adds up what the test programs of one row said, and what the JIT counted in them.
read_row() {
    local row="$1"
    read -r "PASSED[$row]" "FAILED[$row]" "IGNORED[$row]" < <(awk '
        /^test result:/ { p += $4; f += $6; i += $8 } END { print p + 0, f + 0, i + 0 }' "$LOG/$row.log")
    touch "$LOG/$row.counts"
    read -r "COMPILED[$row]" "REFUSED[$row]" "RUNS[$row]" "BEGAN[$row]" "ENDED[$row]" "USED[$row]" < <(awk '
        $1 == "counts" { c += $2; r += $3; n += $4; b += $5; e += $6 } $1 == "test" { t += 1 }
        END { print c + 0, r + 0, n + 0, b + 0, e + 0, t + 0 }' "$LOG/$row.counts")
}

# One row: its name, the environment that chooses the JIT, `--`, and what cargo test gets besides.
run_row() {
    local row="$1" choice=()
    shift
    while [[ "$1" != "--" ]]; do choice+=("$1"); shift; done
    shift
    CODE[$row]=0
    (cd "$WORK/crate" && env "${choice[@]}" SBPF_JIT_COUNTS="$LOG/$row.counts" \
        cargo test --release --locked --no-fail-fast "$@") > "$LOG/$row.log" 2>&1 || CODE[$row]=$?
    read_row "$row"
    echo "$row: ${PASSED[$row]} passed, ${FAILED[$row]} failed, exit ${CODE[$row]}"
}

say() { printf '\n==> %s\n' "$*"; }
head_line() {
    printf '%-22s %7s %7s %8s %5s %10s %8s %8s %8s %8s\n' "" passed failed ignored exit programs refused runs began ended
}
row_line() {
    local row="$1" began="${BEGAN[$1]}" ended="${ENDED[$1]}"
    # Only our machine code says where it began and ended.
    [[ "$row" == blood* || "$row" == broken ]] || { began=-; ended=-; }
    if [[ "$row" == untouched ]]; then
        printf '%-22s %7s %7s %8s %5s\n' "$row" "${PASSED[$row]}" "${FAILED[$row]}" "${IGNORED[$row]}" "${CODE[$row]}"
    else
        printf '%-22s %7s %7s %8s %5s %10s %8s %8s %8s %8s\n' "$row" "${PASSED[$row]}" "${FAILED[$row]}" \
            "${IGNORED[$row]}" "${CODE[$row]}" "${COMPILED[$row]}" "${REFUSED[$row]}" "${RUNS[$row]}" "$began" "$ended"
    fi
}

say "The crate at $COMMIT"
git init -q "$WORK/crate"
cd "$WORK/crate"
git remote add origin "$CRATE"
git fetch -q --depth 1 origin "$COMMIT"
git -c advice.detachedHead=false checkout -q FETCH_HEAD
[[ "$(git rev-parse HEAD)" == "$COMMIT" && -z "$(git status --porcelain)" ]]
git log -1 --format='%h %cs %s'
rustc --version
run_row untouched --

say "Blood Client's JIT, and a copy with one line changed"
blood --version | head -1
SVM_WORK="$WORK/blood" bash "$SVM/compat/build.sh" > "$LOG/build.log" 2>&1 || { tail -20 "$LOG/build.log"; exit 1; }
mkdir -p "$WORK/broken"
rsync -a --exclude .blood --exclude fixtures "$SVM/" "$WORK/broken/svm/"
sed -i 's/^\( *ADD64 => hot\.\)add_r64_r64(rd, rs),$/\1sub_r64_r64(rd, rs),/' "$WORK/broken/svm/jit.blood"
diff "$SVM/jit.blood" "$WORK/broken/svm/jit.blood" | tee "$LOG/broken.diff" || true
[[ "$(grep -c '^>' "$LOG/broken.diff")" == 1 ]]
SVM_WORK="$WORK/broken" bash "$WORK/broken/svm/compat/build.sh" > "$LOG/build-broken.log" 2>&1 \
    || { tail -20 "$LOG/build-broken.log"; exit 1; }
OURS=(SBPF_JIT_BACKEND=blood "BLOOD_SVM_LIB=$WORK/blood/compat-out/libblood_svm.so")
BROKEN=(SBPF_JIT_BACKEND=blood "BLOOD_SVM_LIB=$WORK/broken/compat-out/libblood_svm.so")

say "The suite"
cp "$HERE/blood_jit.rs" src/blood_jit.rs
git apply "$HERE/hooks.patch"
run_row agave SBPF_JIT_BACKEND=agave --
run_row blood "${OURS[@]}" --
run_row broken "${BROKEN[@]}" --
TESTS_DIFF="$(git diff --stat -- tests; git status --porcelain -- tests | grep -v '^ M' || true)"

# The same two tests in files of our own, where the seed comes from outside.
for name in execution exercise_instructions; do
    sed 's/let seed = 0xC2DB2F8F282284A0;/let seed: u64 = std::env::var("SBPF_SEED").unwrap().parse().unwrap();/' \
        "tests/$name.rs" > "tests/other_seed_$name.rs"
    [[ "$(diff "tests/$name.rs" "tests/other_seed_$name.rs" | grep -c '^>')" == 1 ]]
done
for seed in "${SEEDS[@]}"; do
    only=(--test other_seed_execution --test other_seed_exercise_instructions -- --exact test_total_chaos fuzz_alu)
    run_row "agave $seed" SBPF_JIT_BACKEND=agave "SBPF_SEED=$seed" -- "${only[@]}"
    run_row "blood $seed" "${OURS[@]}" "SBPF_SEED=$seed" -- "${only[@]}"
done

# Not a test of the crate: random_programs.rs, for each of its five tests so many programs.
cp "$HERE/random_programs.rs" tests/random_programs.rs
export SBPF_PROGRAMS="${SBPF_PROGRAMS:-50000}"
for seed in "${SEEDS[@]}"; do
    run_row "agave random $seed" SBPF_JIT_BACKEND=agave "SBPF_SEED=$seed" -- --test random_programs
    run_row "blood random $seed" "${OURS[@]}" "SBPF_SEED=$seed" -- --test random_programs
done

{
    head_line
    for row in untouched agave blood broken; do row_line "$row"; done
    echo
    echo "programs: compiled by the JIT; refused: not compiled by it; runs: of the machine code; began, ended: in"
    echo "Blood Client's. A run that began and did not end there would be missing in the last column."
    echo
    echo "Tests that run programs on the JIT: ${USED[blood]} of ${PASSED[blood]}, with the crate's own JIT ${USED[agave]}."
    echo "What the broken add64 turned red:"
    awk '/^test .*FAILED$/ && $2 != "result:" { print $2 }' "$LOG/broken.log" | sort | paste -sd ' ' | fold -s -w 110 | sed 's/^/  /'
    echo
    echo "The two tests that make up their programs, with other seeds:"
    head_line
    for seed in "${SEEDS[@]}"; do row_line "agave $seed"; row_line "blood $seed"; done
    echo
    echo "Not of the crate, our own: random programs that get past the verifier, the same seeds:"
    head_line
    for seed in "${SEEDS[@]}"; do row_line "agave random $seed"; row_line "blood random $seed"; done
    echo
    echo "git diff --stat -- tests"
    echo "$TESTS_DIFF"
} | tee "$LOG/table.txt"

wrong=()
expect() { local what="$1"; shift; "$@" || wrong+=("$what"); }
expect "the untouched crate is green" test "${CODE[untouched]}" = 0
for row in agave blood; do
    expect "$row is green" test "${CODE[$row]} ${FAILED[$row]}" = "0 0"
    expect "$row passes as many tests as the untouched crate" test "${PASSED[$row]}" = "${PASSED[untouched]}"
    expect "$row ignores as many tests as the untouched crate" test "${IGNORED[$row]}" = "${IGNORED[untouched]}"
done
expect "the broken add64 is red" test "${CODE[broken]}" != 0 -a "${FAILED[broken]}" -gt 0
expect "only tests/jit.rs is changed" test "$(git diff --name-only -- tests)" = tests/jit.rs
pairs=("agave:blood")
for seed in "${SEEDS[@]}"; do
    for test in "" "random "; do
        pairs+=("agave $test$seed:blood $test$seed")
        expect "$test$seed is green on both" test "${CODE[agave $test$seed]} ${CODE[blood $test$seed]}" = "0 0"
    done
done
for pair in "${pairs[@]}"; do
    theirs="${pair%%:*}" ours="${pair##*:}"
    expect "$ours refuses no more programs than $theirs" test "${REFUSED[$ours]}" -le "${REFUSED[$theirs]}"
    expect "$ours has the runs of $theirs" test "${RUNS[$ours]}" = "${RUNS[$theirs]}" -a "${RUNS[$ours]}" -gt 0
    expect "every run of $ours began and ended in its machine code" \
        test "${BEGAN[$ours]} ${ENDED[$ours]}" = "${RUNS[$ours]} ${RUNS[$ours]}"
done

echo
if [[ ${#wrong[@]} -gt 0 ]]; then
    printf 'NOT TRUE: %s\n' "${wrong[@]}"
    exit 1
fi
echo "Everything as it should be, after $((SECONDS / 60)) min $((SECONDS % 60)) s. Logs: $LOG"
