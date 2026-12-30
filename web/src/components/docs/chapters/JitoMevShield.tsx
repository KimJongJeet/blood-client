import { JITO_TIP_ACCOUNTS } from "@/lib/jito";
import { Chapter, partsOf } from "../Chapter";
import { Code } from "../Code";
import { Table } from "../Table";
import { A, C, Callout, Figures, P } from "../Text";

const Part = partsOf("jito-mev");

const SIMULATE_BUNDLE_REQUEST = `{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "simulateBundle",
  "params": [
    {
      "encodedTransactions": [
        "<base64-tx-0-create-ata-and-swap>",
        "<base64-tx-1-tip-jito-account>"
      ]
    },
    {
      "encoding": "base64",
      "innerInstructions": true
    }
  ]
}`;

const SIMULATE_BUNDLE_RESPONSE = `{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "context": {
      "apiVersion": "blood-svm",
      "slot": 487427000
    },
    "value": {
      "summary": "succeeded",
      "transactionResults": [
        {
          "err": null,
          "logs": ["Program ... success"],
          "unitsConsumed": 94120,
          "returnData": null,
          "innerInstructions": []
        },
        {
          "err": null,
          "logs": ["Program 11111111111111111111111111111111 success"],
          "unitsConsumed": 150,
          "returnData": null,
          "innerInstructions": []
        }
      ],
      "totalUnitsConsumed": 94270
    }
  }
}`;

const SEND_BUNDLE_REQUEST = `{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "sendBundle",
  "params": [
    [
      "<base64-tx-0-create-ata-and-swap>",
      "<base64-tx-1-tip-jito-account>"
    ],
    {
      "encoding": "base64"
    }
  ]
}`;

const ATTACH_JITO_TIP_SNIPPET = `export function attachJitoTip(
  web3: typeof import("@solana/web3.js"),
  user: PublicKey,
  order: Order,
  tipLamports: number,
  priorityFeeMicroLamports?: number,
): Order {
  const lamports = Number.isFinite(tipLamports) ? Math.floor(tipLamports) : 0;
  if (lamports <= 0 || hasJitoTipInstruction(order)) return order;

  const tipIx = web3.SystemProgram.transfer({
    fromPubkey: user,
    toPubkey: new web3.PublicKey(pickJitoTipAccount()),
    lamports,
  });

  const withTip: Order = { ...order, instructions: [...order.instructions, tipIx] };
  if (measureOrder(web3, user, withTip, priorityFeeMicroLamports) <= MAX_TX_BYTES) {
    return withTip;
  }

  // Drop the optional 5-byte Blood attribution memo so the tip stays inside 1,232 bytes.
  const first = order.instructions[0];
  if (first && first.programId.toBase58() === MEMO_V2_ID) {
    return { ...order, instructions: [...order.instructions.slice(1), tipIx] };
  }

  return withTip;
}`;

const codeCell = (text: string) => <span className="font-mono text-[#ffc9a8]">{text}</span>;
const headerStack = (lines: readonly string[]) => (
  <span className="block space-y-0.5 font-mono text-[14px] leading-[1.45] text-[#ffc9a8]">
    {lines.map((line) => (
      <span key={line} className="block break-words">{line}</span>
    ))}
  </span>
);

