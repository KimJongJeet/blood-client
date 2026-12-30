<p align="center">
  <img src="docs/images/banner.png" alt="Blood Client" width="100%">
</p>

<p align="center">
  <a href="https://bloodclient.app/verify"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fbloodclient.app%2Fapi%2Flive&query=%24.passed&label=blocks%20verified&color=d3202b&labelColor=111111" alt="Blocks verified since the node's last start"></a>
  <a href="https://bloodclient.app/nodes"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fbloodclient.app%2Fapi%2Flive&query=%24.nodes&label=nodes%20seen&color=d3202b&labelColor=111111" alt="Solana nodes seen"></a>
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

Blood Client joins the Solana P2P cluster directly over gossip and windowed repair, verifies every shred's Merkle proof, PoH entry chain, and Ed25519 transaction signature without asking an external RPC, indexes a `1.25B`-account mainnet snapshot plus verified block and transaction metadata into a RocksDB NVMe store, implements a from-scratch Blood sBPF v0–v3 VM (with full mainnet state replay still in progress), and routes signed transactions directly to upcoming leaders over zero-dependency Blood QUIC + TLS 1.3 or regional Jito Block Engines.

<p align="center">
  <a href="https://bloodclient.app/verify"><img src="docs/images/verify.gif" alt="Blocks coming in live, one tube for every slot" width="100%"></a>
</p>

## Hybrid Architecture

Blood Client splits P2P verification, sBPF execution, and on-chain AMM bytecode (written in **Blood 0.0.23** with zero third-party dependencies) from full-chain NVMe storage, high-concurrency RPC/WebSocket serving, compiler sandboxing, and regional Push-Edge relays (written in **Rust** and **TypeScript**).

