// The technical roadmap: nine core milestones along the pixel vein, headline engineering metrics,
// and the four-phase architectural breakdown from P2P networking to full consensus.
import { CLEAR, type Field, mix, noise } from "./pixels";

export interface RoadStep {
  name: string;
  says: string;
  done: boolean;
}

export type RoadmapStatus = "shipped" | "active" | "next";

export type RoadmapMetricTone = "bone" | "up" | "accent";

export interface RoadmapMetric {
  label: string;
  value: string;
  sub: string;
  tone: RoadmapMetricTone;
}

export interface RoadmapLink {
  label: string;
  href: string;
  kind: "docs" | "live";
}

export interface RoadmapDeliverable {
  id: string;
  title: string;
  status: RoadmapStatus;
  summary: string;
  specs: readonly string[];
  subsystems: readonly string[];
  links: readonly RoadmapLink[];
}

export interface RoadmapPhase {
  id: string;
  code: string;
  title: string;
  status: RoadmapStatus;
  summary: string;
  deliverables: readonly RoadmapDeliverable[];
}

export const STEPS: RoadStep[] = [
  {
    name: "Gossip",
    says: "Self-bootstrapping CRDS discovery, Ed25519 signature verification, and 8,192-peer roster.",
    done: true,
  },
  {
    name: "Shred Verify",
    says: "Merkle proofs, pure-Blood GF(2^8) RS FEC, multi-core Verify Tiles, SIMD-0385 v1 (0x81, 4,096B), BlockFooterV1.bank_hash, and /dev/shm BSHM v3 SPMC ring.",
    done: true,
  },
  {
    name: "Blood AMM",
    says: "Constant-product pool program compiled from Blood directly to Solana sBPF v3.",
    done: true,
  },
  {
    name: "QUIC Write",
    says: "Zero-dependency TLS 1.3 / QUIC streams with LEADS_NS=2s 4-slot lock, parallel tpu_forwards_quic, and Blood Turbo dual-rail racing.",
    done: true,
  },
  {
    name: "L3 NVMe State",
    says: "Blood sBPF runtime + Dual-CCD Ryzen 9 7950X 60 GiB DDR5 NVMe index (48 GiB HyperClockCache, 6 GiB HotAccountCache, 1M MintDecimals, OwnerTokenIndex).",
    done: true,
  },
  {
    name: "RPC + Geyser",
    says: "70+ native Rust JSON-RPC methods live at https://rpc.bloodclient.app (0.01–0.04 ms hot, 0.37 ms 500-token whale, finalized commitment, non-truncating GPAv2, getTokenLargestAccounts, getTipFloor, per-IP rate limits, zstd, GET /v1/*, BTAP v2 early WS, multiplexed bloodStateSubscribe) + Wave B blood-edge/ Push-Edge.",
    done: true,
  },
  {
    name: "Jito + Forensics",
    says: "AMS→FRA H2 Jito + BAM Direct Bundle Ingest, zero-hop TipFloorOracle, Blood Turbo auto-tip select! racing, 1-click MEV Shield, and Blood-first cluster X-Ray.",
    done: true,
  },
  {
    name: "gRPC & Indexes",
    says: "Wave 3 shipped: live Yellowstone Dragon's Mouth gRPC at https://grpc.bloodclient.app:443, RocksDB GPAv2 + getTokenLargestAccounts secondary indexes, Jito BAM DBI, and TipFloorOracle (shred ingress currently repair-driven on unstaked nodes; staked Turbine next).",
    done: true,
  },
  {
    name: "Turbine, Replay & Vote",
    says: "Wave 4 primitives built & tested (Firedancer protosol 62/62 + 4/4 official .fix conformance, 2026 crypto syscalls & precompiles, pure-Blood BLS12-381 RFC 9380 + Alpenglow Votor verifier); staked Turbine reception, full mainnet 1.25B-account BankHash replay, and live Tower/Votor voting next.",
    done: false,
  },
];

