# The site

How [`web/`](../web) is built. It is a Next.js app with Tailwind CSS that shows what the node reads, and has the screener, the swap and the pools.

![The front page: the bloody sea with the swap card](images/home.jpg)

## Run it

`npm run play` in the root folder starts the node and the site together. To work on the site alone:

```sh
npm --prefix web ci
npm --prefix web run dev
```

It opens on http://localhost:4710 and reloads when you save. Without a node its figures show "…". `npm --prefix web test` runs the tests, `npm --prefix web run build` makes the production build.

A build of `web/` needs `node/` beside it: `/source` cuts two functions out of `node/packet.blood` at build time, and stops the build if one of them is gone.

## Settings

All of them are optional. They go into `web/.env.local`, which git ignores. [`web/.env.example`](../web/.env.example) is the template.

| Setting | What it is for |
|---|---|
| `NODE_URL` | The node to read, `http://127.0.0.1:4790` unless set |
| `RPC_URL` | An RPC for balances, pools, and whether a swap went through |
| `SEND_KEY` | The one the node was started with. Then swaps go to the leader through it. Without one the RPC sends them |
| `HELIUS_API_KEY` | A key of Helius, used when `RPC_URL` is not set |
| `COIN` | Another coin to show in the place of the project's own, to try things out |
| `HEART_URL` | The service behind `/bank`, which is not in this repository |

Without an RPC everything about the node still works. Wallets, pools and swaps then answer with an error.

## Pages

| Page | What it shows | Where that comes from |
|---|---|---|
| `/` | The sea with the swap card, a tube for every slot, the nodes, the roadmap | Node, chain, market data |
| `/verify` | The same tubes, one block with its check step by step, a live Blood VM summary strip, and the last blocks by leader | Node |
| `/explorer`, `/explorer/block/[slot]`, `/explorer/tx/[sig]`, `/explorer/address/[address]` | Zero-RPC-first Blood Explorer: universal search (slot, transaction signature, wallet/mint address, or token symbol), live verified blocks with verify/sBPF replay speed, live Swaps & Spoofs / SOL Fundings feeds, block inspector, wallet & token mint detective views (3-hop SOL funding ancestry, Mother Wallet downstream funded children, terminal attribution and amber anti-masking spoof proof, PnL/positions/trades across tracked coins, creator launches, SPL/Token-2022 mint authorities and LP/curve safety), and transaction execution/instruction/log views | Node (`svm/`), RPC fallback for older slots/accounts |
| `/rpc` | Live Blood RPC & Infrastructure Workbench: drop-in Solana JSON-RPC 2.0 endpoint (`POST /api/rpc`), native Blood WebSocket (`wss://plasmaclient-node.fly.dev/ws`) & SSE push stream (`/api/stream`), live zero-RPC Priority Fee Oracle (5 tiers + 30-slot log-scaled histogram), interactive JSON-RPC 2.0 & Token DAS playground with `X-Blood-Source` / `X-Blood-Rpc-Calls` proof, method coverage matrix, and `@solana/web3.js` / `curl` / WebSocket / DAS quickstarts | Node (`ws.blood`, `courier.blood`), `svm/` (`fees.blood`, `state_rpc.blood`), hybrid RPC fallback |
| `/replay` | Live Blood sBPF VM execution monitor: blocks replayed, transactions executed, block-latency bars, and newest coins priced from blocks | Node (`svm/`) |
| `/nodes` | Every node, searchable | Node |
| `/pulse` | One beat a second, as high as the packets of that second | Node |
| `/clients` | Which client the network runs, a tube for each | Node |
| `/reach` | A dot for every node, by round trip | Node |
| `/record` | The last signed record, cut open byte by byte | Node |
| `/screener`, `/screener/[mint]` | Live Blood screener with protocol/graduation avatar corner badges (pump.fun emerald curve vs graduated PumpSwap gold, Raydium, LaunchLab, Meteora, DBC, LetsBonk, Bags, Moonshot, Blood AMM), 2-line compound metrics (`Mcap/Liq`, active-frame `%/Price`, `Vol/Net`, `Txns`, `Holders`, icon-first `Audit` with Top 10 / Dev / Snipers / Insiders hover tooltips, `Curve`), toolbar Quick Buy SOL/slippage control + one-click per-row Quick Buy, and a single-viewport (`100dvh`) 3-column resizable Blood trading terminal per coin (mouse-draggable horizontal and vertical split handles across Chart, LiveTape, bottom workbench, right rail, and embedded Bubble Map with double-click reset and `localStorage` persistence; live market-cap & tick-direction browser tab title; icon-first KPI/ATH/Cabal header with protocol badge, SOL fees glyph, share link & X CA search; pro candlestick chart with left drawing tools — trend line, horizontal ray, 7-level Fib, price/% range measure ruler, zone box, price alerts, OHLC magnet — circular Dev/Mine/Sniper/Bundler/Whale trade badges, EMA 9/20/50 + VWAP + Bollinger Bands, Candles/Hollow/Heikin Ashi/Line styles, PNG snapshot, range/clock/scale footer; single-source mutually exclusive trades experience — desktop defaults to the full-height right `LiveTape` with inline side/size funnel & in-place wallet filtering while the bottom workbench opens directly on `Holders` or `Position`, and one click switches cleanly to the wider chart + bottom `Trades table` mode sharing the same filters, while mobile defaults to the bottom `Trades` tab; live trading terminal vector icons & dedicated anti-masking spoof detection straight from Blood SVM — leading brand-distinct terminal logos (Blood, Axiom, Photon, GMGN, Trojan, BullX, Bloom, Padre, BONKbot, Maestro, Nova, Banana Gun, PepeBoost, MevX, Phantom, Custom Bot) separated cleanly from wallet role icons, paired with a dedicated amber/crimson disguise-mask emblem (`SpoofMaskMark`), one-click `Masked` trade filters, instant portal hover tooltips, and a forensic `Masking caught` proof card exposing flat-decoy transfers, unused account-key injections, router conflicts, and private wrapper spoofs; custom vector role logos — 3-cube bundler, dev chef hat, sniper, 1-hop/2-hop cluster, hidden split, fresh, mixer/bridge, whale — plus a floating Wallet & Bundle Inspector hover card with forensic bundle/cluster/2-hop funding & anti-masking dossier, 3×2 SOL/USD telemetry matrix, recent trades, and one-click filter/cluster actions; compact Buy/Sell TradeBox with SOL presets, route venue marks & live wallet PnL; volume & net-flow pulse; `Token intel` rail with icon-labeled 3×2 matrix, packed Blood Bubble Map & risk/graduation bars; and multi-tab workbench with fullscreen 2-hop detective forensics) | Node, chain, market data |
| `/pools`, `/pools/[address]` | The AMM's pools: open one, add and take out liquidity | Chain, and market data for names and prices |
| `/bank` | Figures about the project's coin | The service at `HEART_URL`. Without it the page stays empty |
| `/docs`, `/docs/[slug]` | Fourteen chapters, ten about the node and four about the AMM | `lib/docs/`, `components/docs/` |
| `/source` | Two functions of the node | `node/packet.blood` |
| `/roadmap` | What is done and what comes next | `lib/road.ts` |