| Subsystem | Language | Scale & Tests | Status & Responsibilities |
| --- | --- | --- | --- |
| [`node/`](node) | Blood 0.0.23 | ~25.5k LOC · 213 tests | **Live on mainnet:** Zero-dependency P2P gossip (CRDS + signed Gossip PUSH, 8,192-peer roster, localhost `/internal/cluster-nodes` for `getClusterNodes`), native Turbine `SOCKET_TVU` receiver (`tvuShreds` live on mainnet with `GOSSIP_PORT` + `TVU_PORT`) + cached `GF(2^8)` RS 32+32 FEC + windowed P2P repair fallback, 4-thread mid-slot Ed25519 Verify Tiles, SIMD-0385 v1, `BlockFooterV1.bank_hash` extraction, `/dev/shm` `BSHM` v3 SPMC ring (`Vec<Entry>`, `SlotAbort`, `BlockProof`, `BlockShreds` 6-step Merkle leaves), 64-slot `SlotPhysics`, live `BBLS` v1 epoch validator sync (641 mainnet VoteStateV4 BLS keys loaded), and QUIC + TLS 1.3 courier. **Implemented & unit-tested:** Alpenglow Votor 5-cert + 3-pair merged BLS12-381 verification and Shadow-Rotor PS-P simulator (`/alpenglow`). |
| [`svm/`](svm) | Blood 0.0.23 | ~42.8k LOC · 225 tests + `62/62` Protosol (`6` harness tests) | From-scratch sBPF v0–v3 ELF loader, interpreter, pure-Blood `sBPF -> x86_64` W^X JIT, native C-ABI `libblood_svm.so`, `svm trace` debugger, precomputed `sol_poseidon`, 2026 syscalls & precompiles, and `16,675/16,675` LiteSVM differential parity. Zero external RPC (`clerk.blood` reads strictly from loopback `blood-state`), 3-state `BSPEC` wire framing (`Unknown` / `Ok` / `Failed`), and fail-closed `sure: false` until block `bank_hash` matches. **Implemented & unit-tested (offline / synthetic / LiteSVM; full mainnet state replay not yet live):** 5 BankHash consensus primitives (`SysvarSlotHashes`, `SysvarSlotHistory`, `SysvarEpochRewards`, `SysvarRecentBlockhashes`, `AccountsLtHash`), Parallel Sealevel Conflict-DAG (`sealevel.blood`), SIMD-0223 `bank_hash`, reversible `SpecSlot` overlay, and pure-Blood BN254 Groth16 + Light Protocol Poseidon Sparse Merkle Tree auditor (`groth16.blood`, `zk_state.blood`). |
| [`blood-solana/`](blood-solana) & [`propamm/`](propamm) | Blood -> sBPF v3 | 5 + 5 Blood tests · 8/8 Exploit Refusals · 13 LiteSVM Prop-AMM checks | Linear-type Solana SDK refusing **8/8 DeFi exploit classes at compile time** (`0 CU` witness erasure; `9,664 B` Vault ELF) and Blood Prop-AMM (`propamm.so`: `76 CU` `update_quote`, `973` Net Own CU `swap`, `6,704 B` sBPF v3 ELF, `40 B` `.rodata`, measured in LiteSVM). |
| [`amm/`](amm) | Blood -> sBPF v3 | ~750 LOC · 6 Blood + 21 LiteSVM tests | Constant-product sBPF v3 AMM. Mainnet `PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm` runs **v1 (`16,496 B`)** from pre-Wave-5 commit `3085332`; `main` holds **v2 (`17,464 B`, Knuth `div64`, `3,497` own / `3,707` total CU SPL->SPL, `-41.8%` own CU swap, `-48.8%` deposit own CU)**, unit/LiteSVM-tested and **pending mainnet upgrade**. |
| [`state/`](state) | Rust + RocksDB | ~64k LOC · 219 tests · 74 RPC methods | Bare-metal `1.25B`-account / `772M`-ATA NVMe state engine (`io_uring`, unprefixed `jemalloc`, 2 MiB THP, `HyperClockCache`), ChaCha20 Prophet leader schedule, **74** native JSON-RPC 2.0 methods (with `finalized` commitment, `getTokenAccountsByDelegate`, `rootSubscribe`, `voteSubscribe`, real bank `capitalization`/`inflation` from snapshot manifest, real gossip `getClusterNodes`, single anti-spoof per-IP rate limiter, `CF_MINT_HOLDERS`-indexed `getProgramAccountsV2`, and 256-slot Pre-State Undo Ring with queued `/v1/trace`), 3-tier `BLOOD-PROOF` V2 (`X-Blood-Proof: 1`, `CF_PROOFS`, full shred-leaf Merkle proofs, CSPRNG `OsRng` attestation key), Yellowstone gRPC (`grpc.bloodclient.app:443`), ShredStream (`shreds.bloodclient.app:443`), Light Protocol V1/V2 tree reader (`/v1/zk/status`), Jito + BAM DBI, and zero-hop `TipFloorOracle`. Honest execution semantics: unexecuted txs are never reported as verified `err: null`, synthetic logs are never emitted, and stale local accounts return `-32016` with `error.data.staleAccounts`. |
| [`packages/verify/`](packages/verify), [`studio/`](studio), [`blood-edge/`](blood-edge), [`edge/`](edge) | TS + Rust | 10 Verify / 15 Studio / 36 Push-Edge / 16 Worker tests | Fail-closed zero-dependency `@bloodclient/verify` WebCrypto proof verifier SDK (V2 full-payload `accountHash`/`payloadHash` reconstruction, mandatory shred-leaf Merkle & slot-header verification, top-level allowlist isolating unsigned fields under `unverified`, mandatory `trustedLeaders` / `trustedAttestationPubkeys` pinning), live sandboxed `studio/` Blood -> sBPF v3 compiler microservice (`https://studio.bloodclient.app`, **fail-closed `bwrap` sandboxing by default**), standalone Rust Push-Edge & regional write-relay (`blood-edge/`), and Cloudflare Anycast Edge Worker (`edge/`). |
| [`web/`](web) | Next.js 16 / TS | 512 tests | Live Block Verifier (`/verify`), Explorer (`/explorer`), Screener (`/screener`), Swap (`/swap`), RPC Workbench (`/rpc`), ShredStream (`/shreds`), Pre-Block Race (`/race`), Block-Physics (`/physics`), sBPF Debugger (`/trace`), Browser Compiler (`/studio`), Trustless RPC Tamper Lab (`/verify-rpc`), Alpenglow & Shadow-Rotor Radar (`/alpenglow`), and ZK Observatory (`/zk`). Uses zero outside RPC or data-provider fallbacks, encrypted multi-wallet Instant Trade Vault across both hosts, self-hosted `/api/coin-image/[mint]` metadata proxy, and neutral `unknown` UI state for unexecuted transactions (only `/race` and the RPC speed benchmark compare against external RPC endpoints). |

GitHub's Linguist does not yet classify `.blood` source files, so the repository language bar reflects Rust and TypeScript only.

![Blood Client node pipeline: Solana validators send shreds and signed records straight into the Blood verifier, feeding Blood SVM, the Rust NVMe state engine, and downstream interfaces.](docs/images/overview.png)

## Measured Benchmarks

Every figure below states explicitly whether it was measured **live on mainnet** or in **offline / LiteSVM harnesses**.

### Live Mainnet NVMe State & Regional Edge (`state/` + `blood-edge/`)

