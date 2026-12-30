# Test vectors on Blood Client's virtual machine

A test vector is one input and everything that has to come out for it. This folder runs two sets of them on Blood Client's virtual machine, the same `svm/*.blood` that the engine is built of: the official ones of Firedancer, and 62 of our own in their format.

## Firedancer's official vectors

Solana's two validator clients, Agave and Firedancer, keep what they have to do alike in [`firedancer-io/test-vectors`](https://github.com/firedancer-io/test-vectors): both have to pass everything in its folder `stable/`. One command fetches those for system calls and for the loader, at commit `6255a657` of 17 December 2026, builds the virtual machine and runs them:

```bash
node svm/conformance/official.mjs
```

It needs Linux, git, Node and Blood 0.0.23. On 31 December 2026 this came out, after 38 s with six processes on a Ryzen 9 7950X, download and build included:

| Folder | Agree | Of |
| --- | ---: | ---: |
| `stable/syscall` | 7,576 | 7,576 |
| `stable/elf_loader` | 1,955 | 1,955 |

The command prints that for each of the 35 folders of system calls, names every vector that does not agree and says what is different in it, and ends with 0 only if all agree.

### What is compared

For a system call, everything that its vector says:

- whether the call works, or else the kind and the number of the error
- what it returns
- how many compute units are left, and how many were taken away because a program that it called has failed
- the hash of the heap, of the stack and of the read-only data
- if the call works, every region of the program's input, which is where it sees its accounts: the address, whether it can be written, and the hash of what stands in it

For the loader, everything too:

- the number of the error, if it refuses the file. 590 of the vectors are for a program that is being deployed, where Solana refuses more than it does when a program is only loaded
- or else the hash of what the program can read of its own file, how long the text is, where it lies and where it begins, and the hash of the functions that its calls lead to

The virtual machine has the features that mainnet has switched on. In vectors without `direct_account_pointers_in_program_input` the runner takes away the pointers that this feature puts behind the input.

### What these vectors do not show

- Each one is a single system call, in `cpi` with the program that it calls, or a single file. The loader's vectors end before the text of the program is checked: in 97 of them Solana's verifier refuses it afterwards, and so does ours. For programs from beginning to end, [`svm/sbpf-suite`](../sbpf-suite) puts our JIT through the suite of Solana's own virtual machine.
- `stable/` has 72,488 vectors in nine folders, and these are 9,531 of them. Those for whole instructions (47,073), transactions (7,594), gossip (4,709), shreds (1,008), costs (1,003), serialization (1,000) and blocks (570) are not run here.

## Our own 62 vectors

They are in `vectors.mjs`. Only their format, `protosol`, is Firedancer's. Those for the loader expect what Solana's own crate says of the same file. The others check what they are about, not everything as the official ones do.

```bash
node svm/conformance/runner.mjs
```

- **ELF Loader (`sol_compat_elf_loader_v1`, 12 vectors):** sBPF v3 strict ELFs (with/without `.rodata`, non-zero `entry_pc`, XXH64 `rodata_hash`), v0 lenient relocations (`R_BPF_64_RELATIVE` LDDW + `R_BPF_64_32` syscalls), v1 `EM_SBPF` dynamic frames, v2 PQR/HOR64/mem, v3 internal `CALL` into `LDDW` continuation word (Agave/LiteSVM 1.6.5 parity), bad magic, truncated header, unsupported v4 `e_flags`, unaligned v3 entry, writable `.data` section rejection, and invalid relocation type rejection.
- **VM Bytecode Validator (`sol_compat_vm_validate_v1`, 14 vectors):** sBPF v0–v3 valid programs, unknown opcode, invalid register `r11`, writing `r10` in v3, unaligned `r10` frame step in v1, immediate divide-by-zero, shift immediate overflow, jump into `LDDW` 2nd word, `CALLX` with `r10`, legacy `LDDW` rejected in v2, and `JMP32` rejected in v0.
- **VM Interpreter (`sol_compat_vm_interp_v1`, 18 vectors):** ALU64 add/sub/mul/div/mod, DIV64/DIV32 divide-by-zero (including non-zero upper 32 bits), ALU32 sign-extension vs zero-extension, sBPF v2 `SDIV64`/`SREM64`/`UHMUL`/`SHMUL`/`HOR64K`, `SDIV64`/`SDIV32` `INT_MIN / -1` overflow faults, `LSH`/`RSH`/`ARSH` 64 & 32 shift masking, `LE16`/`LE32`/`BE16`/`BE32`/`BE64`, v3 `JMP32`, stack/heap/v3 `.rodata` memory bounds & OOB/RO faults, callee-saved `r6..r9` & `+4096` stack frames, max call depth 64 fault, `CALLX` low-3-bit truncation & OOB fault, and v3 internal `CALL` into `LDDW` 2-CU `Unsupported` runtime fault.
- **Syscalls & CPI (`sol_compat_syscall_v1`, 18 vectors):** `sol_sha256` (multi-slice, empty, `TooManySlices`), `sol_keccak256`, `sol_sha512`, `sol_blake3` (mainnet disabled `Unsupported` fault + `blake3_syscall_enabled` feature-gated pure-Blood `Blake3` on `"abc"` and 2,049-byte 3-slice Merkle tree), `sol_memcpy_` overlap fault, `sol_memmove_` overlap success, `sol_try_find_program_address` (mainnet pump.fun PDA), `sol_curve_validate_point` (Ed25519 identity), `sol_invoke_signed_c` (account mutation + `sol_set_return_data`, off-curve PDA signer derivation, privilege escalation rejection, native System Program lamport transfer, disallowed loader rejection), and `sol_invoke_signed_rust` (`sol_get_stack_height` == 2).

