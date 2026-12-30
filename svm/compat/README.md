# Blood Client's virtual machine as a shared library (`libblood_svm.so`)

For programs that load it with `dlopen`: Firedancer's `solana-conformance`, and Solana's sBPF crate, which gets our JIT from it ([`../sbpf-suite`](../sbpf-suite/README.md)). Built with `blood build --release --emit cdylib --emit-header`.

## The functions

`sol_compat_init`, `sol_compat_fini`, `sol_compat_elf_loader_v1` and `sol_compat_vm_syscall_execute_v1` are those of Firedancer's `fd_sol_compat.h`. The other three are made like them:

```c
void sol_compat_init(int32_t log_level);
void sol_compat_fini(void);

int32_t sol_compat_elf_loader_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
int32_t sol_compat_vm_validate_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
int32_t sol_compat_vm_interp_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
int32_t sol_compat_syscall_execute_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
int32_t sol_compat_vm_syscall_execute_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
```

`jit_ffi.blood` has the three functions of the JIT, `blood_jit_read`, `blood_jit_write` and `blood_jit_run`.

- **Return code**: `1` on success (`*out_sz` updated to serialized protobuf length); `0` on null pointers, malformed protobuf wire input, or insufficient output buffer capacity (`*out_sz` updated to required size).
- **Wire schemas**: Implemented in Blood in `svm/proto.blood` (`ELFLoaderCtx/Effects`, `FullVmContext/ValidateVmEffects`, `VmContext`, `SyscallContext/SyscallEffects`, `InstrContext/InstrEffects`, `FeatureSet`, streaming XXH64 seed 0).

## Build & Verify

```bash
# Build libblood_svm.so, blood_svm.h, and C dlopen test/benchmark binary
SVM_WORK="$HOME/.cache/blood-svm-compat" bash svm/compat/build.sh --test

# Run against a directory of Firedancer protosol `.fix` fixtures + custom benchmark iteration count
"$HOME/.cache/blood-svm-compat/compat-out/test_dlopen" \
  "$HOME/.cache/blood-svm-compat/compat-out/libblood_svm.so" \
  /path/to/fixtures \
  5000
```

## Using With Firedancer `solana-conformance`

Pass the built `libblood_svm.so` directly as a `--target` to `solana-conformance`:

```bash
solana-conformance exec-fixtures \
  -t "$HOME/.cache/blood-svm-compat/compat-out/libblood_svm.so" \
  -i /path/to/firedancer-io/test-vectors/stable/elf_loader/fixtures
```