| Metric | Measured Result | Scope & Notes |
| --- | --- | --- |
| `getSlot` (warm RAM / local origin) | `0.00–0.01 ms` | Live mainnet; lock-free `ArcSwap` tip state updated from verified blocks |
| `getBalance` (hot account) | `0.00–0.05 ms` | Live mainnet; 64-shard `HotAccountCache` + `HyperClockCache` NVMe backing |
| `getTokenAccountsByOwner` (mega-whale, 500 token accounts, warm) | `0.14 ms` | Live mainnet; `OwnerTokenIndex` + zero-DOM streaming JSON + in-Rust `zstd` |
| `getTokenAccountsByOwner` (cold 0-token wallet) | `0.05 ms` | Live mainnet; RocksDB Bloom filter negative lookup across 772M indexed ATAs |
| Yellowstone Dragon's Mouth gRPC (`grpc.bloodclient.app:443`) | HTTP/2 TLS (`tonic`) | Live mainnet; `geyser.Geyser` bidi `Subscribe` + unary `GetSlot`/`Ping`/`GetLatestBlockhash` |
| Drop-In ShredStream gRPC (`shreds.bloodclient.app:443`) | HTTP/2 TLS (`tonic`) | Live mainnet; wire-compatible `shredstream.ShredstreamProxy/SubscribeEntries` (`Vec<Entry>`) + `x-blood-program-filter` |
| `getProgramAccountsV2` & `getTokenLargestAccounts` | RocksDB secondary CFs | Live mainnet; `CF_PROGRAM_ACCOUNTS` cursor pagination + `CF_MINT_HOLDERS` descending seek |
| `getTipFloor` (`GET /v1/tip-floor`) | `0` external API calls | Live mainnet; 30-slot rolling percentiles + EMA from verified on-chain Jito/BAM tips |
| Prophet ChaCha20 leader schedule | `6 / 6` warm leaders | Live mainnet; zero-RPC epoch schedule from P2P snapshot `EpochStakes` + pre-warmed QUIC streams |
| Indexed mainnet snapshot footprint | `1.25B` accounts · `772M` ATAs | Full snapshot AppendVec ingestion + `/dev/shm` `BSHM` v3 SPMC verified-block tailing |

### P2P Verification, SVM Conformance, JIT & On-Chain Programs (`node/` + `svm/` + `blood-solana/` + `propamm/` + `amm/`)

