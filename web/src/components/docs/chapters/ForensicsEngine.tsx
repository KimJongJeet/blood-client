import { Chapter, partsOf } from "../Chapter";
import { Code } from "../Code";
import { Table } from "../Table";
import { A, C, Callout, Figures, P } from "../Text";

const Part = partsOf("forensics");

const mono = (text: React.ReactNode) => (
  <span className="font-mono text-[15px] text-[#ffc9a8] [overflow-wrap:anywhere]">{text}</span>
);

const FUNDER_INGEST_CODE = `// svm/funder.blood — O(1) first-funder ring & zero-allocation SOL transfer filter
pub const FUNDERS_FULL: u64 = 400_000        // scales to BM_FUNDERS_FULL = 2,000,000 on bare metal
pub const FUNDER_MIN_LAMPORTS: u64 = 1_000_000 // 0.001 SOL threshold

pub fn Market.hear_funders(mut m: Market, store: Store, t: Transaction, raw: [u8], keys: [Key], writes: [bool], key_cap: u64) {
    if t.signers == 0 || key_cap < 2 { return }
    let has_system = false
    for i in 0..t.orders.len() {
        let p = t.orders[i].program
        if p >= key_cap { continue }
        let prog = keys[p]
        if prog == SYSTEM { has_system = true }
        else if is_swap_or_router_program(prog) { return } // drop swap fees & MEV tips
    }
    if !has_system { return }
    for i in 0..t.orders.len() {
        let ix = t.orders[i]
        if ix.program >= key_cap || keys[ix.program] != SYSTEM { continue }
        let op = std.bytes.load_u32_le(raw, ix.data)
        let lamports: u64 = if op == 2 && ix.length == 12 {
            std.bytes.load_u64_le(raw, ix.data + 4)          // SystemProgram.Transfer
        } else if op == 0 && ix.length == 52 && std.bytes.load_u64_le(raw, ix.data + 12) == 0
            && key_at(raw, ix.data + 20) == SYSTEM {
            std.bytes.load_u64_le(raw, ix.data + 4)          // 0-space System CreateAccount
        } else { continue }
        if lamports < FUNDER_MIN_LAMPORTS { continue }
        let (fi, ti) = (raw[ix.accounts].to_u64(), raw[ix.accounts + 1].to_u64())
        if fi >= t.signers || !writes[fi] || !writes[ti] { continue }
        let (from, to) = (keys[fi], keys[ti])
        if from == to || from == SYSTEM || is_ignored_funder_dest(store, to) { continue }
        m.funders.record(to, from, lamports, m.now.to_u32(), m.slot) // first-funder-wins
    }
}`;

const SPOOF_DETECT_CODE = `// svm/origin.blood — flat decoy & proportional fee validation inside Blood SVM
pub fn is_flat_decoy_fee(paid: u64, trade_sol: u64) -> bool {
    if paid == 1 { return true }
    if paid == 1_000 && (trade_sol == 0 || trade_sol > 250_000) { return true }
    // 101,000 lamports is a known mainnet masking constant; allow only inside 0.007..0.022 SOL
    if paid == 101_000 && (trade_sol == 0 || trade_sol < 7_000_000 || trade_sol > 22_000_000) {
        return true
    }
    false
}

pub fn is_real_terminal_fee(paid: u64, trade_sol: u64) -> bool {
    if paid == 0 || is_flat_decoy_fee(paid, trade_sol) { return false }
    if trade_sol > 0 {
        // Real terminals charge ~25–150 bps; require >= 15 bps (0.15%) to reject dust spoofs.
        if paid <= std.u64.MAX / 2_000 && trade_sol <= std.u64.MAX / 3 {
            if paid * 2_000 < trade_sol * 3 { return false }
        }
        if paid < 1_000 && (trade_sol >= 200_000 || paid < 100 || paid * 200 < trade_sol) {
            return false
        }
        if paid > 5_000_000 && paid <= std.u64.MAX / 4 && paid * 4 > trade_sol {
            return false
        }
        return true
    }
    paid >= 5_000
}`;

