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
    says: "The node finds the others by itself and keeps a list of them, each one signed by its own key.",
    done: true,
  },
  {
    name: "Shreds",
    says: "Every block comes in shred by shred, over Turbine and repair, and everything in it is checked.",
    done: true,
  },
  {
    name: "AMM",
    says: "Our own swap program, written in Blood, on mainnet.",
    done: true,
  },
  {
    name: "QUIC",
    says: "A signed swap goes straight to the validator that makes the next block.",
    done: true,
  },
  {
    name: "Accounts",
    says: "Every account of Solana on our own drives, with the slot at which its value is right.",
    done: true,
  },
  {
    name: "RPC",
    says: "Solana's RPC methods, WebSocket and gRPC, answered by our own server.",
    done: true,
  },
  {
    name: "Jito",
    says: "With the shield a swap goes to Jito alone, and past nobody else who could trade around it.",
    done: true,
  },
  {
    name: "Screener",
    says: "Prices, candles and charts from the swaps that we run ourselves.",
    done: true,
  },
  {
    name: "Full replay",
    says: "Every transaction of the chain runs here, and the bank hash is the chain's own. Then voting.",
    done: false,
  },
];

export const ROADMAP_METRICS: readonly RoadmapMetric[] = [
  {
    label: "Steps done",
    value: "8 of 9",
    sub: "running every transaction comes next",
    tone: "up",
  },
  {
    label: "Ways to ask",
    value: "RPC · WS · gRPC",
    sub: "from our own server, for everybody",
    tone: "accent",
  },
  {
    label: "Outside services",
    value: "None",
    sub: "everything is read from Solana's own network",
    tone: "bone",
  },
  {
    label: "Test vectors",
    value: "62 of 62",
    sub: "of the virtual machine, in Firedancer's format",
    tone: "up",
  },
  {
    label: "Written in",
    value: "Blood + Rust",
    sub: "the source is public",
    tone: "bone",
  },
];