## Files

| File | Purpose |
| --- | --- |
| `proto.mjs` | Zero-dependency Protobuf v3 wire encoder/decoder + pure-JS XXH64 (seed 0) implementing Firedancer `protosol` schemas (`metadata.proto`, `context.proto`, `elf.proto`, `vm.proto`, `instr.proto`). |
| `official.mjs` | Fetches Firedancer's official vectors for system calls and for the loader and runs them. |
| `vectors.mjs` | The 62 vectors of our own, and the reader for a folder of `.fix` files. |
| `runner.mjs` | Builds and caches the native Blood conformance harness binary from unmodified `svm/*.blood` sources into `$HOME/.cache/blood-svm/conformance/`, runs all vectors in a single batch IPC call, prints the pass/fail matrix, and writes `scoreboard.json`. |
| `conformance.test.mjs` | `node --test` verification suite covering the wire codec, XXH64 hashes, golden vectors, native Blood execution, `--dir` live fixture loading, and `scoreboard.json` output. |
| `scoreboard.json` | Machine-readable conformance report generated by `runner.mjs`. |

## Supported `protosol` Entrypoints

| Entrypoint | Protobuf Fixture Schema | Real Blood SVM Target |
| --- | --- | --- |
| `sol_compat_elf_loader_v1` | `ELFLoaderFixture` (`ELFLoaderCtx` -> `ELFLoaderEffects`) | `svm.load_elf` (`svm/elf.blood`) |
| `sol_compat_vm_validate_v1` | `ValidateVmFixture` (`FullVmContext` -> `ValidateVmEffects`) | `svm.elf_lower` (`svm/elf.blood`) |
| `sol_compat_vm_interp_v1` | `SyscallFixture` (`SyscallContext` -> `SyscallEffects`) | `svm.Machine.run` + `svm.Run.serve` (`svm/machine.blood`) |
| `sol_compat_syscall_v1` / `sol_compat_vm_syscall_execute_v1` | `SyscallFixture` (`SyscallContext` -> `SyscallEffects`) | `svm.Machine.pure`, `svm.Blake3` (`svm/lthash.blood`), `svm.Run.serve` & `svm.Run.call` (`svm/calls.blood`) |

## Usage

The runner's own tests, among them one that changes everything that a vector from outside says, one thing after the other, and wants to see it noticed:

```bash
node --test svm/conformance/conformance.test.mjs
```

`runner.mjs` runs any folder of vectors, also of another commit:

```bash
node svm/conformance/runner.mjs --dir /path/to/test-vectors/stable/syscall/fixtures/sha256 --out /tmp/sha256.json
```

- `--suite <elf_loader|vm_validate|vm_interp|syscall>`: only vectors of one kind.
- `--out <path>`: where to write the result, instead of `scoreboard.json`.
- `--rebuild`: build the virtual machine again, also if its sources have not changed.
- `--quiet`: print nothing.
