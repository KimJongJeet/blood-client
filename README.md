<p align="center">
  <img src="docs/images/banner.png" alt="Blood Client" width="100%">
</p>

<p align="center">
  <a href="https://bloodclient.app/verify"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fbloodclient.app%2Fapi%2Flive&query=%24.passed&label=blocks%20verified&color=d3202b&labelColor=111111" alt="Blocks verified since the node's last start"></a>
  <a href="https://bloodclient.app/nodes"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fbloodclient.app%2Fapi%2Flive&query=%24.nodes&label=nodes%20seen&color=d3202b&labelColor=111111" alt="Solana nodes seen"></a>
  <a href="https://github.com/blood-client/blood-client/actions/workflows/ci.yml"><img src="https://github.com/blood-client/blood-client/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <img src="https://img.shields.io/badge/core-Blood%200.0.23%20%2B%20Rust-d3202b?labelColor=111111" alt="Written in Blood 0.0.23 and Rust">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-d3202b?labelColor=111111" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://bloodclient.app">Site</a> &nbsp;&nbsp;
  <a href="https://screener.bloodclient.app">Screener</a> &nbsp;&nbsp;
  <a href="https://bloodclient.app/explorer">Explorer</a> &nbsp;&nbsp;
  <a href="https://bloodclient.app/rpc">RPC</a> &nbsp;&nbsp;
  <a href="https://bloodclient.app/replay">Replay</a> &nbsp;&nbsp;
  <a href="https://bloodclient.app/docs">Docs</a> &nbsp;&nbsp;
  <a href="https://bloodclient.app/roadmap">Roadmap</a>
</p>

# Blood Client

