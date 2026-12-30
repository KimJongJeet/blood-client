# Solana's sBPF test suite on Blood Client's JIT

[`anza-xyz/sbpf`](https://github.com/anza-xyz/sbpf) is the virtual machine that Solana's validators run programs on: an interpreter, a JIT for x86-64, and a suite that runs the same programs on both and compares what comes out. This folder puts Blood Client's JIT, written in Blood (`svm/jit*.blood`), in the place of the crate's, runs that suite, and measures one against the other.

## The suite

```bash
bash svm/sbpf-suite/run.sh
```

It needs Linux on x86-64 with git, Rust, gcc, python3, rsync and Blood 0.0.23, and starts from a fresh clone of the crate at commit `d7b943f6`. What it printed on 30 December 2026, after 2 min 33 s on two cores of a Ryzen 9 7950X:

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

Then the two tests that make up their programs, `test_total_chaos` and `fuzz_alu`, run again with other seeds: 1, 2 and 3, or the ones that you name, `run.sh 7 8 9`.

At the end comes a test of our own with the same seeds, `random_programs.rs`. `test_total_chaos` rolls its programs byte by byte, and of 3,000 of them one is a program. Ours are made of valid instructions, with registers that point to the borders of memory, calls, system calls and units that run out. The crate's interpreter and the JIT have to agree on the result, on the units, on where the program stopped and on every byte of memory, and the programs write their registers into memory when they get to their end. It makes 50,000 programs for each of the five versions of the format, or as many as `SBPF_PROGRAMS` says. 4 million of them ran without a difference:

```bash
SBPF_PROGRAMS=200000 bash svm/sbpf-suite/run.sh 1 2 3 4
```

The script ends with an error if one of the rows is not what it has to be.

## How fast it is

```bash
bash svm/sbpf-suite/speed.sh
```

The crate has a benchmark of its own, `benches/vm_execution.rs`, with 32 cases. On 30 December 2026 our JIT was faster than the crate's in 22 of them, by up to 11.8x, within 10% in one, and slower in nine, down to 0.66x. The geometric mean of all 32 is 1.8x, and 10.3x against the crate's interpreter.

Ours is slower in `init_start`, a run that is over after a few instructions, and in the eight `syscalls/`, whose programs do little else than call their host.

Measured on one core of a Ryzen 9 7950X, on a server that had other work at the same time. That can only make a round slower, so every number is the best of its rounds: three for our JIT, six for everything of the crate. The factors are best against best, so 2x is half the time and 0.5x is twice the time.

| | Interpreter | JIT | JIT, plain | **Ours** | vs. interpreter | **vs. JIT** | vs. plain |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `compute/stack_offsets/v3` | 2.21 ms | 1.58 ms | 1.58 ms | 133 µs | 16.58x | **11.85x** | 11.89x |
| `compute/stack_offsets/v0` | 2.22 ms | 1.59 ms | 1.59 ms | 134 µs | 16.54x | **11.84x** | 11.87x |
| `compute/sum_input/v0` | 207 µs | 109 µs | 109 µs | 9.65 µs | 21.46x | **11.30x** | 11.26x |
| `compute/sum_input/v3` | 207 µs | 109 µs | 109 µs | 9.72 µs | 21.30x | **11.21x** | 11.22x |
| `mem_ldxdw` | 534 µs | 212 µs | 216 µs | 26.4 µs | 20.20x | **8.02x** | 8.17x |
| `address_translation` | 1.56 ms | 419 µs | 429 µs | 68.2 µs | 22.86x | **6.14x** | 6.29x |
| `address_translation_stack_fixed` | 1.19 ms | 234 µs | 224 µs | 77.4 µs | 15.37x | **3.03x** | 2.89x |
| `address_translation_stack_dynamic` | 1.17 ms | 222 µs | 210 µs | 77.1 µs | 15.17x | **2.87x** | 2.73x |
| `compute/div_mod/v0` | 1.23 ms | 256 µs | 255 µs | 91.3 µs | 13.47x | **2.80x** | 2.79x |
| `call_depth_dynamic` | 365 µs | 107 µs | 107 µs | 44.6 µs | 8.18x | **2.40x** | 2.40x |
| `compute/div_mod/v3` | 1.36 ms | 256 µs | 256 µs | 107 µs | 12.71x | **2.39x** | 2.39x |
| `call_depth_fixed` | 397 µs | 114 µs | 115 µs | 54.5 µs | 7.28x | **2.09x** | 2.11x |
| `compute/alu64_imm/v3` | 1.12 ms | 56.1 µs | 39.9 µs | 36.0 µs | 31.14x | **1.56x** | 1.11x |
| `compute/alu64_imm/v0` | 1.12 ms | 55.6 µs | 39.8 µs | 35.9 µs | 31.17x | **1.55x** | 1.11x |
| `compute/alu32_imm/v0` | 1.06 ms | 65.0 µs | 49.1 µs | 45.0 µs | 23.54x | **1.44x** | 1.09x |
| `compute/alu32_imm/v3` | 1.12 ms | 64.4 µs | 49.2 µs | 45.0 µs | 24.89x | **1.43x** | 1.09x |
| `compute/branches/v3` | 1.57 ms | 58.5 µs | 54.5 µs | 45.3 µs | 34.64x | **1.29x** | 1.20x |
| `compute/alu64_reg/v0` | 1.07 ms | 45.1 µs | 45.4 µs | 36.0 µs | 29.73x | **1.25x** | 1.26x |
| `compute/alu64_reg/v3` | 1.14 ms | 45.1 µs | 45.4 µs | 36.5 µs | 31.25x | **1.24x** | 1.24x |
| `compute/splitmix64/v3` | 1.04 ms | 35.9 µs | 37.6 µs | 30.1 µs | 34.60x | **1.19x** | 1.25x |
| `compute/branches/v0` | 1.47 ms | 53.7 µs | 53.5 µs | 46.0 µs | 31.99x | **1.17x** | 1.16x |
| `empty_for_loop` | 535 µs | 29.6 µs | 25.7 µs | 25.8 µs | 20.73x | **1.15x** | 1.00x |
| `compute/splitmix64/v0` | 1.04 ms | 36.9 µs | 37.6 µs | 36.1 µs | 28.83x | **1.02x** | 1.04x |
| `syscalls/str_cmp/v3` | 25.3 µs | 9.68 µs | 9.48 µs | 12.3 µs | 2.06x | **0.79x** | 0.77x |
| `syscalls/str_cmp/v0` | 26.4 µs | 9.64 µs | 9.60 µs | 12.5 µs | 2.11x | **0.77x** | 0.77x |
| `syscalls/mixed/v3` | 62.9 µs | 25.9 µs | 25.5 µs | 35.7 µs | 1.76x | **0.73x** | 0.71x |
| `syscalls/gather_bytes/v0` | 23.5 µs | 6.96 µs | 6.88 µs | 9.65 µs | 2.44x | **0.72x** | 0.71x |
| `syscalls/gather_bytes/v3` | 23.1 µs | 6.94 µs | 6.91 µs | 9.67 µs | 2.39x | **0.72x** | 0.71x |
| `syscalls/mem_frob/v3` | 21.7 µs | 9.10 µs | 8.90 µs | 13.0 µs | 1.67x | **0.70x** | 0.68x |
| `syscalls/mixed/v0` | 63.8 µs | 25.6 µs | 25.3 µs | 37.4 µs | 1.70x | **0.68x** | 0.68x |
| `syscalls/mem_frob/v0` | 22.1 µs | 9.11 µs | 8.87 µs | 13.3 µs | 1.66x | **0.68x** | 0.67x |
| `init_start` | 27.5 ns | 22.4 ns | 22.9 ns | 33.9 ns | 0.81x | **0.66x** | 0.68x |

"JIT" is the crate's with its default settings. They have two precautions that ours does not have, to make it harder for a program to plant machine code of its own: no-ops at random places, and no constant of the program that stands in the machine code as it is. "Plain" is the crate's JIT without the two. Against that ours is faster in 19 of the 32, within 10% in four and slower in nine, 1.7x in the geometric mean.

Three instructions of real programs on Solana's mainnet, with the accounts of real transactions (`../fixtures/real.bin`):

| | Interpreter | JIT | JIT, plain | **Ours** | vs. interpreter | **vs. JIT** | vs. plain |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `memo` | 51.2 µs | 21.8 µs | 21.8 µs | 4.29 µs | 11.93x | **5.08x** | 5.08x |
| `spl_token_transfer_checked` | 378 ns | 257 ns | 249 ns | 226 ns | 1.67x | **1.13x** | 1.10x |
| `spl_token_transfer` | 267 ns | 174 ns | 173 ns | 203 ns | 1.31x | **0.86x** | 0.85x |

Compiling takes ours longer, about twice as long for most. `spl_token`, `memo` and `associated_token` are the real programs, the others come from the crate's `benches/jit_compile.rs`:

| | JIT | JIT, plain | **Ours** | **vs. JIT** | vs. plain |
| --- | ---: | ---: | ---: | ---: | ---: |
| `relative_call_sbpfv0` | 8.19 µs | 8.50 µs | 4.85 µs | **1.69x** | 1.75x |
| `relative_call_sbpfv3` | 7.85 µs | 7.92 µs | 4.97 µs | **1.58x** | 1.60x |
| `10mib_largest` | 26.1 ms | 24.5 ms | 29.5 ms | **0.89x** | 0.83x |
| `spl_token` | 228 µs | 195 µs | 368 µs | **0.62x** | 0.53x |
| `memo` | 127 µs | 114 µs | 219 µs | **0.58x** | 0.52x |
| `associated_token` | 193 µs | 173 µs | 339 µs | **0.57x** | 0.51x |
| `10mib_empty` | 7.95 ms | 8.08 ms | 15.5 ms | **0.51x** | 0.52x |
| `large` | 887 µs | 798 µs | 1.83 ms | **0.49x** | 0.44x |
| `10mib_smallest` | 8.00 ms | 8.68 ms | 17.3 ms | **0.46x** | 0.50x |

`speed.sh [core] [rounds]` does all of it from a fresh clone, by default five rounds on core 0, and prints the same tables and counts for your machine. Take a core that has nothing else to do.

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
| `run.sh` | the suite, from a fresh clone |
| `speed.sh` | the benchmarks, from a fresh clone |
| `blood_jit.rs` | goes into the crate as `src/blood_jit.rs`: loads `libblood_svm.so` and is the host of its machine code |
| `hooks.patch` | the places where the crate asks its JIT to compile and to run. `SBPF_JIT_BACKEND=blood` or `agave` chooses |
| `random_programs.rs` | goes into the crate as `tests/random_programs.rs`: the random programs |
| `real_programs.rs` | goes into the crate as `benches/real_programs.rs`: the real programs, and the time to compile them |
| `../jit_host.blood`, `../compat/jit_ffi.blood` | the other side: compile, run and free, for a host with its own loader, memory and system calls |

In `tests/`, three lines are different, all in `tests/jit.rs`: this test measures the length of the machine code of the crate's own JIT, so it goes on asking for that one. No test is left out, and none expects something else.