export const ROADMAP_PHASES: readonly RoadmapPhase[] = [
  {
    id: "phase-01",
    code: "Phase 01",
    title: "The node",
    status: "shipped",
    summary: "It joins the network, reads every block, and brings transactions to the leaders.",
    deliverables: [
      {
        id: "gossip-crds",
        title: "Gossip",
        status: "shipped",
        summary:
          "One question to an entrypoint, and from there on the node finds all others by itself. It keeps up to 8,192 of them, and takes a record only when its signature holds. It works behind a home router too.",
        specs: ["Up to 8,192 nodes", "Every record signed", "No open port needed"],
        subsystems: ["node/hello.blood", "node/client.blood", "node/filter.blood"],
        links: [
          { label: "Docs: Gossip", href: "/docs/gossip", kind: "docs" },
          { label: "Nodes", href: "/nodes", kind: "live" },
        ],
      },
      {
        id: "repair-shreds",
        title: "Blocks, checked",
        status: "shipped",
        summary:
          "The node puts every block together out of shreds, and works out lost ones from the others. It checks the proof and the leader's signature of every set, the chain of hashes, and every signature in the block.",
        specs: ["Merkle proof of every shred", "Lost shreds worked out", "Every signature checked"],
        subsystems: ["node/shred.blood", "node/fec.blood", "node/ledger.blood", "node/verify_pool.blood"],
        links: [
          { label: "Docs: Shreds", href: "/docs/shreds", kind: "docs" },
          { label: "Verify", href: "/verify", kind: "live" },
        ],
      },
      {
        id: "blood-amm",
        title: "The swap program",
        status: "shipped",
        summary:
          "Pools with a constant product, written in Blood and brought to Solana's own machine code. It refuses tokens that can take a pool's money away.",
        specs: ["Blood to sBPF", "216 bytes a pool", "On mainnet"],
        subsystems: ["amm/pool.blood", "amm/curve.blood", "amm/build.mjs"],
        links: [
          { label: "Docs: Blood to sBPF", href: "/docs/sbpf", kind: "docs" },
          { label: "Pools", href: "/pools", kind: "live" },
        ],
      },
      {
        id: "quic-leader",
        title: "Straight to the leader",
        status: "shipped",
        summary:
          "We draw the list of leaders ourselves, from the stakes, and keep lines open to the next ones. A signed swap goes down those, with no RPC company in between.",
        specs: ["QUIC and TLS in Blood", "Leaders drawn from the stakes", "Lines open ahead of the turn"],
        subsystems: ["node/quic.blood", "node/courier.blood", "node/schedule.blood", "state/src/schedule.rs"],
        links: [
          { label: "Docs: QUIC", href: "/docs/quic", kind: "docs" },
          { label: "Swap", href: "/", kind: "live" },
        ],
      },
    ],
  },
  {
    id: "phase-02",
    code: "Phase 02",
    title: "Accounts, RPC and Jito",
    status: "shipped",
    summary: "What the node reads becomes something that programs can ask.",
    deliverables: [
      {
        id: "blood-sbpf-runtime",
        title: "The virtual machine",
        status: "shipped",
        summary:
          "Runs Solana programs here. The swaps in the blocks go through it, and so does yours when you try it before you sign.",
        specs: ["Solana's syscalls", "Compute units as on chain", "Dry run before you sign"],
        subsystems: ["svm/machine.blood", "svm/syscalls.blood", "svm/precompiles.blood"],
        links: [
          { label: "Docs: SVM and state", href: "/docs/svm-state", kind: "docs" },
        ],
      },
      {
        id: "l3-nvme-state",
        title: "Every account",
        status: "shipped",
        summary:
          "The snapshots of the validators, kept on our own drives and renewed about every minute. The blocks tell which accounts have changed since. So every answer says at which slot it is right.",
        specs: ["Renewed about every minute", "The slot with every value", "An error, never a guess"],
        subsystems: ["state/src/db.rs", "state/src/snapshot.rs", "state/src/exact.rs"],
        links: [
          { label: "Docs: SVM and state", href: "/docs/svm-state", kind: "docs" },
          { label: "Explorer", href: "/explorer", kind: "live" },
        ],
      },
      {
        id: "blood-rpc-geyser",
        title: "RPC and WebSocket",
        status: "shipped",
        summary:
          "Solana's own methods, so that a program only has to change the address. How a transaction ended is known about a minute after its block, when two validators say the same. Until then the answer says that it is not known.",
        specs: ["Solana's own methods", "Up to 100 questions in one", "Slots, blocks and accounts live"],
        subsystems: ["state/src/rpc.rs", "state/src/ws.rs", "web/src/lib/blood-socket.ts"],
        links: [
          { label: "Docs: RPC", href: "/docs/rpc-api", kind: "docs" },
          { label: "RPC", href: "/rpc", kind: "live" },
        ],
      },
      {
        id: "jito-mev-shield",
        title: "Jito and the shield",
        status: "shipped",
        summary:
          "With the shield on, a swap goes to Jito as a bundle and to nobody else. If Jito does not take it, you see an error, and it goes nowhere.",
        specs: ["To Jito and nobody else", "Bundles of 1 to 5", "Tried here first"],
        subsystems: ["state/src/jito.rs", "web/src/lib/mev-shield.ts", "web/src/app/api/send/route.ts"],
        links: [
          { label: "Docs: Jito", href: "/docs/jito-mev", kind: "docs" },
          { label: "Swap", href: "/", kind: "live" },
        ],
      },
    ],
  },
  {
    id: "phase-03",
    code: "Phase 03",
    title: "The screener",
    status: "shipped",
    summary: "What the swaps in the blocks tell about coins and wallets.",
    deliverables: [
      {
        id: "zero-jupiter-screener",
        title: "Prices, candles and search",
        status: "shipped",
        summary:
          "Our engine runs the swaps of the coins it follows, and every one of them leaves a price. Candles, volume and search are made from that. No other site is asked for a price.",
        specs: ["Candles from 1 second to 1 day", "Prices from our own engine", "Search by address, name or symbol"],
        subsystems: ["svm/market.blood", "web/src/app/api/candles/[mint]/route.ts", "web/src/app/api/tokens/search/route.ts"],
        links: [
          { label: "Docs: Forensics", href: "/docs/forensics", kind: "docs" },
          { label: "Screener", href: "/screener", kind: "live" },
        ],
      },
      {
        id: "forensics-clustering",
        title: "Who belongs together",
        status: "shipped",
        summary:
          "Who paid a wallet, which holders of a coin seem to be one, and which bot dresses up as a terminal.",
        specs: ["Up to three payers back", "Bubble map of the holders", "Decoy fees found"],
        subsystems: ["svm/funder.blood", "svm/origin.blood", "web/src/lib/forensics-read.ts"],
        links: [
          { label: "Docs: Forensics", href: "/docs/forensics", kind: "docs" },
          { label: "Explorer", href: "/explorer", kind: "live" },
        ],
      },
      {
        id: "wallet-xray-benchmark",
        title: "Wallet X-Ray and the race",
        status: "shipped",
        summary:
          "Click a wallet to see what it holds, what it has won and lost, and who paid it. And on the RPC page your own browser can race our server against another one.",
        specs: ["Balances, swaps and profit", "The race runs in your browser"],
        subsystems: ["web/src/components/WalletXRayDrawer.tsx", "web/src/components/rpc/RpcBenchmark.tsx"],
        links: [
          { label: "RPC", href: "/rpc", kind: "live" },
          { label: "Explorer", href: "/explorer", kind: "live" },
        ],
      },
    ],
  },
  {
    id: "phase-04",
    code: "Phase 04",
    title: "The whole chain",
    status: "active",
    summary: "Streams for programs are there. Running every transaction, and voting, come next.",
    deliverables: [
      {
        id: "wave3-yellowstone-gpav2-bexe",
        title: "gRPC and long lists",
        status: "shipped",
        summary:
          "Yellowstone gRPC and ShredStream for programs that want everything as it comes in. And the lists that most RPCs refuse: every account of a program, page by page, and the largest holders of a coin.",
        specs: ["Yellowstone gRPC", "Accounts of a program, in pages", "Largest holders of a coin"],
        subsystems: ["state/src/grpc.rs", "state/src/lists.rs"],
        links: [
          { label: "Docs: RPC", href: "/docs/rpc-api", kind: "docs" },
          { label: "RPC", href: "/rpc", kind: "live" },
        ],
      },
      {
        id: "native-turbine",
        title: "Turbine",
        status: "shipped",
        summary:
          "The network sends shreds to our node by itself, as it does to a validator. Repair only fetches what is missing.",
        specs: ["Shreds without asking", "Repair for the rest"],
        subsystems: ["node/main.blood", "node/contact.blood", "node/fec.blood"],
        links: [
          { label: "Docs: Repair", href: "/docs/repair", kind: "docs" },
          { label: "Shreds", href: "/shreds", kind: "live" },
        ],
      },
      {
        id: "bankhash-lthash-replay",
        title: "Running every transaction",
        status: "active",
        summary:
          "Today the swaps of coins run here, and other validators tell how the rest ended. When every transaction runs here, the bank hash after each block has to come out as the chain's own. Then nothing has to be taken from anybody.",
        specs: ["62 of 62 test vectors pass", "Whole blocks in parallel, in tests", "The same bank hash as the chain"],
        subsystems: ["svm/replay.blood", "svm/lthash.blood", "svm/conformance/"],
        links: [
          { label: "Docs: SVM and state", href: "/docs/svm-state", kind: "docs" },
          { label: "Replay", href: "/replay", kind: "live" },
        ],
      },
      {
        id: "validator-consensus-voting",
        title: "Voting",
        status: "active",
        summary:
          "Checking the votes of Alpenglow is written and tested. Voting ourselves comes after running every transaction.",
        specs: ["Vote certificates checked, in tests", "Voting comes after replay"],
        subsystems: ["node/bls12381.blood", "node/votor.blood"],
        links: [
          { label: "Docs: Limits", href: "/docs/limits", kind: "docs" },
          { label: "Alpenglow", href: "/alpenglow", kind: "live" },
        ],
      },
      {
        id: "multi-region-nvme-rpc",
        title: "Closer to you",
        status: "active",
        summary:
          "A small program that answers near the visitor and passes on what it cannot know. It is written and tested, and has no machines yet.",
        specs: ["Written and tested", "No machines yet"],
        subsystems: ["blood-edge/", "deploy/edge/"],
        links: [
          { label: "Docs: RPC", href: "/docs/rpc-api", kind: "docs" },
          { label: "RPC", href: "/rpc", kind: "live" },
        ],
      },
      {
        id: "autonomous-terminal-execution",
        title: "Orders that wait",
        status: "next",
        summary:
          "Buy or sell when a price is reached, and follow the trades of a wallet.",
        specs: ["Limit orders", "Take profit and stop loss", "Copy trades"],
        subsystems: ["web/", "state/src/jito.rs"],
        links: [
          { label: "Docs: Jito", href: "/docs/jito-mev", kind: "docs" },
        ],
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
