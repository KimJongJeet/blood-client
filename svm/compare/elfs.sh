#!/bin/bash
# elfs.sh COUNT SEED...: damaged real programs, first in LiteSVM, then in ours
cd "${COMPARE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"; C=~/.cache/blood-svm/work/cases
for s in "${@:2}"; do for v in 0 3; do (~/.local/node/bin/node elfs.mjs $v $1 $s $C/e$v$s.bin 60000 > $C/e$v$s.txt 2>&1; ~/.cache/blood-svm/work/tool compare $C/e$v$s.bin > $C/e$v$s.out 2>&1; rm -f $C/e$v$s.bin) & done; done; wait
for s in "${@:2}"; do for v in 0 3; do echo "v$v seed $s: $(tail -1 $C/e$v$s.txt) | $(tail -1 $C/e$v$s.out)"; grep -A2 "^case" $C/e$v$s.out | grep -v "^case.*a system call for the runtime" | cut -c1-260; done; done; cat $C/e?*.out | grep -o "a system call for the runtime: .*" | sort | uniq -c
