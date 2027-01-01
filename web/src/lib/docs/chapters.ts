// The one list of chapters. The sidebar, the search, the static pages, "On this page" and the links to the chapter
// before and after all read it. A chapter's drawing room is `components/docs/chapters`, by slug.

export type Chapter = {
  /** Its place under /docs. The first chapter has none. */
  slug: string;
  group: string;
  /** Its name in the sidebar. */
  name: string;
  title: string;
  lead: string;
  /** The files of the source it is about. */
  files: readonly string[];
  /** Headings in the order they come, `[id, words]`. */
  parts: readonly (readonly [id: string, title: string])[];
  /** More words the search should find it by. */
  words: string;
};

export const CHAPTERS = [
  {
    slug: "",
    group: "Start here",
    name: "How it works",
    title: "How it works",
    lead: "The node joins Solana's own network, takes in every block shred by shred from other nodes, and checks it. Prices, accounts and this site stand on that.",
    files: ["main.blood", "client.blood", "ledger.blood"],
    parts: [
      ["machine", "The whole machine"],
      ["verified", "What is verified"],
      ["loop", "One turn of the loop"],
      ["block", "The block in these pages"],
      ["next", "Where to go from here"],
    ],
    words: "overview architecture thread epoll queue feed lane every block replay bank hash schedule files",
  },
  {
    slug: "joining",
    group: "Start here",
    name: "Joining",
    title: "Joining the network",
    lead: "Two numbers open the door: the address we are seen at, and the shred version. An entrypoint tells both over TCP, once.",
    files: ["hello.blood", "wire.blood", "packet.blood", "watch.blood"],
    parts: [
      ["hello", "One question, one answer"],
      ["question", "21 bytes out"],
      ["answer", "27 bytes back"],
      ["identity", "A key made at start"],
      ["sockets", "Its sockets"],
    ],
    words: "entrypoint tcp shred version identity ed25519 seed nat ports client id 0xB10D clock time server ntp",
  },
  {
    slug: "gossip",
    group: "The network",
    name: "Gossip",
    title: "Gossip",
    lead: "Every node keeps a table of signed records. The node asks strangers for what it lacks, and lets a record in only when its signature holds.",
    files: ["client.blood", "packet.blood", "filter.blood", "contact.blood", "roster.blood"],
    parts: [
      ["first-talk", "The first talk with a stranger"],
      ["packets", "Five kinds of packets"],
      ["pull", "The pull request"],
      ["filter", "What we already hold"],
      ["ping", "Ping and pong"],
      ["contact", "The contact record"],
      ["sieve", "Before a record counts"],
      ["budget", "Twenty times a second"],
    ],
    words: "crds pull push bloom filter fnv mask partition token varint leb128 contact info snapshot hashes rate limit round trip",
  },
  {
    slug: "repair",
    group: "The network",
    name: "Repair",
    title: "Repair",
    lead: "The protocol a node uses for the shreds it lost. Where none come in by themselves, it brings every shred of every block.",
    files: ["ledger.blood", "helpers.blood", "repair.blood"],
    parts: [
      ["slot", "A place for every slot"],
      ["first", "Three must agree"],
      ["helpers", "Four hundred helpers"],
      ["request", "The request"],
      ["filling", "A window of questions"],
    ],
    words: "repair protocol helpers nonce highest window index slot leader turn tip claim pacing lane overdue lost landing skipped missed run",
  },
  {
    slug: "shreds",
    group: "The block",
    name: "Shred anatomy",
    title: "Shred anatomy",
    lead: "A block travels in pieces of 1,203 bytes. This is one of them, byte for byte, as it came off the network.",
    files: ["shred.blood"],
    parts: [
      ["map", "1,203 bytes"],
      ["kinds", "Two kinds"],
      ["flags", "The flags"],
      ["refused", "Shapes that are refused"],
    ],
    words: "shred layout offset variant fec set index parent flags size data merkle chained root resigned",
  },
  {
    slug: "proof",
    group: "The block",
    name: "The Merkle proof",
    title: "The Merkle proof",
    lead: "Sixty-four leaves, one root, one signature. Six hashes of twenty bytes tie a shred to what the leader signed.",
    files: ["shred.blood"],
    parts: [
      ["tree", "Pick a shred"],
      ["hashes", "A leaf and a branch"],
      ["code", "In Blood"],
      ["cost", "What it costs"],
    ],
    words: "merkle tree sha-256 leaf node prefix domain separation sibling erasure coding reed solomon root",
  },
  {
    slug: "block-id",
    group: "The block",
    name: "Sets and block id",
    title: "Sets and block id",
    lead: "Every set carries its leader's signature and names the root of the set before it. So shreds may come in any order, and none is taken on trust.",
    files: ["block.blood", "shred.blood", "ledger.blood"],
    parts: [
      ["sets", "A chain of sets"],
      ["gate", "What a shred has to show"],
      ["id", "The name of a block"],
      ["ending", "The last leaf"],
      ["heir", "The block that names ours"],
    ],
    words: "chained merkle root block id double merkle parent heir forged shred any order run",
  },
  {
    slug: "entries",
    group: "The block",
    name: "Entries and transactions",
    title: "Entries and transactions",
    lead: "Joined together, the shreds are one run of bytes: a header, entries in a chain of hashes, a footer and one tick.",
    files: ["block.blood", "transaction.blood"],
    parts: [
      ["chain", "A chain of 242 entries"],
      ["order", "What may come next"],
      ["entry", "Inside an entry"],
      ["marks", "Header, footer and tick"],
      ["transactions", "Three kinds of transactions"],
      ["flaws", "Four ways to fail"],
    ],
    words: "entry poh tick header footer marker legacy v0 v1 transaction message compact lookup table flaw refused",
  },
  {
    slug: "leader",
    group: "The block",
    name: "Signatures and the leader",
    title: "Signatures and the leader",
    lead: "A block does not say who made it. Its leader signed every set, though, so the node can tell by the signature.",
    files: ["ledger.blood", "block.blood"],
    parts: [
      ["whose", "Whose block is it?"],
      ["order", "Eight at a time"],
      ["covers", "What each signature covers"],
      ["strict", "When a signature holds"],
      ["open", "What it does not prove"],
    ],
    words: "leader schedule turn ed25519 suspects keys first set verify strict canonical small order replay",
  },
  {
    slug: "quic",
    group: "Execution & State",
    name: "QUIC write path",
    title: "QUIC write path",
    lead: "Our node brings a signed transaction to the leader itself. QUIC, TLS and the keys for it are written in Blood, from scratch.",
    files: ["node/quic.blood", "node/courier.blood", "node/handshake.blood", "node/certificate.blood", "node/aes.blood"],
    parts: [
      ["architecture", "Direct to the leader"],
      ["handshake", "The handshake"],
      ["schedule", "Who leads next"],
      ["packet", "Streams, packets and their limits"],
      ["telemetry", "What can be read of it"],
    ],
    words: "quic tpu write path tls 1.3 handshake x25519 aes-128-gcm ed25519 certificate alpn solana-tpu courier fanout leader schedule lookahead unidirectional stream framing direct delivery",
  },
  {
    slug: "svm-state",
    group: "Execution & State",
    name: "SVM & state",
    title: "The virtual machine and the accounts",
    lead: "One program reads the blocks, one runs them, one keeps every account. An answer always says for which slot it is right.",
    files: ["svm/machine.blood", "svm/syscalls.blood", "svm/state_rpc.blood", "state/pkg/accounts/base.blood", "state/pkg/snapshot/appendvec.blood", "state/app/live_heal.blood"],
    parts: [
      ["tiers", "Three programs on one machine"],
      ["sbpf", "The virtual machine"],
      ["database", "The database"],
      ["ingestion", "From a snapshot to every account"],
      ["hydration", "At which slot an account is exact"],
    ],
    words: "svm sbpf virtual machine syscalls cpi database nvme state appendvec snapshot cold accounts hydration seeding lthash sum log memcmp owner mint index replay",
  },
  {
    slug: "rpc-api",
    group: "RPC & MEV",
    name: "Blood RPC & WS",
    title: "Blood RPC, DAS & WebSocket",
    lead: "Solana's own RPC methods, answered by our server from what it has read itself. What it does not know, it says so.",
    files: ["web/src/lib/blood-rpc.ts", "web/src/app/api/rpc/route.ts", "state/pkg/streams/ws_hub.blood", "state/app/routes.blood"],
    parts: [
      ["endpoints", "Where to ask"],
      ["methods", "The methods"],
      ["fees", "Priority fees"],
      ["websocket", "WebSocket and gRPC"],
      ["quickstart", "Try it"],
    ],
    words: "rpc api json-rpc 2.0 das metaplex getAsset getAssetsByOwner getProgramAccounts memcmp priority fee oracle websocket geyser accountSubscribe logsSubscribe signatureSubscribe slotSubscribe programSubscribe rootSubscribe x-blood-source x-blood-rpc-calls curl sdk",
  },
  {
    slug: "jito-mev",
    group: "RPC & MEV",
    name: "Jito & MEV Shield",
    title: "Jito, MEV Shield & dry run",
    lead: "A swap can go to Jito alone, hidden from the bots. And it can be tried here before you sign.",
    files: ["state/pkg/send/jito.blood", "web/src/lib/jito.ts", "web/src/lib/mev-shield.ts", "web/src/lib/carry.ts", "web/src/app/api/send/route.ts"],
    parts: [
      ["relay", "The way to Jito"],
      ["simulate", "Trying a bundle"],
      ["shield", "The MEV Shield"],
      ["dryrun", "The dry run"],
      ["tips", "The tip"],
    ],
    words: "jito mev shield bundle sendBundle simulateBundle getBundleStatuses getInflightBundleStatuses getTipAccounts bundleOnly zero-leak sandwich dry-run dryRun runZeroRpcDryRun amsterdam block engine tip accounts attachJitoTip 1232 bytes memo",
  },
  {
    slug: "forensics",
    group: "RPC & MEV",
    name: "Forensics & X-Ray",
    title: "Forensics & screener",
    lead: "Who paid a wallet, which holders belong together, and which bot dresses up as a terminal. All of it is read from the blocks.",
    files: ["svm/funder.blood", "svm/origin.blood", "svm/explorer.blood", "web/src/lib/forensics-read.ts", "web/src/lib/trade-origin.ts"],
    parts: [
      ["ancestry", "Who paid whom"],
      ["clusters", "Which holders belong together"],
      ["spoofs", "Bots dressed up as terminals"],
      ["xray", "Wallet X-Ray and tracker"],
      ["screener", "Candles and search"],
    ],
    words: "forensics funder ancestry cluster block-0 stealth bundle sniper insider spoof terminal masking origin xray wallet tracker bubble map screener candles ohlcv search",
  },
  {
    slug: "amm",
    group: "The AMM",
    name: "Pools and shares",
    title: "Pools and shares",
    lead: "A market maker in 693 lines of Blood. One account of 216 bytes keeps the books of a pool, and only five things can happen to it.",
    files: ["amm/pool.blood", "amm/curve.blood"],
    parts: [
      ["accounts", "What a pool is made of"],
      ["state", "216 bytes"],
      ["first", "The first deposit"],
      ["later", "Every later deposit"],
      ["books", "Its own books"],
      ["five", "Five instructions"],
    ],
    words: "liquidity pool vault authority pda shares lp mint square root constant product locked donation program account",
  },
  {
    slug: "amm-fees",
    group: "The AMM",
    name: "Swaps and fees",
    title: "Swaps and fees",
    lead: "The fee comes off first, the rest moves along x\u00a0·\u00a0y\u00a0=\u00a0k. Three quarters of a fee stay with the shares, one quarter goes to the house.",
    files: ["amm/curve.blood", "amm/pool.blood"],
    parts: [
      ["curve", "One swap on the curve"],
      ["split", "Where a fee goes"],
      ["integers", "A swap in whole numbers"],
      ["rounding", "Which way it rounds"],
      ["size", "What a large swap costs"],
      ["quote", "The price on the swap card"],
    ],
    words: "fee swap price impact slippage pump.fun pumpswap curve quote route house quarter rounding constant product curve x y k",
  },
  {
    slug: "amm-safety",
    group: "The AMM",
    name: "What a pool refuses",
    title: "What a pool refuses",
    lead: "Whoever calls the program picks the accounts, so any of them can be a lie. The program takes none of them on trust.",
    files: ["amm/token.blood", "amm/pool.blood", "amm/main.blood"],
    parts: [
      ["accounts", "Who vouches for an account"],
      ["mints", "Tokens it takes"],
      ["last", "The last line"],
      ["faults", "Fourteen numbers"],
      ["checked", "What has been checked"],
    ],
    words: "security token-2022 extensions transfer fee hook permanent delegate error code fault custom program error fake account signer audit fuzz freeze",
  },
  {
    slug: "sbpf",
    group: "The AMM",
    name: "Blood to sBPF",
    title: "Blood to sBPF",
    lead: "Blood does not build for Solana. It can print the LLVM code it makes for Linux, though, and Solana's own LLVM can finish from there.",
    files: ["amm/build.mjs", "amm/input.blood", "amm/wide.blood"],
    parts: [
      ["road", "Six steps"],
      ["runtime", "What is taken out"],
      ["function", "One function in three languages"],
      ["wide", "128 bits out of halves"],
      ["memory", "What the program sees"],
      ["calls", "A call is a number"],
      ["units", "What an instruction costs"],
    ],
    words: "compiler llvm ir clang linker lld elf sbpf v3 syscall murmur3 compute units runtime arena thread local memory map heap stack opcode",
  },
  {
    slug: "limits",
    group: "The edges",
    name: "Limits",
    title: "Limits",
    lead: "Whatever comes off the network is hostile. Every table has an end, and no size is taken from a stranger.",
    files: ["client.blood", "helpers.blood", "ledger.blood", "roster.blood", "web.blood", "main.blood"],
    parts: [
      ["tables", "Every table has an end"],
      ["attacks", "What a hostile node can try"],
      ["open", "What it can still do"],
      ["budget", "What we send"],
      ["cost", "What it takes to run"],
    ],
    words: "security bounds hostile dos flood reflection memory cpu bandwidth dropped packets receive buffer sybil",
  },
] as const satisfies readonly Chapter[];

