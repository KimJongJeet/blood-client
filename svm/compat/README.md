# Blood SVM Native C-ABI Shared Library (`libblood_svm.so`)

Drop-in Firedancer `solana-conformance` / `dlopen` target compiled directly from pure Blood via `blood build --release --emit cdylib --emit-header`.

## Exported C-ABI Symbols

All entrypoints match Firedancer `fd_sol_compat.h` (`solana-conformance`) bit-for-bit:

```c
void sol_compat_init(int32_t log_level);
void sol_compat_fini(void);

int32_t sol_compat_elf_loader_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
int32_t sol_compat_vm_validate_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
int32_t sol_compat_vm_interp_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
int32_t sol_compat_syscall_execute_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
int32_t sol_compat_vm_syscall_execute_v1(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
```

- **Return code**: `1` on success (`*out_sz` updated to serialized protobuf length); `0` on null pointers, malformed protobuf wire input, or insufficient output buffer capacity (`*out_sz` updated to required size).
- **Wire schemas**: Implemented in pure Blood in `svm/proto.blood` (`ELFLoaderCtx/Effects`, `FullVmContext/ValidateVmEffects`, `VmContext`, `SyscallContext/SyscallEffects`, `InstrContext/InstrEffects`, `FeatureSet`, streaming XXH64 seed 0).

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