const SPOOF_JSON_CODE = `{
  "address": "7xKX...9pQm",
  "primaryTerminal": { "code": 19, "id": "custom-bot", "name": "Custom Bot", "count": 14 },
  "terminals": [{ "code": 19, "id": "custom-bot", "name": "Custom Bot", "count": 14 }],
  "spoofs": [
    {
      "real": { "code": 19, "id": "custom-bot", "name": "Custom Bot" },
      "decoy": { "code": 2, "id": "axiom", "name": "Axiom" },
      "maskKind": 5,
      "count": 14,
      "proof": "Private bot router wrapped swap spoofing Axiom"
    }
  ],
  "totalMaskedTrades": 14,
  "caughtSpoofing": true,
  "source": "blood-svm"
}`;

const CANDLES_HEADER_CODE = `// web/src/app/api/candles/[mint]/route.ts — Blood-first OHLCV path
const RING_CACHE_MAX = 400;
const RING_CACHE_TTL_MS = 30_000;
const RING_CANDLES_MAX = 1_000;

const BLOOD_HEADERS = {
  "X-Blood-Source": "blood-svm",
  "X-Blood-Rpc-Calls": "0",
  "X-Blood-Jupiter-Calls": "0",
  "cache-control": "public, max-age=0, s-maxage=2, stale-while-revalidate=10",
} as const;

// Reads /market/candles/<mint>/<stepSec>/<count>[/<before>] from Blood SVM RAM
// and merges into the 400-entry LRU warm ring cache so restarts never drop live charts.`;