`lib/pages.ts` is the list behind the menus and the footer.

## One reader of the feed

[`lib/feed.ts`](../web/src/lib/feed.ts) reads the node's feed once for the whole page, however many components show something of it. They all call `useFeed()`.

- It asks `/api/live` every second and `/api/nodes` every minute. New round trips come with the live answer in between and are put into the list.
- It starts with the first component that watches and stops with the last. While the tab is hidden it asks nothing.
- The node's answer has the last 32 blocks. The reader keeps 280, about a minute of them. If old and new ones do not meet, the page or the node slept, and only the new ones count.

The screener has a reader of its own for the list of coins, and a coin's page one for its transactions. Both ask every two seconds.

## API routes

The browser never talks to the node or to the RPC. That keeps the RPC's key on the server, and a crowd of readers costs the node next to nothing: a CDN in front of the site may hand the same answer to everybody for the time in the last column.

| Route | Why it exists | Kept for |
|---|---|---|
| `/api/live` | The state of the node: blocks, rates, round trips | 1 s |
| `/api/nodes` | The list of nodes. It is long, so it has a route of its own | 10 s |
| `/api/coins` | The new coins. The node sends up to 300; this passes on the newest 100 and up to 80 older ones, and cleans their names | 2 s |
| `/api/coins/[mint]` | One coin and the last 60 transactions that name it | 2 s |
| `/api/market/[...path]` | Live prices, volume, trades (including per-trade terminal attribution and anti-masking spoof flags), holders, top traders, direct holder transfer forensics, live 1-hop/2-hop SOL funding ancestry and mint/LP safety decoded from Blood SVM RAM (`svm/funder.blood`), multi-DEX pools, creator stats, candles and SOL/USD price computed in Blood by `svm/` behind the node's pipe | 2–30 s |
| `/api/explorer/overview`, `/api/explorer/block/[slot]`, `/api/explorer/tx/[sig]`, `/api/explorer/address/[address]` | Zero-RPC-first Blood Explorer endpoints backed by `svm/explorer.blood` bounded runtime RAM rings (live verified blocks, recent swaps/spoofs/fundings, 3-hop SOL funding ancestry, Mother Wallet downstream funded wallets, mint safety, wallet PnL/positions/trades, and terminal spoof telemetry), falling back to RPC only for older slots, historic tx traces, or accounts outside SVM RAM | 1–5 s |
| `/api/rpc` | Standard Solana JSON-RPC 2.0 endpoint (22 methods + batching up to 10 + CORS + `X-Blood-Source` / `X-Blood-Rpc-Calls` headers): zero-RPC `getHealth`, `getVersion`, `getSlot`, `getBlockHeight`, `getLatestBlockhash`, `isBlockhashValid`, `getRecentPrioritizationFees`, Helius-compatible `getPriorityFeeEstimate`, general signed-tx `sendTransaction` straight over Blood's QUIC + TLS 1.3 multi-leader courier, `getSignatureStatuses`, Hybrid Local Account-State (`getBalance`, `getAccountInfo`, `getMultipleAccounts`, `getTokenAccountsByOwner`), Token DAS (`getAsset`, `getAssetsByOwner`), and `blood_*` intelligence methods | Never |
| `/api/fees` | Zero-RPC live Priority Fee Oracle (`Economy p25` through `Ultra p99` in µLamports/CU + SOL per 200k CU, plus 40-slot per-block history and optional `?account=` pressure) computed directly from every block's `ComputeBudget` instructions in `svm/fees.blood` | 1 s |
| `/api/stream` | Real-time HTTP/2 Server-Sent Events (SSE) push stream (`?channels=blocks,swaps,spoofs,fundings,fees`) emitting zero-RPC live deltas from Blood SVM (`svm/state_rpc.blood`), paired with Blood Node's native pure-Blood RFC 6455 WebSocket server (`/ws` — `slotSubscribe`, `blocksSubscribe`, `signatureSubscribe`) | Never |
| `/api/replay` | Sanitized live status of the Blood sBPF replay engine (`blocks`, `passed`, `trades`, `coins`, `venues`, latency, Pyth SOL/USD) and the newest priced coins | 1 s |
| `/api/about/[mint]` | Token name, symbol, description, image and social links from our Blood node or on-chain Token-2022/Metaplex metadata, fetching off-chain JSON only from allow-listed public IPFS/Arweave gateways | 1 hour (1 min degraded, 30 s missing) |
| `/api/safety/[mint]` | Zero-RPC-first token safety and deep 2-hop holder forensics report served directly from Blood SVM (`/market/forensics/<mint>`) for tracked coins: up to 48 holders, Block-0/delayed bundlers, synchronized post-launch buy waves, hidden transfer splits, live 1-hop/2-hop SOL funding trees from Blood SVM's 400k block funder ring, creator funding provenance, 0%-share Mother/Distributor/Entity hub nodes, 61 verified CEX/bridge/mixer/bot tags, SPL/Token-2022 mint & freeze authorities and extensions, curve/LP burn state and 0–100 risk score (falling back to RPC only for older untracked coins) | 30 s |
| `/api/maker/[wallet]` | Creator launch history (total launches, bonded count, past 7 days, top coins) from our Blood node and on-chain pump.fun history | 30 s |
| `/api/launch-curve/[mint]` | An active Raydium LaunchLab or Meteora DBC bonding curve for a token mint, with everything the browser needs to quote and build a swap | 1 s |
| `/api/coin` | Whether the project's coin is out, and its price | 5 s, 2 s before it is out |
| `/api/bank` | The figures for `/bank` | 5 s |
| `/api/banner/[mint]` | Whether a coin has a banner of its own. pump.fun answers with a picture either way, so this compares it with the one for an address that no coin has | 1 hour, 2 minutes if there is none |
| `/api/tokens` | The tokens that the swap card offers without a search | 20 s |
| `/api/tokens/[mint]` | Name, decimals and price of one token. What the market data does not know is read from the mint | 15 s |
| `/api/pools` | Every pool of the AMM, read from the chain | 5 s |
| `/api/pools/[address]` | One pool, for whoever is trading in it | 1 s |
| `/api/curve/[mint]` | A coin of pump.fun, with all that the browser needs to work out a swap to the last unit and to build it | 1 s |
| `/api/venues/[one]/[other]` | The pools of Raydium and Meteora for two tokens, with all that the browser needs to work out a swap. Without a pool it says what the coin trades against instead | 1 s |
| `/api/wallet/[address]` | Hybrid local account-state wallet balances: reads warm/sure SOL balances and tracked SPL/Token-2022 positions from Blood SVM RAM (`/market/rpc/balance`, `/market/rpc/tokens`) first, merging fresh RPC token accounts and degrading gracefully to Blood SVM live holdings if upstream RPC is slow | Never |
| `/api/blockhash` | A blockhash to sign with, and the rent of a new pool | Never |
| `/api/send` | Hands a signed transaction to our node, or to the RPC if the node does not take it. Only allows swaps on our AMM, pump.fun, Raydium (AMM, CPMM, CLMM, LaunchLab), or Meteora (DAMM v2, DLMM, DBC), plus pure SOL/SPL transfers for funding or withdrawing from the local Instant Trade Wallet, with per-visitor rate limits | Never |
| `/api/tx/[signature]` | Checks Blood Node (`/sent`) and Blood SVM (`/market/explorer/tx`) first — confirming Blood-executed swaps at 0 RPC — and falls back to upstream RPC for failed error details or non-tracked programs | Never |