An independent Solana verifying client, sBPF virtual machine, bare-metal NVMe state engine, and regional RPC stack written in [Blood](https://github.com/anomalyco/blood) and Rust.

Blood Client joins the Solana P2P cluster directly over gossip and repair, verifies every shred's Merkle proof, PoH entry chain, and Ed25519 transaction signature without asking an external RPC, replays on-chain execution through a from-scratch Blood sBPF v0–v3 VM, indexes full-chain state into a RocksDB NVMe store, and routes signed transactions directly to upcoming leaders over zero-dependency Blood QUIC + TLS 1.3 or regional Jito Block Engines.

<p align="center">
  <a href="https://bloodclient.app/verify"><img src="docs/images/verify.gif" alt="Blocks coming in live, one tube for every slot" width="100%"></a>
</p>

## Hybrid Architecture

Blood Client deliberately splits P2P verification, sBPF execution, and on-chain AMM bytecode (written in **Blood 0.0.23** with zero third-party dependencies) from full-chain NVMe storage, high-concurrency RPC/WebSocket serving, and regional Push-Edge relays (written in **Rust**).

| Subsystem | Language | Scale & Tests | Responsibilities |
| --- | --- | --- | --- |
| [`node/`](node) | Blood 0.0.23 | ~25k LOC · 206 tests | Zero-dependency P2P gossip (CRDS, 8,192-peer roster), native Turbine `SOCKET_TVU` + windowed repair, cached `GF(2^8)` RS 32+32 FEC, 4-thread mid-slot Ed25519 Verify Tiles (`89%` hit rate), SIMD-0385 v1, `BlockFooterV1.bank_hash`, `/dev/shm` `BSHM` v3 SPMC ring (ShredStream `Vec<Entry>`, `SlotAbort`, `BlockProof`), 64-slot `SlotPhysics`, QUIC + TLS 1.3 courier, **Alpenglow Votor 5-cert + 3-pair merged BLS12-381 (`BBLS` v1 `/internal/votor-epoch`)**, and **pure-Blood Alpenglow v1.1 PS-P Rotor (`/alpenglow` Shadow-Rotor radar)** |
| [`svm/`](svm) | Blood 0.0.23 | ~39k LOC · 220 tests + `62/62` Protosol | From-scratch sBPF v0–v3 ELF loader, interpreter, **zero-C pure-Blood `sBPF -> x86_64` W^X JIT** (`7.55x`, `0.24 ns/ins`, `~4.1B` ins/s), **native C-ABI `libblood_svm.so`** (`424,719` execs/s via `dlopen`), **deterministic Parallel Sealevel Conflict-DAG (`sealevel.blood`) + incremental `AccountsLtHash` / SIMD-0223 `bank_hash` (`/market/bankhash`)**, **pure-Blood BN254 Groth16 verifier (`2.85 ms` / `2.89 ms` Light 128B) + Light Protocol Poseidon Sparse Merkle Tree auditor (`groth16.blood`, `zk_state.blood`)**, reversible `SpecSlot` overlay, `svm trace` debugger, 60x-faster `sol_poseidon`, 2026 syscalls & precompiles, `16,675/16,675` LiteSVM parity |
| [`blood-solana/`](blood-solana) & [`propamm/`](propamm) | Blood -> sBPF v3 | 8/8 Exploit Refusals · `76 CU` Prop-AMM | Open-source linear-type Solana SDK refusing **8/8 iconic DeFi exploits at compile time** (`0 CU` overhead); flagship **Blood Prop-AMM** (`propamm.so`: **`76 CU`** `update_quote`, **`973` Net Own CU** `swap`, `6,704 B` sBPF v3 ELF, `40 B` `.rodata`) |
| [`amm/`](amm) | Blood -> sBPF v3 | ~720 LOC | Reproducible sBPF v3 constant-product AMM upgraded with Knuth 32-bit `div64` (**`3,497` own / `3,707` total CU** SPL->SPL, `-41.8%` own CU; `-48.8%` deposit CU via `amm/amm.sh bench`) |
| [`state/`](state) | Rust + RocksDB | ~50k LOC · 165 tests | Bare-metal `1.25B`-account / `772M`-ATA NVMe state engine (`io_uring`, unprefixed `jemalloc`, 2 MiB THP, `HyperClockCache`, ChaCha20 Prophet + `BBLS` v1 epoch BLS pusher, **53** native JSON-RPC 2.0 methods incl. **3-Tier `BLOOD-PROOF` (`X-Blood-Proof: 1`, `CF_PROOFS`)** & Light Protocol ZK watcher, live **Yellowstone gRPC** at `grpc.bloodclient.app:443`, **drop-in ShredStream** at `shreds.bloodclient.app:443`, zero-RocksDB-write `BSPEC` `PROCESSED` fanout, `1.157B`-row `CF_PROGRAM_ACCOUNTS` GPAv2 + `347M`-row `CF_MINT_HOLDERS` top-20, Jito + BAM DBI, zero-hop `TipFloorOracle`) |
| [`packages/verify/`](packages/verify), [`studio/`](studio), [`blood-edge/`](blood-edge), [`edge/`](edge) | TS + Rust | 6 Verify / 11 Studio / 36 Edge / 15 Worker tests | Zero-dependency `@bloodclient/verify` WebCrypto proof verifier SDK, sandboxed Blood -> sBPF v3 compiler microservice, regional Push-Edge & `SIN`/`AMS`/`LON` Jito/QUIC write-relay, and Cloudflare Anycast Edge Worker |
| [`web/`](web) | Next.js 16 / TS | 498 tests | Live Block Verifier (`/verify`), Explorer (`/explorer`), Screener (`/screener`), 0%-fee Swap (`/`), RPC Workbench (`/rpc`), ShredStream (`/shreds`), Pre-Block Race (`/race`), Block-Physics (`/physics`), sBPF Debugger (`/trace`), Browser Compiler (`/studio`), **Trustless RPC Tamper Lab (`/verify-rpc`)**, **Alpenglow & Shadow-Rotor Radar (`/alpenglow`)**, and **Zero-Photon ZK Observatory (`/zk`)** |

GitHub's Linguist does not yet classify `.blood` source files, so the repository language bar reflects Rust and TypeScript only.

![Blood Client node pipeline: Solana validators send shreds and signed records straight into the Blood verifier, feeding Blood SVM, the Rust NVMe state engine, and downstream interfaces.](docs/images/overview.png)

## Verified Benchmarks

All figures below are measured on real mainnet workloads and reproducible against the codebase and live endpoints.

### Bare-Metal NVMe State & Regional Edge (`state/` + `blood-edge/`)

| Metric | Measured Result | Notes |
| --- | --- | --- |
| `getSlot` (warm RAM / local origin) | `0.00–0.01 ms` | Lock-free `ArcSwap` tip state pushed from verified blocks |
| `getBalance` (hot account) | `0.00–0.05 ms` | 64-shard in-RAM `HotAccountCache` + `HyperClockCache` NVMe backing |
| `getTokenAccountsByOwner` (mega-whale, 500 token accounts, warm) | `0.14 ms` | `OwnerTokenIndex` + zero-DOM streaming JSON + in-Rust `zstd` |
| `getTokenAccountsByOwner` (cold 0-token wallet) | `0.05 ms` | RocksDB Bloom filter negative lookup across 772M indexed ATAs |
| Yellowstone Dragon's Mouth gRPC (`grpc.bloodclient.app:443`) | HTTP/2 TLS (`tonic`) | Live `geyser.Geyser` bidi `Subscribe` + unary `GetSlot`/`Ping`/`GetLatestBlockhash` over `/run/bloodclient/grpc.sock` |
| Drop-In ShredStream gRPC (`shreds.bloodclient.app:443`) | HTTP/2 TLS (`tonic`) | Wire-compatible `shredstream.ShredstreamProxy/SubscribeEntries` (exact bincode `Vec<Entry>`) + `x-blood-program-filter` |
| `getProgramAccountsV2` & `getTokenLargestAccounts` | RocksDB secondary CFs | `CF_PROGRAM_ACCOUNTS` cursor pagination + `CF_MINT_HOLDERS` O(20) descending seek |
| `getTipFloor` (`GET /v1/tip-floor`) | `0` external API calls | In-process 30-slot rolling percentiles + EMA from verified on-chain Jito/BAM tips |
| Prophet ChaCha20 leader schedule | `6 / 6` warm leaders | Zero-RPC epoch leader schedule from P2P snapshot `EpochStakes` + pre-warmed QUIC streams |
| Indexed mainnet state footprint | `1.25B` accounts · `772M` ATAs | Full snapshot AppendVec ingestion + zero-copy `/dev/shm` `BSHM` v3 SPMC tailing |

### P2P Verification, Pure-Blood x86_64 JIT, Native C-ABI & On-Chain Programs (`node/` + `svm/` + `blood-solana/` + `propamm/` + `amm/`)

| Subsystem | Measured Result | Notes |
| --- | --- | --- |
| Live block verification (`node/`) | `20,000` consecutive blocks without a miss | `216 / 216` exact cluster match; 4-thread mid-slot Ed25519 Verify Tiles (`89%` mid-slot hit rate); cached `GF(2^8)` RS 32+32 FEC |
| **Pure-Blood `sBPF -> x86_64` W^X JIT (`svm/jit.blood`)** | **`7.55x` speedup (`0.24 ns/ins`, `~4.1B` ins/s)** | Zero C, zero LLVM; `23 us` compile; 100% bit-for-bit parity on 132 fuzzed ELFs + 28 real mainnet txs |
| **Native C-ABI `libblood_svm.so` (`svm/compat/`)** | **`424,719` combined / `6.09M` validate execs/s** | `923 KB` `--emit cdylib`, **62 / 62** Firedancer `.fix` PASS in-process via C `dlopen` (`3.11M` ELF load/s, `55.8k` interp/s) |
| Firedancer `protosol` conformance (`svm/conformance/`) | `62 / 62` golden + `4 / 4` official `.fix` | Bit-for-bit pass across `elf_loader_v1`, `vm_validate_v1`, `vm_interp_v1`, and `syscall_v1` |
| Blood sBPF VM differential parity (`svm/compare/`) | `16,675 / 16,675` LiteSVM parity | Differential verification across real mainnet transactions, malformed ELFs, and Curve25519/Ristretto syscalls |
| Precomputed Poseidon (`svm/crypto_ext.blood`) | **`60x` speedup (`t=3`: `~30 us/hash`)** | Bit-for-bit identical against `solana-poseidon-4.0.0` across all 12 widths |
| Pure-Blood BLS12-381, Votor 5-Cert & PS-P Rotor (`node/rotor.blood`) | `3 / 3` RFC 9380 J.10.1 · `BBLS` v1 | 3-pair merged BLS12-381 + 5 SIMD-0326 Votor certs + live Shadow-Rotor 32-of-64 PS-P vs Turbine radar (`/alpenglow`) |
| **Pure-Blood BN254 Groth16 & Light ZK (`svm/groth16.blood`)** | **`2.85 ms` (256B) · `2.89 ms` (Light 128B)** | Zero C/FFI BN254 Optimal Ate pairing + depth-26/32 Poseidon Sparse Merkle Tree auditor (`svm/zk_state.blood`), 0 Helius/Photon |
| **Trustless Proof-Carrying RPC (`BLOOD-PROOF` + `@bloodclient/verify`)** | **`< 3 ms` browser WebCrypto verify** | Tier-1 L1 `block_id` 20B Merkle + Ed25519 leader seal proofs + honest Tier-2 SIMD-0215 `AccountsLtHash` boundary receipts (`/verify-rpc`) |
| **Parallel Sealevel & `BankHash` Replay (`svm/sealevel.blood`)** | **100% bit-for-bit sequential parity** | Real `std.sys.Thread` conflict-DAG + commutative `AccountsLtHash` + SIMD-0223 `bank_hash` + all 5 consensus primitives wired |
| **Blood Prop-AMM (`propamm/propamm.so`)** | **`76 CU` `update_quote` · `973` Net Own CU `swap`** | `6,704 B` sBPF v3 ELF (`40 B .rodata`, `0.018 SOL` rent), zero-cost linear witnesses (`0 CU`), `13/13` LiteSVM PASS |
| **`blood-solana/` Linear-Type Exploit Museum** | **`8 / 8` exploits refused at compile time** | `linear_not_consumed`, `privacy_violation`, `use_after_move`, `service_wiring`, `contract_violation_static`; `9,664 B` Vault ELF live in LiteSVM |
| Blood CPMM AMM (`amm/`, Knuth `div64`) | **`3,497` own CU (`3,707` total) SPL->SPL** | `-41.8%` own CU swap, `-48.8%` deposit via native 1-CU sBPF v3 `div64` (`amm/amm.sh bench`) |

## How a Block Enters the Client

![How a block gets in, in six steps. Shreds of 1,203 bytes come in from up to 400 nodes. 32 make a set, and pair by pair their hashes lead to one root. The leader signed that root. Each entry hashes the one before. Every signature of every transaction is checked. The next block names this one as its parent.](docs/images/block.png)

1. **Bootstrap & gossip (`node/hello.blood`, `node/client.blood`).** Queries a TCP entrypoint for shred version and external IP, then builds an 8,192-peer CRDS roster after verifying every record's Ed25519 signature.
2. **Windowed repair (`node/repair.blood`, `node/helpers.blood`).** Requests 1,203-byte shreds across up to 400 RTT-scored peers under a bounded in-flight window (`WINDOW`).
3. **Leader resolution & Prophet schedule (`node/schedule.blood`, `state/src/schedule.rs`).** Derives epoch leader schedules via ChaCha20 directly from P2P snapshot `EpochStakes`, and verifies every FEC set's Merkle root signature against the resolved leader.
4. **Merkle & PoH verification (`node/shred.blood`, `node/block.blood`).** Rejects any single-bit tamper in shred payloads, chained FEC roots, PoH entry hashes, or strict transaction parsing.
5. **Ed25519 batch verification (`node/ed25519.blood`).** Verifies every transaction signature in pure Blood with `@inline(always)` field arithmetic (`~16 us` per signature).
6. **Execution & state commit (`svm/`, `state/`).** Streams verified blocks over BTAP v1/v2 into Blood SVM (`svm/`) and the Rust RocksDB NVMe engine (`state/`), updating live accounts, priority fee histograms, explorer rings, and WebSocket subscribers.

See [docs/node.md](docs/node.md) for the wire-level breakdown.

## From Blood to sBPF v3

![From Blood to Solana, in drops drawn to scale. 693 lines of Blood, 28 KB, become 3.4 MB of LLVM code for Linux with blood build --emit ir. With Blood's runtime cut out, 387 KB are left. Solana's LLVM makes an sBPF v3 program of 16,496 bytes of it, on mainnet.](docs/images/amm.png)

Blood targets Linux x86_64/arm64, not Solana sBPF directly. [`amm/build.mjs`](amm/build.mjs) emits LLVM IR via `blood build --emit ir`, strips the host runtime, and compiles and links the remaining IR through Solana's LLVM/LLD toolchain into a deterministic `16,496`-byte sBPF v3 ELF. Anyone with Blood 0.0.23 and Solana platform tools can reproduce the exact sha256 digest deployed at `PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm`.

<table>
  <tr>
    <td width="50%"><a href="https://screener.bloodclient.app"><img src="docs/images/screener.jpg" alt="Blood Screener live token feed"></a></td>
    <td width="50%"><img src="docs/images/coin.jpg" alt="Blood token terminal with chart, trades, and swap"></td>
  </tr>
  <tr>
    <td>Live DEX token discovery indexed directly from verified blocks</td>
    <td>Token terminal with chart, live trades, holder forensics, and direct QUIC / Jito swap routing</td>
  </tr>
</table>

## Build, Test & Run

### Prerequisites

- **Rust services (`state/`, `blood-edge/`):** Rust stable (`>= 1.89`), `clang`, `libclang-dev`, `cmake`, `pkg-config`, and `liburing-dev` (Linux `io_uring` support).
- **Blood core (`node/`, `svm/`, `amm/`):** Linux (or Windows with Ubuntu in WSL), `rsync`, and Blood `0.0.23`:
  ```sh
  curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh
  sh install.sh --version 0.0.23
  ```
- **Web & edge worker (`web/`, `edge/`):** Node.js `24+`.
- **AMM mainnet verification (`amm/`):** LLVM and Solana platform tools ([setup instructions](docs/amm.md#build-it-yourself)).

### Local Test Suites

```sh
# Rust Level 3 NVMe state engine & Yellowstone gRPC (140 tests)
cargo test --manifest-path state/Cargo.toml

# Rust standalone Push-Edge & regional write-relay (36 tests)
cargo test --manifest-path blood-edge/Cargo.toml

# Cloudflare Anycast Edge Worker (15 tests, zero npm install required on Node 24)
npm --prefix edge test

# Web typecheck, docs source-sync check, and unit/integration suite (470 tests)
npm --prefix web ci
node web/src/lib/docs/check.mjs
(cd web && npx next typegen && npx tsc --noEmit)
npm --prefix web test

# Blood P2P node verifier, GF(2^8) RS FEC, Verify Tiles & BLS12-381 Votor (186 tests, requires Blood 0.0.23)
bash node/blood.sh test

# Blood sBPF VM, 2026 crypto syscalls, precompiles & runtime (153 tests, requires Blood 0.0.23)
bash svm/blood.sh test

# Firedancer protosol conformance harness (62/62 golden vectors + .fix loader tests)
node svm/conformance/runner.mjs
node --test svm/conformance/conformance.test.mjs

# Blood AMM formulas, CU benchmark & in-memory Solana program tests (requires Blood 0.0.23 + Solana LLVM)
npm run amm test
bash amm/amm.sh bench

# Reproduce and sha256-verify mainnet AMM bytecode
RPC_URL=https://rpc.bloodclient.app npm run amm verify
```

### Firedancer Protosol & Differential Parity Harnesses (`svm/conformance/` + `svm/compare/`)

- [`svm/conformance/`](svm/conformance) implements a zero-dependency Firedancer `protosol` protobuf fixture harness (`sol_compat_elf_loader_v1`, `sol_compat_vm_validate_v1`, `sol_compat_vm_interp_v1`, `sol_compat_syscall_v1`) scoring **62 / 62** golden vectors and **4 / 4** official `firedancer-io/test-vectors` `.fix` fixtures bit-for-bit, with live `--dir <path>` loading for arbitrary `.fix` corpora.
- [`svm/compare/`](svm/compare) contains the LiteSVM differential fuzzing and parity harness validating Blood SVM against Agave/LiteSVM across sBPF v0–v3 ELF parsing (`elfs.mjs`), instruction semantics (`fuzz.mjs`), Curve25519/Ristretto syscalls (`curves.mjs`), and `16,675` real mainnet transactions (`real.mjs`, `tool.blood`, `tool.sh`).

### Docker & Unified CLI (`Dockerfile` + `scripts/bloodclient-cli.sh`)

```sh
# Build the reproducible multi-stage Ubuntu 24.04 image (blood-state + io_uring + blood-edge + CLI)
docker build -t bloodclient:latest .

# Inspect live status (/state/health, /live, /schedule)
docker run --rm bloodclient:latest status

# Run reproducible RPC + /v1 latency benchmark against any Solana or Blood RPC endpoint
docker run --rm bloodclient:latest bench https://rpc.bloodclient.app --runs 20

# Boot blood-state Level 3 NVMe engine
docker run --rm -p 8090:8090 -v blood-state-data:/data bloodclient:latest state

# Boot blood-edge Push-Edge & Regional Write-Relay
docker run --rm -p 8095:8095 -e EDGE_COLO=LOCAL bloodclient:latest edge
```

Directly from a repository checkout:

```sh
./scripts/bloodclient-cli.sh verify              # Headless blood-node P2P verification telemetry
./scripts/bloodclient-cli.sh replay --test       # Run Blood SVM test suite
./scripts/bloodclient-cli.sh state               # Boot blood-state
./scripts/bloodclient-cli.sh edge                # Boot blood-edge
./scripts/bloodclient-cli.sh bench https://rpc.bloodclient.app
./scripts/bloodclient-cli.sh amm-verify --rpc https://rpc.bloodclient.app
./scripts/bloodclient-cli.sh status
```

To run the local node and web UI together on `http://localhost:4710` (with no API key or external RPC required):

```sh
npm run play
```

## Current Scope & Active Roadmap

Blood Client is live in production for independent block verification, 48-method NVMe JSON-RPC 2.0, Yellowstone Dragon's Mouth gRPC (`https://grpc.bloodclient.app:443`), WebSocket streaming, DEX execution replay, and direct QUIC / Jito / BAM transaction submission. It is **not** yet a live mainnet voting validator.

### Milestone Status

| Area | Current State | Remaining Work |
| --- | --- | --- |
| **Firedancer `test-vectors` conformance** | **Shipped:** `62 / 62` golden + `4 / 4` official `.fix` bit-for-bit in `svm/conformance/`, plus `16,675 / 16,675` LiteSVM parity in `svm/compare/` | Expanding automated nightly runs across full upstream `firedancer-io/test-vectors` archive |
| **Turbine TVU, RS FEC & Verify Tiles** | **Shipped live:** Native `SOCKET_TVU` (`TVU_PORT=8002`), pure-Blood `GF(2^8)` RS 32+32 FEC, 4-thread mid-slot Verify Tiles (`89%` mid-slot hit rate), and `/dev/shm` `BSHM` v3 ring | Multi-layer stake-weighted Turbine retransmit participation |
| **Yellowstone gRPC, GPAv2 & Jito BAM** | **Shipped live:** `https://grpc.bloodclient.app:443` (`tonic`/`prost`), `CF_PROGRAM_ACCOUNTS` GPAv2, `CF_MINT_HOLDERS` top-20, Jito BAM DBI, and zero-hop `TipFloorOracle` | Additional Geyser transaction-status & entry filter modes |
| **Full-Chain Replay & Alpenglow Votor** | **Primitives shipped:** 2026 crypto syscalls (`secp256k1_recover`, `poseidon`, `alt_bn128`), native precompiles (`Ed25519`, `Secp256k1`, `Secp256r1`), `BPFLoaderUpgradeable`, SIMD-0215 `AccountsLtHash`, pure-Blood BLS12-381 (RFC 9380 J.10.1), and Votor cert verifier | Continuous full-slot BankHash / `AccountsLtHash` state-root matching and live mainnet Tower/Votor voting |

### Known Limitations & Security Notes

- **Cold historical queries & compressed NFTs:** Accounts and historical blocks outside the active NVMe snapshot/retention window and compressed NFT (Bubblegum) Merkle proofs are not served locally.
- **Swap routing:** Multi-venue routing covers Blood AMM, pump.fun, PumpSwap, Raydium (v4, CPMM, CLMM, LaunchLab), and Meteora (DAMM v2, DLMM, DBC) with 1-hop and 2-hop SOL/USDC paths, without parallel split-routing across multiple pools in a single leg yet.
- **Audit & compiler maturity:** No independent third-party security audit of `amm/` has been conducted, and its mainnet upgrade authority remains active. Blood `0.0.23` is pre-alpha software. Review [SECURITY.md](SECURITY.md) before interacting with mainnet funds.

## Documentation

| Document | Topic |
| --- | --- |
| [docs/node.md](docs/node.md) | Wire-level P2P gossip, repair, Merkle shreds, PoH, and QUIC courier |
| [docs/amm.md](docs/amm.md) | AMM instructions, 128-bit curve math, and mainnet sha256 verification |
| [docs/notes.md](docs/notes.md) | Production mainnet lessons and Blood 0.0.23 engineering notes |
| [docs/site.md](docs/site.md) | Web terminal, screener, explorer, and RPC workbench architecture |
| [blood-edge/README.md](blood-edge/README.md) | Standalone Rust Push-Edge mirror and regional Jito/Prophet write-relay |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contribution guidelines |
| [SECURITY.md](SECURITY.md) | Vulnerability disclosure policy |

## License

The source code is licensed under the [MIT License](LICENSE). The Blood Client name and logo are not covered by the MIT license.

Built with [Blood](https://github.com/anomalyco/blood) by Anomaly. Thanks to [arihantbansal/blood-token](https://github.com/arihantbansal/blood-token) for pioneering the Blood LLVM IR to Solana sBPF compilation path.
