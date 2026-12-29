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

// Zero-RPC chain head, blockhash, and cold-account balance reads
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

const QUICKSTART_CURL = `# Direct JSON-RPC 2.0 batch (up to 10 calls) to Amsterdam bare metal (or via optional Anycast Edge)
curl -i -sS -X POST https://rpc.bloodclient.app \\
  -H "Content-Type: application/json" \\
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

# Inspect the returned proof headers:
#   X-Blood-Source: mixed          (blood-node + blood-svm)
#   X-Blood-Rpc-Calls: 0           (zero third-party upstream calls)
#   X-Blood-Latency-Ms: 0.02       (0.01-0.04 ms hot server compute via 150 ms SWR + 64-shard RAM)
#   X-Blood-Edge-Colo: FRA         (present when served via optional edge/ Cloudflare Anycast Worker)`;

export async function BloodRpcApi() {
  return (
    <Chapter slug="rpc-api">
      <Part id="endpoints">
        <Figures
          items={[
            ["30", "JSON-RPC 2.0 methods"],
            ["6", "native Geyser WS streams"],
            ["0.01–0.04 ms", "hot read server compute"],
            ["0 RPC", "on local Blood hits"],
          ]}
        />

        <P>
          Blood RPC exposes a drop-in Solana JSON-RPC 2.0, Metaplex/Helius DAS, Priority Fee Oracle, QUIC write-path,
          and Jito Block Engine surface served directly from Amsterdam bare metal at{" "}
          <C>https://rpc.bloodclient.app</C> and <C>wss://rpc.bloodclient.app/ws</C>. Direct DNS <C>A</C> +{" "}
          <C>HTTPS</C> (<C>alpn=h3,h2</C>) records advertise HTTP/3 QUIC and HTTP/2 directly into Caddy TLS over a
          Linux <C>BBR</C> + <C>fq</C> pacing + <C>initcwnd 32</C> transport stack, dispatching natively inside{" "}
          <C>blood-state</C> (<C>state/src/rpc.rs</C> and <C>state/src/ws.rs</C>) with zero-
          <C>spawn_blocking</C> 64-shard <C>HotAccountCache</C> + <C>MintDecimalsCache</C>, RocksDB{" "}
          <C>HyperClockCache</C> + Rayon <C>QD=16</C> <C>batched_multi_get_cf_opt</C>, and a 150 ms proactive SWR
          refresher achieving <C>0.01–0.04 ms</C> server compute on hot reads. An optional Cloudflare Anycast Edge
          Worker (<C>edge/</C>) fronts the Amsterdam origin for sub-20 ms global reads via L1 300 ms SWR +
          Singleflight, L2 immutable cache, 2.5 s post-write consistency bypass, and transparent WebSocket passthrough.
          Every response reports proof telemetry in <C>X-Blood-Source</C>, <C>X-Blood-Rpc-Calls</C>, and{" "}
          <C>X-Blood-Latency-Ms</C> (plus <C>X-Blood-Edge-Cache</C>, <C>X-Blood-Edge-Colo</C>, and{" "}
          <C>X-Blood-Origin-Ms</C> when routed via Anycast Edge); <C>https://bloodclient.app/api/rpc</C> (EU-pinned{" "}
          <C>fra1</C>) remains live as a backward-compatible alias.
        </P>

        <Table
          label="Public Blood RPC, WebSocket, and SSE endpoints"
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
                Primary single-hop Rust JSON-RPC 2.0 endpoint inside <C>blood-state</C> (<C>state/src/rpc.rs</C>)
                behind Caddy TLS with direct <C>A</C> + <C>HTTPS</C> (<C>alpn=h3,h2</C>) HTTP/3 QUIC, <C>BBR</C> +{" "}
                <C>fq</C> + <C>initcwnd 32</C>, zero-<C>spawn_blocking</C> 64-shard <C>HotAccountCache</C> +{" "}
                <C>MintDecimalsCache</C>, RocksDB <C>HyperClockCache</C>, Rayon <C>QD=16</C>{" "}
                <C>batched_multi_get_cf_opt</C>, and 150 ms proactive SWR (<C>0.01–0.04 ms</C> hot compute) across all
                30 methods (single or batch 1..10), <C>GET /</C> manifest (<C>blood-client-0.0.23</C>), and browser
                CORS.
              </>,
            ],
            [
              "Native Geyser WS",
              <span className="text-[14px]"><C>wss://rpc.bloodclient.app/ws</C></span>,
              <>
                Direct RFC 6455 WebSocket stream from <C>blood-state</C> (<C>state/src/ws.rs</C>) behind Amsterdam
                Caddy TLS (with zero-overhead upgrade passthrough when <C>edge/</C> Anycast Edge is active) supporting
                all 6 Solana subscribe streams and their 6 unsubscribe counterparts (up to 16 calls per WS batch frame).
                Legacy <C>wss://node.bloodclient.app/ws</C> remains supported as an alias.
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
                same 30-method surface, <C>GET /api/rpc</C> capability manifest, and proof headers for existing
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
                Zero-RPC Server-Sent Events push feed streaming verified <C>blocks</C>, <C>swaps</C>, <C>spoofs</C>,{" "}
                <C>fundings</C>, and <C>fees</C> deltas (<C>?channels=...&amp;since=&lt;slot&gt;</C>) with 10 s{" "}
                <C>: ping</C> keepalives and clean 50 s reconnect handoff.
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
              "Server-side handler compute time in milliseconds measured inside Amsterdam state/src/rpc.rs — 0.01–0.04 ms on hot reads served from the 64-shard HotAccountCache / 150 ms SWR refresher and sub-millisecond on HyperClockCache + Rayon QD=16 NVMe lookups.",
            ],
            [
              <span className="text-[15px]"><C>X-Blood-Edge-Cache</C></span>,
              <>
                <C>HIT-L1</C>, <C>STALE-L1</C>, <C>HIT-L2</C>, <C>MISS</C>, <C>BYPASS</C>, <C>STALE-ON-ERROR</C>
              </>,
              "Optional Anycast Edge (edge/) cache state. HIT-L1 and STALE-L1 serve from the 300 ms SWR + Singleflight RAM cache; HIT-L2 serves from city-local PoP cache; BYPASS triggers on writes, simulations, and during the 2.5 s post-write consistency window.",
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

        <div className="card grid grid-cols-1 divide-y divide-white/10 sm:grid-cols-4 sm:divide-x sm:divide-y-0">
          {[
            ["Transport · HTTP/3 + Edge", "A + HTTPS alpn=h3,h2, BBR/fq/initcwnd 32, optional edge/ Anycast"],
            ["Hot Read · state/src/rpc.rs", "64-shard HotAccountCache + MintDecimalsCache, 150 ms SWR, 0.01–0.04 ms"],
            ["NVMe & Write · L3 + Turbo", "HyperClockCache + Rayon QD=16, AMS→FRA Jito H2, Turbo select! QUIC"],
            ["Proof Headers", "X-Blood-Rpc-Calls: 0 · X-Blood-Latency-Ms · X-Blood-Edge-Colo"],
          ].map(([tier, detail], i) => (
            <div key={tier} className="min-w-0 px-4 py-3.5">
              <p className={`font-mono text-[12px] font-semibold ${i === 3 ? "text-up" : "text-accent"}`}>{tier}</p>
              <p className="mt-1 text-[13.5px] leading-snug text-white/75">{detail}</p>
            </div>
          ))}
        </div>

        <Callout look="rule" title="Strict envelope validation, batch caps, and error sanitization">
          <ul className="mt-2 grid gap-1.5 text-[15.5px] leading-[1.55]">
            <li>
              <C>256 KiB</C> body cap (<C>413 / -32600</C>); malformed JSON returns <C>-32700</C>; single object or batch of <C>1..10</C> items.
            </li>
            <li>
              Invalid methods (<C>-32601</C>) and malformed Base58 pubkeys, signatures, blockhashes, 64-hex bundle IDs, or txs &gt; <C>1,232</C> bytes fail at <C>-32602</C> with <C>0 RPC</C>.
            </li>
            <li>
              Error strings redact URLs, API keys, and auth tokens (240-char cap); rate limits enforce <C>600 req/min</C> general and <C>60 req/min</C> send bursts (<C>429 / -32005</C>).
            </li>
          </ul>
        </Callout>
      </Part>

      <Part id="methods">
        <P>
          All 30 methods in <C>BLOOD_RPC_METHODS</C> are served natively in Rust by <C>blood-state</C> (
          <C>state/src/rpc.rs</C>) on <C>https://rpc.bloodclient.app</C>, with full parity in{" "}
          <C>web/src/lib/blood-rpc.ts</C> for the EU-pinned (<C>fra1</C>) <C>https://bloodclient.app/api/rpc</C>{" "}
          backward-compatible alias. Hot read paths bypass Tokio <C>spawn_blocking</C> completely through a 64-shard{" "}
          <C>HotAccountCache</C>, <C>MintDecimalsCache</C>, and 150 ms proactive SWR background refresher for chain
          head, blockhash, and priority fee state (<C>0.01–0.04 ms</C> compute). Cold multi-account and token-index
          reads fan out across Level 3 RocksDB NVMe backed by <C>HyperClockCache</C> and Rayon <C>QD=16</C>{" "}
          <C>batched_multi_get_cf_opt</C>, before a bounded 2,000-entry (10 s TTL) hybrid LRU cache. Upstream RPC
          fallback is reached only when a cold key, deep historical range, or upstream-only encoding cannot be
          satisfied locally, and cold account reads dual-seed back into Blood SVM and Blood State NVMe automatically.
        </P>

        <GroupHeading>Chain &amp; Blockhash (7 methods)</GroupHeading>
        <Table
          label="Chain and blockhash JSON-RPC methods"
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
              <MethodName>getSlot</MethodName>,
              "Blood Node",
              "0 RPC",
              "Verified chain head slot directly from Blood Node gossip/repair state.",
            ],
            [
              <MethodName>getBlockHeight</MethodName>,
              "Blood SVM → Node",
              "0 RPC",
              <>Anchored chain height from <C>/market/rpc/epoch</C>; <C>finalized</C> uses fallback unless <C>bloodOnly: true</C>.</>,
            ],
            [
              <MethodName>getEpochInfo</MethodName>,
              "Blood SVM",
              "0 RPC",
              <>Returns <C>absoluteSlot</C>, <C>blockHeight</C>, <C>epoch</C>, <C>slotIndex</C>, <C>slotsInEpoch</C> (432,000), <C>transactionCount</C>.</>,
            ],
            [
              <MethodName>getLatestBlockhash</MethodName>,
              "Blood Node + SVM",
              "0 RPC",
              <>Verified blockhash (400 ms server coalesce) paired with anchored <C>lastValidBlockHeight</C>.</>,
            ],
            [
              <MethodName>isBlockhashValid</MethodName>,
              "Blood Node",
              "0 RPC",
              <>Params: <C>[blockhash]</C>. Checks validity directly against Blood Node&apos;s recent blockhash window.</>,
            ],
          ]}
        />

        <GroupHeading>Accounts, Balances &amp; SPL State (5 methods)</GroupHeading>
        <Table
          label="Accounts, balances, and SPL state JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>getBalance</MethodName>,
              "SVM → NVMe → LRU",
              "0 RPC (warm)",
              <>Params: <C>[address, config?]</C>. Resolves across SVM RAM, 1.25B-account NVMe, and LRU; cold misses dual-seed back.</>,
            ],
            [
              <MethodName>getAccountInfo</MethodName>,
              "SVM → NVMe → LRU",
              "0 RPC (warm)",
              <>Params: <C>[address, &#123; encoding?, dataSlice? &#125;?]</C>. Local 0-RPC fast path for <C>base64</C> with exact <C>dataSlice</C> slicing.</>,
            ],
            [
              <MethodName>getMultipleAccounts</MethodName>,
              "SVM → NVMe → LRU",
              "0 RPC (warm)",
              <>Params: <C>[addresses[0..100], &#123; encoding?, dataSlice?, noCache? &#125;?]</C>. Batch SVM + NVMe lookups; only misses hit 1 upstream fill.</>,
            ],
            [
              <MethodName>getTokenAccountsByOwner</MethodName>,
              "Blood State NVMe",
              "0 RPC (warm)",
              <>Params: <C>[owner, &#123; mint &#125; | &#123; programId &#125;, config?]</C>. Full SPL + Token-2022 NVMe index (up to 500 accts) in <C>base64</C> or <C>jsonParsed</C>.</>,
            ],
            [
              <MethodName>getSignaturesForAddress</MethodName>,
              "Blood State NVMe",
              "0 RPC (warm)",
              <>Params: <C>[address, &#123; limit?: 1..1000, before?, until?, bloodOnly? &#125;?]</C>. Served at 0 RPC when NVMe history is complete or satisfies <C>limit</C>.</>,
            ],
          ]}
        />

        <GroupHeading>Blocks, Transactions &amp; Execution (5 methods)</GroupHeading>
        <Table
          label="Blocks, transactions, and execution JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>getBlock</MethodName>,
              "Blood SVM → NVMe",
              "0 RPC (warm)",
              <>Params: <C>[slot, &#123; encoding?, transactionDetails?, bloodOnly? &#125;?]</C>. Supports <C>full</C>, <C>signatures</C>, <C>accounts</C>, <C>none</C>; adds <C>blood</C> telemetry.</>,
            ],
            [
              <MethodName>getTransaction</MethodName>,
              "Blood SVM → NVMe",
              "0 RPC (warm)",
              <>Params: <C>[signature, &#123; encoding?, fullMeta?, bloodOnly? &#125;?]</C>. Serves <C>json</C>, <C>base64</C>, and <C>base58</C> locally from SVM 20k ring and NVMe.</>,
            ],
            [
              <MethodName>getSignatureStatuses</MethodName>,
              "SVM → Node → NVMe",
              "0 RPC (warm)",
              <>Params: <C>[signatures[1..256], config?]</C>. Batch SVM statuses, Node <C>/sent</C>, and batch NVMe lookup before any fallback.</>,
            ],
            [
              <MethodName>simulateTransaction</MethodName>,
              "Blood SVM sBPF",
              "0 RPC (local)",
              <>Params: <C>[encodedTx, config?]</C>. Local sBPF execution with 1-shot NVMe hydration (up to 100 keys) and optional <C>innerInstructions</C>.</>,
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
              "Blood SVM",
              "0 RPC (warm)",
              <>Params: <C>&#123; id &#125;</C> or <C>[mint]</C>. Metaplex/Helius <C>FungibleToken</C> schema plus <C>blood_forensics</C> (cap, holders, curve, pool, authorities, extensions).</>,
            ],
            [
              <MethodName>getAssetsByOwner</MethodName>,
              "Blood SVM",
              "0 RPC",
              <>Params: <C>&#123; ownerAddress, page?, limit? &#125;</C> or <C>[wallet]</C>. Paginated (<C>1..1000</C>) fungible balances with ATA and live USDC <C>price_info</C>.</>,
            ],
          ]}
        />

        <GroupHeading>Jito Bundles (5 methods)</GroupHeading>
        <Table
          label="Jito bundle JSON-RPC methods"
          head={METHOD_HEAD}
          named={METHOD_NAMED}
          widths={METHOD_WIDTHS}
          dense
          rows={[
            [
              <MethodName>sendBundle</MethodName>,
              "Blood Jito Relay",
              "0 RPC",
              <>Params: <C>[signedTxs[1..5], &#123; encoding?: &quot;base58&quot; | &quot;base64&quot; &#125;?]</C>. Default <C>base58</C>. Local signature validation + Amsterdam &rarr; Frankfurt proximity-pinned HTTP/2 keep-alive Jito relay.</>,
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
          ]}
        />

        <GroupHeading>Blood-Native Intelligence (4 methods)</GroupHeading>
        <Table
          label="Blood-native intelligence JSON-RPC methods"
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
          ]}
        />

        <Callout look="note" title="Routing nuances and Blood-specific config flags">
          <ul className="mt-2 grid gap-2.5 text-[16.5px] leading-[1.6]">
            <li>
              <C>getTransaction</C>: Default and <C>encoding: &quot;json&quot;</C> resolve from Blood SVM&apos;s 20,000-tx
              ring and then Blood State NVMe (<C>0 RPC</C>); <C>encoding: &quot;base64&quot;</C> and{" "}
              <C>&quot;base58&quot;</C> serve raw wire bytes directly from NVMe (<C>0 RPC</C>). Requests asking for{" "}
              <C>encoding: &quot;jsonParsed&quot;</C>, <C>&quot;base64+zstd&quot;</C>, or <C>fullMeta: true</C> pass
              through to upstream RPC for full parsed inner instruction metadata unless <C>bloodOnly: true</C> is set.
            </li>
            <li>
              <C>getMultipleAccounts</C>: Passing <C>noCache: true</C> in the config object skips the 10-second,
              2,000-entry Hybrid LRU cache while still resolving from Blood SVM RAM and Level 3 Blood State NVMe before
              any upstream fill. The flag is stripped before forwarding.
            </li>
            <li>
              <C>sendTransaction</C>: Runs a dual-rail write path with zero upstream RPC overhead. On the direct QUIC
              rail, the leader courier maintains a <C>LEADS_NS = 2s</C> full 4-slot leader lock, fans out over parallel{" "}
              <C>tpu_forwards_quic</C> sockets, receives early block confirmations via <C>Tap.confirm_from_lane</C>,
              and communicates over non-blocking HTTP/1.1 keep-alive. On the Jito rail, requests pin to Amsterdam
              &rarr; Frankfurt proximity endpoints over persistent HTTP/2 keep-alive. <strong>Blood Turbo</strong>{" "}
              automatically inspects wire transactions for Jito tip transfers and engages <C>tokio::select!</C>{" "}
              first-ACK dual-rail racing across QUIC and Jito at <C>0 RPC</C>. Explicit Blood routing flags (all
              stripped before any fallback): <C>bloodOnly: true</C> disables upstream failover; <C>jito: true</C>{" "}
              forces QUIC + Jito dual-rail racing; <C>bundleOnly: true</C> routes strictly to Jito Block Engine and
              never leaks wire bytes to QUIC or public RPC. When served via <C>edge/</C>, every write triggers a 2.5 s
              post-write consistency bypass so subsequent reads observe fresh origin state immediately.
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
          The same oracle powers <C>getPriorityFeeEstimate</C>, <C>getRecentPrioritizationFees</C>,{" "}
          <C>blood_getPriorityFees</C>, and the REST companion endpoint{" "}
          <C>GET https://bloodclient.app/api/fees[?account=&lt;pubkey&gt;]</C> (EU-pinned <C>fra1</C>, 120 req/min).
        </P>

        <Code code={FEE_ESTIMATE_REQ} file="POST https://rpc.bloodclient.app (request)" lang="json" />
        <Code code={FEE_ESTIMATE_RES} file="200 OK · X-Blood-Source: blood-svm · X-Blood-Rpc-Calls: 0 · X-Blood-Latency-Ms: 0" lang="json" />
      </Part>

      <Part id="websocket">
        <P>
          <C>wss://rpc.bloodclient.app/ws</C> is a native Rust WebSocket server in <C>state/src/ws.rs</C> inside{" "}
          <C>blood-state</C>, served behind Caddy TLS on Amsterdam bare metal alongside <C>state/src/rpc.rs</C> (with
          zero-overhead WebSocket upgrade passthrough when <C>edge/</C> Anycast Edge is enabled; legacy{" "}
          <C>wss://node.bloodclient.app/ws</C> remains active as an alias). It is backed by an O(1)-indexed{" "}
          <C>SubscriptionHub</C> (<C>state/src/events.rs</C>) and the local RocksDB <C>StateDb</C>. Every block indexed
          off the verified P2P shred stream fans out notifications directly in memory without polling RPC. Clients can
          send single JSON-RPC 2.0 text frames or batch arrays of up to <C>16</C> requests per frame (max frame size{" "}
          <C>64 KiB</C>; binary frames are rejected with <C>-32600</C>).
        </P>

        <Table
          label="Native Geyser WebSocket subscriptions on wss://rpc.bloodclient.app/ws"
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
          direct reads (with optional global Anycast Edge acceleration via <C>edge/</C>) and native Geyser WebSocket
          streams (<C>https://bloodclient.app/api/rpc</C> remains live as an EU-pinned <C>fra1</C> backward-compatible
          alias).
        </P>

        <Code code={QUICKSTART_TS} file="blood-connection.ts" lang="typescript" />

        <P>
          Use a batched <C>curl -i</C> request to verify live chain head, blockhash, and 20-slot priority fee tiers in
          one round trip while confirming <C>X-Blood-Rpc-Calls: 0</C> directly in the HTTP response headers.
        </P>

        <Code code={QUICKSTART_CURL} file="batch-verify.sh" lang="shellscript" />

        <Callout look="note" title="Interactive workbench, live speed test, and related architecture">
          Test all 30 methods interactively, inspect live WebSocket and SSE frames, and run the browser-measured{" "}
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