[`lib/node.ts`](../web/src/lib/node.ts) asks the node. It asks for `/live`, `/nodes` and `/coins` only as often as the table says, and keeps the last good answer of each, so a restart of the node does not empty the page. [`lib/rpc.ts`](../web/src/lib/rpc.ts) asks the chain.

What a swap brings in one of our own pools is worked out in the browser. `lib/curve.ts` has the formulas of `amm/curve.blood`, so a change to one needs the same change in the other.

For coins of pump.fun the site goes to pump.fun's own programs, to the curve or to the pool behind it. [`lib/pump.ts`](../web/src/lib/pump.ts) works out what a swap brings, with every rounding as those programs do it, and [`lib/pump-trade.ts`](../web/src/lib/pump-trade.ts) builds the instruction. Active Raydium LaunchLab and Meteora Dynamic Bonding Curve (DBC) launches work the same way via [`lib/launch-curves-read.ts`](../web/src/lib/launch-curves-read.ts), [`lib/launch-curves.ts`](../web/src/lib/launch-curves.ts), and [`lib/launch-curves-trade.ts`](../web/src/lib/launch-curves-trade.ts). Any other coin is swapped at Raydium or Meteora in the same way: [`lib/venue-read.ts`](../web/src/lib/venue-read.ts) finds the pools and reads them, [`lib/venue.ts`](../web/src/lib/venue.ts) has their formulas, [`lib/venue-trade.ts`](../web/src/lib/venue-trade.ts) the instructions. In Raydium's CLMM and Meteora's DLMM the money lies in steps along the price. There a swap walks from one to the next, and [`lib/venue-walk.ts`](../web/src/lib/venue-walk.ts) walks the same way. [`lib/quote.ts`](../web/src/lib/quote.ts) asks all of them at once, compares direct swaps against 2-hop routes through SOL or USDC, and takes whoever gives the most; [`lib/carry.ts`](../web/src/lib/carry.ts) packs 2-hop swaps into a single atomic transaction whenever they fit within 1,232 bytes and 1.4M compute units, falling back to two sequential orders otherwise.