export const ROADMAP_METRICS: readonly RoadmapMetric[] = [
  {
    label: "Core Milestones Live",
    value: "8 / 9",
    sub: "gRPC & 70+ RPC live · Staked Turbine & full replay next",
    tone: "up",
  },
  {
    label: "Blood RPC + gRPC",
    value: "70+ Rust · 7 WS · gRPC",
    sub: "rpc.bloodclient.app · grpc.bloodclient.app:443",
    tone: "accent",
  },
  {
    label: "DDR5 + NVMe State",
    value: "60 GiB · Snapshot NVMe",
    sub: "48 GiB HyperClockCache + 6 GiB HotAccountCache",
    tone: "bone",
  },
  {
    label: "Firedancer Protosol",
    value: "62 / 62 · 100%",
    sub: "4/4 official .fix + 16,675/16,675 LiteSVM parity",
    tone: "up",
  },
  {
    label: "Amsterdam Jito / BAM",
    value: "3.62 ms",
    sub: "AMS→FRA H2 + BAM DBI + 0-hop TipFloorOracle",
    tone: "bone",
  },
];

export const ROADMAP_PHASES: readonly RoadmapPhase[] = [
  {
    id: "phase-01",
    code: "Phase 01",
    title: "Core P2P Client & Direct Execution",
    status: "shipped",
    summary:
      "Zero-dependency Blood networking, cryptographic shred verification, native Blood-to-sBPF program compilation, and direct QUIC leader submission.",
    deliverables: [
      {
        id: "gossip-crds",
        title: "Gossip CRDS & NAT Traversal",
        status: "shipped",
        summary:
          "Self-bootstrapping TCP entrypoint handshake, Ed25519-verified CRDS pull/push tables, Bloom filter partitioning, and an 8,192-peer live roster operating behind NAT with no open inbound ports.",
        specs: ["8,192-peer CRDS table", "Strict Ed25519 sieve", "NAT-safe four-socket loop"],
        subsystems: ["node/hello.blood", "node/client.blood", "node/filter.blood"],
        links: [
          { label: "Docs: Gossip", href: "/docs/gossip", kind: "docs" },
          { label: "Live Nodes", href: "/nodes", kind: "live" },
        ],
      },
      {
        id: "repair-shreds",
        title: "Repair, Wave 1 Wire v1 & Wave 2 FEC / Verify Tiles / BSHM v3 (Shipped)",
        status: "shipped",
        summary:
          "Windowed repair orchestration across 400 scored peers with per-shred SHA-256 Merkle proofs, pure-Blood GF(2^8) Reed-Solomon FEC recovery (poly 0x11d, up to 32 data + 32 coding shreds), multi-core Ed25519 Verify Tiles (<1.5 ms block close), SIMD-0385 Transaction v1 (0x81, up to 4,096B) + BlockFooterV1.bank_hash parsing, and zero-copy /dev/shm BSHM v3 SPMC seqlock streaming (64 MiB dcache, <50 us IPC to blood-state and svm).",
        specs: [
          "GF(2^8) RS FEC (0x11d) + multi-core Verify Tiles",
          "SIMD-0385 v1 (0x81, 4,096B) + BlockFooterV1.bank_hash",
          "/dev/shm BSHM v3 SPMC ring (<50 us IPC)",
        ],
        subsystems: [
          "node/fec.blood",
          "node/verify_pool.blood",
          "node/shm_ring.blood",
          "node/shred.blood",
          "node/block.blood",
          "state/src/shm_tap.rs",
        ],
        links: [
          { label: "Docs: Shreds", href: "/docs/shreds", kind: "docs" },
          { label: "Live Verify", href: "/verify", kind: "live" },
        ],
      },
      {
        id: "blood-amm",
        title: "Blood-to-sBPF Constant-Product AMM",
        status: "shipped",
        summary:
          "Constant-product liquidity pool program compiled from Blood LLVM IR through Solana clang/lld directly into Solana sBPF v3 bytecode with 128-bit integer math and strict Token-2022 extension guards.",
        specs: ["Blood IR -> sBPF v3 ELF", "216-byte pool state", "128-bit curve arithmetic"],
        subsystems: ["amm/pool.blood", "amm/curve.blood", "amm/build.mjs"],
        links: [
          { label: "Docs: Blood to sBPF", href: "/docs/sbpf", kind: "docs" },
          { label: "Pools", href: "/pools", kind: "live" },
        ],
      },
      {
        id: "quic-leader",
        title: "Direct QUIC Leader Delivery",
        status: "shipped",
        summary:
          "Zero-dependency TLS 1.3 and QUIC stream transport backed by Prophet 0.00ms ChaCha20 schedule verification from P2P manifest EpochStakes, with T..T+3 QUIC pre-warming, LEADS_NS = 2s full 4-slot lock, parallel tpu_forwards_quic fan-out, Tap.confirm_from_lane early block emit, and non-blocking HTTP/1.1 keep-alive.",
        specs: [
          "Native TLS 1.3 + QUIC",
          "Prophet 0.00ms ChaCha20 schedule",
          "P2P manifest EpochStakes",
          "T..T+3 QUIC pre-warming & LEADS_NS=2s",
          "Parallel tpu_forwards_quic & early emit",
        ],
        subsystems: [
          "node/quic.blood",
          "node/courier.blood",
          "node/handshake.blood",
          "node/schedule.blood",
          "state/src/schedule.rs",
          "state/src/manifest.rs",
        ],
        links: [
          { label: "Docs: Direct QUIC", href: "/docs/quic", kind: "docs" },
          { label: "Swap", href: "/", kind: "live" },
        ],
      },
    ],
  },
  {
    id: "phase-02",
    code: "Phase 02",
    title: "Local State, Blood RPC & MEV Infrastructure",
    status: "shipped",
    summary:
      "In-process sBPF execution, Level 3 RocksDB NVMe state indexing, 44-method native Rust JSON-RPC + Geyser push streams, zero-copy BSHM v3 IPC, and sub-4 ms Amsterdam Jito bundle execution.",
    deliverables: [
      {
        id: "blood-sbpf-runtime",
        title: "Pure-Blood sBPF Runtime, LtHash & Local Simulation",
        status: "shipped",
        summary:
          "In-process sBPF virtual machine implementing Solana syscall dispatch, compute-unit metering, Wave 1 LtHash lattice primitives (svm/lthash.blood), zero-copy BSHM v3 shared-memory ingestion (svm/shm_reader.blood), and deterministic local transaction simulation against verified venue state (falling back externally for unexecuted accounts).",
        specs: [
          "In-process sBPF VM + CU metering",
          "svm/lthash.blood + BSHM v3 reader",
          "Blood-first local simulation",
        ],
        subsystems: [
          "svm/machine.blood",
          "svm/syscalls.blood",
          "svm/lthash.blood",
          "svm/shm_reader.blood",
        ],
        links: [{ label: "Docs: SVM & State", href: "/docs/svm-state", kind: "docs" }],
      },
      {
        id: "l3-nvme-state",
        title: "Level 3 Snapshot-Bootstrapped RocksDB NVMe & 60 GiB DDR5 Cache",
        status: "shipped",
        summary:
          "Snapshot AppendVec ingestion paired with live verified-block indexing for executed venues on dual-CCD Ryzen 9 7950X isolation under a bounded 2 GiB WAL cap, accelerated by 60 GiB DDR5 RAM (48 GiB RocksDB HyperClockCache + 6 GiB 64-shard HotAccountCache + 1M MintDecimalsCache + OwnerTokenIndex), Rayon QD=16 batched_multi_get_cf_opt, and zero-DOM streaming JSON + in-Rust zstd (500-token whale warm in 0.37 ms). Unexecuted cold account mutations fall back cleanly rather than claiming full mainnet BankHash replay.",
        specs: [
          "Snapshot AppendVec NVMe + live venue index",
          "60 GiB DDR5 (48 GiB HyperClockCache + 6 GiB HotAccountCache)",
          "1M MintDecimals + OwnerTokenIndex",
          "Zero-DOM JSON + zstd (0.37 ms whale)",
        ],
        subsystems: ["state/src/db.rs", "state/src/appendvec.rs", "state/src/snapshot.rs"],
        links: [
          { label: "Docs: SVM & State", href: "/docs/svm-state", kind: "docs" },
          { label: "Explorer", href: "/explorer", kind: "live" },
        ],
      },
      {
        id: "blood-rpc-geyser",
        title: "Wave A + Waves 1–3 Blood RPC 2.0 (70+ Methods), Yellowstone gRPC & BTAP v2 (Shipped)",
        status: "shipped",
        summary:
          "Live on Amsterdam bare-metal NVMe at https://rpc.bloodclient.app (state/src/rpc.rs), wss://rpc.bloodclient.app/ws (state/src/ws.rs), and https://grpc.bloodclient.app:443 (state/src/grpc.rs) behind Caddy HTTP/3 QUIC + HTTP/2 h2c (BBR + fq + initcwnd 32): 70+ native Rust Solana JSON-RPC methods with finalized commitment support, per-IP rate limiting (429 / -32005), non-truncating getProgramAccounts (-32005 -> getProgramAccountsV2 cursor pagination), getTokenLargestAccounts, zero-hop TipFloorOracle (getTipFloor & GET /v1/tip-floor), honest execution-status & balance semantics (no fake err: null or stale balances), 100-item batches / 2 MiB body cap, real getBlock(full) NVMe tx hydration, zero-hop FeeOracle, shred-level BTAP v2 (?early=1 -> processed WS commitment), multiplexed JSON-RPC + bloodStateSubscribe, idempotent GET /v1/* + GET /rpc?m=..., and zero-preflight text/plain browser RPC.",
        specs: [
          "70+ native Rust RPCs · 100-item batch / 2 MiB",
          "Yellowstone gRPC live at grpc.bloodclient.app:443",
          "Non-truncating GPAv2 + Top-20 + TipFloorOracle",
          "Multiplexed WS RPC + bloodStateSubscribe + GET /v1/*",
        ],
        subsystems: ["state/src/rpc.rs", "state/src/grpc.rs", "state/src/ws.rs", "web/src/lib/blood-socket.ts", "edge/"],
        links: [
          { label: "Docs: RPC API", href: "/docs/rpc-api", kind: "docs" },
          { label: "Live Blood RPC", href: "/rpc", kind: "live" },
        ],
      },
      {
        id: "jito-mev-shield",
        title: "Jito Block Engine Relay, Blood Turbo & 1-Click MEV Shield",
        status: "shipped",
        summary:
          "3.62 ms Amsterdam -> Frankfurt proximity-pinned Jito Relay over persistent HTTP/2 keep-alive, Blood Turbo automatic Jito-tip detection with tokio::select! first-ACK dual-rail QUIC + Jito racing, sequential 1–5 transaction simulateBundle dry-runs on Blood sBPF + NVMe, and bundleOnly: true zero-mempool-leak protection.",
        specs: [
          "AMS→FRA H2 keep-alive Jito relay",
          "Blood Turbo auto-tip select! racing",
          "1–5 tx sequential simulateBundle",
          "bundleOnly: true & local dry-run",
        ],
        subsystems: ["state/src/jito.rs", "web/src/lib/mev-shield.ts", "web/src/app/api/send/route.ts"],
        links: [
          { label: "Docs: Jito & MEV", href: "/docs/jito-mev", kind: "docs" },
          { label: "Live Blood RPC", href: "/rpc", kind: "live" },
        ],
      },
    ],
  },
  {
    id: "phase-03",
    code: "Phase 03",
    title: "Blood-First Market Intelligence & Terminal",
    status: "shipped",
    summary:
      "Real-time token discovery, OHLCV candles, cluster forensics, wallet X-Ray analytics, and head-to-head RPC benchmarking backed primarily by verified local blocks and NVMe state, falling back externally only for pre-boot metadata or unexecuted state.",
    deliverables: [
      {
        id: "zero-jupiter-screener",
        title: "Blood-First Screener, Candles & Token Search",
        status: "shipped",
        summary:
          "Live DEX pair indexing, multi-interval OHLCV candle synthesis, and sub-millisecond token search backed first by verified local blocks (attested with X-Blood-Jupiter-Calls: 0 on local hits, with pre-boot metadata/search fallback only on cold misses).",
        specs: ["X-Blood-Jupiter-Calls: 0 on local hits", "Local OHLCV candle engine", "Instant mint + symbol search"],
        subsystems: ["web/src/app/api/candles/[mint]/route.ts", "web/src/app/api/tokens/search/route.ts"],
        links: [
          { label: "Docs: Forensics", href: "/docs/forensics", kind: "docs" },
          { label: "Live Screener", href: "/screener", kind: "live" },
        ],
      },
      {
        id: "forensics-clustering",
        title: "On-Chain Forensics, Bundle Clustering & Spoof Unmasking",
        status: "shipped",
        summary:
          "Multi-hop funding ancestry traversal, block-0 and stealth sniper cluster graph construction, deployer provenance tracking, and terminal spoof-mask detection computed first on local Blood SVM & NVMe state (with upstream fallback only when local history misses).",
        specs: ["Multi-hop funder ancestry", "Block-0 & stealth clusters", "Terminal mask unmasking"],
        subsystems: ["svm/funder.blood", "svm/origin.blood", "web/src/lib/forensics-read.ts"],
        links: [
          { label: "Docs: Forensics", href: "/docs/forensics", kind: "docs" },
          { label: "Explorer", href: "/explorer", kind: "live" },
        ],
      },
      {
        id: "wallet-xray-benchmark",
        title: "Blood-First Wallet X-Ray, Live Tracker Dock & Direct RPC Benchmark",
        status: "shipped",
        summary:
          "Instant portfolio inspection and realized PnL breakdown (falling back externally only for stale or unexecuted balances), wss://rpc.bloodclient.app/ws Geyser-backed live wallet alert dock, and reproducible browser-to-bare-metal RPC latency benchmark hitting https://rpc.bloodclient.app direct Rust JSON-RPC 2.0 (state/src/rpc.rs) with live server compute and automatic Anycast Edge PoP telemetry.",
        specs: [
          "Blood-first wallet X-Ray",
          "wss://rpc.bloodclient.app/ws tracker dock",
          "Direct https://rpc.bloodclient.app benchmark",
          "Live server & Anycast Edge PoP telemetry",
        ],
        subsystems: [
          "state/src/rpc.rs",
          "web/src/components/WalletXRayDrawer.tsx",
          "web/src/components/rpc/RpcBenchmark.tsx",
        ],
        links: [
          { label: "Live Benchmark", href: "/rpc", kind: "live" },
          { label: "Explorer", href: "/explorer", kind: "live" },
        ],
      },
    ],
  },
  {
    id: "phase-04",
    code: "Phase 04",
    title: "Wave 3–4 Streaming, Conformance, Alpenglow & Global Edge",
    status: "active",
    summary:
      "Wave 3 Yellowstone Dragon's Mouth gRPC, GPAv2 + getTokenLargestAccounts indexes, Jito BAM DBI, and TipFloorOracle are live in Amsterdam; GF(2^8) RS FEC + 4-thread Verify Tiles + BSHM v3 run live while staked Turbine tree reception, full mainnet 1.25B-account BankHash replay, and live Tower/Votor voting remain active engineering milestones.",
    deliverables: [
      {
        id: "wave3-yellowstone-gpav2-bexe",
        title: "Wave 3: Yellowstone Dragon's Mouth gRPC, GPAv2 Indexes, TipFloorOracle & Jito BAM DBI (Shipped)",
        status: "shipped",
        summary:
          "Live native HTTP/2 h2c Yellowstone Dragon's Mouth gRPC (tonic/prost, zero protoc) at https://grpc.bloodclient.app:443 (Caddy TLS -> /run/bloodclient/grpc.sock) serving bidi Subscribe + unary GetSlot/Ping/GetLatestBlockhash/GetBlockHeight/IsBlockhashValid/GetVersion, backed by RocksDB secondary indexes CF_PROGRAM_ACCOUNTS (non-truncating getProgramAccounts & GPAv2 cursor pagination) and CF_MINT_HOLDERS (O(20) getTokenLargestAccounts), Jito BAM Direct Bundle Ingest parallel fanout (amsterdam.mainnet.bam.jito.wtf), and zero-hop in-process TipFloorOracle (getTipFloor + GET /v1/tip-floor).",
        specs: [
          "Live https://grpc.bloodclient.app:443 (Yellowstone gRPC)",
          "CF_PROGRAM_ACCOUNTS GPAv2 + CF_MINT_HOLDERS top-20",
          "Jito BAM DBI fanout + 0-hop TipFloorOracle",
          "Online POST /state/backfill-indexes zero-downtime sync",
        ],
        subsystems: ["deploy/caddy/Caddyfile.grpc", "state/src/grpc.rs", "state/src/db.rs", "state/src/jito.rs"],
        links: [
          { label: "Docs: RPC API", href: "/docs/rpc-api", kind: "docs" },
          { label: "Live Blood RPC", href: "/rpc", kind: "live" },
        ],
      },
      {
        id: "native-turbine",
        title: "Wave 2–3: GF(2^8) RS FEC, 4-Tile Verify & Staked Turbine Reception (Active)",
        status: "active",
        summary:
          "Pure-Blood GF(2^8) (poly 0x11d) Reed-Solomon 32+32 coding-shred erasure recovery, 4-thread mid-slot Ed25519 Verify Tiles, and zero-copy /dev/shm BSHM v3 SPMC streaming run live on Amsterdam bare metal (0 external RPC in node/). The TVU UDP socket (TVU_PORT=8002) and CRDS advertisement are wired, while live mainnet Turbine tree reception requires delegated validator stake (unstaked nodes currently ingest blocks via P2P repair).",
        specs: [
          "GF(2^8) RS 32+32 FEC + 4-thread Verify Tiles live",
          "/dev/shm BSHM v3 SPMC ring (<50 us IPC)",
          "TVU_PORT=8002 wired · staked Turbine tree reception next",
        ],
        subsystems: ["node/fec.blood", "node/verify_pool.blood", "node/shm_ring.blood", "node/contact.blood"],
        links: [{ label: "Foundation: Repair", href: "/docs/repair", kind: "docs" }],
      },
      {
        id: "bankhash-lthash-replay",
        title: "Wave 4: Firedancer Protosol Conformance (62/62) & Full Mainnet BankHash Replay (Active)",
        status: "active",
        summary:
          "Zero-dependency Firedancer protosol conformance harness (svm/conformance/) passes 62/62 golden vectors and 4/4 live official firedancer-io/test-vectors .fix fixtures bit-for-bit across ELF loading, VM validation, interpreter, and syscalls — joined by pure-Blood 2026 syscalls (sol_secp256k1_recover, sol_poseidon 12 widths, sol_alt_bn128 pairing/compression, sol_get_epoch_stake), native Ed25519/Secp256k1/Secp256r1 (SIMD-0075) precompiles, native BPFLoaderUpgradeable, and strict ALT checks. Continuous full-mainnet 1.25B-account BankHash/LtHash consensus root replay is NOT yet live and remains actively in progress.",
        specs: [
          "Firedancer protosol: 62/62 golden + 4/4 official .fix",
          "secp256k1_recover, Poseidon, BN254 alt_bn128, Secp256r1",
          "Full 1.25B-account mainnet BankHash replay in progress",
        ],
        subsystems: ["svm/conformance/", "svm/crypto_ext.blood", "svm/precompiles.blood", "svm/lthash.blood"],
        links: [{ label: "Foundation: SVM & State", href: "/docs/svm-state", kind: "docs" }],
      },
      {
        id: "validator-consensus-voting",
        title: "Wave 4: Pure-Blood BLS12-381 & Alpenglow Votor (SIMD-0326) Consensus (Active)",
        status: "active",
        summary:
          "Pure-Blood 1,685-LOC BLS12-381 optimal Ate pairing and hash-to-curve library (bit-for-bit verified against all 3 official RFC 9380 Appendix J.10.1 test vectors) plus Alpenglow Votor Notarization, FastFinalization (80%), SlowFinalization (60%+60%), and Skip certificate verifier (node/bls12381.blood, node/votor.blood, 186/186 node tests passing); live mainnet fork-choice voting remains next.",
        specs: [
          "Pure-Blood BLS12-381 (RFC 9380 Appendix J.10.1 match)",
          "Alpenglow Votor 80% / 60%+60% / Skip cert verifier",
          "Live mainnet voting loop next",
        ],
        subsystems: ["node/bls12381.blood", "node/votor.blood", "node/votor_tests.blood"],
        links: [{ label: "Foundation: Direct QUIC", href: "/docs/quic", kind: "docs" }],
      },
      {
        id: "multi-region-nvme-rpc",
        title: "Wave B Push-Edge, Regional Write-Relay & Multi-Region POPs",
        status: "active",
        summary:
          "Standalone Rust blood-edge/ Push-Edge and Regional Write-Relay (deploy/edge/ templates ready for multi-region POP deployment across US-East, Tokyo, Frankfurt, and Singapore): subscribes to Amsterdam's persistent bloodStateSubscribe + dynamic accountSubscribe stream for 0.005 ms local compute with zero single-user cache misses, enforces 2.5 s post-write read-your-writes consistency bypass, and races regional Jito Block Engines against Amsterdam Blood Prophet QUIC alongside optional edge/ Anycast routing and future multi-region NVMe replicas.",
        specs: [
          "blood-edge/ 0.005 ms regional compute",
          "bloodStateSubscribe + dynamic accountSubscribe",
          "2.5 s post-write read-your-writes bypass",
          "Regional Jito vs AMS Blood Prophet QUIC race",
        ],
        subsystems: ["blood-edge/", "deploy/edge/", "state/src/ws.rs", "edge/"],
        links: [
          { label: "Docs: RPC API", href: "/docs/rpc-api", kind: "docs" },
          { label: "Current Blood RPC", href: "/rpc", kind: "live" },
        ],
      },
      {
        id: "autonomous-terminal-execution",
        title: "Autonomous Terminal Execution",
        status: "next",
        summary:
          "On-chain limit orders, take-profit and stop-loss triggers, and multi-wallet copy-trade execution backed by local QUIC fan-out and Jito bundleOnly protection.",
        specs: ["Limit orders + TP/SL triggers", "Multi-wallet copy-trade engine", "QUIC + Jito bundleOnly routing"],
        subsystems: ["web/trade + state/jito.rs"],
        links: [{ label: "Foundation: Jito & MEV", href: "/docs/jito-mev", kind: "docs" }],
      },
    ],
  },
];

