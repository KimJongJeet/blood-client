#!/bin/bash
# Builds the tool that runs cases of LiteSVM, from my files and the driver in tape_tests.blood. tool.sh NAME [MORE FLAGS]
set -e
P="${SVM_SRC:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
X="${COMPARE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
B=~/.cache/blood-svm/work/bench
mkdir -p $B; cp $P/elf.blood $P/pure.blood $P/curve.blood $B/
# Counts what system calls cost, for the bench only.
sed "0,/^    units: u64$/s//    units: u64\n    spent: u64/; s/^        units$/        units\n        spent: 0/; s/^    m.units -= units$/    m.units -= units\n    m.spent += units/" $P/machine.blood > $B/machine.blood
cp ~/.cache/blood-svm/machine/package.blood $B/
sed "s/^priv fn/fn/; s/^priv struct/struct/; /^test /,\$d" $P/tape_tests.blood > $B/driver.blood
cp $X/tool.blood $B/
cd $B; ~/.blood/bin/blood build svm.main -o ~/.cache/blood-svm/work/${1:-tool} --release ${@:2}
