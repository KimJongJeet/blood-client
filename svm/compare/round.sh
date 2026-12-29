#!/bin/bash
# round.sh COUNT SEED MODE...: random programs of every version, first in LiteSVM, then in our machine
X="${COMPARE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"; C=~/.cache/blood-svm/work/cases; cd $X
for m in "${@:3}"; do for v in 0 1 2 3; do (~/.local/node/bin/node fuzz.mjs $v $1 $2 $C/r_$m$v.bin $m > $C/r_$m$v.txt 2>&1; ~/.cache/blood-svm/work/tool compare $C/r_$m$v.bin > $C/r_$m$v.out 2>&1) & done; wait; for v in 0 1 2 3; do echo "$m $v: $(head -1 $C/r_$m$v.txt) $(tail -1 $C/r_$m$v.out)"; head -4 $C/r_$m$v.out | grep -A3 "^case" | cut -c1-300; done; done