export type Slug = (typeof CHAPTERS)[number]["slug"];
export type PartOf<S extends Slug> = Extract<(typeof CHAPTERS)[number], { slug: S }>["parts"][number][0];

export const hrefOf = (slug: string) => (slug ? `/docs/${slug}` : "/docs");
/** A chapter's picture on its card. `scripts/docs-stills.mjs` paints them. */
export const stillOf = (slug: string) => `/docs/${slug || "how-it-works"}.webp`;

export const chapterOf = (slug: string): Chapter | undefined => CHAPTERS.find((chapter) => chapter.slug === slug);

/** The chapter before and the one after. */
export function beside(slug: string): [Chapter | undefined, Chapter | undefined] {
  const at = CHAPTERS.findIndex((chapter) => chapter.slug === slug);
  return [CHAPTERS[at - 1], CHAPTERS[at + 1]];
}

/** The chapters under the names of their groups, in the order they come. */
export function groups(): [name: string, chapters: Chapter[]][] {
  const out: [string, Chapter[]][] = [];
  for (const chapter of CHAPTERS) {
    if (out.at(-1)?.[0] !== chapter.group) out.push([chapter.group, []]);
    out.at(-1)![1].push(chapter);
  }
  return out;
}

export type Hit = { href: string; title: string; under: string };

/** Chapters and headings that hold every word asked for, names before mere mentions. */
export function search(asked: string): Hit[] {
  const words = asked.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits: [score: number, hit: Hit][] = [];
  for (const chapter of CHAPTERS as readonly Chapter[]) {
    const rate = (title: string, more: string) => {
      const [near, far] = [title.toLowerCase(), more.toLowerCase()];
      if (words.every((word) => near.includes(word))) return near.startsWith(words[0]) ? 0 : 1;
      return words.every((word) => near.includes(word) || far.includes(word)) ? 2 : 9;
    };
    const own = rate(chapter.name, `${chapter.title} ${chapter.lead} ${chapter.words} ${chapter.files.join(" ")}`);
    if (own < 9) hits.push([own, { href: hrefOf(chapter.slug), title: chapter.name, under: chapter.group }]);
    for (const [id, title] of chapter.parts) {
      const part = rate(title, "");
      if (part < 9) hits.push([part + 0.5, { href: `${hrefOf(chapter.slug)}#${id}`, title, under: chapter.name }]);
    }
  }
  return hits.sort((a, b) => a[0] - b[0]).slice(0, 8).map(([, hit]) => hit);
}
