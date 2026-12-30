import { Chapter, partsOf } from "../Chapter";
import { Code } from "../Code";
import { Table } from "../Table";
import { A, C, Callout, Figures, P } from "../Text";

const Part = partsOf("rpc-api");

const METHOD_HEAD = ["Method", "Serving tier", "Upstream RPC", "Notes / Params"] as const;
const METHOD_WIDTHS = "212px minmax(0,0.85fr) 98px minmax(0,1.35fr)";
const METHOD_NAMED = [1, 2, 3] as const;

function MethodName({ children }: { children: string }) {
  return (
    <span className="text-[13.5px]">
      <C>{children}</C>
    </span>
  );
}

function GroupHeading({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="mt-2 font-display text-[1.28rem] leading-snug text-white">
      {children}
    </h3>
  );
}

const FEE_ESTIMATE_REQ = `{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "getPriorityFeeEstimate",
  "params": [
    {
      "accountKeys": ["6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"],
      "options": {
        "priorityLevel": "High",
        "includeAllPriorityFeeLevels": true
      }
    }
  ]
}`;

const FEE_ESTIMATE_RES = `{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "priorityFeeEstimate": 125000,
    "priorityFeeLevels": {
      "min": 1000,
      "low": 15000,
      "medium": 50000,
      "high": 125000,
      "veryHigh": 350000,
      "unsafeMax": 2500000
    },
    "slot": 329481204,
    "samples": 8412,
    "source": "blood-svm"
  }
}`;

const WS_PROGRAM_SUB_REQ = `{
  "jsonrpc": "2.0",
  "id": 42,
  "method": "programSubscribe",
  "params": [
    "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
    {
      "encoding": "base64",
      "commitment": "confirmed",
      "filters": [
        { "dataSize": 150 },
        {
          "memcmp": {
            "offset": 0,
            "bytes": "4y6pru6YvC7",
            "encoding": "base58"
          }
        }
      ]
    }
  ]
}`;

const WS_PROGRAM_SUB_NOTIF = `{
  "jsonrpc": "2.0",
  "method": "programNotification",
  "params": {
    "result": {
      "context": { "slot": 329481204 },
      "value": {
        "pubkey": "C3t7v5X8w2mPq4kL9nR1bS6yD8jF2hG4vK7mN9pQ3rT",
        "account": {
          "lamports": 1934400,
          "owner": "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
          "executable": false,
          "rentEpoch": 0,
          "space": 150,
          "data": ["F3+X2A==", "base64"]
        }
      }
    },
    "subscription": 17
  }
}`;

const QUICKSTART_TS = `import { Connection, PublicKey } from "@solana/web3.js";

// Direct Amsterdam Rust JSON-RPC 2.0 (state/src/rpc.rs) with HTTP/3 QUIC (alpn=h3,h2) and optional Anycast Edge
const connection = new Connection("https://rpc.bloodclient.app", {
  commitment: "confirmed",
  wsEndpoint: "wss://rpc.bloodclient.app/ws",
});

// Blood-first chain head, blockhash, and account balance reads (0 external RPC on local NVMe hits)
const wallet = new PublicKey("86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY");
const [slot, latestBlockhash, lamports] = await Promise.all([
  connection.getSlot("confirmed"),
  connection.getLatestBlockhash("confirmed"),
  connection.getBalance(wallet, "confirmed"),
]);

console.log({ slot, blockhash: latestBlockhash.blockhash, lamports });

// Native Geyser WebSocket stream on wss://rpc.bloodclient.app/ws
const subId = connection.onAccountChange(
  wallet,
  (accountInfo, ctx) => {
    console.log("account update", ctx.slot, accountInfo.lamports);
  },
  "confirmed",
);

// Clean teardown sends accountUnsubscribe
await connection.removeAccountChangeListener(subId);`;

const QUICKSTART_CURL = `# Zero-preflight browser-safe POST (Content-Type: text/plain) + in-Rust zstd batch to Amsterdam bare metal
curl -i -sS --compressed -X POST https://rpc.bloodclient.app \\
  -H "Content-Type: text/plain" \\
  -H "Accept-Encoding: zstd, gzip" \\
  -d '[
    {
      "jsonrpc": "2.0",
      "id": 1,
      "method": "getSlot",
      "params": [{ "commitment": "confirmed" }]
    },
    {
      "jsonrpc": "2.0",
      "id": 2,
      "method": "getLatestBlockhash",
      "params": [{ "commitment": "confirmed" }]
    },
    {
      "jsonrpc": "2.0",
      "id": 3,
      "method": "getPriorityFeeEstimate",
      "params": [{ "options": { "includeAllPriorityFeeLevels": true } }]
    }
  ]'

# Idempotent HTTP/3 0-RTT GET reads (no preflight, cacheable):
curl -sS https://rpc.bloodclient.app/v1/slot
curl -sS https://rpc.bloodclient.app/v1/blockhash
curl -sS "https://rpc.bloodclient.app/rpc?m=getSlot"

# Inspect the returned proof headers:
#   X-Blood-Source: mixed          (blood-node + blood-svm + blood-state; rpc-fallback only when local state misses)
#   X-Blood-Rpc-Calls: 0           (0 external RPC on verified local NVMe/P2P hits; >= 1 on fallback)
#   X-Blood-Latency-Ms: 0.02       (0.01-0.04 ms AMS hot compute; 0.37 ms 500-token whale; 0.005 ms on blood-edge/)
#   X-Blood-Edge-Colo: FRA         (present when served via regional blood-edge/ POP or optional edge/ Worker)`;

