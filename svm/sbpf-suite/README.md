# Solana's sBPF test suite on Blood Client's JIT

[`anza-xyz/sbpf`](https://github.com/anza-xyz/sbpf) is the virtual machine that Solana's validators run programs on: an interpreter, a JIT for x86-64, and a test suite that runs the same programs on both and compares what comes out. This folder puts Blood Client's JIT (`svm/jit*.blood`) in the place of the crate's and runs the suite.

```bash
bash svm/sbpf-suite/run.sh
```

Linux on x86-64 with git, Rust, gcc, python3, rsync and Blood 0.0.23. It clones the crate at commit `d7b943f6`, builds, and prints a table with four rows of the same `cargo test --release`:

| Row | What runs |
| --- | --- |
| `untouched` | the crate as it is |
| `agave` | the crate with our two changes (below), still on its own JIT |
| `blood` | the same build on Blood Client's JIT |
| `broken` | the same build on a copy of Blood Client's JIT whose `add64` subtracts. The suite has to turn red here, or it would not be our machine code that it tests |

After that, the two tests that make up their programs (`test_total_chaos`, `fuzz_alu`) run again with other seeds: 1, 2 and 3, or the ones that you name, `run.sh 7 8 9`. The script ends with an error if a row is not what it has to be.

## The files

| File | |
| --- | --- |
| `run.sh` | everything, from a fresh clone |
| `blood_jit.rs` | goes into the crate as `src/blood_jit.rs`: loads `libblood_svm.so` and is the host of its machine code |
| `hooks.patch` | the places where the crate asks its JIT to compile and to run. `SBPF_JIT_BACKEND=blood` or `agave` chooses |
| `../jit_host.blood`, `../compat/jit_ffi.blood` | the other side: compile, run and free, for a host with its own loader, memory and system calls |

In `tests/`, three lines are different, all in `tests/jit.rs`: this test measures the length of the machine code of the crate's own JIT, so it goes on asking for that one. No test is left out, and none expects something else.

## What a green row says, and what it does not

- Every program that the suite gives to a JIT is compiled by ours and runs in the machine code that it made. There is no interpreter behind it. The table has the numbers: programs that were compiled and refused, runs that were asked for, that began in our machine code, and that ended there.
- Most tests of the crate have nothing to do with a JIT (assembler, disassembler, verifier, ELF loader). The table says how many of them run programs on it.
- The crate stays the host. Its verifier checks the programs, its `MemoryMapping` answers every access that is not plainly inside of one region, and its functions answer the system calls. So this suite says nothing about Blood Client's own ELF loader and system calls.
- Our JIT keeps no record of the registers for the crate's feature `tracer`, so the suite runs with the default features, as `cargo test` does.