| Subsystem | Measured Result | Scope & Notes |
| --- | --- | --- |
| Live block verification (`node/`) | `20,000` consecutive blocks without a miss | **Live mainnet (Turbine TVU + P2P repair):** `216 / 216` exact cluster match; live unstaked Layer-2 Turbine `SOCKET_TVU` shred ingress (`GOSSIP_PORT` + `TVU_PORT` + signed Gossip PUSH) alongside windowed repair fallback; 4-thread mid-slot Ed25519 Verify Tiles (`89%` mid-slot hit rate) |
| Pure-Blood `sBPF -> x86_64` W^X JIT (`svm/jit.blood`) | `7.55x` speedup (`0.24 ns/ins`, `~4.1B` ins/s) | **Offline benchmark / parity:** Zero C, zero LLVM; `23 us` compile; bit-for-bit parity on 132 fuzzed ELFs + 28 captured mainnet txs |
| Native C-ABI `libblood_svm.so` (`svm/compat/`) | `424,719` combined / `6.09M` validate execs/s | **Offline harness:** `923 KB` `--emit cdylib`, `62 / 62` Firedancer `.fix` PASS in-process via C `dlopen` (`3.11M` ELF load/s, `55.8k` interp/s) |
| Firedancer `protosol` conformance (`svm/conformance/`) | `62 / 62` golden + `4 / 4` official `.fix` | **Offline conformance:** Bit-for-bit pass across `elf_loader_v1`, `vm_validate_v1`, `vm_interp_v1`, and `syscall_v1` |
| Blood sBPF VM differential parity (`svm/compare/`) | `16,675 / 16,675` LiteSVM parity | **Offline differential corpus:** Captured mainnet transactions, malformed ELFs, and Curve25519/Ristretto syscalls |
| Precomputed Poseidon (`svm/crypto_ext.blood`) | `60x` speedup (`t=3`: `~30 us/hash`) | **Offline benchmark:** Bit-for-bit identical against `solana-poseidon-4.0.0` across all 12 widths |
| Pure-Blood BLS12-381, Votor 5-Cert & PS-P Rotor (`node/rotor.blood`) | `3 / 3` RFC 9380 J.10.1 · `BBLS` v1 | **Implemented & unit-tested:** 3-pair merged BLS12-381 + 5 SIMD-0326 Votor certs + Shadow-Rotor 32-of-64 PS-P model (`/alpenglow`) |
| Pure-Blood BN254 Groth16 & Light ZK (`svm/groth16.blood`) | `2.85 ms` (256B) · `2.89 ms` (Light 128B) | **Offline verifier benchmark:** Zero C/FFI BN254 Optimal Ate pairing + depth-26/32 Poseidon Sparse Merkle Tree auditor (`svm/zk_state.blood`) |
| Proof-Carrying RPC (`BLOOD-PROOF` + `@bloodclient/verify`) | `< 3 ms` browser WebCrypto verify | Tier-1 L1 `block_id` 20B Merkle + Ed25519 leader seal proofs + Tier-2 SIMD-0215 `AccountsLtHash` signed receipts; fail-closed authority pinning |
| Parallel Sealevel & `BankHash` Replay (`svm/sealevel.blood`) | Bit-for-bit sequential parity in unit tests | **Implemented & unit-tested (not yet live on full mainnet):** `std.sys.Thread` conflict-DAG + 5 BankHash primitives + SIMD-0223 `bank_hash` + `SpecSlot` overlay |
| Blood Prop-AMM (`propamm/propamm.so`) | `76 CU` `update_quote` · `973` Net Own CU `swap` | **Measured in LiteSVM:** `6,704 B` sBPF v3 ELF (`40 B .rodata`, `0.018 SOL` rent), zero-cost linear witnesses (`0 CU`), `13 / 13` LiteSVM checks PASS |
| `blood-solana/` Linear-Type Exploit Museum | `8 / 8` exploits refused at compile time | **Verified on Blood 0.0.23:** `linear_not_consumed`, `privacy_violation`, `use_after_move`, `service_wiring`, `contract_violation_static`; `9,664 B` Vault ELF in LiteSVM |
| Blood CPMM AMM v2 (`amm/`, Knuth `div64`) | `3,497` own CU (`3,707` total) SPL->SPL | **Measured in LiteSVM (`amm/amm.sh bench`); pending mainnet upgrade:** `17,464 B` ELF, `-41.8%` own CU swap, `-48.8%` deposit own CU vs deployed mainnet v1 (`16,496 B`) |

## How a Block Enters the Client

![How a block gets in, in six steps. Shreds of 1,203 bytes come in from up to 400 nodes. 32 make a set, and pair by pair their hashes lead to one root. The leader signed that root. Each entry hashes the one before. Every signature of every transaction is checked. The next block names this one as its parent.](docs/images/block.png)

