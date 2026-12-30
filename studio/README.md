# Blood Studio Compiler Microservice (`studio/`)

Sandboxed bare-metal Blood 0.0.23 to Solana sBPF v3 compiler and Blood SVM execution backend powering `bloodclient.app/studio`.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Toolchain readiness (`blood`, Solana LLVM v3, `svm`, `bwrap`), cache count, uptime |
| `GET` | `/presets` | Returns the 6 built-in Blood Studio presets with safe and exploit variants |
| `POST` | `/check` | Validates sandbox policy and runs `blood --json check` (~25 ms warm, <2 ms cached) |
| `POST` | `/compile` | Runs `blood build --target linux-arm64 --emit ir` -> `llvm-link` -> Blood IR retarget -> `opt` -> Solana `clang -mcpu=v3 -Oz` -> `ld.lld` -> `llvm-objdump -d` with SHA-256 content-addressed cache |
| `POST` | `/run` | Executes a compiled `.so` ELF inside Blood's pure-Blood `svm` interpreter returning exact compute units, logs, and return code |

## Security Hardening

- **Locked Capability Manifest (`caps: []`):** Every compilation generates a fresh `package.blood` with `caps: []` and only whitelisted Solana sBPF syscall symbols.
- **Static Sandbox Validator:** Rejects `allow_ffi`, `allow_callbacks`, host OS modules (`std.os.Libc`, `std.sys.Fs`, `std.sys.Net`, `std.sys.Process`, `std.sys.Host`), non-Solana `extern service` symbols, non-`entrypoint` exports, and external import attempts before touching disk.
- **Sandbox:** The compiler, LLVM and `svm` only ever run inside `bwrap --unshare-all --die-with-parent`: no network, a cleared environment, the system and the toolchains read-only, and one folder of its own that is gone after the answer. Without `bwrap` the service answers 503 instead of running anything. The service itself follows no link in that folder, for the compiler could have planted it.
- **Limits:** 32 KB of source, a per-IP sliding-window rate limit, 20 seconds per step (then the sandbox is killed), at most 3 steps at the same time (the others wait for their turn, for 10 seconds at most), and for each process 1 GB of memory, 20 seconds of processor time and files of 64 MB. Only data counts towards the memory: Blood reserves 2 GB of addresses, so a limit on those breaks honest programs.
- **Code that runs while compiling:** `const` functions and derivers of a visitor run in the compiler's own interpreter, which gives them no service and no foreign call and stops them after 50 million steps or 64 MB. A budget in the source can ask for more steps; then the 20 seconds end it.
- **Zero Native Execution:** A visitor's program is never built for or run by this machine's processor. Execution occurs strictly inside Blood's sBPF v3 VM (`svm`).

## Configuration

| Variable | Default | Description |
|---|---|---|
| `STUDIO_BIND` | `127.0.0.1:4795` | Bind address for the Axum HTTP listener |
| `BLOOD_BIN` | `$HOME/.blood/bin/blood` | Path to Blood 0.0.23 compiler binary |
| `LLVM_BIN` | `/usr/bin` | Directory containing `llvm-link` and `opt` |
| `SOLANA_LLVM_BIN` | `$HOME/.cache/solana/v1.57/platform-tools/llvm/bin` | Solana platform-tools LLVM directory (`clang`, `ld.lld`, `llvm-objdump`, `llvm-readelf`) |
| `SVM_BIN` | `$HOME/.cache/blood-svm/runtime/bin/svm` | Path to Blood SVM binary |
| `STUDIO_USE_BWRAP` | `1` | `0` turns the sandbox off, and with it the service, unless the next one is set |
| `STUDIO_ALLOW_UNSANDBOXED_DEV` | unset | `1` lets everything run without a sandbox. Only for work on the service itself, never where strangers reach it |
| `STUDIO_RATE_LIMIT_PER_MIN` | `60` | Per-IP request quota per 60-second window |

## Build & Test

```bash
CARGO_TARGET_DIR="${HOME}/.cache/blood-studio-target" cargo test --manifest-path studio/Cargo.toml
```
