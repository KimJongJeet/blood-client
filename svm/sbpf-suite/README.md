# Solana's sBPF test suite on Blood Client's JIT

[`anza-xyz/sbpf`](https://github.com/anza-xyz/sbpf) is the virtual machine that Solana's validators run programs on: an interpreter, a JIT for x86-64, and a suite that runs the same programs on both and compares what comes out. This folder puts Blood Client's JIT, written in Blood (`svm/jit*.blood`), in the place of the crate's, runs that suite, and measures one against the other.

## The suite

```bash
bash svm/sbpf-suite/run.sh
```

It needs Linux on x86-64 with git, Rust, gcc, python3, rsync and Blood 0.0.28, and starts from a fresh clone of the crate at commit `d7b943f6`. What it printed on 31 December 2026, after 2 min 22 s on eight of the 32 processors of a Ryzen 9 7950X:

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

The crate has a benchmark of its own, `benches/vm_execution.rs`, with 32 cases. There our JIT, built with version 0.0.23 of Blood, stands against the crate's own in two versions, and the cases are the same in both:

- **0.29.0** is commit `d7b943f6`, the one that the suite above runs on. Its `Cargo.toml` still says 0.28.0, but its sources are those that were published as 0.29.0.
- **0.32.0** is commit `d4c63c04`, the newest release on 31 December 2026. Its JIT has a faster way to memory.

In how many of the 32 ours was faster on that day, and by how much:

| Against | faster | within 10% | slower | from | to | geometric mean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **the JIT of 0.29.0** | 21 | 1 | 10 | 0.68x | 12.10x | 1.82x |
| **the JIT of 0.32.0** | 20 | 2 | 10 | 0.60x | 6.52x | 1.53x |
| the JIT of 0.29.0, plain | 16 | 7 | 9 | 0.70x | 12.07x | 1.75x |
| the JIT of 0.32.0, plain | 16 | 7 | 9 | 0.60x | 6.54x | 1.48x |
| the second JIT of 0.32.0 | 24 | 8 | 0 | 0.90x | 11.20x | 1.82x |
| the interpreter of 0.29.0 | 31 | 0 | 1 | 0.84x | 38.26x | 10.83x |
| the interpreter of 0.32.0 | 31 | 0 | 1 | 0.86x | 34.59x | 10.25x |

Faster is more than 1.1x and slower is less than 0.9x. Ours is slower than both in `init_start`, a run that is over after a few instructions, and in the eight `syscalls/`, whose programs do little else than call their host. The tenth is `compute/splitmix64`, in `v0` against 0.29.0 (0.898x) and in `v3` against 0.32.0. It is close: from round to round the crate's JITs need 25 to 37 µs for it and ours about 30, and the table has the fastest.

"Plain" is the crate's JIT without two precautions that ours does not have. They make it harder for a program to plant machine code of its own: no-ops at random places, and no constant of the program that stands in the machine code as it is. The second JIT of 0.32.0, "parrot", is an experiment that a validator only runs if it is told to.

Measured on one core of a Ryzen 9 7950X, on a server that had other work at the same time. That can only make a sample slower, so every number is the fastest sample of 14 rounds, in which everything took turns. Between the odd rounds and the even ones nine of ten numbers are within 2.2% of each other. The factors say how many times faster ours is, so 2x is half the time and 0.5x is twice the time. The interpreter is that of 0.29.0.

| | Interpreter | JIT 0.29.0 | JIT 0.32.0 | **Ours** | vs. interpreter | **vs. 0.29.0** | **vs. 0.32.0** |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `compute/stack_offsets/v3` | 2.20 ms | 1.57 ms | 845 µs | 130 µs | 17.01x | **12.10x** | **6.52x** |
| `compute/stack_offsets/v0` | 2.21 ms | 1.57 ms | 838 µs | 131 µs | 16.89x | **12.02x** | **6.41x** |
| `compute/sum_input/v3` | 202 µs | 107 µs | 55.0 µs | 9.53 µs | 21.22x | **11.27x** | **5.77x** |
| `compute/sum_input/v0` | 202 µs | 107 µs | 53.2 µs | 9.54 µs | 21.22x | **11.25x** | **5.58x** |
| `mem_ldxdw` | 495 µs | 211 µs | 117 µs | 25.8 µs | 19.18x | **8.19x** | **4.53x** |
| `address_translation` | 1.58 ms | 417 µs | 236 µs | 67.5 µs | 23.38x | **6.18x** | **3.50x** |
| `address_translation_stack_fixed` | 1.23 ms | 234 µs | 132 µs | 76.7 µs | 15.99x | **3.05x** | **1.72x** |
| `address_translation_stack_dynamic` | 1.17 ms | 220 µs | 132 µs | 76.9 µs | 15.19x | **2.87x** | **1.71x** |
| `compute/div_mod/v0` | 1.37 ms | 253 µs | 252 µs | 88.7 µs | 15.47x | **2.85x** | **2.84x** |
| `compute/div_mod/v3` | 1.43 ms | 251 µs | 253 µs | 88.3 µs | 16.19x | **2.85x** | **2.86x** |
| `call_depth_dynamic` | 368 µs | 108 µs | 95.3 µs | 44.4 µs | 8.29x | **2.42x** | **2.15x** |
| `call_depth_fixed` | 395 µs | 113 µs | 94.2 µs | 54.3 µs | 7.27x | **2.08x** | **1.73x** |
| `compute/alu64_imm/v3` | 1.12 ms | 55.0 µs | 54.9 µs | 35.5 µs | 31.59x | **1.55x** | **1.55x** |
| `compute/alu64_imm/v0` | 1.16 ms | 54.9 µs | 55.0 µs | 35.4 µs | 32.83x | **1.55x** | **1.55x** |
| `compute/alu32_imm/v3` | 1.09 ms | 63.5 µs | 63.2 µs | 44.5 µs | 24.46x | **1.43x** | **1.42x** |
| `compute/alu32_imm/v0` | 1.13 ms | 63.2 µs | 63.3 µs | 44.3 µs | 25.57x | **1.42x** | **1.43x** |
| `compute/alu64_reg/v0` | 1.21 ms | 44.9 µs | 44.9 µs | 35.3 µs | 34.13x | **1.27x** | **1.27x** |
| `compute/alu64_reg/v3` | 1.17 ms | 44.9 µs | 44.9 µs | 35.4 µs | 33.14x | **1.27x** | **1.27x** |
| `empty_for_loop` | 548 µs | 28.6 µs | 28.8 µs | 25.5 µs | 21.53x | **1.12x** | **1.13x** |
| `compute/branches/v3` | 1.47 ms | 48.8 µs | 48.2 µs | 43.5 µs | 33.87x | **1.12x** | **1.11x** |
| `compute/branches/v0` | 1.45 ms | 48.3 µs | 48.0 µs | 43.7 µs | 33.27x | **1.11x** | **1.10x** |
| `compute/splitmix64/v3` | 1.12 ms | 27.5 µs | 25.4 µs | 29.3 µs | 38.26x | **0.94x** | **0.87x** |
| `compute/splitmix64/v0` | 1.06 ms | 26.3 µs | 28.9 µs | 29.3 µs | 36.06x | **0.90x** | **0.99x** |
| `syscalls/str_cmp/v3` | 25.3 µs | 9.44 µs | 9.87 µs | 12.2 µs | 2.08x | **0.78x** | **0.81x** |
| `syscalls/mem_frob/v3` | 21.5 µs | 8.79 µs | 9.04 µs | 11.4 µs | 1.88x | **0.77x** | **0.79x** |
| `syscalls/str_cmp/v0` | 25.4 µs | 9.39 µs | 9.91 µs | 12.2 µs | 2.09x | **0.77x** | **0.81x** |
| `syscalls/mem_frob/v0` | 22.1 µs | 8.79 µs | 9.00 µs | 11.4 µs | 1.93x | **0.77x** | **0.79x** |
| `syscalls/mixed/v3` | 61.2 µs | 25.1 µs | 24.5 µs | 34.6 µs | 1.77x | **0.73x** | **0.71x** |
| `syscalls/mixed/v0` | 62.7 µs | 24.9 µs | 24.8 µs | 34.4 µs | 1.82x | **0.73x** | **0.72x** |
| `syscalls/gather_bytes/v0` | 22.9 µs | 6.73 µs | 5.71 µs | 9.53 µs | 2.41x | **0.71x** | **0.60x** |
| `syscalls/gather_bytes/v3` | 22.5 µs | 6.56 µs | 5.65 µs | 9.46 µs | 2.38x | **0.69x** | **0.60x** |
| `init_start` | 26.2 ns | 21.4 ns | 20.8 ns | 31.2 ns | 0.84x | **0.68x** | **0.67x** |

Three instructions of real programs on Solana's mainnet, with the accounts of real transactions (`../fixtures/real.bin`):

| | Interpreter | JIT 0.29.0 | JIT 0.32.0 | **Ours** | vs. interpreter | **vs. 0.29.0** | **vs. 0.32.0** |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `memo` | 50.7 µs | 21.7 µs | 11.8 µs | 4.20 µs | 12.07x | **5.17x** | **2.82x** |
| `spl_token_transfer_checked` | 374 ns | 242 ns | 253 ns | 221 ns | 1.69x | **1.09x** | **1.14x** |
| `spl_token_transfer` | 264 ns | 172 ns | 191 ns | 197 ns | 1.34x | **0.87x** | **0.97x** |

Compiling takes ours longer for seven of these nine, about twice as long for most. `spl_token`, `memo` and `associated_token` are the real programs, the others come from the crate's `benches/jit_compile.rs`:

| | JIT 0.29.0 | JIT 0.32.0 | **Ours** | **vs. 0.29.0** | **vs. 0.32.0** |
| --- | ---: | ---: | ---: | ---: | ---: |
| `relative_call_sbpfv3` | 7.50 µs | 7.28 µs | 4.38 µs | **1.71x** | **1.66x** |
| `relative_call_sbpfv0` | 7.56 µs | 7.32 µs | 4.45 µs | **1.70x** | **1.65x** |
| `10mib_largest` | 25.4 ms | 25.6 ms | 34.4 ms | **0.74x** | **0.74x** |
| `spl_token` | 224 µs | 224 µs | 365 µs | **0.61x** | **0.61x** |
| `memo` | 125 µs | 125 µs | 216 µs | **0.58x** | **0.58x** |
| `associated_token` | 188 µs | 190 µs | 332 µs | **0.56x** | **0.57x** |
| `10mib_empty` | 7.94 ms | 7.88 ms | 15.4 ms | **0.52x** | **0.51x** |
| `large` | 879 µs | 871 µs | 1.81 ms | **0.49x** | **0.48x** |
| `10mib_smallest` | 8.35 ms | 7.91 ms | 17.2 ms | **0.48x** | **0.46x** |

Only the speed is measured against 0.32.0. Ours is built into the crate at `d7b943f6`, so the 435 tests and the random programs have run on that version and not on 0.32.0.

`speed.sh [core] [rounds]` does all of it from fresh clones, by default six rounds on core 0, and prints the same tables and counts for your machine. Take a core that has nothing else to do.

## The loader

The crate loads the programs for both JITs, so its suite says nothing about Blood Client's own ELF loader, `svm/elf.blood`. This holds the one against the other:

```bash
bash svm/sbpf-suite/loader.sh
```

Both load the same broken programs. They have to come to the same number of the error, or else to the same bytes that the program can read, the same place and length of its text, the same entry and functions, and the same answer of the verifier. First come two programs with every single bit turned over and cut off at every length, 59,472 of them, and then a million with one to four faults, by preference in the tables that a loader goes by. On 31 December 2026 not one was different. `loader.sh [batches]` makes 40,000 programs for each batch, by default 25.

## What this covers, and what it does not

- 150 of the 435 tests run programs on the JIT: all 149 of `tests/execution.rs`, and `fuzz_alu`. The other 285 are about the rest of the crate, its assembler, disassembler, verifier, ELF loader and memory map, and would be green with any JIT.
- Every program that the suite gives to the JIT runs in the machine code that ours makes of it. There is no interpreter behind it.
- 62,200 of the 64,395 programs come from `fuzz_alu`, short ones for the arithmetic. `test_total_chaos` rolls two million, and about 700 of them get past the verifier and run.
- The crate stays the host. Its verifier checks the programs, its `MemoryMapping` answers every access that is not plainly inside of one region, and its functions answer the system calls. So the suite says nothing about Blood Client's own ELF loader and system calls. The loader has [the comparison above](#the-loader), and both have [Firedancer's test vectors](../conformance/README.md).
- Our JIT keeps no record of the registers for the crate's feature `tracer`. The suite runs with the default features, as `cargo test` does.
- The node does not run on this JIT yet. Its engine (`svm/run.blood`) runs programs in the interpreter, `svm/machine.blood`.

## The files

| File | |
| --- | --- |
| `run.sh` | the suite, from a fresh clone |
| `speed.sh` | the benchmarks, from fresh clones of both versions |
| `loader.sh` | our ELF loader against the crate's, from a fresh clone |
| `blood_jit.rs` | goes into the crate as `src/blood_jit.rs`: loads `libblood_svm.so` and is the host of its machine code |
| `hooks.patch` | the places where the crate asks its JIT to compile and to run. `SBPF_JIT_BACKEND=blood` or `agave` chooses |
| `random_programs.rs` | goes into the crate as `tests/random_programs.rs`: the random programs |
| `real_programs.rs` | goes into the crate as `benches/real_programs.rs`: the real programs, and the time to compile them |
| `loader_judge.rs` | goes into the crate as `examples/loader_judge.rs`: breaks programs, loads them with the crate, and compares |
| `../jit_host.blood`, `../compat/jit_ffi.blood` | the other side: compile, run and free, for a host with its own loader, memory and system calls |

In `tests/`, three lines are different, all in `tests/jit.rs`: this test measures the length of the machine code of the crate's own JIT, so it goes on asking for that one. No test is left out, and none expects something else.