/** Half of the vein's thickness and of a station's, in pixels. */
const HALF = 4;
const BEAD = 8;
/** Blood cells: how far apart they are, and how many pixels they move in a second. */
const GAP = 13;
const SPEED = 10;
const CHECK = ["......#", ".....##", "#...##.", "##.##..", ".###...", "..#...."];

/** Paints the vein into the middle of `field`, down where that is higher than wide, with a station at each of the places. */
export function paintRoad(field: Field, seconds: number, stations: number[]) {
  const down = field.height > field.width;
  const [long, mid] = down ? [field.height, field.width >> 1] : [field.width, field.height >> 1];
  const dot = (u: number, v: number, ink: number) => (down ? field.dot(mid + v, u, ink) : field.dot(u, mid + v, ink));
  const done = STEPS.filter((step) => step.done).length;
  const now = seconds % 1.3;
  const beat = Math.exp(-(((now - 0.15) / 0.08) ** 2)) + 0.6 * Math.exp(-(((now - 0.42) / 0.09) ** 2));
  const front =
    done <= 0
      ? (stations[0] ?? 0)
      : done >= stations.length
        ? long
        : (stations[done - 1] + stations[done]) / 2 + 3 * beat;

  for (let u = 0; u < long; u++) {
    for (let v = -HALF; v <= HALF; v++) {
      const rest = front - (v * v) / 5 - u;
      if (Math.abs(v) === HALF) dot(u, v, u < front ? 6 : 5);
      else dot(u, v, rest <= 0 ? 2 : rest < 1.5 ? 10 : v === 1 - HALF ? 9 : mix(8.3 - (v + HALF) * 0.22, u, v + HALF));
    }
  }
  for (let n = Math.floor((-seconds * SPEED) / GAP) - 1; n * GAP + seconds * SPEED < front - 6; n++) {
    const [u, v] = [Math.floor(n * GAP + seconds * SPEED + noise(n) * 6), Math.floor(noise(n + 5000) * 4) - 2];
    if (u < front - 6) for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) dot(u + i, v + j, 11);
  }

  stations.forEach((at, i) => {
    const [x, y] = down ? [mid, at] : [at, mid];
    for (let dy = -BEAD - 1; dy <= BEAD + 1; dy++) {
      for (let dx = -BEAD - 1; dx <= BEAD + 1; dx++) {
        const r = Math.hypot(dx, dy);
        const lit = dx + dy < 0;
        if (r > BEAD + 1.5) continue;
        if (r > BEAD + 0.4) field.dot(x + dx, y + dy, CLEAR);
        else if (r > BEAD - 1) field.dot(x + dx, y + dy, i < done ? (lit ? 13 : 11) : i === done ? (beat > 0.4 ? 11 : 9) : 7);
        else field.dot(x + dx, y + dy, i < done ? mix(8 - (dx + dy) / 9, x + dx, y + dy) : i === done ? 3 : 2);
      }
    }
    if (i < done) CHECK.forEach((row, dy) => [...row].forEach((ink, dx) => ink === "#" && field.dot(x + dx - 3, y + dy - 3, 13)));
  });
}
