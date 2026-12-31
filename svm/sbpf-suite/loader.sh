#!/usr/bin/env bash
# Holds the loader of Blood Client, svm/elf.blood, against that of Solana's crate `solana-sbpf`, at the commit of run.sh.
#
# Both load the same programs. They have to come to the same number of the error, or else to the same bytes that the program can
# read, the same place and length of its text, the same entry and functions, and the same answer of the verifier.
#
# First two programs of ours with one bit turned over, every bit after the other, and cut off at every length, each of them as
# a program that runs and as one that is being deployed. The numbers have to be those of svm/fixtures/refused.bin too, which
# svm's own tests go by. Then programs with one to four faults, by preference in the tables that a loader goes by: those of the
# crate's tests and the two of ours, two in three as a program that runs.
#
# Usage: bash svm/sbpf-suite/loader.sh [batches]
# A batch has 40,000 programs and its number is its seed. By default there are 25 of them, a million programs.
# Needs Linux, git, Rust, gcc, rsync and Blood 0.0.28. Works in $SBPF_SUITE_WORK/loader, by default
# ~/.cache/blood-sbpf-suite/loader. Ends with 0 only if there was no difference.
set -euo pipefail

CRATE=https://github.com/anza-xyz/sbpf
COMMIT=d7b943f619c94482bf0c04779f2635919c8d6b4b
BATCHES="${1:-25}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SVM="$(dirname "$HERE")"
WORK="${SBPF_SUITE_WORK:-$HOME/.cache/blood-sbpf-suite}/loader"
export PATH="${BLOOD_BIN:-$HOME/.blood/bin}:$HOME/.cargo/bin:$PATH" CARGO_TERM_COLOR=never CARGO_TARGET_DIR="$WORK/target"

rm -rf "$WORK"
mkdir -p "$WORK"
say() { printf '\n==> %s\n' "$*"; }

say "The crate's loader and ours"
git init -q "$WORK/crate"
cd "$WORK/crate"
git fetch -q --depth 1 "$CRATE" "$COMMIT"
git -c advice.detachedHead=false checkout -q FETCH_HEAD
cp "$HERE/loader_judge.rs" examples/loader_judge.rs
cargo build --release --locked --example loader_judge > "$WORK/crate.log" 2>&1 || { tail -20 "$WORK/crate.log"; exit 1; }
JUDGE="$WORK/target/release/examples/loader_judge"

# Ours is a program out of svm's sources, with this in the place of the engine's main.blood.
rsync -a --exclude .blood --exclude compare/ --exclude measure/ --exclude conformance/ --exclude sbpf-suite/ --exclude compat/ \
    --exclude '*_tests.blood' "$SVM/" "$WORK/svm/"
cat > "$WORK/svm/main.blood" <<'BLOOD'
namespace svm

/// FNV-1a.
fn judge_hash(bytes: [u8]) -> u64 {
    let h: u64 = 0xcbf29ce484222325
    for b in bytes { h = judge_times(h ^ b.to_u64()) }
    h
}

@overflow(wrap)
fn judge_times(h: u64) -> u64 { h * 0x100000001b3 }

/// What our loader, and our check of the text, make of a program: the six numbers that `load` in loader_judge.rs has.
fn judge_program(elf: [u8], deploys: bool) -> [u64; 6] {
    let loaded: Result<LoadedElf, BadProgram> = try { .Ok(load_elf(elf, deploys)?) } catch { e => .Err(e) }
    match move loaded {
        .Err(e) => [e.number(), 0, 0, 0, 0, 0],
        .Ok(l) => {
            let functions: Vec<u8> = []
            for place in l.functions() { functions.push_u64_le(place) }
            let said = [0u64, judge_hash(l.data), (l.text.1 - l.text.0) / 8, l.text_at - TEXT_AT, l.entry, judge_hash(functions)]
            if (try { elf_ready(elf, move l)?; true } catch { _ => false }) { said[0] = 256 }
            said
        }
    }
}

pub fn main() needs { std.sys.Fs, std.sys.Env } fails { std.sys.IoError } {
    let args = std.os.args()
    let batch = std.sys.Fs.read(args[0])?
    let out: Vec<u8> = []
    let at: u64 = 0
    while at < batch.len() {
        let end = at + 5 + std.bytes.load_u32_le(batch, at).to_u64()
        for number in judge_program(batch.view_range(at + 5, end), batch[at + 4] == 1) { out.push_u64_le(number) }
        at = end
    }
    std.sys.Fs.write(args[1], out)?
}
BLOOD
(cd "$WORK/svm" && blood pkg fetch && blood build --release --no-color -o "$WORK/ours") > "$WORK/ours.log" 2>&1 \
    || { tail -20 "$WORK/ours.log"; exit 1; }

wrong=0
# Has both sides load a batch, and adds what came out to the file of this name.
both() {
    "$WORK/ours" "$WORK/batch" "$WORK/said"
    "$JUDGE" compare "$WORK/batch" "$WORK/said" "$WORK/numbers" > "$WORK/one" \
        || { wrong=1; grep -m 5 DIFFERENT "$WORK/one" | cut -c 3- || true; }
    cat "$WORK/one" >> "$WORK/$1"
}
# What came out: how many programs of each kind.
tell() {
    awk '$2 == "DIFFERENT:" { different += 1; next } { n = $1; all += n; $1 = ""; count[$0] += n }
        END { for (what in count) printf "%10d%s\n", count[what], what | "sort -rn"; close("sort -rn")
              printf "%10d programs, %d different\n", all, different }' "$WORK/$1"
}

say "Every bit turned over, and cut off at every length, of two programs"
OWN=("$SVM/fixtures/strict.bin" "$SVM/fixtures/lenient.bin")
"$JUDGE" turn "$WORK/batch" "${OWN[@]}"
both turned
tell turned
cmp "$WORK/numbers" "$SVM/fixtures/refused.bin"

say "$BATCHES batches of 40,000 broken programs"
mapfile -t THEIRS < <(find tests/elfs -name '*.so' -size -40 | sort)
for seed in $(seq "$BATCHES"); do
    "$JUDGE" break "$WORK/batch" "$seed" 40000 "${OWN[@]}" "${THEIRS[@]}"
    both broken
done
tell broken
rm -f "$WORK/batch" "$WORK/said" "$WORK/one"
exit "$wrong"
