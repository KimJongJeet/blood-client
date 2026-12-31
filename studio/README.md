# Blood Studio Compiler Microservice (`studio/`)

Sandboxed bare-metal Blood 0.0.28 to Solana sBPF v3 compiler and Blood SVM execution backend powering `bloodclient.app/studio`.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Toolchain readiness (`blood`, Solana LLVM v3, `svm`, `bwrap`), cache count, uptime |
| `GET` | `/presets` | Returns the 6 built-in Blood Studio presets with safe and exploit variants |
| `POST` | `/check` | Validates sandbox policy and runs `blood --json check` (0.2 to 0.6 s for a new source, answered at once when it was seen before) |
| `POST` | `/compile` | Runs `blood build --target linux-arm64 --emit ir` -> `llvm-link` -> Blood IR retarget -> `opt` -> Solana `clang -mcpu=v3 -Oz` -> `ld.lld` -> `llvm-objdump -d` with SHA-256 content-addressed cache |
| `POST` | `/run` | Executes a compiled `.so` ELF inside Blood's pure-Blood `svm` interpreter returning exact compute units, logs, and return code |

## Security Hardening

- **Locked Capability Manifest (`caps: []`):** Every compilation generates a fresh `package.blood` with `caps: []` and only whitelisted Solana sBPF syscall symbols.
- **Static Sandbox Validator:** Rejects `allow_ffi`, `allow_callbacks`, host OS modules (`std.os.Libc`, `std.sys.Fs`, `std.sys.Net`, `std.sys.Process`, `std.sys.Host`), non-Solana `extern service` symbols, non-`entrypoint` exports, and external import attempts before touching disk.
- **Sandbox:** The compiler, LLVM and `svm` only ever run inside `bwrap --unshare-all --die-with-parent`: no network, a cleared environment, the system and the toolchains read-only, and one folder of its own that is gone after the answer. Without `bwrap` the service answers 503 instead of running anything. The service itself follows no link in that folder, for the compiler could have planted it.
- **Limits:** 32 KB of source, 20 seconds per step (then the sandbox is killed), and for each process 1 GB of memory, 20 seconds of processor time and files of 64 MB. Only data counts towards the memory: Blood reserves 2 GB of addresses, so a limit on those breaks honest programs.
- **Everybody gets his turn (`src/queue.rs`):** three questions are worked on at once, the others wait, for 20 seconds at most. Nobody's questions are counted. A visitor has one place at a time, and a free place goes to whoever had the least of the compiler in the last minutes, so a script waits behind everybody else. What is in the cache is answered without a place. The site says for which visitor it asks (`x-studio-visitor`). Anybody can make that up, so among those who had equally much the address with the fewest places is next, and a fourth place is there for an address that has none.
- **Code that runs while compiling:** `const` functions and derivers of a visitor run in the compiler's own interpreter, which gives them no service and no foreign call and stops them after 50 million steps or 64 MB. A budget in the source can ask for more steps; then the 20 seconds end it.
- **Zero Native Execution:** A visitor's program is never built for or run by this machine's processor. Execution occurs strictly inside Blood's sBPF v3 VM (`svm`).

## Configuration

| Variable | Default | Description |
|---|---|---|
| `STUDIO_BIND` | `127.0.0.1:4795` | Bind address for the Axum HTTP listener |
| `BLOOD_BIN` | `$HOME/.blood/bin/blood` | Path to Blood 0.0.28 compiler binary |
| `LLVM_BIN` | `/usr/bin` | Directory containing `llvm-link` and `opt` |
| `SOLANA_LLVM_BIN` | `$HOME/.cache/solana/v1.57/platform-tools/llvm/bin` | Solana platform-tools LLVM directory (`clang`, `ld.lld`, `llvm-objdump`, `llvm-readelf`) |
| `SVM_BIN` | `$HOME/.cache/blood-svm/runtime/bin/svm` | Path to Blood SVM binary |
| `STUDIO_USE_BWRAP` | `1` | `0` turns the sandbox off, and with it the service, unless the next one is set |
| `STUDIO_ALLOW_UNSANDBOXED_DEV` | unset | `1` lets everything run without a sandbox. Only for work on the service itself, never where strangers reach it |

## Build & Test

```bash
CARGO_TARGET_DIR="${HOME}/.cache/blood-studio-target" cargo test --manifest-path studio/Cargo.toml
```