export async function JitoMevShield() {
  return (
    <Chapter slug="jito-mev">
      <Part id="relay">
        <Figures
          items={[
            ["3.62 ms", "Amsterdam Block Engine relay hop"],
            ["1–5 txs", "atomic bundle size"],
            ["8", "official mainnet tip accounts"],
            ["Blood-first", "local dry-run & bundle sim"],
          ]}
        />
        <P>
          Blood relays Jito bundles directly from our Amsterdam state engine host (<C>state/src/jito.rs</C>) over persistent keep-alive TCP connections (<C>tcp_nodelay</C>, 30 s keep-alive, 8 idle sockets per host). From Amsterdam, the primary hop to Jito&apos;s Amsterdam Block Engine completes in a 3.62 ms median, with Frankfurt (~9.4 ms), Mainnet GeoDNS, New York, and Tokyo ordered right behind it in <C>JITO_REGIONS</C>.
        </P>
        <P>
          Region selection uses a lock-free round-robin cursor (<C>AtomicUsize</C>) paired with monotonic per-region cooldown timestamps (<C>AtomicU64::fetch_max</C>). Any HTTP <C>429</C> or JSON-RPC <C>-32097</C> rate-limit response cools that region down (2 s default in <C>JitoRelay</C>, honoring <C>Retry-After</C> up to 30 s) and fails over immediately to the next healthy engine; HTTP <C>5xx</C>, timeouts, and transport failures apply a 5 s cooldown. Terminal client errors such as <C>-32602</C> return immediately without penalizing a healthy region. Optional <C>JITO_UUID</C> credentials travel in <C>x-jito-auth</C> and are stripped from every log and error path.
        </P>
        <Table
          label="Jito JSON-RPC methods exposed on /api/rpc"
          head={["Method", "Execution path", "Upstream RPC"]}
          named={[2]}
          widths="240px minmax(0,1fr) 128px"
          rows={[
            [codeCell("sendBundle"), <>Validates 1–5 signed legacy or v0 transactions locally (<C>base58</C> or <C>base64</C>), then relays through <C>POST /state/jito/bundles</C> to Jito <C>/api/v1/bundles</C>.</>, codeCell("0 RPC")],
            [codeCell("simulateBundle"), <>Executes 1–5 transactions sequentially inside Blood&apos;s in-process sBPF VM with Level 3 NVMe cold-account hydration.</>, codeCell("0 RPC*")],
            [codeCell("getBundleStatuses"), <>Queries final landing status for 1–5 bundle IDs via <C>POST /state/jito/statuses</C> and cross-verifies signatures against Blood NVMe and SVM state.</>, codeCell("0 RPC")],
            [codeCell("getInflightBundleStatuses"), <>Queries real-time in-flight status (last 5 minutes) for 1–5 bundle IDs through <C>POST /state/jito/inflight</C>.</>, codeCell("0 RPC")],
            [codeCell("getTipAccounts"), <>Returns all 8 verified mainnet Jito tip pubkeys directly from <C>JITO_TIP_ACCOUNTS</C> without leaving the edge.</>, codeCell("0 RPC")],
          ]}
        />
        <P>
          All five methods live alongside standard Solana JSON-RPC and DAS methods on <C>/api/rpc</C> (see <A href="/docs/rpc-api">Blood RPC &amp; WS</A>). The asterisk on <C>simulateBundle</C> reflects cold-account hydration: when every account sits in Blood SVM or Level 3 RocksDB NVMe, simulation executes at zero upstream RPC calls and stamps <C>X-Blood-Rpc-Calls: 0</C>.
        </P>
      </Part>

      <Part id="simulate">
        <P>
          Standard <C>simulateTransaction</C> checks one transaction against a static bank snapshot. Multi-transaction bundles break that assumption whenever transaction <C>i+1</C> consumes an associated token account created, SOL wrapped, or pool reserve shifted by transaction <C>i</C>.
        </P>
        <P>
          Blood&apos;s <C>simulateBundle</C> packs 1–5 decoded wire transactions into a compact binary frame (<C>[count: u8] + count * ([tx_len: u32 LE] + tx_bytes)</C> via <C>encodeSimulateBundle</C>) and posts it to <C>POST /market/rpc/simulate-bundle</C> (or <C>?inner=1</C> when <C>innerInstructions: true</C> is requested). Inside <C>svm/state_rpc.blood</C>, <C>simulate_bundle</C> executes <C>tx[0] .. tx[n-1]</C> sequentially over a mutable state overlay so account mutations flow cleanly across transactions in the bundle. Execution stops on the first failing transaction index <C>k</C>, returning <C>TransactionFailure: [k, err]</C>, its signature, per-transaction logs, compute units, and <C>totalUnitsConsumed</C>, while skipping <C>k+1 .. n-1</C>.
        </P>
        <P>
          When Blood&apos;s hot SVM bank reports <C>sure: false</C> with missing or stale accounts (up to 100 keys), <C>handleSimulateBundle</C> in <C>web/src/lib/blood-rpc.ts</C> batch-reads those accounts from Level 3 RocksDB NVMe (<C>POST /state/accounts</C>), seeds the VM via <C>POST /market/rpc/seed</C>, and retries <C>simulate-bundle</C> once at zero external RPC cost. Only keys absent or stale on NVMe trigger a single batched upstream <C>getMultipleAccounts</C> write-through into <C>/state/seed</C>.
        </P>
        <Code code={SIMULATE_BUNDLE_REQUEST} file="POST /api/rpc · simulateBundle request" lang="json" />
        <Code code={SIMULATE_BUNDLE_RESPONSE} file="200 OK · X-Blood-Source: blood-state · X-Blood-Rpc-Calls: 0" lang="json" />
        <Code code={SEND_BUNDLE_REQUEST} file="POST /api/rpc · sendBundle (X-Blood-Source: blood-jito)" lang="json" />
      </Part>

      <Part id="shield">
        <P>
          One-click <strong>MEV Shield</strong> is wired through one shared client store (<C>web/src/lib/mev-shield.ts</C> and <C>web/src/lib/use-mev-shield.ts</C>) across DEX <C>SwapCard</C>, Screener <C>TradeBox</C>, and <C>QuickBuy</C>. Preferences persist under <C>blood.mevShield.v1</C> (defaulting to <C>enabled: false</C>, <C>tipSol: 0.001</C>, <C>dryRun: true</C>) and stay synchronized across mounted panes and tabs via <C>blood:mev-shield-change</C> and <C>storage</C> events.
        </P>
        <P>
          When MEV Shield is enabled, <C>carry.ts</C> attaches a Jito tip transfer and posts <C>{`{ transaction, again, jito: true, dryRun }`}</C> to <C>POST /api/send</C>. The server routes Step B directly through <C>jitoSendTransaction</C> with <C>bundleOnly: true</C>, hitting <C>/state/jito/transactions</C> and Jito&apos;s <C>/api/v1/transactions?bundleOnly=true</C> endpoint so the swap lands atomically inside a revert-protected private bundle and returns <C>x-bundle-id</C>.
        </P>
        <Callout look="rule" title="Zero-leak invariant: bundleOnly never falls back to public mempools">
          Whenever <C>jito: true</C> is set on <C>POST /api/send</C>, the <C>if (useJito)</C> branch sets <C>bundleOnly: true</C> and returns unconditionally on every outcome — acceptance (<C>200</C>), rate limit (<C>429</C>), or rejection and timeout (<C>502</C>). Execution never falls through to Blood Node QUIC (<C>giveToNode</C>) or public <C>sendTransaction</C> RPC. Even when <C>follow()</C> in <C>web/src/lib/journey.ts</C> passes the 4 s <C>HELP_MS</C> window and calls <C>give(true)</C>, the retry stays strictly <C>jito: true</C> with <C>helped: false</C>, eliminating public mempool sandwich exposure.
        </Callout>
      </Part>

      <Part id="dryrun">
        <P>
          Before broadcasting any swap with <C>dryRun: true</C> on its first attempt (<C>!again</C>), <C>web/src/app/api/send/route.ts</C> executes <C>runZeroRpcDryRun(bytes, 2_500)</C>. Unlike generic RPC preflight, <C>runZeroRpcDryRun</C> never calls an external RPC node — not even when cold accounts are missing from RAM.
        </P>
        <P>
          Within a hard 2.5 s wall-clock ceiling (<C>DRY_RUN_BUDGET_MS</C>), it sends the raw wire bytes to <C>POST /market/rpc/simulate</C> (up to 1,400 ms). If the VM reports <C>sure: false</C> with up to 100 missing or stale accounts, it batch-fetches them from Level 3 RocksDB NVMe (<C>POST /state/accounts</C>, up to 900 ms), verifies every entry is <C>known &amp;&amp; sure &amp;&amp; !stale</C>, seeds Blood SVM via <C>POST /market/rpc/seed</C> (up to 700 ms), and retries <C>POST /market/rpc/simulate</C> once (up to 1,000 ms). If the VM proves a deterministic failure — slippage breach, insufficient lamports, frozen token account, or invalid state — <C>/api/send</C> formats the error via <C>why()</C> and halts with HTTP <C>422</C> before spending priority fees or burning a Jito tip. If the VM is unavailable or unsure within budget, dry-run degrades safely to <C>X-Blood-Dry-Run: skipped</C> so valid trades are never blocked.
        </P>
        <Table
          label="HTTP status codes and verification headers on POST /api/send"
          head={["Status", "Response headers", "Outcome"]}
          named={[1]}
          widths="76px 280px minmax(0,1fr)"
          rows={[
            [
              codeCell("200"),
              headerStack(["X-Blood-Source: blood-jito", "X-Blood-Rpc-Calls: 0", "X-Blood-Dry-Run: passed | skipped"]),
              'Accepted privately via Jito bundleOnly relay. Returns signature, by: "jito", optional bundleId, and dryRunPassed.',
            ],
            [
              codeCell("400"),
              "Standard JSON error response",
              "Transaction exceeds 1,232 bytes, fails VersionedTransaction deserialization, or invokes a program outside isAllowedSendPrograms.",
            ],
            [
              codeCell("422"),
              headerStack(["X-Blood-Source: blood-svm", "X-Blood-Rpc-Calls: 0", "X-Blood-Dry-Run: failed"]),
              "Deterministic 0-RPC pre-flight failure (slippage exceeded, insufficient balance, frozen or invalid account). Halted before burning gas or Jito tips.",
            ],
            [
              codeCell("429"),
              headerStack(["X-Blood-Source: blood-jito", "X-Blood-Rpc-Calls: 0"]),
              "Jito Block Engine rate limit (-32097 / HTTP 429) or per-visitor 60 req/min send cap. Never falls back to public mempool.",
            ],
            [
              codeCell("502"),
              headerStack(["X-Blood-Source: blood-jito", "X-Blood-Rpc-Calls: 0"]),
              "Jito Block Engine rejection, 4 s relay timeout, or upstream transport error under jito: true. Preserves zero-leak guarantee.",
            ],
          ]}
        />
      </Part>

      <Part id="tips">
        <P>
          Jito tips pay directly to one of the 8 official Solana mainnet tip accounts (<C>JITO_TIP_ACCOUNTS</C>). The Rust relay rotates through them atomically via <C>next_tip_account()</C> and the browser selects across all 8 via <C>pickJitoTipAccount()</C>, spreading writable-account locks across concurrent bundles. Tip presets in <C>web/src/lib/mev-shield.ts</C> offer <C>0.0005</C>, <C>0.001</C> (default), <C>0.005</C>, and <C>0.01</C> SOL, clamped by <C>clampJitoTipSol</C> to <C>[0.0001, 0.25]</C> SOL at 6-decimal precision.
        </P>
        <P>
          Both <C>SwapCard</C> and <C>TradeBox</C> protect users from failed full-balance swaps by adding the active tip to the base <C>0.01 SOL</C> fee-and-rent reserve (<C>KEEP = 10_000_000n</C>; <C>keepSol = KEEP + BigInt(mev.tipLamports)</C>). Clicking <C>Max</C> subtracts both reserves automatically, and manual entries where <C>balance &lt; units + tipReserve</C> reject before opening the wallet signer.
        </P>
        <P>
          In <C>web/src/lib/carry.ts</C>, <C>attachJitoTip</C> guards against duplicate tips (<C>hasJitoTipInstruction</C>), appends a <C>SystemProgram.transfer</C> instruction, and compiles the full legacy message with compute-budget instructions via <C>measureOrder</C> against Solana&apos;s <C>1,232</C>-byte raw packet ceiling (<C>MAX_TX_BYTES</C>). When a complex 2-hop swap plus tip overflows 1,232 bytes and instruction <C>0</C> is Blood&apos;s optional 5-byte attribution memo (<C>MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr</C>), <C>attachJitoTip</C> drops the memo automatically so the Jito tip stays inside one packet. On 2-hop quotes, <C>buildHopOrders</C> sizes the combined transaction with the tip already attached before deciding whether both legs fit atomically or split into two sequential orders.
        </P>
        <Code code={ATTACH_JITO_TIP_SNIPPET} file="web/src/lib/carry.ts" lang="typescript" />
        <Table
          label="Official Solana mainnet Jito tip accounts"
          head={["Index", "Tip account pubkey (base58)", "Selection"]}
          named={[2]}
          widths="70px minmax(0,1fr) 180px"
          rows={JITO_TIP_ACCOUNTS.map((account, i) => [
            codeCell(String(i)),
            <span key={account} className="break-all font-mono text-[15px] text-white/90">{account}</span>,
            i === 0 ? "Round-robin / random pool" : "Lock-free write-lock spread",
          ])}
        />
      </Part>
    </Chapter>
  );
}
