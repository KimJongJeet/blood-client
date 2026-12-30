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
- **Resource & Process Bounds:** Enforces a strict 32 KB source cap, per-IP sliding-window rate limit, 5-second hard timeout with `kill_on_drop`, RAII temp-dir cleanup (`tempfile::TempDir`), and optional `bwrap --unshare-all --die-with-parent` namespace isolation (`STUDIO_USE_BWRAP=1`).
- **Zero Native Execution:** User Blood source is never compiled to or executed as a host native binary. Execution occurs strictly inside Blood's sBPF v3 VM (`svm`).

## Configuration

| Variable | Default | Description |
|---|---|---|
| `STUDIO_BIND` | `127.0.0.1:4795` | Bind address for the Axum HTTP listener |
| `BLOOD_BIN` | `$HOME/.blood/bin/blood` | Path to Blood 0.0.23 compiler binary |
| `LLVM_BIN` | `/usr/bin` | Directory containing `llvm-link` and `opt` |
| `SOLANA_LLVM_BIN` | `$HOME/.cache/solana/v1.57/platform-tools/llvm/bin` | Solana platform-tools LLVM directory (`clang`, `ld.lld`, `llvm-objdump`, `llvm-readelf`) |
| `SVM_BIN` | `$HOME/.cache/blood-svm/runtime/bin/svm` | Path to Blood SVM binary |
| `STUDIO_USE_BWRAP` | `0` | Set to `1` to wrap compiler subprocesses in Bubblewrap (`bwrap`) |
| `STUDIO_RATE_LIMIT_PER_MIN` | `60` | Per-IP request quota per 60-second window |

## Build & Test

```bash
CARGO_TARGET_DIR="${HOME}/.cache/blood-studio-target" cargo test --manifest-path studio/Cargo.toml
```
