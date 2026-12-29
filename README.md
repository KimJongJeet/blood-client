<p align="center">
  <img src="docs/images/banner.png" alt="Blood Client" width="100%">
</p>

<p align="center">
  <a href="https://bloodclient.app/verify"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fbloodclient.app%2Fapi%2Flive&query=%24.passed&label=blocks%20verified&color=d3202b&labelColor=111111" alt="Blocks verified since the node's last start"></a>
  <a href="https://bloodclient.app/nodes"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fbloodclient.app%2Fapi%2Flive&query=%24.nodes&label=nodes%20seen&color=d3202b&labelColor=111111" alt="Solana nodes our node sees"></a>
  <img src="https://img.shields.io/badge/written%20in-Blood%200.0.23-d3202b?labelColor=111111" alt="Written in Blood 0.0.23">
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

A Solana client written in [Blood](https://github.com/anomalyco/blood), Anomaly's new language.

It joins Solana's network as a node, gets every block straight from the validators and checks it by itself: every piece, every hash, every signature. It never asks an RPC.

<p align="center">
  <a href="https://bloodclient.app/verify"><img src="docs/images/verify.gif" alt="Blocks coming in live, one tube for every slot" width="100%"></a>
</p>

Every tube is a slot of Solana. It fills up while the pieces of its block come in, and gets its white top once the last signature in it held. This is live on [bloodclient.app/verify](https://bloodclient.app/verify).

## How it fits together

![Solana's validators send shreds and signed records straight into our node, a box of 12 MB with four rooms: gossip, repair, verify and feed. From there blocks, nodes and new coins go on to the site and the screener. The RPC server that would stand in between lies in a grave.](docs/images/overview.png)

## What it does today

| | |
|---|---|
| Blocks | Reads every one, live. 20,000 in a row without missing one in the first 73 minutes after a start |
| Speed | Half of the blocks are checked 0.28 s after their leader made them, nine in ten within 0.36 s |
| Swaps | It hands a signed swap to the leader itself, over a QUIC and TLS 1.3 written in Blood, and looks for it in the blocks |
| Size | 12 MB of memory and a third of one CPU core |
| Dependencies | None. Gossip, repair, shreds, blocks, QUIC and the web server are all in `node/` |
| Compared with the cluster | 216 of 216 blocks had the same parent, leader and number of transactions and signatures |

Measured on 27 and 28 December 2026: blocks, speed and size on a small server in Frankfurt, the comparison on a PC at home.

## How a block gets in

![How a block gets in, in six steps. Shreds of 1,203 bytes come in from up to 400 nodes. 32 make a set, and pair by pair their hashes lead to one root. The leader signed that root. Each entry hashes the one before. Every signature of every transaction is checked. The next block names this one as its parent.](docs/images/block.png)

1. **Find the others.** The node asks an entrypoint where the network is, then learns every other node through gossip. It uses no record whose signature it has not checked.
2. **Ask for the pieces.** A block travels in pieces called shreds. The node asks up to 400 nodes nearby for them, over the repair protocol.
3. **Find out who made it.** No block says who its leader was. The node tries the keys it knows from gossip on the signature until one fits.
4. **Refuse what is forged.** Every shred has to lead to a root which that leader signed. Change one bit of the data and it never gets in.
5. **Read it.** Entries, the hash chain, and every transaction, parsed strictly to its last byte.
6. **Check every signature,** about 1,900 a second.

If the network goes on without a block, the node takes it back. [How the node works](docs/node.md) has all of it.

## What is in here

| Folder | |
|---|---|
| [`node/`](node) | The client: gossip, repair, block verification, multi-leader QUIC courier, native RFC 6455 WebSocket server (`ws.blood`), and pipe, written in Blood with no dependencies |
| [`svm/`](svm) | The sBPF virtual machine, Solana transaction runtime, live price/forensics/explorer engine, live priority fee oracle (`fees.blood`), and hybrid local account-state / Token DAS RPC engine (`state_rpc.blood`), written in Blood |
| [`amm/`](amm) | A swap program for Solana, 693 lines of Blood, on mainnet at [`PLafnwrJ…ioFqm`](https://bloodclient.app/explorer/address/PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm) |
| [`web/`](web) | The site, the screener, Blood Explorer, and Blood RPC (`/rpc`, `/api/rpc`, `/api/fees`, `/api/stream`), Next.js |

GitHub cannot count Blood yet, so its language bar only shows the site and the scripts.

<table>
  <tr>
    <td width="50%"><a href="https://screener.bloodclient.app"><img src="docs/images/screener.jpg" alt="The screener with new coins"></a></td>
    <td width="50%"><img src="docs/images/coin.jpg" alt="A coin's page with chart, trades and swap"></td>
  </tr>
  <tr>
    <td>New pump.fun coins, read out of the blocks by the node</td>
    <td>A coin's page: chart, trades, holders, swap</td>
  </tr>
</table>

## Run it

You need Linux, or Windows with Ubuntu in WSL, [Node.js](https://nodejs.org) 24 or newer, `rsync`, and Blood 0.0.23:

```sh
curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh && sh install.sh --version 0.0.23
```

Then:

```sh
git clone https://github.com/blood-client/blood-client
cd blood-client
npm run play
```

That builds the node, starts it and opens the site on http://localhost:4710. No key, no account, no RPC. Reading every block takes about 4 MB/s of your line.

| Command | |
|---|---|
| `npm run play` | The node and the site |
| `npm test` | The node's tests, on packets captured from mainnet |
| `npm run amm build` | Turns the AMM into a Solana program |
| `npm run amm test` | Builds it and tests it in a Solana in memory |
| `npm run amm verify` | Checks that mainnet holds exactly the program that this code builds |

The AMM also needs LLVM and Solana's platform tools: [what to install](docs/amm.md#build-it-yourself).

The node's feed is plain JSON on http://127.0.0.1:4790/live.

## From Blood to Solana

![From Blood to Solana, in drops drawn to scale. 693 lines of Blood, 28 KB, become 3.4 MB of LLVM code for Linux with blood build --emit ir. With Blood's runtime cut out, 387 KB are left. Solana's LLVM makes an sBPF v3 program of 16,496 bytes of it, on mainnet.](docs/images/amm.png)

Blood cannot build programs for Solana. So [`amm/build.mjs`](amm/build.mjs) takes the LLVM code that Blood prints for Linux, cuts its runtime out, and has Solana's own LLVM make sBPF of the rest. What comes out has 16,496 bytes, and a swap costs 8,663 compute units with the token transfers in it.

## What it can't do yet

- It runs pump.fun, PumpSwap, Raydium (AMM v4, CPMM) and Meteora (DAMM v2) transactions in Blood (`svm/`, piped from the node) for live prices, volume, trades, holders, pools, creator stats, candles, and zero-RPC-first [Blood Explorer](https://bloodclient.app/explorer) views (`svm/explorer.blood` — recent blocks, transactions, 3-hop SOL funding trails, Mother Wallet downstream funded children, terminal attribution & anti-masking spoofs, and wallet/mint lookups), plus Pyth SOL/USD prices from the blocks, and persists tracked coins and pools atomically across restarts when `MARKET_STATE` is set (`svm/save.blood`, live at [bloodclient.app/replay](https://bloodclient.app/replay)). It does not replay the whole chain yet, so it cannot verify the leader schedule, vote certificates or bank hash.
- Accounts that predate the node's startup (programs, lookup tables, older coins and pools) are fetched from an RPC by `svm/clerk.blood`.
- Token names, descriptions, images and social links resolve from our Blood node and on-chain Token-2022/Metaplex metadata via `/api/about/[mint]` (using allow-listed public IPFS/Arweave gateways), token safety and holder forensics (Block-0 and delayed bundlers, hidden transfer splits, live 1-hop/2-hop SOL funding ancestry from Blood SVM's 400k block funder ring, shared-funder clusters, bridge/CEX/mixer funding tags, SPL/Token-2022 mint/freeze authorities and extensions, holder concentration and curve/LP burn) run zero-RPC-first from Blood SVM via `/api/safety/[mint]` with an interactive `Clusters` map on every coin page, and multi-DEX pools and creator history check our Blood node first. Older coins predating tracked history or pools not yet replayed in `svm/` still fall back to RPC / public market data where needed.
- It exposes a drop-in **Solana JSON-RPC 2.0 + General Write Path + Priority Fee Oracle + Token DAS + Live Push** layer ([bloodclient.app/rpc](https://bloodclient.app/rpc), `POST /api/rpc`, `GET /api/fees`, `GET /api/stream`, and native pure-Blood RFC 6455 WebSockets at `wss://plasmaclient-node.fly.dev/ws` supporting `slotSubscribe`, `blocksSubscribe`, and `signatureSubscribe`). General signed transactions (`sendTransaction`) route directly to Solana leaders over Blood's QUIC + TLS 1.3 multi-leader courier, live priority fees (`getRecentPrioritizationFees`, `getPriorityFeeEstimate`) are computed directly from every block's `ComputeBudget` instructions at 0 RPC, and `getBalance` / `getAccountInfo` / `getTokenAccountsByOwner` / `getAsset` serve zero-RPC-first from Blood SVM RAM + hybrid read-through caching. Cold accounts predating the node's startup, full-chain historical archives, and compressed NFT (Bubblegum) Merkle proofs still fall back to upstream RPC until a full-snapshot bare-metal AccountsDB is deployed.
- The site still asks an RPC for cold wallet balances outside local RAM cache, for swap pool/curve quotes, for older explorer slots/accounts and parsed tx instruction/log enrichment outside Blood SVM RAM, for older untracked coins' safety/creator history fallbacks, and for whether a swap went through. The RPC also sends a swap itself if our node does not answer, or has not read it in a block after four seconds.
- A swap goes to whoever gives the most: a pool of this AMM, pump.fun (curve and PumpSwap), Raydium (AMM v4, CPMM, CLMM and LaunchLab curves) or Meteora (DAMM v2, DLMM and DBC curves), routing directly or in two hops through SOL or USDC (atomic in one transaction when it fits within 1,232 bytes and 1.4M compute units, or two sequential swaps otherwise). It does not split a single swap across multiple pools in parallel yet.
- Nobody outside has audited the AMM, and its deploy key can still change it. Blood itself is pre-alpha.

## Roadmap

| Step | |
|---|---|
| Gossip | Done |
| Block verification | Done |
| AMM | Done |
| Every block, live | Done |
| Screener | Done |
| DEX: swaps go from our node straight to the leader | Done |
| Replay: every transaction, so the node knows every price and balance | Next |
| Turbine: shreds come in without asking | Later |
| Vote | Later |

## Read on

| | |
|---|---|
| [How the node works](docs/node.md) | From the first packet to the last signature |
| [The AMM](docs/amm.md) | Its instructions, its formulas, and how to check the one on mainnet |
| [Notes](docs/notes.md) | What the live network taught us, and what to know before you write Blood |
| [The site](docs/site.md) | How the screener and the drawings are made |
| [Contributing](CONTRIBUTING.md) | Where to start, and what is welcome |
| [Security](SECURITY.md) | How to report a hole |

## License

The code is [MIT](LICENSE). The name Blood Client and the logo are not part of it.

Thanks to [Anomaly](https://github.com/anomalyco) for Blood, and to [arihantbansal/blood-token](https://github.com/arihantbansal/blood-token), who found the way from Blood to sBPF.