1. **Bootstrap & gossip (`node/hello.blood`, `node/client.blood`).** Queries a TCP entrypoint for shred version and external IP, then builds an 8,192-peer CRDS roster after verifying every record's Ed25519 signature.
2. **Turbine TVU & windowed P2P repair (`node/ledger.blood`, `node/repair.blood`, `node/helpers.blood`).** Receives unrequested mainnet shreds directly on `SOCKET_TVU` (`TVU_PORT` advertised via signed Gossip `PUSH` `ContactInfo`), recovers missing shreds via `GF(2^8)` RS 32+32 FEC, and fills remaining gaps across up to 400 RTT-scored peers under a bounded in-flight repair window (`WINDOW`).
3. **Leader resolution & Prophet schedule (`node/schedule.blood`, `state/src/schedule.rs`).** Derives epoch leader schedules via ChaCha20 directly from P2P snapshot `EpochStakes`, and verifies every FEC set's Merkle root signature against the resolved leader.
4. **Merkle, PoH & footer extraction (`node/shred.blood`, `node/block.blood`).** Rejects any single-bit tamper in shred payloads, chained FEC roots, PoH entry hashes, or strict transaction parsing, and extracts `BlockFooterV1.bank_hash` on live mainnet blocks.
5. **Ed25519 batch verification (`node/ed25519.blood`).** Verifies every transaction signature in pure Blood with `@inline(always)` field arithmetic (`~16 us` per signature).
6. **Indexing & state pipeline (`svm/`, `state/`).** Streams verified blocks over BTAP / `BSHM` v3 into `blood-state` (indexing blocks, signatures, fee histograms, explorer rings, and proof commitments in RocksDB) and into Blood SVM (`svm/`). Full `1.25B`-account mainnet transaction execution replay is still in progress (see [Current Scope & Honest Status](#current-scope--honest-status)).

See [docs/node.md](docs/node.md) for the wire-level breakdown.

## From Blood to sBPF v3 & Mainnet AMM Verification (v1 vs v2)

![From Blood to Solana, in drops drawn to scale. 693 lines of Blood, 28 KB, become 3.4 MB of LLVM code for Linux with blood build --emit ir. With Blood's runtime cut out, 387 KB are left. Solana's LLVM makes an sBPF v3 program of 16,496 bytes of it, on mainnet.](docs/images/amm.png)

Blood targets Linux x86_64/arm64, not Solana sBPF directly. [`amm/build.mjs`](amm/build.mjs) emits LLVM IR via `blood build --emit ir`, strips the host runtime, and compiles and links the remaining IR through Solana's LLVM/LLD toolchain into a deterministic sBPF v3 ELF.

### Deployed Mainnet v1 vs Current `main` (v2)

- **Deployed on mainnet (`PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm`):** Runs **AMM v1 (`16,496 B`, sha256 `2d8fd39d6eb755774ca98180323db0e28d1b66daf12a482078be8734f8de8bb9`)**, compiled from the pre-Wave-5 sources (bit-by-bit 128-bit division in `amm/wide.blood`, identical across public commits `af56e9a` through **`3085332`**, including `9e94779` which introduced `npm run amm verify`).
- **Current `main` (`amm/`):** Holds **AMM v2 (`17,464 B`)**, updated in commit `abfd9f6` with 2-step 32-bit Knuth Algorithm D `div64` in `amm/wide.blood` (`3,497` own / `3,707` total CU on SPL->SPL swap, `-41.8%` own CU; `-48.8%` deposit own CU). AMM v2 is verified in Blood unit tests and LiteSVM (`amm/amm.sh test`, `amm/amm.sh bench`) and is **pending mainnet program upgrade**.
- **Reproducible verification note:** Compiling current `main` produces the `17,464 B` v2 binary and will **not** match the deployed `16,496 B` v1 mainnet sha256 until the on-chain program is upgraded. To reproduce and verify the exact deployed mainnet v1 bytecode with Blood 0.0.23 and Solana platform tools v1.57, check out commit `3085332` first:

```sh
git checkout 3085332
RPC_URL=https://rpc.bloodclient.app npm run amm verify
```

<table>
  <tr>
    <td width="50%"><a href="https://screener.bloodclient.app"><img src="docs/images/screener.jpg" alt="Blood Screener live token feed"></a></td>
    <td width="50%"><img src="docs/images/coin.jpg" alt="Blood token terminal with chart, trades, and swap"></td>
  </tr>
  <tr>
    <td>Live DEX token discovery indexed from verified blocks</td>
    <td>Token terminal with chart, live trades, holder forensics, and direct QUIC / Jito swap routing</td>
  </tr>
</table>

## Proofs, `@bloodclient/verify` & Studio Security

### Proof-Carrying RPC (`BLOOD-PROOF`) & `@bloodclient/verify`

- **Explicit 3-tier honesty model:**
  - **Tier 1 (`L1_CRYPTOGRAPHIC_PROOF`):** Block, blockhash, and transaction proofs verified directly against Solana leader Ed25519 FEC root seals and 20-byte-truncated SHA-256 `block_id` Merkle branches (`SOLANA_MERKLE_SHREDS_NODE` / `SOLANA_MERKLE_SHREDS_LEAF`).
  - **Tier 2 (`FRAUD_PROVABLE_ATTESTATION`):** Raw L1 account reads (`getAccountInfo`, `getBalance`). Solana's SIMD-0215 `AccountsLtHash` is a flat 2,048-byte additive homomorphic lattice sum without sublinear `O(log N)` single-account inclusion proofs, so `blood-state` signs a non-repudiable Ed25519 receipt anchored to a Tier-1 block.
  - **Tier 3 (`ZK_COMPRESSION_PROOF`):** Light Protocol compressed account Merkle proofs verified against canonical BN254 Poseidon state roots and 128-byte Groth16 proofs.
- **Official pinned live attestation key:** **`5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm`** (production `rpc.bloodclient.app` Tier-2 Ed25519 receipt signer). Pin this exact Base58 public key in `options.trustedAttestationPubkeys` whenever verifying live Tier-2 account receipts:
  ```ts
  import { verifyBloodProof } from "@bloodclient/verify";

  const verdict = await verifyBloodProof(accountProof, {
    trustedLeaders,
    trustedAttestationPubkeys: ["5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm"],
  });
  ```
- **CSPRNG attestation key:** `blood-state` (`state/src/proof.rs`) loads its Tier-2 Ed25519 attestation signing seed from `BLOOD_PROOF_SIGNING_SEED` or a key file (`BLOOD_PROOF_SIGNER_KEY_FILE` / `/etc/bloodclient/proof-signer.key`), or generates a fresh 32-byte key from the OS CSPRNG (`OsRng`) persisted in RocksDB `CF_META["proof_signer_seed_v2"]` (with ephemeral `OsRng` fallback). It is **never** derived from a filesystem path or predictable constant.
- **Fail-closed authority pinning:** `@bloodclient/verify` (`verifyBloodProof(proof, options)`) is **fail-closed by default** and rejects unpinned signers with `UNTRUSTED_SIGNER` (`valid: false`, `trustLevel: "untrusted_rejected"`). Callers must pass `options.trustedLeaders` for Tier-1 L1 proofs and `options.trustedAttestationPubkeys` (e.g. `["5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm"]`) for Tier-2 account receipts. Passing `{ allowUntrustedSelfSigned: true }` is strictly for offline tamper demos/tests and always returns `trustLevel: "untrusted_self_signed"`.

### Blood Studio (`studio/`) Sandboxing & Amsterdam Deployment

- **Fail-closed Bubblewrap (`bwrap`) by default:** `studio/` enables `bwrap --unshare-all --unshare-net --die-with-parent --new-session` namespace isolation by default (`STUDIO_USE_BWRAP` defaults to enabled). If `/usr/bin/bwrap` is unavailable, `/check`, `/compile`, and `/run` fail closed with HTTP `503` (`SANDBOX_UNAVAILABLE`) unless local-dev opt-in `STUDIO_ALLOW_UNSANDBOXED_DEV=1` is explicitly configured (never enable in production).
- **Capability & resource limits:** Every compilation uses a generated locked manifest (`caps: []`), statically blocks host FFI / filesystem / network / process imports, enforces a 32 KB source limit, 128 KB HTTP body cap, per-IP rate limiting (`STUDIO_RATE_LIMIT_PER_MIN`, default `60`), 4 MB output cap, and 5-second hard timeouts with `kill_on_drop`, and executes compiled `.so` artifacts strictly inside Blood's sBPF v3 VM (`svm`) — never as native host binaries.
- **Production build & deployment (`studio.bloodclient.app` on Amsterdam):**
  ```sh
  # 1. Install bubblewrap, LLVM tools (llvm-link, opt), Blood 0.0.23, Solana platform-tools v1.57, and Blood SVM
  sudo apt-get install -y bubblewrap llvm
  cargo build --release --manifest-path studio/Cargo.toml
  # Release binary: studio/target/release/blood-studio
  ```
  - **Required environment variables (`blood-studio` service):** `STUDIO_BIND=127.0.0.1:4795`, `STUDIO_RATE_LIMIT_PER_MIN=60`, `HOME=/home/<service-user>`, `BLOOD_BIN=<path-to-blood-0.0.23>`, `LLVM_BIN=/usr/bin`, `SOLANA_LLVM_BIN=<path-to-solana-v1.57-llvm-bin>`, `SVM_BIN=<path-to-blood-svm-bin>`, `STUDIO_BWRAP_BIN=/usr/bin/bwrap`, `STUDIO_USE_BWRAP=1`, `RUST_LOG=info` (leave `STUDIO_ALLOW_UNSANDBOXED_DEV` unset).
  - **Systemd & reverse-proxy requirements:** Run `blood-studio` behind Caddy (`studio.bloodclient.app` -> `127.0.0.1:4795`) and set `STUDIO_COMPILER_URL=https://studio.bloodclient.app` on the `web/` deployment. Because `bwrap` creates unprivileged user/PID/net/mount namespaces inside the service, the systemd unit must **not** set `RestrictNamespaces=true` or block unprivileged user namespaces (on Ubuntu 24.04 with AppArmor userns restrictions, keep the system `bubblewrap` AppArmor profile active and do not set `NoNewPrivileges=true`). Verify live sandboxing with `GET https://studio.bloodclient.app/health` (`"mode": "live_sandboxed"`, `"sandboxed": true`).

## Build, Test & Run

### Prerequisites

- **Rust services (`state/`, `blood-edge/`, `studio/`):** Rust stable (`>= 1.89`), `clang`, `libclang-dev`, `cmake`, `pkg-config`, and `liburing-dev` (Linux `io_uring` support). `studio/` requires `bubblewrap` (`bwrap`) for default sandboxed execution.
- **Blood core (`node/`, `svm/`, `amm/`, `propamm/`, `blood-solana/`):** Linux (or Windows with Ubuntu in WSL), `rsync`, and Blood `0.0.23`:
  ```sh
  curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh
  sh install.sh --version 0.0.23
  ```
- **Web, verifier SDK & edge worker (`web/`, `packages/verify/`, `edge/`):** Node.js `24+`.
- **On-chain sBPF v3 builds (`amm/`, `propamm/`, `blood-solana/`):** LLVM and Solana platform tools v1.57 ([setup instructions](docs/amm.md#build-it-yourself)).

### CI Status

The GitHub Actions CI workflow definition currently lives at [`deploy/ci/ci.yml`](deploy/ci/ci.yml) rather than `.github/workflows/ci.yml` because pushing files under `.github/workflows/` requires a `workflow`-scoped GitHub token. Until it is promoted into `.github/workflows/ci.yml`, GitHub Actions checks are not running automatically on push; run the local test commands below to verify every subsystem.

### Local Test Suites

```sh
# Rust Level 3 NVMe state engine, 74-method RPC & Yellowstone gRPC (219 tests)
cargo test --manifest-path state/Cargo.toml

# Rust standalone Push-Edge & regional write-relay (36 tests: 26 unit + 10 integration)
cargo test --manifest-path blood-edge/Cargo.toml

# Rust sandboxed Blood -> sBPF v3 Studio compiler microservice (15 tests)
cargo test --manifest-path studio/Cargo.toml

# Cloudflare Anycast Edge Worker (16 tests, zero npm install required on Node 24)
npm --prefix edge test

# Zero-dependency @bloodclient/verify WebCrypto proof verifier SDK (10 tests)
node --test packages/verify/verify.test.ts

# Web typecheck, docs source-sync check, and unit/integration suite (512 tests)
npm --prefix web ci
node web/src/lib/docs/check.mjs
(cd web && npx next typegen && npx tsc --noEmit)
npm --prefix web test

# Blood P2P node verifier, GF(2^8) RS FEC, Verify Tiles & BLS12-381 Votor (213 tests, requires Blood 0.0.23)
bash node/blood.sh test

# Blood sBPF VM, Parallel Sealevel, BankHash primitives, Groth16 & precompiles (225 tests, requires Blood 0.0.23)
bash svm/blood.sh test

# Firedancer protosol conformance harness (62/62 golden vectors + 6 harness tests)
node svm/conformance/runner.mjs
node --test svm/conformance/conformance.test.mjs

# Blood AMM v2 formulas (6 Blood tests), LiteSVM program suite (21 tests) & CU benchmark (requires Blood 0.0.23 + Solana LLVM)
npm run amm test
bash amm/amm.sh bench

# Blood Prop-AMM (5 Blood unit/fuzz tests + 13 LiteSVM security/functional checks)
bash propamm/propamm.sh test

# blood-solana linear-type SDK (5 Blood tests + 8/8 compile-time exploit refusals + Vault sBPF v3 build)
node blood-solana/verify-exploits.mjs

# Reproduce and sha256-verify deployed mainnet AMM v1 (16,496 B; must check out pre-Wave-5 commit 3085332)
git checkout 3085332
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

## Current Scope & Honest Status

Blood Client is live in production for independent P2P block verification, 74-method NVMe JSON-RPC 2.0, Yellowstone Dragon's Mouth gRPC (`https://grpc.bloodclient.app:443`), ShredStream (`https://shreds.bloodclient.app:443`), WebSocket streaming, sandboxed Blood Studio compilation (`https://studio.bloodclient.app`), Prophet ChaCha20 leader schedules, and direct QUIC / Jito / BAM transaction submission. It is **not** yet a full mainnet state-replaying RPC or a live mainnet voting validator.

### Live on Mainnet vs Implemented vs Not Yet Live

| Layer | Live on Mainnet | Implemented & Unit / LiteSVM Tested | Not Yet Live on Mainnet |
| --- | --- | --- | --- |
| **Block & Shred Ingest** | P2P gossip + signed `PUSH`, live Layer-2 Turbine `SOCKET_TVU` shred ingress + `GF(2^8)` RS 32+32 FEC + windowed repair, Merkle/PoH/Ed25519 verification, 4-thread Verify Tiles, `BlockFooterV1.bank_hash` extraction, `BSHM` v3 SPMC ring | Unstaked Layer-2 Turbine ingest verified live on mainnet | Stake-weighted Layer-0/1 Turbine retransmit participation |
| **Execution, BankHash & Speculative** | Verified block/tx metadata indexing, snapshot account serving, fee & tip oracles, targeted DEX/market tracking | All 5 BankHash consensus primitives, deterministic Parallel Sealevel Conflict-DAG (`svm/sealevel.blood`), SIMD-0223 `bank_hash`, reversible `SpecSlot` overlay, pure-Blood x86_64 JIT, `libblood_svm.so` | Continuous full `1.25B`-account mainnet transaction execution replay and live per-slot mainnet `bankHashMatch: true` consensus verification |
| **RPC, Proofs & Zero Outside Services** | 74-method NVMe JSON-RPC 2.0, Yellowstone gRPC, ShredStream, Tier-1 L1 block/tx proofs with shred-leaf Merkle branches & Tier-2 V2 CSPRNG-signed receipts (pinned key `5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm`), direct QUIC/Jito/BAM writes | Fail-closed `@bloodclient/verify` WebCrypto SDK, Light Protocol BN254 Groth16 + Poseidon SMT auditor | Unexecuted transactions are **never** reported as verified `err: null`, and stale or unverified local accounts are **never** returned as authoritative; where full mainnet execution/state is not yet verified, the RPC returns explicit `-32016` / `unknown` errors rather than falling back to outside providers |
| **On-Chain Programs & Compiler** | Blood AMM **v1 (`16,496 B`)** at `PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm`; live `bwrap`-sandboxed Blood Studio (`https://studio.bloodclient.app`) | Blood AMM **v2 (`17,464 B`, Knuth `div64`)**, Blood Prop-AMM (`6,704 B`), `blood-solana` 8/8 exploit SDK | Mainnet program upgrade from AMM v1 to AMM v2; mainnet deployment of Prop-AMM |
| **Consensus / Alpenglow** | — | Pure-Blood BLS12-381 (RFC 9380 J.10.1), Votor 5-cert verifier, Shadow-Rotor PS-P simulator | Live mainnet Tower/Votor validator voting |

### Known Limitations & Security Notes

- **Execution replay & zero outside services:** Blood Client uses zero outside services in production RPC, explorer, screener, or swap serving (the only external network endpoints are Solana cluster gossip entrypoints in `node/hello.blood` and explicit user-initiated external RPC comparisons in `/race` and the RPC speed benchmark). `blood-state` natively verifies block proofs, shreds, PoH entries, and Ed25519 signatures, while full arbitrary-program mainnet transaction execution replay is still in progress. Unexecuted transactions are never marked as verified `err: null` (and unexecuted shred notifications never emit fabricated execution logs), and wherever full mainnet execution or fresh state is not yet verified locally, the RPC returns an explicit JSON-RPC `-32016` / `unknown` error rather than serving stale accounts or falling back to external providers.
- **Cold historical queries & compressed NFTs:** Historical blocks outside the active NVMe retention window and Bubblegum compressed NFT proofs are not served locally.
- **Swap routing:** Native routing covers Blood AMM, pump.fun, PumpSwap, Raydium (v4, CPMM, CLMM, LaunchLab), and Meteora (DAMM v2, DLMM, DBC) with 1-hop and 2-hop SOL/USDC paths with zero external aggregator fallbacks, without parallel split-routing across multiple pools in a single leg yet.
- **Audit & compiler maturity:** No independent third-party security audit of `amm/`, `propamm/`, or `blood-solana/` has been conducted, and the mainnet AMM upgrade authority remains active. Blood `0.0.23` is pre-alpha software. Review [SECURITY.md](SECURITY.md) before interacting with mainnet funds.

## Documentation

| Document | Topic |
| --- | --- |
| [docs/node.md](docs/node.md) | Wire-level P2P gossip, repair, Merkle shreds, PoH, and QUIC courier |
| [docs/amm.md](docs/amm.md) | AMM instructions, 128-bit curve math, and mainnet sha256 verification |
| [docs/notes.md](docs/notes.md) | Production mainnet lessons and Blood 0.0.23 engineering notes |
| [docs/site.md](docs/site.md) | Web terminal, screener, explorer, and RPC workbench architecture |
| [blood-edge/README.md](blood-edge/README.md) | Standalone Rust Push-Edge mirror and regional Jito/Prophet write-relay |
| [packages/verify/README.md](packages/verify/README.md) | Zero-dependency `@bloodclient/verify` WebCrypto proof verifier SDK |
| [studio/README.md](studio/README.md) | Sandboxed Blood -> sBPF v3 compiler microservice |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contribution guidelines |
| [SECURITY.md](SECURITY.md) | Vulnerability disclosure policy |

## License

The source code is licensed under the [MIT License](LICENSE). The Blood Client name and logo are not covered by the MIT license.

Built with [Blood](https://github.com/anomalyco/blood) by Anomaly. Thanks to [arihantbansal/blood-token](https://github.com/arihantbansal/blood-token) for pioneering the Blood LLVM IR to Solana sBPF compilation path.