export async function BloodRpcApi() {
  return (
    <Chapter slug="rpc-api">
      <Part id="endpoints">
        <Figures
          items={[
            ["70+", "Solana JSON-RPC methods"],
            ["7 WS + gRPC", "Yellowstone at :443"],
            ["0.01–0.04 ms", "AMS hot (0.37 ms whale)"],
            ["0.005 ms", "blood-edge POP compute"],
          ]}
        />

        <P>
          Blood RPC exposes a Blood-first Solana JSON-RPC 2.0 (70+ methods), Yellowstone Dragon&apos;s Mouth gRPC,
          Metaplex/Helius DAS, Priority Fee &amp; Jito Tip Floor Oracle, QUIC write-path, and Jito / BAM Block Engine
          surface served live from Amsterdam bare-metal NVMe at <C>https://rpc.bloodclient.app</C>,{" "}
          <C>wss://rpc.bloodclient.app/ws</C>, and <C>https://grpc.bloodclient.app:443</C>. The P2P verifying{" "}
          <C>node/</C> ingests and verifies Solana blocks over gossip and shred repair with <C>0 external RPC</C>, and
          every local NVMe/RAM hit (<C>X-Blood-Source: blood-state</C>, <C>blood-node</C>, or <C>blood-svm</C>) emits{" "}
          <C>X-Blood-Rpc-Calls: 0</C>; unexecuted transaction status verification, cold/stale account balances outside
          executed venues, and upstream-only historical queries transparently fail over rather than returning stale
          balances as authoritative or synthetic <C>err: null</C>. Direct DNS <C>A</C> + <C>HTTPS</C> (
          <C>alpn=h3,h2</C>) records advertise HTTP/3 QUIC and HTTP/2 into Caddy TLS over Linux <C>BBR</C> +{" "}
          <C>fq</C> pacing + <C>initcwnd 32</C>, dispatching natively inside <C>blood-state</C> (
          <C>state/src/rpc.rs</C>, <C>state/src/ws.rs</C>, and <C>state/src/grpc.rs</C>).{" "}
          <strong>Wave A (live in Amsterdam)</strong> pins workloads across dual-CCD Ryzen 9 7950X isolation backed by
          a <C>60 GiB</C> DDR5 RAM hierarchy (<C>48 GiB</C> RocksDB <C>HyperClockCache</C> + <C>6 GiB</C> 64-shard
          zero-<C>spawn_blocking</C> <C>HotAccountCache</C> + <C>1M</C> <C>MintDecimalsCache</C> +{" "}
          <C>OwnerTokenIndex</C>), Rayon <C>QD=16</C> <C>batched_multi_get_cf_opt</C>, zero-DOM streaming JSON with
          in-Rust <C>zstd</C> (serving a 500-token whale warm in <C>0.37 ms</C>), a zero-hop in-process{" "}
          <C>FeeOracle</C> &amp; <C>TipFloorOracle</C>, shred-level <C>BTAP v2</C> (<C>?early=1</C> &rarr;{" "}
          <C>processed</C> WS commitment), multiplexed full-duplex JSON-RPC + <C>bloodStateSubscribe</C> over one
          WebSocket, idempotent <C>GET /v1/*</C> + <C>GET /rpc?m=...</C>, and zero-preflight{" "}
          <C>Content-Type: text/plain</C> browser RPC. <strong>Wave B (<C>blood-edge/</C>)</strong> adds a standalone
          Rust Push-Edge and Regional Write-Relay subscribing to Amsterdam&apos;s <C>bloodStateSubscribe</C> + dynamic{" "}
          <C>accountSubscribe</C> stream for <C>0.005 ms</C> local compute with zero single-user cache misses, a{" "}
          <C>2.5 s</C> post-write read-your-writes consistency bypass, and regional Jito Block Engine vs Amsterdam
          Blood Prophet QUIC racing (complementing the optional <C>edge/</C> Cloudflare Anycast Worker). Every response
          reports proof telemetry in <C>X-Blood-Source</C>, <C>X-Blood-Rpc-Calls</C>, and <C>X-Blood-Latency-Ms</C>{" "}
          (plus <C>X-Blood-Edge-Cache</C>, <C>X-Blood-Edge-Colo</C>, and <C>X-Blood-Origin-Ms</C> on edge POPs);{" "}
          <C>https://bloodclient.app/api/rpc</C> (EU-pinned <C>fra1</C>) remains live as a backward-compatible alias.
        </P>

        <Table
          label="Public Blood RPC, REST, Push-Edge, WebSocket, and SSE endpoints"
          head={["Transport", "Endpoint", "Protocol & surface"]}
          named={[1, 2]}
          widths="148px 245px minmax(0,1fr)"
          dense
          rows={[
            [
              "Direct JSON-RPC 2.0",
              <>
                <span className="mr-1.5 text-[14px] text-white/60">POST</span>
                <span className="text-[14px]"><C>https://rpc.bloodclient.app</C></span>
              </>,
              <>
                Primary single-hop Rust JSON-RPC 2.0 endpoint inside <C>blood-state</C> (<C>state/src/rpc.rs</C>) on
                dual-CCD Ryzen 9 7950X NVMe behind Caddy HTTP/3 QUIC (<C>alpn=h3,h2</C>, <C>BBR</C> + <C>fq</C> +{" "}
                <C>initcwnd 32</C>). Runs <C>60 GiB</C> DDR5 cache (<C>48 GiB</C> <C>HyperClockCache</C> +{" "}
                <C>6 GiB</C> 64-shard <C>HotAccountCache</C> + <C>1M</C> <C>MintDecimalsCache</C> +{" "}
                <C>OwnerTokenIndex</C>), Rayon <C>QD=16</C> <C>batched_multi_get_cf_opt</C>, zero-DOM streaming JSON +
                in-Rust <C>zstd</C> (<C>0.37 ms</C> 500-token whale warm; <C>0.01–0.04 ms</C> hot SWR), zero-preflight{" "}
                <C>Content-Type: text/plain</C> browser POSTs, 70+ native Rust Solana JSON-RPC methods (up to{" "}
                <C>100</C>-item batch / <C>2 MiB</C> body, read-only methods on <C>GET /rpc</C>, <C>finalized</C>{" "}
                commitment support, per-IP rate limiting at <C>429 / -32005</C>), SIMD-0385 Transaction v1 (
                <C>0x81</C>, up to <C>4,096 B</C>), <C>BlockFooterV1.bank_hash</C>, real <C>getBlock(full)</C> NVMe
                tx hydration, non-truncating RocksDB <C>getProgramAccounts</C> (<C>-32005</C> &rarr; <C>GPAv2</C>) +{" "}
                <C>getTokenLargestAccounts</C>, zero-hop <C>TipFloorOracle</C>, and <C>GET /</C> manifest (
                <C>blood-client-0.0.23</C>).
              </>,
            ],
            [
              "Yellowstone gRPC",
              <span className="text-[14px]"><C>https://grpc.bloodclient.app:443</C></span>,
              <>
                Native Rust <C>tonic</C>/<C>prost</C> Yellowstone Dragon&apos;s Mouth <C>geyser.Geyser</C> service (
                <C>state/src/grpc.rs</C>) fronted by Caddy TLS HTTP/2 &rarr; <C>/run/bloodclient/grpc.sock</C> (h2c).
                Exposes bidi <C>/geyser.Geyser/Subscribe</C> (<C>PROCESSED</C>, <C>CONFIRMED</C>, <C>FINALIZED</C>)
                plus unary <C>Ping</C>, <C>GetSlot</C>, <C>GetLatestBlockhash</C>, <C>GetBlockHeight</C>,{" "}
                <C>IsBlockhashValid</C>, and <C>GetVersion</C> directly from zero-copy <C>BSHM</C> v3 block commits.
              </>,
            ],
            [
              "Idempotent HTTP GET",
              <>
                <span className="mr-1.5 text-[14px] text-white/60">GET</span>
                <span className="text-[14px]"><C>/v1/*</C> &amp; <C>/rpc?m=...</C></span>
              </>,
              <>
                Zero-preflight HTTP/3 0-RTT read endpoints on <C>https://rpc.bloodclient.app</C>:{" "}
                <C>GET /v1/&#123;slot,blockhash,fees,tip-floor,schedule,live,overview,tx/:sig,block/:slot&#125;</C> plus
                read-only <C>GET /rpc?m=&lt;method&gt;</C> (mutating writes return HTTP <C>405</C>). Eliminates
                browser <C>OPTIONS</C> overhead and enables clean HTTP caching for immutable blocks and transactions.
              </>,
            ],
            [
              "Multiplexed Geyser WS",
              <span className="text-[14px]"><C>wss://rpc.bloodclient.app/ws</C></span>,
              <>
                Full-duplex RFC 6455 WebSocket in <C>state/src/ws.rs</C> multiplexing all 6 Solana Geyser streams,
                unified <C>bloodStateSubscribe</C> pushes, shred-level <C>BTAP v2</C> (<C>?early=1</C> &rarr;{" "}
                <C>processed</C> commitment), and concurrent unary JSON-RPC 2.0 requests (up to 16 in-flight calls and
                16-item batch frames) over one persistent connection. Legacy <C>wss://node.bloodclient.app/ws</C>{" "}
                remains supported as an alias.
              </>,
            ],
            [
              "Rust Push-Edge POP",
              <span className="text-[14px]"><C>blood-edge/</C> (Wave B)</span>,
              <>
                Standalone Rust Push-Edge + Regional Write-Relay (<C>deploy/edge/</C> templates) subscribing to
                Amsterdam&apos;s persistent <C>bloodStateSubscribe</C> + dynamic <C>accountSubscribe</C> stream to
                serve regional reads in <C>0.005 ms</C> local compute with zero single-user cache misses, enforcing a{" "}
                <C>2.5 s</C> post-write read-your-writes consistency bypass and racing regional Jito Block Engines
                against Amsterdam Blood Prophet QUIC for global write landing.
              </>,
            ],
            [
              "Anycast Edge Layer",
              <span className="text-[14px]"><C>edge/</C> (Cloudflare Worker)</span>,
              <>
                Optional global Anycast Edge front-end delivering sub-20 ms global reads across 330+ PoPs: L1 isolate
                RAM 300 ms SWR + Singleflight deduplication, L2 PoP immutable cache for finalized blocks/txs, 2.5 s
                post-write consistency bypass after writes, city-local <C>OPTIONS</C> preflight, and direct WebSocket
                passthrough to Amsterdam origin.
              </>,
            ],
            [
              "Compat HTTP Alias",
              <>
                <span className="mr-1.5 text-[14px] text-white/60">POST</span>
                <span className="text-[14px]"><C>https://bloodclient.app/api/rpc</C></span>
              </>,
              <>
                Backward-compatible apex-domain alias pinned to EU (<C>fra1</C>, <C>cdg1</C>, <C>lhr1</C>) serving the
                30-method core surface, <C>GET /api/rpc</C> capability manifest, and proof headers for existing
                integrations.
              </>,
            ],
            [
              "SSE Live Feed",
              <>
                <span className="mr-1.5 text-[14px] text-white/60">GET</span>
                <span className="text-[14px]"><C>https://bloodclient.app/api/stream</C></span>
              </>,
              <>
                Blood-first Server-Sent Events push feed streaming verified <C>blocks</C>, <C>swaps</C>,{" "}
                <C>spoofs</C>, <C>fundings</C>, and <C>fees</C> deltas (<C>?channels=...&amp;since=&lt;slot&gt;</C>)
                with 10 s <C>: ping</C> keepalives and clean 50 s reconnect handoff.
              </>,
            ],
          ]}
        />

        <Table
          label="Blood verification response headers"
          head={["Header", "Values", "Semantics"]}
          named={[1, 2]}
          widths="180px 180px minmax(0,1fr)"
          dense
          rows={[
            [
              <span className="text-[15px]"><C>X-Blood-Source</C></span>,
              <>
                <C>blood-node</C>, <C>blood-svm</C>, <C>blood-state</C>, <C>blood-quic</C>, <C>blood-jito</C>,{" "}
                <C>blood-hybrid-cache</C>, <C>rpc-fallback</C>, <C>mixed</C>
              </>,
              "Exact serving tier that satisfied the request. Batches or multi-account lookups satisfied across more than one local tier report mixed.",
            ],
            [
              <span className="text-[15px]"><C>X-Blood-Rpc-Calls</C></span>,
              <>Non-negative integer (<C>0</C>, <C>1</C>, ...)</>,
              "Exact count of third-party upstream Solana RPC calls triggered while serving the envelope. Every local Blood hit emits 0; batches report the sum across all items.",
            ],
            [
              <span className="text-[15px]"><C>X-Blood-Latency-Ms</C></span>,
              <>Non-negative float (ms)</>,
              "Server-side handler compute time in milliseconds — 0.01–0.04 ms on Amsterdam hot reads (64-shard HotAccountCache / 150 ms SWR), 0.37 ms on a 500-token whale warm query via OwnerTokenIndex + zero-DOM streaming JSON + zstd, and 0.005 ms on regional blood-edge/ push-cache hits.",
            ],
            [
              <span className="text-[15px]"><C>X-Blood-Edge-Cache</C></span>,
              <>
                <C>HIT-L1</C>, <C>STALE-L1</C>, <C>HIT-L2</C>, <C>MISS</C>, <C>BYPASS</C>, <C>STALE-ON-ERROR</C>
              </>,
              "Regional edge cache state emitted by blood-edge/ Push-Edge or optional edge/ Worker. Push-Edge serves regional reads from live bloodStateSubscribe + dynamic accountSubscribe RAM with zero single-user misses; BYPASS triggers on writes, simulations, and during the 2.5 s post-write read-your-writes consistency window.",
            ],
            [
              <span className="text-[15px]"><C>X-Blood-Edge-Colo</C></span>,
              <>3-letter IATA PoP (<C>IST</C>, <C>FRA</C>, <C>EWR</C>, ...)</>,
              "Optional Anycast Edge PoP that terminated TLS and served or proxied the request when the Cloudflare Worker layer is active.",
            ],
            [
              <span className="text-[15px]"><C>X-Blood-Origin-Ms</C></span>,
              <>Non-negative float (ms)</>,
              "Optional Edge-to-Amsterdam origin round-trip time emitted by edge/ whenever a request fetches from origin on MISS, BYPASS, or background SWR refresh.",
            ],
            [
              <span className="text-[15px]"><C>X-Blood-Jupiter-Calls</C></span>,
              <>
                <C>0</C> or <C>1</C>
              </>,
              <>
                Emitted on market REST endpoints (<C>/api/candles/[mint]</C>, <C>/api/tokens/search</C>) to prove zero
                third-party aggregator dependency on Blood SVM hits (<C>1</C> strictly on last-resort token search
                fallback).
              </>,
            ],
          ]}
        />

        <P>
          <C>Access-Control-Expose-Headers</C> explicitly exposes <C>X-Blood-Source</C>, <C>X-Blood-Rpc-Calls</C>, and{" "}
          <C>X-Blood-Latency-Ms</C> (along with <C>X-Blood-Edge-Cache</C>, <C>X-Blood-Edge-Colo</C>, and{" "}
          <C>X-Blood-Origin-Ms</C> when routed through <C>edge/</C>) to browser <C>fetch()</C> clients as well as CLI
          and server consumers. Callers can programmatically assert <C>X-Blood-Rpc-Calls: 0</C> on every response and
          inspect <C>X-Blood-Source</C> to verify that no hidden upstream RPC proxy was invoked.
        </P>

        <div className="card grid grid-cols-1 divide-y divide-white/10 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          {[
            ["Wave A · 60 GiB DDR5", "Dual-CCD 7950X: 48 GiB HyperClockCache + 6 GiB HotAccountCache + 1M MintDecimals + OwnerTokenIndex"],
            ["Wave A · Wire & Streams", "Zero-DOM JSON + zstd (0.37 ms whale), GET /v1/*, text/plain, BTAP v2 early WS, multiplexed RPC"],
            ["Wave B · blood-edge/", "0.005 ms Push-Edge (bloodStateSubscribe + accountSubscribe), 2.5 s bypass, regional Jito vs AMS QUIC"],
          ].map(([tier, detail]) => (
            <div key={tier} className="min-w-0 px-4 py-3.5">
              <p className="font-mono text-[12px] font-semibold text-accent">{tier}</p>
              <p className="mt-1 text-[13.5px] leading-snug text-white/75">{detail}</p>
            </div>
          ))}
        </div>

        <div className="card grid grid-cols-1 divide-y divide-white/10 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          {[
            ["Waves 1–2 · Wire v1, FEC & BSHM v3", "SIMD-0385 v1 (0x81, 4,096B), BlockFooterV1.bank_hash, GF(2^8) RS FEC (0x11d), 4-thread Verify Tiles, /dev/shm BSHM v3 SPMC ring"],
            ["Wave 3+ · 70+ RPC, gRPC & BAM", "Live https://grpc.bloodclient.app:443 Yellowstone gRPC, non-truncating GPAv2 + CF_MINT_HOLDERS top-20, Jito BAM DBI, 0-hop TipFloorOracle"],
            ["Wave 4 · Protosol & Alpenglow", "Firedancer protosol 62/62 + 4/4 official .fix, 2026 syscalls & precompiles (Poseidon, BN254, Secp256r1), pure-Blood BLS12-381 RFC 9380 + Votor verifier"],
          ].map(([tier, detail], i) => (
            <div key={tier} className="min-w-0 px-4 py-3.5">
              <p className={`font-mono text-[12px] font-semibold ${i === 2 ? "text-up" : "text-accent"}`}>{tier}</p>
              <p className="mt-1 text-[13.5px] leading-snug text-white/75">{detail}</p>
            </div>
          ))}
        </div>

        <Callout look="rule" title="Strict envelope validation, commitment depth, non-truncating GPA, and honest state semantics">
          <ul className="mt-2 grid gap-1.5 text-[15.5px] leading-[1.55]">
            <li>
              <C>2 MiB</C> body cap (<C>2,097,152 B</C>, <C>413 / -32600</C>) and single object or batch of{" "}
              <C>1..100</C> items on direct <C>https://rpc.bloodclient.app</C> (<C>256 KiB</C> / <C>1..10</C> on{" "}
              <C>/api/rpc</C> compat alias); malformed JSON returns <C>-32700</C>.
            </li>
            <li>
              Invalid methods (<C>-32601</C>) and malformed Base58 pubkeys, signatures, blockhashes, 64-hex bundle IDs,
              legacy/v0 txs &gt; <C>1,232 B</C>, or SIMD-0385 Transaction v1 (<C>0x81</C>) txs &gt; <C>4,096 B</C> fail
              at <C>-32602</C> with <C>0 external RPC</C>.
            </li>
            <li>
              <strong>Commitment levels &amp; per-IP rate limiting:</strong> supports <C>processed</C>,{" "}
              <C>confirmed</C>, and <C>finalized</C> commitment semantics across slot, height, account, block, and
              signature queries; per-IP 64-shard rate limits enforce <C>600 req/min</C> general reads and{" "}
              <C>60 req/min</C> mutating writes, returning HTTP <C>429</C> and JSON-RPC <C>-32005</C> (error strings
              redact URLs, API keys, and auth tokens within a 240-char cap).
            </li>
            <li>
              <strong>Non-truncating <C>getProgramAccounts</C>:</strong> oversized program scans never silently
              truncate; <C>blood-state</C> returns JSON-RPC <C>-32005</C> directing callers to cursor-paginated{" "}
              <C>getProgramAccountsV2</C> (<C>limit</C> + <C>paginationKey</C>).
            </li>
            <li>
              <strong>Honest execution-status &amp; balance semantics:</strong> <C>getSignatureStatuses</C> and{" "}
              <C>getTransaction</C> never synthesize a fake <C>err: null</C> for unexecuted transactions whose outcome
              has not been verified; <C>getBalance</C> and <C>getAccountInfo</C> never serve stale unexecuted balances
              as authoritative, falling back to upstream RPC (or surfacing an explicit miss under <C>bloodOnly: true</C>
              ).
            </li>
          </ul>
        </Callout>
      </Part>

      <Part id="methods">
        <P>
          All 70+ native Rust methods in <C>state/src/rpc.rs</C> — spanning core Solana chain, cluster, slot, block,
          epoch, inflation, supply, stake, account, SPL/Token-2022, transaction, priority fee, DAS, Jito/BAM bundle,
          ZK proof, and <C>blood_*</C> intelligence RPCs — are served directly in <C>blood-state</C> on{" "}
          <C>https://rpc.bloodclient.app</C> alongside live Yellowstone Dragon&apos;s Mouth gRPC at{" "}
          <C>https://grpc.bloodclient.app:443</C>, with core compatibility in <C>web/src/lib/blood-rpc.ts</C> for the
          EU-pinned (<C>fra1</C>) <C>https://bloodclient.app/api/rpc</C> alias. Hot paths bypass Tokio{" "}
          <C>spawn_blocking</C> through dual-CCD Ryzen 9 7950X isolation and <C>60 GiB</C> of DDR5 RAM (
          <C>48 GiB</C> RocksDB <C>HyperClockCache</C>, <C>6 GiB</C> 64-shard <C>HotAccountCache</C>, <C>1M</C>{" "}
          <C>MintDecimalsCache</C>, and in-RAM <C>OwnerTokenIndex</C>), fed over the Wave 2 zero-copy{" "}
          <C>/dev/shm</C> <C>BSHM</C> v3 SPMC ring from pure-Blood <C>GF(2^8)</C> Reed-Solomon FEC and 4-thread Verify
          Tiles, streaming zero-DOM JSON with in-Rust <C>zstd</C> (<C>0.01–0.04 ms</C> hot compute; <C>0.37 ms</C> for
          a 500-token whale warm lookup). Browser callers avoid CORS preflight via <C>Content-Type: text/plain</C>{" "}
          POSTs, idempotent <C>GET /v1/*</C> / <C>GET /rpc?m=...</C>, or multiplexed unary calls over{" "}
          <C>wss://rpc.bloodclient.app/ws</C>, while Wave B <C>blood-edge/</C> POPs serve regional reads in{" "}
          <C>0.005 ms</C> from live push state. Cold or stale unexecuted reads fan out over Rayon <C>QD=16</C>{" "}
          <C>batched_multi_get_cf_opt</C> before falling back transparently to upstream failover RPC (reporting{" "}
          <C>X-Blood-Rpc-Calls &ge; 1</C>) and dual-seeding verified results back into NVMe.
        </P>

        <GroupHeading>Chain, Cluster, Epoch, Inflation &amp; Blockhash (27 methods)</GroupHeading>
        <Table
          label="Chain, cluster, epoch, inflation, and blockhash JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>getHealth</MethodName>,
              "Blood Node",
              "0 RPC",
              <>Returns <C>&quot;ok&quot;</C> locally without external calls.</>,
            ],
            [
              <MethodName>getVersion</MethodName>,
              "Blood Node",
              "0 RPC",
              <>Returns <C>solana-core: &quot;blood-client-0.0.23&quot;</C>, <C>feature-set: 0</C>, <C>blood-svm: true</C>.</>,
            ],
            [
              <MethodName>getIdentity</MethodName>,
              "Blood Node",
              "0 RPC",
              <>Returns the verifying node&apos;s Ed25519 identity pubkey (<C>&#123; identity &#125;</C>).</>,
            ],
            [
              <MethodName>getGenesisHash</MethodName>,
              "Blood State",
              "0 RPC",
              <>Pre-encoded mainnet genesis hash (<C>5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d</C>) served from RAM template.</>,
            ],
            [
              <MethodName>getMinimumBalanceForRentExemption</MethodName>,
              "Blood State",
              "0 RPC",
              <>Params: <C>[dataLen, config?]</C>. Exact lamport rent-exempt minimum (<C>(dataLen + 128) * 6,960</C>) computed in-process.</>,
            ],
            [
              <MethodName>getSlot</MethodName>,
              "Blood Node",
              "0 RPC",
              <>Supports <C>processed</C>, <C>confirmed</C>, and <C>finalized</C> commitment levels directly from verified P2P state.</>,
            ],
            [
              <MethodName>getMaxRetransmitSlot</MethodName>,
              "Blood Node",
              "0 RPC",
              "Highest slot observed on retransmit / shred ingress stage.",
            ],
            [
              <MethodName>getMaxShredInsertSlot</MethodName>,
              "Blood Node",
              "0 RPC",
              "Highest slot with verified shreds inserted into the local ledger.",
            ],
            [
              <MethodName>getSlotLeader</MethodName>,
              "Blood State Prophet",
              "0 RPC",
              <>Params: <C>[config?]</C>. Current slot leader resolved O(1) from Prophet <C>ScheduleManager</C> and <C>CF_EPOCH_STAKES</C>.</>,
            ],
            [
              <MethodName>getSlotLeaders</MethodName>,
              "Blood State Prophet",
              "0 RPC",
              <>Params: <C>[startSlot, limit]</C> (<C>1..5,000</C>). Contiguous leader pubkey array from active epoch turns and <C>CF_EPOCH_STAKES</C>.</>,
            ],
            [
              <MethodName>getLeaderSchedule</MethodName>,
              "Blood State Prophet",
              "0 RPC",
              <>Params: <C>[slot?, &#123; identity? &#125;?]</C>. Full epoch relative-slot schedule or single-validator slice from P2P <C>EpochStakes</C>.</>,
            ],
            [
              <MethodName>getVoteAccounts</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              <>Params: <C>[&#123; votePubkey?, keepUnstakedDelinquents?, delinquentSlotDistance? &#125;?]</C>. Active epoch vote stakes and commissions from <C>CF_EPOCH_STAKES</C>.</>,
            ],
            [
              <MethodName>getClusterNodes</MethodName>,
              "Blood Node CRDS",
              "0 RPC",
              "Live gossip peer roster with pubkey, gossip/TPU/RPC addresses, software version, and shred version.",
            ],
            [
              <MethodName>getBlockHeight</MethodName>,
              "Blood SVM → Node",
              "0 RPC",
              <>Anchored chain height supporting <C>processed</C>, <C>confirmed</C>, and <C>finalized</C> commitment levels.</>,
            ],
            [
              <MethodName>getEpochInfo</MethodName>,
              "Blood SVM + State",
              "0 RPC",
              <>Returns <C>absoluteSlot</C>, <C>blockHeight</C>, <C>epoch</C>, <C>slotIndex</C>, <C>slotsInEpoch</C> (432,000), <C>transactionCount</C>.</>,
            ],
            [
              <MethodName>getEpochSchedule</MethodName>,
              "Blood State Sysvar",
              "0 RPC",
              <>Mainnet <C>EpochSchedule</C> sysvar (<C>slotsPerEpoch</C>, <C>leaderScheduleSlotOffset</C>, <C>warmup</C>, <C>firstNormalEpoch</C>, <C>firstNormalSlot</C>).</>,
            ],
            [
              <MethodName>getTransactionCount</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              <>Cumulative ledger transaction count anchored from verified blocks (supports <C>commitment</C>).</>,
            ],
            [
              <MethodName>getRecentPerformanceSamples</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              <>Params: <C>[limit?]</C> (up to 720). Per-window <C>numSlots</C>, <C>numTransactions</C>, <C>numNonVoteTransactions</C>, and <C>samplePeriodSecs</C>.</>,
            ],
            [
              <MethodName>getInflationGovernor</MethodName>,
              "Blood State",
              "0 RPC",
              <>Mainnet inflation parameters (<C>initial</C>, <C>terminal</C>, <C>taper</C>, <C>foundation</C>, <C>foundationTerm</C>).</>,
            ],
            [
              <MethodName>getInflationRate</MethodName>,
              "Blood State",
              "0 RPC",
              <>Current epoch inflation split (<C>total</C>, <C>validator</C>, <C>foundation</C>, <C>epoch</C>).</>,
            ],
            [
              <MethodName>getInflationReward</MethodName>,
              "Blood State + fallback",
              "Blood-first",
              <>Params: <C>[addresses[], &#123; epoch?, commitment?, minContextSlot? &#125;?]</C>. Epoch staking rewards per vote/stake address.</>,
            ],
            [
              <MethodName>getSupply</MethodName>,
              "Blood State NVMe",
              "Blood-first",
              <>Params: <C>[&#123; excludeNonCirculatingAccountsList?, commitment? &#125;?]</C>. Total, circulating, and non-circulating lamport supply.</>,
            ],
            [
              <MethodName>getLargestAccounts</MethodName>,
              "Blood State NVMe",
              "Blood-first",
              <>Params: <C>[&#123; filter?: &quot;circulating&quot; | &quot;nonCirculating&quot;, commitment? &#125;?]</C>. Top 20 lamport balances across NVMe snapshot state.</>,
            ],
            [
              <MethodName>getStakeMinimumDelegation</MethodName>,
              "Blood State",
              "0 RPC",
              <>Minimum active stake delegation in lamports under SIMD-0093 (<C>1 SOL</C>).</>,
            ],
            [
              <MethodName>getStakeActivation</MethodName>,
              "Blood State NVMe",
              "Blood-first",
              <>Params: <C>[stakePubkey, &#123; epoch?, commitment? &#125;?]</C>. Stake <C>state</C>, <C>active</C>, and <C>inactive</C> lamports from <C>SysvarStakeHistory</C>.</>,
            ],
            [
              <MethodName>getLatestBlockhash</MethodName>,
              "Blood Node + SVM",
              "0 RPC",
              <>Verified blockhash (supports <C>processed</C>, <C>confirmed</C>, <C>finalized</C>) paired with anchored <C>lastValidBlockHeight</C>.</>,
            ],
            [
              <MethodName>isBlockhashValid</MethodName>,
              "Blood Node",
              "0 RPC",
              <>Params: <C>[blockhash, config?]</C>. Checks validity directly against Blood Node&apos;s recent blockhash window.</>,
            ],
          ]}
        />

        <GroupHeading>Accounts, Balances &amp; SPL State (10 methods)</GroupHeading>
        <Table
          label="Accounts, balances, and SPL state JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>getBalance</MethodName>,
              "SVM → NVMe → fallback",
              "Blood-first",
              <>Params: <C>[address, config?]</C>. Serves verified local state when fresh; stale/unexecuted accounts fall back cleanly (never serves stale balances as authoritative).</>,
            ],
            [
              <MethodName>getAccountInfo</MethodName>,
              "SVM → NVMe → fallback",
              "Blood-first",
              <>Params: <C>[address, &#123; encoding?, dataSlice?, commitment? &#125;?]</C>. Local NVMe fast path for <C>base64</C> with exact <C>dataSlice</C>; stale/unexecuted misses fall back.</>,
            ],
            [
              <MethodName>getMultipleAccounts</MethodName>,
              "SVM → NVMe → fallback",
              "Blood-first",
              <>Params: <C>[addresses[0..100], &#123; encoding?, dataSlice?, noCache? &#125;?]</C>. Batch local lookups; only stale or missing keys hit 1 upstream fill.</>,
            ],
            [
              <MethodName>getProgramAccounts</MethodName>,
              "CF_PROGRAM_ACCOUNTS",
              "0 RPC",
              <>Params: <C>[programId, &#123; encoding?, filters?, dataSlice?, withContext? &#125;?]</C>. Secondary-indexed scan with inline <C>dataSize</C> + 8-byte discriminator; oversized scans return non-truncating <C>-32005</C> directing to <C>getProgramAccountsV2</C>.</>,
            ],
            [
              <MethodName>getProgramAccountsV2</MethodName>,
              "CF_PROGRAM_ACCOUNTS",
              "0 RPC",
              <>Params: <C>[programId, &#123; limit?: 1..10000, paginationKey?, changedSinceSlot?, filters? &#125;?]</C>. Deterministic cursor-paginated GPAv2 over RocksDB prefix seek.</>,
            ],
            [
              <MethodName>getTokenAccountsByOwner</MethodName>,
              "OwnerTokenIndex → NVMe",
              "Blood-first",
              <>Params: <C>[owner, &#123; mint &#125; | &#123; programId &#125;, config?]</C>. SPL + Token-2022 index (up to 500 accts) streamed via zero-DOM JSON + in-Rust <C>zstd</C> (500-token whale warm in <C>0.37 ms</C>).</>,
            ],
            [
              <MethodName>getTokenAccountBalance</MethodName>,
              "HotAccountCache → NVMe",
              "Blood-first",
              <>Params: <C>[tokenAccount, config?]</C>. Decodes SPL / Token-2022 balance + <C>MintDecimalsCache</C> from local state, falling back if stale/unexecuted.</>,
            ],
            [
              <MethodName>getTokenSupply</MethodName>,
              "HotAccountCache → NVMe",
              "Blood-first",
              <>Params: <C>[mint, config?]</C>. Reads 82-byte SPL / Token-2022 mint supply and decimals from local RAM/NVMe.</>,
            ],
            [
              <MethodName>getTokenLargestAccounts</MethodName>,
              "CF_MINT_HOLDERS",
              "0 RPC",
              <>Params: <C>[mint, config?]</C>. O(20) descending prefix seek on RocksDB <C>mint || (!amount_be) || ata</C> index without scanning.</>,
            ],
            [
              <MethodName>getSignaturesForAddress</MethodName>,
              "Blood State NVMe",
              "Blood-first",
              <>Params: <C>[address, &#123; limit?: 1..1000, before?, until?, bloodOnly? &#125;?]</C>. Served locally when NVMe history is complete or satisfies <C>limit</C>; otherwise falls back.</>,
            ],
          ]}
        />

        <GroupHeading>Blocks, Ledger Bounds, Transactions &amp; Execution (14 methods)</GroupHeading>
        <Table
          label="Blocks, ledger bounds, transactions, and execution JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>getBlock</MethodName>,
              "Blood State NVMe",
              "Blood-first",
              <>Params: <C>[slot, &#123; encoding?, transactionDetails?, rewards?, bloodOnly? &#125;?]</C>. Real <C>full</C> and <C>accounts</C> tx hydration from NVMe <C>CF_TXS</C>, parent <C>previousBlockhash</C>, and anchored <C>blockHeight</C>.</>,
            ],
            [
              <MethodName>getBlockCommitment</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              <>Params: <C>[slot]</C>. Stake commitment breakdown and total active stake for a verified block slot.</>,
            ],
            [
              <MethodName>getBlockProduction</MethodName>,
              "Blood State Prophet",
              "0 RPC",
              <>Params: <C>[&#123; identity?, range?: &#123; firstSlot, lastSlot? &#125;, commitment? &#125;?]</C>. Per-validator leader turns vs verified produced blocks.</>,
            ],
            [
              <MethodName>getBlockTime</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              <>Params: <C>[slot]</C>. Unix timestamp directly from <C>CF_BLOCKS</C> (with localhost Blood SVM explorer fallback).</>,
            ],
            [
              <MethodName>getBlocks</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              <>Params: <C>[startSlot, endSlot?, config?]</C> (max <C>500,000</C> slots). Walks <C>CF_BLOCKS</C> and parent chains across skipped slots.</>,
            ],
            [
              <MethodName>getBlocksWithLimit</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              <>Params: <C>[startSlot, limit, config?]</C>. Returns up to <C>limit</C> confirmed/finalized slots starting at <C>startSlot</C>.</>,
            ],
            [
              <MethodName>getFirstAvailableBlock</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              "No parameters. Returns the earliest available block slot retained in local RocksDB NVMe.",
            ],
            [
              <MethodName>minimumLedgerSlot</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              "No parameters. Returns the lowest slot with ledger metadata present in local storage.",
            ],
            [
              <MethodName>getHighestSnapshotSlot</MethodName>,
              "Blood State NVMe",
              "0 RPC",
              <>Returns <C>&#123; full, incremental &#125;</C> slots for the local snapshot baseline.</>,
            ],
            [
              <MethodName>getFeeForMessage</MethodName>,
              "Blood State",
              "Blood-first",
              <>Params: <C>[base64Message, config?]</C>. Computes signature base fee (5,000 lamports/sig) against a verified recent blockhash.</>,
            ],
            [
              <MethodName>getTransaction</MethodName>,
              "Blood SVM → NVMe",
              "Blood-first",
              <>Params: <C>[signature, &#123; encoding?, fullMeta?, bloodOnly? &#125;?]</C>. Serves local SVM/NVMe records when executed; falls back for unexecuted/full-meta traces rather than fabricating <C>err: null</C>.</>,
            ],
            [
              <MethodName>getSignatureStatuses</MethodName>,
              "SVM → Node → fallback",
              "Blood-first",
              <>Params: <C>[signatures[1..256], config?]</C>. Never fabricates <C>err: null</C> for unexecuted txs; falls back to verify execution outcome whenever local replay did not execute the tx.</>,
            ],
            [
              <MethodName>simulateTransaction</MethodName>,
              "Blood SVM sBPF",
              "Blood-first",
              <>Params: <C>[encodedTx, config?]</C>. Local sBPF execution with 1-shot NVMe hydration (up to 100 keys) and fallback when <C>sigVerify</C> or unexecuted accounts require it.</>,
            ],
            [
              <MethodName>sendTransaction</MethodName>,
              "QUIC / Jito Turbo",
              "0 RPC",
              <>Params: <C>[signedTx, &#123; encoding?, bloodOnly?, jito?, bundleOnly?, ... &#125;?]</C>. Direct QUIC + <C>tpu_forwards_quic</C>, Blood Turbo auto Jito-tip <C>tokio::select!</C> dual-rail, or MEV-private Jito.</>,
            ],
          ]}
        />

        <GroupHeading>Priority Fees (2 methods)</GroupHeading>
        <Table
          label="Priority fee JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>getRecentPrioritizationFees</MethodName>,
              "Blood SVM",
              "0 RPC",
              <>Params: <C>[addresses[0..128]?]</C>. Standard Solana <C>[&#123; slot, prioritizationFee &#125;]</C> window (global or per-account hot buffer).</>,
            ],
            [
              <MethodName>getPriorityFeeEstimate</MethodName>,
              "Blood SVM",
              "0 RPC",
              <>Params: <C>[&#123; accountKeys?, account?, priorityLevel?, options? &#125;]</C>. Helius-compatible 6-level micro-lamport/CU oracle.</>,
            ],
          ]}
        />

        <GroupHeading>Token DAS (2 methods)</GroupHeading>
        <Table
          label="Token DAS JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>getAsset</MethodName>,
              "Blood SVM + fallback",
              "Blood-first",
              <>Params: <C>&#123; id &#125;</C> or <C>[mint]</C>. Metaplex/Helius <C>FungibleToken</C> schema plus <C>blood_forensics</C> (cap, holders, curve, pool, authorities, extensions).</>,
            ],
            [
              <MethodName>getAssetsByOwner</MethodName>,
              "Blood SVM + fallback",
              "Blood-first",
              <>Params: <C>&#123; ownerAddress, page?, limit? &#125;</C> or <C>[wallet]</C>. Paginated (<C>1..1000</C>) fungible balances with ATA and live USDC <C>price_info</C>.</>,
            ],
          ]}
        />

        <GroupHeading>Jito Bundles &amp; BAM (7 methods)</GroupHeading>
        <Table
          label="Jito bundle and BAM JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>sendBundle</MethodName>,
              "Jito + BAM DBI",
              "0 RPC",
              <>Params: <C>[signedTxs[1..5], &#123; encoding?: &quot;base58&quot; | &quot;base64&quot; &#125;?]</C>. Default <C>base58</C>. Local signature validation + parallel HTTP/2 keep-alive fanout across Jito Block Engine and Jito BAM Direct Bundle Ingest (<C>amsterdam.mainnet.bam.jito.wtf</C>).</>,
            ],
            [
              <MethodName>sendJitoTransaction</MethodName>,
              "Jito + BAM DBI",
              "0 RPC",
              <>Params: <C>[signedTx, &#123; encoding?, bundleOnly? &#125;?]</C>. Direct single-transaction Jito + BAM submission over Amsterdam HTTP/2.</>,
            ],
            [
              <MethodName>simulateBundle</MethodName>,
              "Blood SVM sBPF",
              "0 RPC",
              <>Params: <C>[&#123; encodedTransactions &#125;, config?]</C>. Sequential 1..5 tx dry-run in local sBPF VM with NVMe hydration and aggregate CU total.</>,
            ],
            [
              <MethodName>getBundleStatuses</MethodName>,
              "Jito + Blood NVMe",
              "0 RPC",
              <>Params: <C>[bundleIds[1..5]]</C> (64-hex IDs). Jito Block Engine query cross-verified against Blood NVMe and SVM signature status indices.</>,
            ],
            [
              <MethodName>getInflightBundleStatuses</MethodName>,
              "Blood Jito Relay",
              "0 RPC",
              <>Params: <C>[bundleIds[1..5]]</C>. Real-time in-flight landing status via multi-region Jito Block Engine relay.</>,
            ],
            [
              <MethodName>getTipAccounts</MethodName>,
              "Blood Node",
              "0 RPC",
              "No parameters. Returns all 8 official Solana mainnet Jito tip accounts locally.",
            ],
            [
              <MethodName>getTipFloor</MethodName>,
              "TipFloorOracle · RAM",
              "0 RPC",
              <>No parameters (also at <C>GET /v1/tip-floor</C>). Zero-hop 30-slot rolling p25/p50/p75/p95/p99 + EMA computed live from verified on-chain tips to all 8 Jito tip accounts.</>,
            ],
          ]}
        />

        <GroupHeading>Blood-Native Intelligence, Proofs &amp; ZK (11 methods)</GroupHeading>
        <Table
          label="Blood-native intelligence, proofs, and ZK JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>blood_getPriorityFees</MethodName>,
              "Blood SVM",
              "0 RPC",
              <>Params: <C>[account?]</C>. Full 7-tier fee oracle (<C>min</C>..<C>max</C>) with <C>microLamportsPerCu</C>, <C>solPer200kCu</C>, and per-slot percentile series.</>,
            ],
            [
              <MethodName>blood_getSchedule</MethodName>,
              "Blood State Prophet",
              "0 RPC",
              "No parameters. Prophet ChaCha20 epoch schedule status, active validators, strict lock state, and leader hit telemetry.",
            ],
            [
              <MethodName>blood_getLive</MethodName>,
              "Blood Node + State",
              "0 RPC",
              "No parameters. Live slot head, peer count, courier QUIC telemetry, and Prophet warm-leader state.",
            ],
            [
              <MethodName>blood_getExplorerOverview</MethodName>,
              "Blood SVM + Node",
              "0 RPC",
              "No parameters. Live verified blocks, recent transactions, SOL fundings, and node telemetry snapshot.",
            ],
            [
              <MethodName>blood_getFundingAncestry</MethodName>,
              "Blood SVM",
              "0 RPC",
              <>Params: <C>[wallet]</C> or <C>&#123; address &#125;</C>. Multi-hop SOL funding ancestry (<C>fundingChain</C>, <C>fundedChildren</C>, <C>rootFunder</C>, entity labels).</>,
            ],
            [
              <MethodName>blood_getTerminalSpoofs</MethodName>,
              "Blood SVM",
              "0 RPC",
              <>Params: <C>[wallet]</C> or <C>&#123; address &#125;</C>. Trading terminal attribution and decoy-mask spoofing proofs (<C>realName</C>, <C>decoyName</C>, <C>maskKind</C>).</>,
            ],
            [
              <MethodName>blood_getProof</MethodName>,
              "Blood State Proof",
              "0 RPC",
              <>Cryptographic block, transaction, and account proof artifacts anchored to local verified state.</>,
            ],
            [
              <MethodName>blood_getEpochValidators</MethodName>,
              "Blood State Prophet",
              "0 RPC",
              <>Active epoch validator stake distribution and BLS metadata from <C>CF_EPOCH_STAKES</C>.</>,
            ],
            [
              <MethodName>getCompressedAccount</MethodName>,
              "Blood State ZK",
              "0 RPC",
              <>Reads Light Protocol compressed account state tracked locally by <C>ZkWatcher</C>.</>,
            ],
            [
              <MethodName>getCompressedAccountProof</MethodName>,
              "Blood State ZK",
              "0 RPC",
              <>Merkle inclusion proof for a locally indexed compressed account.</>,
            ],
            [
              <MethodName>blood_verifyGroth16</MethodName>,
              "Blood State ZK",
              "0 RPC",
              <>Pure-Rust BN254 Groth16 pairing verification inside <C>state/src/zk.rs</C>.</>,
            ],
          ]}
        />

        <Callout look="note" title="Routing nuances and Blood-specific config flags">
          <ul className="mt-2 grid gap-2.5 text-[16.5px] leading-[1.6]">
            <li>
              <C>getTransaction</C> &amp; <C>getSignatureStatuses</C>: Executed transactions in Blood SVM&apos;s
              20,000-tx ring resolve locally (<C>X-Blood-Rpc-Calls: 0</C>). Unexecuted transactions never receive a
              fabricated <C>err: null</C> — they fall back to upstream RPC to verify real execution status unless{" "}
              <C>bloodOnly: true</C> is explicitly set. Requests asking for <C>encoding: &quot;jsonParsed&quot;</C>,{" "}
              <C>&quot;base64+zstd&quot;</C>, or <C>fullMeta: true</C> also pass through for full parsed inner
              instruction metadata.
            </li>
            <li>
              <C>getBalance</C>, <C>getAccountInfo</C> &amp; <C>getMultipleAccounts</C>: Local NVMe state is served
              when fresh and authoritative; stale or unexecuted accounts fall back cleanly rather than returning stale
              balances as authoritative. Passing <C>noCache: true</C> skips the 10-second, 2,000-entry Hybrid LRU cache
              (flag stripped before forwarding).
            </li>
            <li>
              <C>getProgramAccounts</C>: Backed by RocksDB <C>CF_PROGRAM_ACCOUNTS</C> with inline <C>dataSize</C> and
              8-byte discriminator filters. When a scan exceeds safe single-response bounds, <C>blood-state</C> never
              silently truncates — it returns JSON-RPC <C>-32005</C> instructing callers to paginate deterministically
              via <C>getProgramAccountsV2</C>.
            </li>
            <li>
              <C>sendTransaction</C>: Runs a dual-rail write path with zero upstream RPC overhead. On the direct QUIC
              rail, the leader courier maintains a <C>LEADS_NS = 2s</C> full 4-slot leader lock, fans out over parallel{" "}
              <C>tpu_forwards_quic</C> sockets, receives early block confirmations via <C>Tap.confirm_from_lane</C>,
              and communicates over non-blocking HTTP/1.1 keep-alive. On the Jito rail, requests pin to Amsterdam
              &rarr; Frankfurt proximity endpoints over persistent HTTP/2 keep-alive. <strong>Blood Turbo</strong>{" "}
              automatically inspects wire transactions for Jito tip transfers and engages <C>tokio::select!</C>{" "}
              first-ACK dual-rail racing across QUIC and Jito at <C>0 RPC</C>. On Wave B <C>blood-edge/</C> POPs, the
              regional Write-Relay races the nearest regional Jito Block Engine against Amsterdam Blood Prophet QUIC
              and triggers a <C>2.5 s</C> post-write read-your-writes consistency bypass (matching <C>edge/</C>) so
              subsequent reads observe fresh origin state immediately. Explicit Blood routing flags (all stripped
              before any fallback): <C>bloodOnly: true</C> disables upstream failover; <C>jito: true</C> forces QUIC +
              Jito dual-rail racing; <C>bundleOnly: true</C> routes strictly to Jito Block Engine and never leaks wire
              bytes to QUIC or public RPC.
            </li>
            <li>
              <C>simulateTransaction</C>: Runs locally in Blood SVM&apos;s sBPF VM (with automatic 1-shot NVMe
              cold-account hydration up to 100 keys) at <C>0 RPC</C> whenever <C>sigVerify !== true</C>,{" "}
              <C>replaceRecentBlockhash !== false</C>, and no <C>accounts</C> post-state dump is requested. Setting{" "}
              <C>sigVerify: true</C>, <C>replaceRecentBlockhash: false</C>, or an <C>accounts</C> filter delegates
              directly to upstream RPC for strict Ed25519 signature checks or custom post-execution account captures.
            </li>
          </ul>
        </Callout>
      </Part>

      <Part id="fees">
        <P>
          Blood Client operates a zero-RPC, real-time priority fee oracle inside <C>svm/fees.blood</C> that observes
          every verified mainnet transaction as blocks arrive from <C>node/</C>, prior to any DEX or venue filtering.
          Rather than polling external RPC nodes, <C>FeeOracle.hear_tx</C> inspects each transaction&apos;s{" "}
          <C>ComputeBudgetProgram</C> instructions directly from the raw block stream: discriminator <C>3</C> (
          <C>SetComputeUnitPrice</C>, little-endian <C>u64</C> micro-lamports per compute unit) alongside{" "}
          <C>Transaction.settle_terms</C> parsing discriminator <C>2</C> (<C>SetComputeUnitLimit</C>, <C>u32</C>),{" "}
          <C>1</C> (<C>RequestHeapFrame</C>), and <C>4</C> (<C>SetLoadedAccountsDataSizeLimit</C>).
        </P>

        <P>
          When a block closes (<C>FeeOracle.finish_block</C>), up to <C>4,096</C> non-zero paid tips are sorted in
          place to compute exact nearest-rank percentiles (<C>min</C>, <C>p25</C>, <C>p50</C>, <C>p75</C>, <C>p90</C>,{" "}
          <C>p99</C>, <C>max</C>) and written into a bounded <C>150</C>-slot ring buffer (~25&ndash;60 KB RAM total).
          In parallel, a bounded <C>256</C>-entry hot writable account table stores the last <C>20</C> non-zero tips
          paid against each contended pool or mint (up to 4 writable keys per transaction, using a 4-slot cold eviction
          probe so busy AMM pools stay resident). Across the default <C>20</C>-slot rolling window,{" "}
          <C>FeeOracle.tiers</C> computes the median of each per-slot percentile across paid slots, damping single-slot
          spam spikes while tracking genuine congestion within seconds.
        </P>

        <Table
          label="20-slot priority fee oracle percentile mapping"
          head={["Helius level", "Blood tier", "Percentile basis", "Usage & SOL formula"]}
          named={[1, 2, 3]}
          widths="135px 125px 155px minmax(0,1fr)"
          rows={[
            [
              <C>min</C>,
              <C>min</C>,
              "Window minimum",
              "Lowest non-zero paid tip observed across the 20-slot window.",
            ],
            [
              <C>low</C>,
              <C>economy</C>,
              "Median of p25",
              "Background transfers and non-time-sensitive maintenance transactions.",
            ],
            [
              <C>medium</C>,
              <C>standard</C>,
              "Median of p50",
              <>Default value returned for <C>priorityFeeEstimate</C> when no <C>priorityLevel</C> is passed.</>,
            ],
            [
              <C>high</C>,
              <C>fast</C>,
              "Median of p75",
              <>Competitive DEX swaps (Blood UI <C>Auto</C> / <C>Fast</C> floors: 25k / 50k &micro;L/CU, caps 5M / 8M).</>,
            ],
            [
              <C>veryHigh</C>,
              <C>turbo</C>,
              "Median of p90",
              <>Congested token launches and hot-pool contention (UI <C>Turbo</C>: floor 150k, cap 12M &micro;L/CU).</>,
            ],
            [
              <C>unsafeMax</C>,
              <>
                <C>ultra</C> / <C>max</C>
              </>,
              "Median of p99 / max",
              <>
                Peak-slot inclusion (<C>unsafeMax = max(ultra, max)</C>; UI <C>Ultra</C> capped at 15M). Cost at
                200k CU: <C>(microLamportsPerCu * 200_000) / 1e15</C> SOL.
              </>,
            ],
          ]}
        />

        <P>
          Wave A also runs a zero-hop in-process <C>FeeOracle</C> directly inside <C>blood-state</C>, ingesting live
          verified blocks alongside <C>svm/fees.blood</C> with zero localhost HTTP hops on hot reads. The oracle
          powers <C>getPriorityFeeEstimate</C>, <C>getRecentPrioritizationFees</C>, <C>blood_getPriorityFees</C>,{" "}
          <C>bloodStateSubscribe</C> WS pushes, idempotent <C>GET https://rpc.bloodclient.app/v1/fees</C>, and the
          compat endpoint <C>GET https://bloodclient.app/api/fees[?account=&lt;pubkey&gt;]</C> (EU-pinned <C>fra1</C>,
          120 req/min).
        </P>

        <Code code={FEE_ESTIMATE_REQ} file="POST https://rpc.bloodclient.app (request)" lang="json" />
        <Code code={FEE_ESTIMATE_RES} file="200 OK · X-Blood-Source: blood-svm · X-Blood-Rpc-Calls: 0 · X-Blood-Latency-Ms: 0" lang="json" />
      </Part>

      <Part id="websocket">
        <P>
          <C>wss://rpc.bloodclient.app/ws</C> is a full-duplex multiplexed Rust WebSocket server in{" "}
          <C>state/src/ws.rs</C> inside <C>blood-state</C>, served behind Caddy TLS on Amsterdam bare metal (with
          zero-overhead upgrade passthrough when <C>edge/</C> is active; legacy <C>wss://node.bloodclient.app/ws</C>{" "}
          remains an alias). Backed by an O(1)-indexed <C>SubscriptionHub</C> (<C>state/src/events.rs</C>) and{" "}
          <C>StateDb</C>, it combines all 6 standard Solana Geyser streams, Blood&apos;s unified{" "}
          <C>bloodStateSubscribe</C> push stream, shred-level <C>BTAP v2</C> (<C>?early=1</C>) ingestion feeding{" "}
          <C>processed</C> WS commitment before block completion, AND non-blocking unary JSON-RPC 2.0 dispatch for all
          70+ native methods (up to <C>16</C> concurrent in-flight calls per socket) over one persistent connection.
          Browser clients share this socket via <C>web/src/lib/blood-socket.ts</C> (falling back cleanly to
          zero-preflight <C>Content-Type: text/plain</C> POSTs when closed), while Wave B <C>blood-edge/</C> POPs hold
          persistent <C>bloodStateSubscribe</C> + dynamic <C>accountSubscribe</C> streams to serve regional reads in{" "}
          <C>0.005 ms</C> with zero single-user cache misses. Clients may send single JSON-RPC 2.0 text frames or batch
          arrays of up to <C>16</C> requests per frame (max frame size <C>64 KiB</C>; binary frames return{" "}
          <C>-32600</C>).
        </P>

        <Table
          label="Native Geyser & Blood state WebSocket subscriptions on wss://rpc.bloodclient.app/ws"
          head={["Subscribe / Unsubscribe", "Notification", "Filters & params", "Encoding & behavior"]}
          named={[1, 2, 3]}
          widths="180px 180px minmax(0,1.1fr) minmax(0,1.25fr)"
          rows={[
            [
              <>
                <MethodName>slotSubscribe</MethodName>
                <br />
                <MethodName>slotUnsubscribe</MethodName>
              </>,
              <MethodName>slotNotification</MethodName>,
              "Takes no parameters.",
              <>Emits <C>&#123; parent, root, slot &#125;</C> on every indexed block (<C>root = slot - 32</C>).</>,
            ],
            [
              <>
                <MethodName>blockSubscribe</MethodName>
                <br />
                <MethodName>blockUnsubscribe</MethodName>
              </>,
              <MethodName>blockNotification</MethodName>,
              <>
                <C>&quot;all&quot;</C> or <C>&#123; mentionsAccountOrProgram &#125;</C>; optional <C>commitment</C>,{" "}
                <C>encoding</C>, <C>transactionDetails</C>, <C>showRewards</C>.
              </>,
              "Pushes block header, blockhash, parentSlot, and matching tx signatures and logs directly on block commit.",
            ],
            [
              <>
                <MethodName>signatureSubscribe</MethodName>
                <br />
                <MethodName>signatureUnsubscribe</MethodName>
              </>,
              <MethodName>signatureNotification</MethodName>,
              <>
                <C>[signature, &#123; commitment?, enableReceivedNotification? &#125;?]</C>.
              </>,
              "One-shot auto-removing sub. Checks RocksDB before and after registration; already-confirmed txs emit immediately.",
            ],
            [
              <>
                <MethodName>accountSubscribe</MethodName>
                <br />
                <MethodName>accountUnsubscribe</MethodName>
              </>,
              <MethodName>accountNotification</MethodName>,
              <>
                <C>[pubkey, &#123; encoding?, commitment? &#125;?]</C>. O(1) pubkey index.
              </>,
              <>
                <C>base64</C> (default), <C>base64+zstd</C>, or <C>jsonParsed</C> (SPL / Token-2022 parsed; falls back
                to <C>base64</C>). Shared encoding cache across listeners.
              </>,
            ],
            [
              <>
                <MethodName>logsSubscribe</MethodName>
                <br />
                <MethodName>logsUnsubscribe</MethodName>
              </>,
              <MethodName>logsNotification</MethodName>,
              <>
                <C>&quot;all&quot;</C>, <C>&quot;allWithVotes&quot;</C>, or <C>&#123; mentions: [pubkey] &#125;</C>{" "}
                (strictly 1 pubkey).
              </>,
              <>
                O(1) mention map with per-tx <C>sub_id</C> deduplication. <C>&quot;all&quot;</C> excludes vote txs.
                Emits <C>&#123; signature, err, logs &#125;</C>.
              </>,
            ],
            [
              <>
                <MethodName>programSubscribe</MethodName>
                <br />
                <MethodName>programUnsubscribe</MethodName>
              </>,
              <MethodName>programNotification</MethodName>,
              <>
                <C>[programId, &#123; encoding?, filters? &#125;?]</C>. Up to <C>8</C> filters: <C>dataSize</C> and{" "}
                <C>memcmp</C> (&le; 128 decoded bytes, <C>base58</C> or <C>base64</C>).
              </>,
              <>
                O(1) owner-program index evaluated in memory. Encodings: <C>base64</C>, <C>base64+zstd</C>,{" "}
                <C>jsonParsed</C>. Emits <C>&#123; pubkey, account &#125;</C> when all filters match.
              </>,
            ],
            [
              <>
                <MethodName>bloodStateSubscribe</MethodName>
                <br />
                <MethodName>bloodStateUnsubscribe</MethodName>
              </>,
              <MethodName>bloodStateNotification</MethodName>,
              "Takes no parameters. Multiplexes cleanly with unary JSON-RPC on the same socket.",
              <>
                Pushes unified <C>slot</C>, <C>parent</C>, <C>blockhash</C>, <C>lastValidBlockHeight</C>, in-process{" "}
                <C>FeeOracle</C> tiers, <C>live</C> node telemetry, and <C>schedule</C> snapshots directly into{" "}
                <C>blood-socket.ts</C> RAM and regional <C>blood-edge/</C> POPs.
              </>,
            ],
          ]}
        />

        <Code code={WS_PROGRAM_SUB_REQ} file="wss://rpc.bloodclient.app/ws (subscribe)" lang="json" />
        <Code code={WS_PROGRAM_SUB_NOTIF} file="wss://rpc.bloodclient.app/ws (programNotification)" lang="json" />

        <Callout look="rule" title="Heartbeat keepalive, capacity caps, and non-blocking backpressure">
          <C>state/src/ws.rs</C> sends an RFC 6455 <C>Ping</C> frame (<C>blood-ws</C>) every <C>20</C> seconds. Any
          peer that misses a <C>Pong</C> before the next tick is closed with status <C>1001</C> (
          <C>keep-alive ping timeout</C>); inbound client <C>Ping</C> frames receive automatic <C>Pong</C> replies.
          The hub bounds concurrency to <C>4,096</C> active sockets (closing excess connections with <C>1008 Policy</C>)
          and <C>128</C> simultaneous subscriptions per socket (JSON-RPC <C>-32005</C>), with an RAII drop guard (
          <C>ClientGuard</C>) guaranteeing zero subscription leaks on disconnect or cancellation. Each socket receives
          a bounded <C>512</C>-frame MPSC queue; during block fanout, <C>SubscriptionHub::publish_block</C> releases
          its read lock before dispatching via strictly non-blocking <C>try_send</C>, so a slow reader drops excess
          frames on its own channel without ever stalling the indexer or fast peers.
        </Callout>
      </Part>

      <Part id="quickstart">
        <P>
          Point any existing <C>@solana/web3.js</C> client at <C>https://rpc.bloodclient.app</C> with{" "}
          <C>wsEndpoint: &quot;wss://rpc.bloodclient.app/ws&quot;</C> for a zero-code-change migration to HTTP/3 QUIC
          direct reads, zero-preflight <C>text/plain</C> browser POSTs, idempotent <C>GET /v1/*</C> endpoints, and
          multiplexed Geyser + <C>bloodStateSubscribe</C> WebSocket streams (with Wave B <C>blood-edge/</C> regional
          Push-Edge POPs and optional <C>edge/</C> Anycast acceleration; <C>https://bloodclient.app/api/rpc</C> stays
          live as an EU-pinned <C>fra1</C> alias).
        </P>

        <Code code={QUICKSTART_TS} file="blood-connection.ts" lang="typescript" />

        <P>
          Use a batched <C>curl -i</C> request to verify live chain head, blockhash, and 20-slot priority fee tiers in
          one round trip while confirming <C>X-Blood-Rpc-Calls: 0</C> directly in the HTTP response headers.
        </P>

        <Code code={QUICKSTART_CURL} file="batch-verify.sh" lang="shellscript" />

        <Callout look="note" title="Interactive workbench, live speed test, and related architecture">
          Test all 70+ native Rust RPC methods interactively, inspect live WebSocket, Yellowstone gRPC (
          <C>https://grpc.bloodclient.app:443</C>), and SSE frames, and run the
          browser-measured{" "}
          <strong>Live RPC Speed Test</strong> (benchmarking 6 live mainnet queries: <C>getSlot</C>,{" "}
          <C>getLatestBlockhash</C>, <C>getBalance</C>, <C>getTokenAccountsByOwner</C>, <C>getPriorityFeeEstimate</C>,
          and <C>getAccountInfo</C> head-to-head against PublicNode, Solana Mainnet RPC, or any custom HTTPS endpoint)
          on the <A href="/rpc">Blood RPC Workbench</A>. For internals of the 1.25B-account NVMe state store and local
          sBPF simulator, see <A href="/docs/svm-state">SVM &amp; State</A>; for atomic bundle execution and
          MEV-protected routing, see <A href="/docs/jito-mev">Jito &amp; MEV</A>.
        </Callout>
      </Part>
    </Chapter>
  );
}