The tests hold these formulas against accounts and results recorded from mainnet, to the last unit.

Once it is signed, [`lib/journey.ts`](../web/src/lib/journey.ts) follows it. Visitors can trade with an external browser wallet (Phantom, MetaMask, Solflare, Backpack) or switch into the self-custodial in-browser **Blood Instant Trade Wallet** ([`lib/trade-wallet.ts`](../web/src/lib/trade-wallet.ts), [`lib/wallet.ts`](../web/src/lib/wallet.ts)) kept only in `localStorage` on their device: deposit SOL once from a linked browser wallet (or transfer directly), then every buy, sell, and Screener Quick Buy signs locally with zero popups and can be withdrawn back or exported at any time. Swaps dynamically price their compute-unit priority fee from Blood SVM's zero-RPC Priority Fee Oracle (`Auto / Fast / Turbo / Ultra`, persisted in `localStorage` across Screener Quick Buy and Coin Terminal `TradeBox`) and subscribe directly to Blood Node's native WebSocket `signatureSubscribe` for sub-second block confirmation alongside `/api/tx/[signature]`. The node gets it first. If it is not in a block after four seconds, the RPC sends it as well: the same signature lands only once.

## Pictures in large pixels

The drawings are made of large pixels, and nothing in them is smoother than that: no blur, no glow, no round gradients. Most of them are a field of numbers that point into one palette.

