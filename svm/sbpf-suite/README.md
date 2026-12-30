# Solana's sBPF test suite on Blood Client's JIT

[`anza-xyz/sbpf`](https://github.com/anza-xyz/sbpf) is the virtual machine that Solana's validators run programs on: an interpreter, a JIT for x86-64, and a suite that runs the same programs on both and compares what comes out. This folder puts Blood Client's JIT, written in Blood (`svm/jit*.blood`), in the place of the crate's, and runs that suite.

```bash
bash svm/sbpf-suite/run.sh
```

It needs Linux on x86-64 with git, Rust, gcc, python3, rsync and Blood 0.0.23, and starts from a fresh clone of the crate at commit `d7b943f6`. What it printed on 30 December 2026, after 2 min 13 s on six cores of a Ryzen 9 7950X:

```
                        passed  failed  ignored  exit   programs  refused     runs    began    ended
untouched                  435       0        0     0
agave                      435       0        0     0      64395        0    64443        -        -
blood                      435       0        0     0      64395        0    64443    64443    64443
broken                     416      19        0   101       1634        0     1682     1682     1682
```

Every row is the same `cargo test --release`:

| Row | What runs |
| --- | --- |
| `untouched` | the crate as it is |
| `agave` | the crate with our changes (below), still on its own JIT |
| `blood` | the same build on Blood Client's JIT |
| `broken` | the same build on a copy of Blood Client's JIT whose `add64` subtracts. It has to turn red, or it would not be our machine code that the suite tests |

`programs` were compiled by the JIT and `refused` were not. `runs` were asked for, `began` in Blood Client's machine code and `ended` there.

Then the two tests that make up their programs, `test_total_chaos` and `fuzz_alu`, run again with other seeds: 1, 2 and 3, or the ones that you name, `run.sh 7 8 9`. The script ends with an error if one of the rows is not what it has to be.

## What this covers, and what it does not

- 150 of the 435 tests run programs on the JIT: all 149 of `tests/execution.rs`, and `fuzz_alu`. The other 285 are about the rest of the crate, its assembler, disassembler, verifier, ELF loader and memory map, and would be green with any JIT.
- Every program that the suite gives to the JIT runs in the machine code that ours makes of it. There is no interpreter behind it.
- 62,200 of the 64,395 programs come from `fuzz_alu`, short ones for the arithmetic. `test_total_chaos` rolls two million, and about 700 of them get past the verifier and run.
- The crate stays the host. Its verifier checks the programs, its `MemoryMapping` answers every access that is not plainly inside of one region, and its functions answer the system calls. So the suite says nothing about Blood Client's own ELF loader and system calls.
- Our JIT keeps no record of the registers for the crate's feature `tracer`. The suite runs with the default features, as `cargo test` does.
- The node does not run on this JIT yet. Its engine (`svm/run.blood`) runs programs in the interpreter, `svm/machine.blood`.

## The files

| File | |
| --- | --- |
| `run.sh` | everything, from a fresh clone |
| `blood_jit.rs` | goes into the crate as `src/blood_jit.rs`: loads `libblood_svm.so` and is the host of its machine code |
| `hooks.patch` | the places where the crate asks its JIT to compile and to run. `SBPF_JIT_BACKEND=blood` or `agave` chooses |
| `../jit_host.blood`, `../compat/jit_ffi.blood` | the other side: compile, run and free, for a host with its own loader, memory and system calls |

In `tests/`, three lines are different, all in `tests/jit.rs`: this test measures the length of the machine code of the crate's own JIT, so it goes on asking for that one. No test is left out, and none expects something else.