export async function ForensicsEngine() {
  return (
    <Chapter slug="forensics">
      <Part id="ancestry">
        <P>
          Every trading wallet on Solana starts with an initial SOL transfer. Instead of scraping transaction histories over rate-limited RPC calls after a token launches, <C>blood-svm</C> builds a live funding ancestry graph continuously from verified mainnet blocks as they stream out of <C>blood-node</C>. On every block, <C>Market.hear_funders</C> in <C>svm/funder.blood</C> scans top-level instructions in <C>O(instructions)</C> with zero heap allocations and captures verified signer-authorized transfers of at least <C>0.001 SOL</C> (<C>1,000,000</C> lamports) through <C>SystemProgram.Transfer</C> (opcode <C>2</C>) or zero-space System-owned <C>CreateAccount</C> (opcode <C>0</C>).
        </P>
        <P>
          To keep the graph dedicated to true wallet provenance rather than swap noise, <C>hear_funders</C> drops any transaction invoking a DEX, AMM, aggregator, or terminal router program (<C>is_swap_or_router_program</C>) and ignores known sink destinations including the 8 official Jito tip accounts, 8 pump.fun protocol fee accounts, verified terminal fee wallets, known programs, and executable or non-System-owned accounts. Accepted edges enter <C>Funders</C> under strict first-funder-wins semantics inside an <C>O(1)</C> hash-indexed circular ring (<C>400,000</C> entries standard; <C>2,000,000</C> on bare metal, currently holding <C>940k+</C> active mainnet funders in RAM) and persist in <C>BLOODMK1</C> binary snapshots at <C>84</C> bytes per edge.
        </P>
        <Code code={FUNDER_INGEST_CODE} file="svm/funder.blood" lang="blood" />
        <P>
          When inspecting any wallet via <C>/market/explorer/address/&lt;ADDR&gt;</C> or the Blood-native JSON-RPC method <C>blood_getFundingAncestry</C>, <C>svm/explorer.blood</C> walks up to <C>3</C> ancestor hops cycle-safely (<C>wallet -&gt; parent -&gt; grandparent -&gt; root</C>) and runs a scan-bounded reverse lookup (<C>EXP_FUNDER_SCAN_CAP = 400,000</C>) to surface sibling wallets funded by the same source (<C>fundedChildren</C>). In <C>web/src/lib/forensics-read.ts</C>, <C>KNOWN_FUNDERS</C> tags over 60 verified mainnet entities across centralized exchange hot wallets (Binance, OKX, Bybit, Coinbase, KuCoin, Gate.io, MEXC, Kraken, Bitget, HTX, Crypto.com, Upbit, Robinhood, Bitfinex, Bitstamp), cross-chain bridges and instant exchangers (ChangeNOW, FixedFloat, Relay, Mayan, deBridge, Wormhole, Allbridge, Circle CCTP, LayerZero), shielded privacy pools (Privacy Cash, Elusiv), and trading-bot fee routers.
        </P>
      </Part>

      <Part id="clusters">
        <P>
          Supply-concentration analysis runs in <C>analyzeForensics</C> (<C>web/src/lib/forensics-read.ts</C>) over live holder, transfer, and 2-hop funder tables streamed directly from <C>/market/forensics/&lt;MINT&gt;</C>. The graph evaluates up to <C>48</C> top non-market holders (<C>MAX_NODES = 48</C>) and automatically injects up to <C>10</C> zero-balance puppeteer hub nodes (<C>MAX_HUB_NODES = 10</C>), capturing 0%-balance creators who already dumped, external token distributors, shared private mother wallets, 2-hop grandparents, and coordinated exchange/bridge hubs, before merging connected components with Union-Find into up to <C>16</C> ranked clusters and <C>140</C> prioritized edges.
        </P>
        <Table
          label="On-chain cluster and sniper detection signals"
          head={["Signal Type", "Detection Mechanism", "On-Chain Evidence", "Priority / Risk Weight"]}
          named={[1, 2, 3]}
          widths="minmax(0,0.88fr) minmax(0,1.15fr) minmax(0,1.25fr) minmax(0,0.85fr)"
          rows={[
            [
              <>Stealth / hidden split (<C>transfer</C>, <C>hidden</C>)</>,
              "SPL transfer graph & zero-buy holder check (buys === 0 or receivedPct >= 0.05% across whole history).",
              "Direct creator-to-holder or external Distributor Hub transfers splitting supply across fresh wallets.",
              "Priority 6 (highest); counts toward cabalPct & clusteredPct",
            ],
            [
              <>Block-0 launch bundle (<C>bundle</C>, <C>bundler</C>)</>,
              "Compares each non-creator holder's firstSlot against the token's exact birthSlot (slotDelta === 0).",
              "2+ wallets acquiring supply in the exact mint creation slot, typical of Jito launch bundles.",
              "Priority 5; counts toward block0Bundlers & cabalPct",
            ],
            [
              <>2-hop & dev collusion (<C>hop2</C>)</>,
              "Matches distinct private parent funders to a shared grandparent or collides holder ancestry with the creator's parent/grandparent.",
              "Multi-hop funding trees splitting SOL through throwaway intermediary wallets before buying.",
              "Priority 4; counts toward multiHopTrees & cabalPct",
            ],
            [
              <>Co-funded cluster (<C>funder</C>)</>,
              "Groups non-market holders funded directly by the same private SOL wallet or creator address.",
              "Shared first-funder edge from Funders ring (lamports >= 0.001 SOL, transfer timing window).",
              "Priority 3; injects Mother Wallet hub & raises cabalPct",
            ],
            [
              <>CEX / bridge / mixer burst (<C>bridge</C>)</>,
              "Sliding 15-minute burst detector (900 s) over wallets funded from the same labeled entity within 24 h of launch.",
              "2+ fresh wallets exiting the same exchange, instant exchanger, bridge solver, or privacy pool together.",
              "Priority 2; flags bridgeFunded & injects Entity hub",
            ],
            [
              <>Delayed & sync buy wave (<C>delayed</C>, <C>sync</C>)</>,
              "Tags entries in slots +1..+8 (delayed) and groups 3+ non-creator wallets entering the exact same post-launch slot.",
              "Coordinated multi-wallet sniper execution staggered just after Block 0 to evade naive Block-0 filters.",
              "Priority 1; counts toward delayedBundlers, syncWaves & cabalPct",
            ],
          ]}
        />
        <P>
          In the same local pass, <C>read_coin_safety</C> in <C>svm/funder.blood</C> decodes live mint and pool accounts directly from <C>blood-svm</C>&apos;s <C>Store</C> to surface mint and freeze authorities, Token-2022 TLV extensions (epoch-aware transfer fee basis points, permanent delegate, transfer hook, default frozen state, close authority, metadata mutability), and bonding-curve or burned PumpSwap LP supply status (<C>lockKind: &quot;curve&quot; | &quot;burned&quot;</C>).
        </P>
        <Callout look="rule" title="Why raw-block execution catches clusters that RPC terminals miss">
          Terminals built on rate-limited third-party RPC APIs must issue dozens of paginated <C>getSignaturesForAddress</C> and <C>getTransaction</C> requests per token just to trace 1-hop funders, forcing them to truncate holder sets, skip 2-hop grandparent backtracking, or serve stale caches. Because <C>blood-svm</C> indexes every verified System transfer, SPL split, and swap slot directly from raw mainnet blocks at <C>0 RPC</C>, multi-hop funding trees and stealth distributor clusters resolve in milliseconds without hitting API quotas.
        </Callout>
      </Part>

      <Part id="spoofs">
        <P>
          Copy-trading desks and flow scanners rely on terminal attribution to distinguish retail clicks from institutional sniper bots. To evade detection, custom bots frequently spoof public terminals (Axiom, Photon, Trojan, BullX, GMGN, Padre, Bloom, Maestro, BONKbot, Nova, Banana Gun, PepeBoost, MevX, Phantom) by injecting a terminal&apos;s fee wallet into <C>accountKeys</C> unused, or by appending flat dust transfers of <C>1</C>, <C>1,000</C>, or <C>101,000</C> lamports to trick naive address-matching indexers.
        </P>
        <P>
          <C>classify_run</C> in <C>svm/origin.blood</C> defeats terminal masking directly inside VM execution by inspecting three unforgeable signals: the actual invoked instruction trace (<C>Run.trace</C>, both top-level and CPI frames), exact post-execution net lamport balance deltas across <C>Run.held</C>, and WSOL SPL balance deltas across <C>Holding</C>. Tier-1 router invocations (Blood AMM, Axiom Router/Vault, Photon, Bloom, Padre, Maestro, Nova, Banana Gun) take strict precedence, while Tier-2 base aggregators (OKX DEX, Jupiter v4/v6/DCA/Limit, DFlow) are classified separately so legitimate Tier-1 terminals routing swaps through an aggregator never trigger false conflicts.
        </P>
        <Code code={SPOOF_DETECT_CODE} file="svm/origin.blood" lang="blood" />
        <P>
          When no Tier-1 router is invoked directly, Blood validates SOL and WSOL inflows across 59 mainnet-verified terminal fee-collection wallets (including 20 Axiom wallets, 9 GMGN, 8 Phantom, and 6 Trojan wallets) against the extracted SOL swap leg. Genuine terminal fees must clear a proportional floor of <C>15 bps</C> (<C>0.15%</C> of trade size), reject flat decoy constants, and stay below a <C>25%</C> upper sanity bound. Simultaneously, Blood walks the CPI caller chain (<C>r.trace[cur].caller</C>) whenever <C>pump.fun</C> or PumpSwap executes to flag unrecognized private wrapper contracts disguising custom sniper bots.
        </P>
        <Table
          label="Anti-masking forensic proof codes in svm/origin.blood and web/src/lib/trade-origin.ts"
          head={["Proof Code", "Constant", "Forensic Trigger", "Unmasked Verdict"]}
          named={[1, 2, 3]}
          widths="minmax(0,0.55fr) minmax(0,1fr) minmax(0,1.35fr) minmax(0,1.15fr)"
          rows={[
            [
              mono("1"),
              mono("MASK_DUST_FEE"),
              "Net payment to a Tier-1 fee wallet failed the >= 0.15% proportional check or matched a flat decoy (1, 1,000, or out-of-band 101,000 lamports).",
              "Flat/dust decoy transfer -> <Decoy> fee wallet",
            ],
            [
              mono("2"),
              mono("MASK_UNUSED_KEY"),
              "A different Tier-1 terminal router or fee wallet was injected into transaction accountKeys with 0 lamports transferred and zero execution.",
              "Unused <Decoy> account key injected (0 SOL fee)",
            ],
            [
              mono("3"),
              mono("MASK_ROUTER_CONFLICT"),
              "Actual executed Tier-1 router in Run.trace contradicted a fee transfer, second router, or Blood memo claiming a different terminal.",
              "Router execution contradicted <Decoy> decoy",
            ],
            [
              mono("4"),
              mono("MASK_SELF_DECOY"),
              "Multiple Tier-1 fee wallets received proportional transfers inside one swap, exposing a secondary decoy alongside the primary fee.",
              "Secondary decoy transfer -> <Decoy> exposed",
            ],
            [
              mono("5"),
              mono("MASK_CUSTOM_WRAPPER"),
              "An unrecognized private program invoked pump.fun or PumpSwap via CPI while injecting dust, an unused terminal key, or a spoofed memo.",
              "Private bot router wrapped swap spoofing <Decoy>",
            ],
          ]}
        />
        <P>
          External callers and trading automation can query per-wallet terminal telemetry and caught spoof counts at <C>0 RPC</C> through the JSON-RPC method <C>blood_getTerminalSpoofs</C> (<C>web/src/lib/blood-rpc.ts</C>).
        </P>
        <Code code={SPOOF_JSON_CODE} file="blood_getTerminalSpoofs response" lang="json" />
      </Part>

      <Part id="xray">
        <P>
          Any wallet address clicked anywhere in the screener, holder list, bubble map, or explorer opens <C>WalletXRayDrawer</C> (<C>web/src/components/WalletXRayDrawer.tsx</C>) via the global <C>blood:open-wallet-xray</C> event without leaving the active chart or table. Inside the slide-over panel, users can inspect balances, realized and unrealized PnL, full token holdings, recent swaps, and click directly through parent and grandparent funders with a 12-step navigation history stack.
        </P>
        <P>
          Behind the drawer, <C>GET /api/explorer/address/[address]</C> fans out four local reads in parallel: <C>blood-svm</C>&apos;s <C>/market/explorer/address/&lt;ADDR&gt;</C> (3-hop funding chain, reverse funded children, realized and open PnL, buy/sell counts, early-entry and hidden-split tallies, active positions, and unmasked terminal history) alongside Level 3 <C>blood-state</C> NVMe endpoints (<C>/state/account/&lt;ADDR&gt;</C>, <C>/state/tokens/&lt;ADDR&gt;?limit=200</C> over <C>771M+</C> indexed SPL and Token-2022 accounts, and <C>/state/signatures/&lt;ADDR&gt;?limit=50</C> over <C>58M+</C> verified signatures). The route resolves account state from <C>blood-svm</C> when fresh, falls through to Level 3 NVMe when <C>known &amp;&amp; sure &amp;&amp; !stale</C>, and only falls back to upstream <C>getAccountInfo</C> if both local tiers miss, stamping <C>X-Blood-Source</C> and <C>X-Blood-Rpc-Calls: 0</C> on local hits.
        </P>
        <P>
          For continuous real-time monitoring, <C>WalletTrackerDock</C> (<C>web/src/components/WalletTrackerDock.tsx</C>) and <C>useWalletTracker</C> (<C>web/src/lib/use-wallet-tracker.ts</C>) maintain a single shared WebSocket connection to Blood&apos;s native Geyser WebSocket (<C>/ws</C>) with exponential reconnect backoff (<C>1 s</C> to <C>15 s</C>). Up to <C>25</C> labeled wallets persist in browser storage (<C>blood.trackedWallets.v1</C>) and subscribe through standard Solana <C>logsSubscribe</C> filters (<C>mentions: [address]</C>, <C>commitment: &quot;confirmed&quot;</C>). Incoming <C>logsNotification</C> frames are deduplicated and classified client-side by <C>classifyLogsNotification</C> (<C>web/src/lib/wallet-tracker.ts</C>) into <C>pump</C>, <C>swap</C> (across Blood AMM, Raydium, Meteora, Orca, Phoenix, OpenBook, Jupiter, OKX, DFlow, Moonshot, and Boop), <C>transfer</C>, or generic <C>tx</C> alerts, delivering live 5-second toast banners and one-click X-Ray inspection at zero third-party RPC cost.
        </P>
      </Part>

      <Part id="screener">
        <Figures
          items={[
            ["940k+", "live indexed SOL funders"],
            ["20", "fingerprinted terminals & bots"],
            ["400", "warm OHLCV ring-cache series"],
            ["Blood-first", "SVM hot path + fallback"],
          ]}
        />
        <P>
          The screener charting and discovery pipeline serves hot paths from Blood SVM first, reserving external Jupiter or RPC fallbacks strictly for cold or unindexed misses. <C>GET /api/candles/[mint]</C> (<C>web/src/app/api/candles/[mint]/route.ts</C>) reads live OHLCV bars across eight timeframes (<C>1s</C>, <C>15s</C>, <C>1m</C>, <C>5m</C>, <C>15m</C>, <C>1h</C>, <C>4h</C>, <C>1d</C>; up to <C>1,000</C> bars per call in market-cap or price, USD or SOL) directly from <C>blood-svm</C>&apos;s <C>/market/candles/</C> endpoint. To insulate active charts from brief process restarts, the route maintains a bounded <C>400</C>-entry warm LRU ring cache (<C>30 s</C> TTL, up to <C>1,000</C> merged bars per <C>(mint, step, what, unit)</C> series) and stamps every response with <C>X-Blood-Source: blood-svm</C>, <C>X-Blood-Rpc-Calls: 0</C>, and <C>X-Blood-Jupiter-Calls: 0</C>.
        </P>
        <Code code={CANDLES_HEADER_CODE} file="web/src/app/api/candles/[mint]/route.ts" lang="typescript" />
        <P>
          Token discovery in <C>GET /api/tokens/search</C> (<C>web/src/app/api/tokens/search/route.ts</C>) executes a three-tier waterfall that keeps routine lookups entirely on local Blood infrastructure while preserving long-tail reach:
        </P>
        <Table
          label="Three-tier Blood-first token search pipeline"
          head={["Search Tier", "Trigger Condition", "Resolution Path", "Verified Headers"]}
          named={[1, 2, 3]}
          widths="minmax(0,0.8fr) minmax(0,1fr) minmax(0,1.4fr) minmax(0,0.95fr)"
          rows={[
            [
              "Tier 1: Exact mint",
              "Query matches canonical Base58 Solana pubkey (32–44 chars).",
              <>Resolves directly via <C>facts([q])</C> against <C>blood-svm</C> <C>/market/of/</C>, local DAS metadata, and Level 3 NVMe.</>,
              <>{mono("X-Blood-Jupiter-Calls: 0")}<br />{mono("X-Blood-Rpc-Calls: 0")}</>,
            ],
            [
              "Tier 2: Curated + SVM index",
              "Symbol or name query (e.g. SOL, PUMP, $BLOOD, live launches).",
              <>Matches 12 curated core assets in parallel with <C>blood-svm</C> <C>/market/find/&lt;q&gt;</C> (up to 60,000 bare-metal tracked coins), ranks by exact symbol, core order, cap, and liquidity, and hydrates icons for the top 6 via <C>aboutOf(..., &#123; skipChainRpc: true &#125;)</C>.</>,
              <>{mono("X-Blood-Source: blood-svm")}<br />{mono("X-Blood-Jupiter-Calls: 0")}</>,
            ],
            [
              "Tier 3: Last-resort fallback",
              "Strictly when Tier 2 returns 0 matches.",
              <>Bounded 2.5 s request to Jupiter v2 token search, explicitly disclosed in headers and never reached for any live Blood-indexed mint.</>,
              <>{mono("X-Blood-Source: jupiter-fallback")}<br />{mono("X-Blood-Jupiter-Calls: 1")}</>,
            ],
          ]}
        />
        <P>
          Explore live Blood-first candles, cluster graphs, and spoof badges in the <A href="/screener">Screener</A>, inspect any wallet or transaction directly in the <A href="/explorer">Explorer</A>, or integrate programmatic funding and spoof queries through the <A href="/docs/rpc-api">Blood RPC API</A>.
        </P>
      </Part>
    </Chapter>
  );
}
