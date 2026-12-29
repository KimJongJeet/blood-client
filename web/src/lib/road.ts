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
    says: "Merkle proofs, chained FEC roots, PoH entry chains, and Ed25519 transaction verification.",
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
    says: "Wave A live at https://rpc.bloodclient.app (0.01–0.04 ms hot, 0.37 ms 500-token whale, zstd, GET /v1/*, text/plain, BTAP v2 early WS, multiplexed bloodStateSubscribe) + Wave B blood-edge/ Push-Edge.",
    done: true,
  },
  {
    name: "Jito + Forensics",
    says: "AMS→FRA H2 Jito Relay, Blood Turbo auto-tip select! racing, 1-click MEV Shield, and 0-RPC cluster X-Ray.",
    done: true,
  },
  {
    name: "Turbine",
    says: "Native stake-weighted push shred ingress eliminating repair round-trips.",
    done: false,
  },
  {
    name: "Full Replay & Vote",
    says: "Deterministic BankHash/LtHash state root verification and Tower BFT / Alpenglow voting.",
    done: false,
  },
];

export const ROADMAP_METRICS: readonly RoadmapMetric[] = [
  {
    label: "Core Milestones Live",
    value: "7 / 9",
    sub: "Turbine & full consensus next",
    tone: "up",
  },
  {
    label: "Blood RPC Surface",
    value: "35 Rust · 7 WS",
    sub: "0.01–0.04 ms AMS · 0.005 ms blood-edge POP",
    tone: "accent",
  },
  {
    label: "DDR5 + NVMe State",
    value: "60 GiB · 1.25B+",
    sub: "48 GiB HyperClockCache + 6 GiB HotAccountCache",
    tone: "bone",
  },
  {
    label: "500-Token Whale Warm",
    value: "0.37 ms",
    sub: "Zero-DOM streaming JSON + in-Rust zstd · 0 RPC",
    tone: "up",
  },
  {
    label: "Amsterdam Jito Relay Hop",
    value: "3.62 ms",
    sub: "AMS→FRA H2 & regional blood-edge QUIC/Jito race",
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
        title: "Repair Protocol & Shred Verification",
        status: "shipped",
        summary:
          "Windowed repair orchestration across 400 scored peers with per-shred SHA-256 Merkle proofs, chained FEC set roots, PoH entry continuity checks, and strict canonical Ed25519 transaction verification.",
        specs: ["400 scored repair helpers", "Chained FEC Merkle roots", "PoH + Ed25519 block gate"],
        subsystems: ["node/repair.blood", "node/shred.blood", "node/block.blood"],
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
      "In-process sBPF execution, Level 3 RocksDB NVMe state indexing, 30-method JSON-RPC + Geyser push streams, and sub-4 ms Amsterdam Jito bundle execution.",
    deliverables: [
      {
        id: "blood-sbpf-runtime",
        title: "Pure-Blood sBPF Runtime & Local Simulation",
        status: "shipped",
        summary:
          "In-process sBPF virtual machine implementing Solana syscall dispatch, compute-unit metering, and deterministic local transaction simulation directly against verified block state.",
        specs: ["In-process sBPF VM", "Syscall + CU metering", "0-RPC local simulation"],
        subsystems: ["svm/machine.blood", "svm/syscalls.blood", "svm/state_rpc.blood"],
        links: [{ label: "Docs: SVM & State", href: "/docs/svm-state", kind: "docs" }],
      },
      {
        id: "l3-nvme-state",
        title: "Level 3 Full-Chain RocksDB NVMe & 60 GiB DDR5 Cache",
        status: "shipped",
        summary:
          "Full-chain snapshot AppendVec ingestion paired with live verified-block mutation indexing 1.25B mainnet accounts, 771M SPL tokens, and 58M+ signatures on dual-CCD Ryzen 9 7950X isolation under a bounded 2 GiB WAL cap, accelerated by 60 GiB DDR5 RAM (48 GiB RocksDB HyperClockCache + 6 GiB 64-shard HotAccountCache + 1M MintDecimalsCache + OwnerTokenIndex), Rayon QD=16 batched_multi_get_cf_opt, and zero-DOM streaming JSON + in-Rust zstd (500-token whale warm in 0.37 ms).",
        specs: [
          "1.25B accounts · 771M SPL tokens",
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
        title: "Wave A Blood RPC 2.0, Multiplexed WS & BTAP v2 (Shipped)",
        status: "shipped",
        summary:
          "Live on Amsterdam bare-metal NVMe at https://rpc.bloodclient.app (state/src/rpc.rs) and wss://rpc.bloodclient.app/ws (state/src/ws.rs) behind Caddy HTTP/3 QUIC (alpn=h3,h2, BBR + fq + initcwnd 32): zero-hop in-process FeeOracle, shred-level BTAP v2 (?early=1 -> processed WS commitment), full-duplex multiplexed JSON-RPC + bloodStateSubscribe over one WebSocket (web/src/lib/blood-socket.ts), idempotent GET /v1/{slot,blockhash,fees,schedule,live,overview,tx/:sig,block/:slot} + GET /rpc?m=..., zero-preflight Content-Type: text/plain browser RPC, and optional edge/ Cloudflare Anycast Worker.",
        specs: [
          "0.01–0.04 ms hot · 0.37 ms 500-token whale",
          "Zero-hop FeeOracle & BTAP v2 (?early=1)",
          "Multiplexed WS RPC + bloodStateSubscribe",
          "GET /v1/*, GET /rpc?m=... & text/plain",
        ],
        subsystems: ["state/src/rpc.rs", "state/src/ws.rs", "web/src/lib/blood-socket.ts", "edge/"],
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
          "bundleOnly: true & 0-RPC dry-run",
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
    title: "Zero-RPC Market Intelligence & Terminal",
    status: "shipped",
    summary:
      "Real-time token discovery, OHLCV candles, cluster forensics, wallet X-Ray analytics, and head-to-head RPC benchmarking with zero external data dependencies.",
    deliverables: [
      {
        id: "zero-jupiter-screener",
        title: "Zero-Jupiter Screener, Candles & Token Search",
        status: "shipped",
        summary:
          "Live DEX pair indexing, multi-interval OHLCV candle synthesis, and sub-millisecond token search backed purely by verified local blocks and attested with X-Blood-Jupiter-Calls: 0.",
        specs: ["X-Blood-Jupiter-Calls: 0", "Local OHLCV candle engine", "Instant mint + symbol search"],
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
          "Multi-hop funding ancestry traversal, block-0 and stealth sniper cluster graph construction, deployer provenance tracking, and terminal spoof-mask detection computed directly on local NVMe state.",
        specs: ["Multi-hop funder ancestry", "Block-0 & stealth clusters", "Terminal mask unmasking"],
        subsystems: ["svm/funder.blood", "svm/origin.blood", "web/src/lib/forensics-read.ts"],
        links: [
          { label: "Docs: Forensics", href: "/docs/forensics", kind: "docs" },
          { label: "Explorer", href: "/explorer", kind: "live" },
        ],
      },
      {
        id: "wallet-xray-benchmark",
        title: "0-RPC Wallet X-Ray, Live Tracker Dock & Direct RPC Benchmark",
        status: "shipped",
        summary:
          "Instant portfolio inspection and realized PnL breakdown, wss://rpc.bloodclient.app/ws Geyser-backed live wallet alert dock, and reproducible browser-to-bare-metal RPC latency benchmark hitting https://rpc.bloodclient.app direct Rust JSON-RPC 2.0 (state/src/rpc.rs) with live server compute and automatic Anycast Edge PoP telemetry.",
        specs: [
          "0-RPC wallet X-Ray",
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
    title: "Consensus Verification & Global Edge",
    status: "next",
    summary:
      "Closing the final mile from independent verification to push-based Turbine ingress, full BankHash state-root replay, validator voting, and multi-region developer infrastructure.",
    deliverables: [
      {
        id: "native-turbine",
        title: "Native Turbine Receiver (Push Shred Tree)",
        status: "active",
        summary:
          "Join the stake-weighted Turbine fanout tree so shreds arrive via direct leader push without repair round-trips, dropping median slot verification latency below 100 ms.",
        specs: ["Stake-weighted fanout", "Eliminates repair RTT", "< 100 ms median slot latency"],
        subsystems: ["node/turbine.blood"],
        links: [{ label: "Foundation: Repair", href: "/docs/repair", kind: "docs" }],
      },
      {
        id: "bankhash-lthash-replay",
        title: "Deterministic Full-Chain BankHash / LtHash Replay",
        status: "next",
        summary:
          "Execute every mainnet vote and non-vote transaction end-to-end against stake-derived leader schedules to compute and verify full BankHash and LtHash consensus roots independently.",
        specs: ["Full vote + non-vote replay", "Stake-derived leader schedule", "BankHash / LtHash root match"],
        subsystems: ["svm/bank.blood"],
        links: [{ label: "Foundation: SVM & State", href: "/docs/svm-state", kind: "docs" }],
      },
      {
        id: "validator-consensus-voting",
        title: "Validator Consensus & Voting (Tower BFT / Alpenglow)",
        status: "next",
        summary:
          "Maintain fork-choice lockout towers, sign consensus votes, and transmit Tower BFT votes and Alpenglow BLS finality certificates directly over Blood QUIC.",
        specs: ["Tower BFT lockout state", "Alpenglow BLS certificates", "Direct Blood QUIC vote path"],
        subsystems: ["node/vote.blood"],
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
