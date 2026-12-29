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
| [`node/`](node) | Blood 0.0.23 | ~17.4k LOC · 166+ tests | Zero-dependency P2P gossip (CRDS, 8,192-peer roster), windowed repair (400 scored peers), Merkle shred verification, PoH & Ed25519 verification, RFC 9000/9001 QUIC + TLS 1.3 TPU courier, Alpenglow ~218 ms slot markers, native RFC 6455 WebSockets, and BTAP v2 early shred streaming |
| [`svm/`](svm) | Blood 0.0.23 | ~23k LOC · 128+ tests | From-scratch sBPF v0–v3 ELF loader & VM interpreter, Curve25519/Ristretto syscalls, CPI engine, SIMD-0215 BLAKE3 `AccountsLtHash`, `svm/compare/` LiteSVM differential parity harness (`16,675 / 16,675` parity), `11,000 tx/s` single-core throughput, live DEX/forensics/fee/DAS indexing |
| [`amm/`](amm) | Blood -> sBPF v3 | ~700 LOC | Byte-reproducible `16,496`-byte sBPF v3 mainnet constant-product AMM at [`PLafnwrJ…ioFqm`](https://bloodclient.app/explorer/address/PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm) (`6,011` own CU / `8,663` total CU swap, sha256-verified against mainnet) |
| [`state/`](state) | Rust + RocksDB | ~40k LOC · 123+ tests | Bare-metal `1.25B`-account / `772M`-ATA NVMe state engine (`io_uring`, unprefixed `jemalloc`, 2 MiB THP memtable arenas, lock-free `HyperClockCache`, ChaCha20 Prophet leader schedule engine, 40+ JSON-RPC 2.0 & `/v1/*` methods, native multiplexed WebSockets, HTTP/2 Jito relay) |
| [`blood-edge/`](blood-edge), [`edge/`](edge), [`deploy/edge/`](deploy/edge) | Rust + TS | ~6k LOC · 27+ Rust / 15 Worker tests | Standalone regional Push-Edge mirror (`bloodStateSubscribe`, dynamic `accountSubscribe`, 2.5 s post-write consistency bypass) and concurrent regional Jito vs. Prophet/QUIC write-relay, plus optional Cloudflare Anycast Worker and Caddy HTTP/3 templates |
| [`web/`](web) | Next.js 16 / TS | 470 tests | Live Block Verifier (`/verify`), Blood Explorer (`/explorer`), Screener (`/screener`), 0%-fee Swap (`/`), RPC Workbench & Benchmark (`/rpc`), Replay monitor (`/replay`), and Technical Docs (`/docs`) |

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
| Prophet ChaCha20 leader schedule | `6 / 6` warm leaders | Zero-RPC epoch leader schedule from P2P snapshot `EpochStakes` + pre-warmed QUIC streams |
| Indexed mainnet state footprint | `1.25B` accounts · `772M` ATAs | Full snapshot AppendVec ingestion + live BTAP v1/v2 mutation tailing |

### P2P Verification, Blood sBPF VM & Mainnet AMM (`node/` + `svm/` + `amm/`)

| Subsystem | Measured Result | Notes |
| --- | --- | --- |
| Live block verification (`node/`) | `20,000` consecutive blocks without a miss | `216 / 216` exact cluster match (parent, leader, tx count, signature count); `0.28 s` p50 / `0.36 s` p90 after leader timestamp; `~12 MB` RSS |
| Blood sBPF VM parity (`svm/compare/`) | `16,675 / 16,675` LiteSVM parity | Differential verification across real mainnet transactions, malformed ELFs, and Curve25519/Ristretto syscalls |
| Blood sBPF VM throughput (`svm/`) | `11,000 tx/s` | Single-core interpreter execution with strict compute-unit metering |
| Blood AMM mainnet binary (`amm/`) | `16,496` bytes (`16.5 KB`) | Compiled Blood LLVM IR -> Solana sBPF v3 ELF; `6,011` own CU (`8,663` total CU with Token + Token-2022 CPIs), sha256-verifiable against mainnet |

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
# Rust Level 3 NVMe state engine (123+ tests)
cargo test --manifest-path state/Cargo.toml

# Rust standalone Push-Edge & regional write-relay (27+ tests)
cargo test --manifest-path blood-edge/Cargo.toml

# Cloudflare Anycast Edge Worker (15 tests, zero npm install required on Node 24)
npm --prefix edge test

# Web typecheck, docs source-sync check, and unit/integration suite (470 tests)
npm --prefix web ci
node web/src/lib/docs/check.mjs
(cd web && npx next typegen && npx tsc --noEmit)
npm --prefix web test

# Blood P2P node verifier (166+ tests, requires Blood 0.0.23)
bash node/blood.sh test

# Blood sBPF VM & runtime (128+ tests, requires Blood 0.0.23)
bash svm/blood.sh test

# Blood AMM formulas + in-memory Solana program tests (requires Blood 0.0.23 + Solana LLVM)
npm run amm test

# Reproduce and sha256-verify mainnet AMM bytecode
RPC_URL=https://rpc.bloodclient.app npm run amm verify
```

### Differential Parity Harness (`svm/compare/`)

`svm/compare/` contains the LiteSVM differential fuzzing and parity harness used to validate Blood SVM against Agave/LiteSVM across sBPF v0–v3 ELF parsing (`elfs.mjs`), instruction semantics (`fuzz.mjs`), Curve25519/Ristretto syscalls (`curves.mjs`), and `16,675` real mainnet transactions (`real.mjs`, `tool.blood`, `tool.sh`).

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

Blood Client is live in production for independent block verification, NVMe-backed JSON-RPC 2.0 / WebSocket serving, DEX execution replay, and direct QUIC / Jito transaction submission. It is **not** yet a full voting validator.

### Active Milestones

| Area | Current State | Active Work |
| --- | --- | --- |
| **Firedancer `test-vectors` conformance** | `16,675 / 16,675` LiteSVM differential parity in `svm/compare/` | Wiring full Firedancer protobuf `test-vectors` conformance suites across ELF loading, VM execution, syscalls, and transaction fixtures |
| **Turbine TVU + Reed-Solomon FEC** | Windowed repair ingress across 400 scored peers (`~280 ms` p50) | Native stake-weighted Turbine push receiver and Reed-Solomon coding-shred FEC recovery to eliminate repair round-trips |
| **Yellowstone gRPC (Geyser)** | Native multiplexed WebSockets (`bloodStateSubscribe`, `accountSubscribe`, `slotSubscribe`, `signatureSubscribe`, `logsSubscribe`) + BTAP v2 early shred stream | Yellowstone-compatible gRPC subscription server backed directly by `state/` |
| **Full-Chain Replay & Alpenglow BLS Finality** | Partial DEX + account-mutation replay with SIMD-0215 BLAKE3 `AccountsLtHash` primitives in `svm/` | Full vote and non-vote BankHash / `AccountsLtHash` state-root verification on every slot, stake-weighted fork choice, and Alpenglow BLS finality certificate verification |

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