- [`lib/pixels.ts`](../web/src/lib/pixels.ts) has the palette, 14 inks from black over blood to bone, and `Field`, one byte for every pixel. `mix` picks between two neighbouring inks with an ordered 4 by 4 dither. `noise` gives the same number for the same input, so a scene is laid out the same way after every reload.
- [`lib/use-pixels.ts`](../web/src/lib/use-pixels.ts) paints a field into a canvas that has exactly as many pixels as the field, and CSS stretches it. It only paints while the canvas is on screen, and once a second for readers who ask for less motion.
- [`lib/shore.ts`](../web/src/lib/shore.ts) is the sea on the front page. What stands still is painted once, and every frame starts from a copy of it. What moves is the network: a drop falls for every block that passed, and a star flares up when its node answers.
- [`lib/night.ts`](../web/src/lib/night.ts) is the same night at the top of the other pages.
- [`lib/rack.ts`](../web/src/lib/rack.ts) is the row of tubes, one for every slot and four to a leader. It fills rectangles with the same inks, straight on its canvas.

Small pictures such as the heart are written down as text in `lib/art.ts`, a character for every pixel.

The rack moves as fast as the chain. A tube's place follows from its slot number, and the speed from a line through the last 32 blocks. It plays about three seconds behind the slowest of them, so it knows what comes next and never has to jump back. A tube is full at 1,100 shreds. It gets its white top when every signature held. A dashed one is a slot without a block, or one whose block the node did not read. The rack stands still under the pointer, so that you can read a tube.

## Where the screener's numbers come from

The node finds these by itself, in the blocks:

- new coins on pump.fun: name, symbol, creator, slot, and when the block was made
- how many transactions named a coin, in all and in steps of three seconds over the last two minutes
- how many different wallets signed those, up to 5,000
- the last 60 of them, each marked as create, buy, sell or other

It follows 2,000 coins. A "buy" is one that was sent. The node does not run transactions yet, so it cannot say whether it went through.

Price, volume, trades (with per-trade terminal attribution and anti-masking spoof detection from `svm/origin.blood`), holders, top traders, direct holder transfer forensics, live 1-hop/2-hop SOL funding ancestry and SPL/Token-2022 mint & curve/LP safety (`svm/funder.blood`), multi-DEX pools (pump.fun, PumpSwap, Raydium AMM v4/CPMM, Meteora DAMM v2) and candles for tracked coins come straight from our Blood transaction runtime (`svm/`, persisted across restarts in `BLOODMK1` v5 snapshots when `MARKET_STATE` is set) via `/api/market/[...path]`. Descriptions, images and social links resolve from our Blood node and on-chain metadata via `/api/about/[mint]`, token safety and interactive holder cluster forensics run zero-RPC-first from Blood SVM via `/api/safety/[mint]` (falling back to RPC only for older coins predating tracked history), and creator launch histories resolve from our Blood node and on-chain history via `/api/maker/[wallet]`. Older coins predating tracked history or pools not yet replayed in `svm/` still fall back to public market data until full replay replaces them.

The list has a tab with the coins you gave a star. They stay in your browser. Its other tabs, sorting and filters stand in the address, so a link shows the same list.

## The screener's own address

A host that starts with `screener.` shows the screener at `/` and a coin at `/<address>`. All other pages lead back to the main site. At home that is http://screener.localhost:4710. [`proxy.ts`](../web/src/proxy.ts) does the routing. In a component that also shows up on the screener, link with `Way` instead of `Link`, and the links lead to the right host.

`proxy.ts` also answers the preview bots of chat apps and social networks. They get `public/og.jpg` and nothing else, so a shared link shows only the picture.

## Keep the docs pages true

The chapters under `/docs` quote the source and name its constants. After a change in `node/` or `amm/`, run this from the root folder:

```sh
node web/src/lib/docs/check.mjs
```

It lists every quote and every number that no longer matches.
