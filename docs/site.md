# The site

How [`web/`](../web) is built. It is a Next.js app with Tailwind CSS that shows what the node reads, and has the screener, the swap and the pools.

![The front page: a bloody sea with a ship, a moon and a castle, and the swap card in front of it](images/home.jpg)

## Run it

`npm run play` in the root folder starts the node and the site together. To work on the site alone:

```sh
npm --prefix web ci
npm --prefix web run dev
```

It opens on http://localhost:4710 and reloads when you save. Without a node its figures show "…". `npm --prefix web test` runs the tests, `npm --prefix web run build` makes the production build.

A build of `web/` needs `node/` beside it: `/source` cuts two functions out of `node/packet.blood` at build time, and stops the build if one of them is gone. For its shelves it counts the lines of every file in `node/`, `svm/` and `amm/`.

## Settings

All of them are optional. They go into `web/.env.local`, which git ignores. [`web/.env.example`](../web/.env.example) is the template.

| Setting | What it is for |
|---|---|
| `NODE_URL` | The node to read, and the engine and the state server behind it. `http://127.0.0.1:4790` unless set |
| `STATE_URL` | The state server, if it is not behind the node. The site asks the RPC there |
| `SEND_KEY` | The one the node was started with. Then a swap goes from the site's server to the node, and from there to the leader |
| `STUDIO_COMPILER_URL` | The compiler behind `/studio` ([`studio/`](../studio)) |
| `COIN` | Another coin to show in the place of the project's own, to try things out |
| `HEART_URL` | The service behind `/bank`, which is not in this repository |

Without `STATE_URL` and `NODE_URL` the site asks our public RPC for balances and pools. No other RPC is asked for anything, and there is no setting for one of a provider: no key, no fallback.

## Pages

| Page | What it shows | Where that comes from |
|---|---|---|
| `/` | The sea with the swap card, a tube for every slot, the nodes, the roadmap | Node, engine, RPC |
| `/verify` | The block that was checked last under a magnifying glass, a cell for every shred, with the five steps of its check. Below it the tubes, and the last blocks by leader | Node |
| `/explorer` and its pages for a block, a transaction and an address | Search by slot, signature, address or name; the last blocks and trades; who paid whom before a coin was bought | Engine, state server |
| `/rpc` | The RPC to try out: methods, streams, fees, and a speed comparison with another RPC that you start yourself | RPC, node |
| `/replay`, `/trace` | What the engine is running, and one transaction step by step | Engine |
| `/shreds`, `/race`, `/physics` | Shreds as they come in, a race against another stream that you start yourself, and what a leader's blocks look like on the way | Node, state server |
| `/verify-rpc` | Answers of the RPC with their proof, checked in your browser. Change one and see it refused | RPC |
| `/nodes`, `/clients`, `/reach`, `/pulse`, `/record` | Every node, what it runs, how far away it is, the packets of every second, and the last signed record cut open byte by byte | Node |
| `/screener`, `/screener/[mint]` | The live list of coins, and a page for each with its chart, trades and holders, a map of who belongs together, and a box to trade it | Engine, node, RPC |
| `/swap`, `/pools`, `/pools/[address]` | Swaps, and the pools of our own program: open one, add and take out liquidity | RPC, engine |
| `/launchpad` | The coins of the launchpad, each a vessel that fills with blood. Its door is still shut: nobody can start one yet | Engine, RPC |
| `/alpenglow`, `/zk` | Solana's next way to agree on blocks, and its compressed accounts: the trees they lie in, out of our own state. The page proves a single one in the browser, if it was made since our node reads them | Node, state server |
| `/studio` | Blood in the browser: write a program, compile and run it | Compiler |
| `/bank` | Figures about the project's coin | The service at `HEART_URL`. Without it the page stays empty |
| `/docs`, `/docs/[slug]` | How the node, the engine, the RPC and the swap program work | `lib/docs/`, `components/docs/` |
| `/source` | All of our Blood as a library: a book for every file, as thick as it has lines, that opens on GitHub. On the desk below lie two functions of the node | `node/`, `svm/`, `amm/` |
| `/roadmap` | What is done and what comes next | `lib/road.ts` |

`lib/pages.ts` is the list behind the menus and the footer.

## One reader of the feed

[`lib/feed.ts`](../web/src/lib/feed.ts) reads the node's feed once for the whole page, however many components show something of it. They all call `useFeed()`.

- It asks `/api/live` every second and `/api/nodes` every minute. New round trips come with the live answer in between and are put into the list.
- It starts with the first component that watches and stops with the last. While the tab is hidden it asks nothing.
- The node's answer has the last 32 blocks. The reader keeps 280, about a minute of them. If old and new ones do not meet, the page or the node slept, and only the new ones count.

The screener has a reader of its own for the list of coins, and a coin's page one for its transactions. Both ask every two seconds.

## API routes

The pages ask the site's own server, and that asks the node, the engine and the RPC. A crowd of readers costs them next to nothing that way: a CDN in front of the site may hand the same answer to everybody for the time in the last column. Only the pages about the RPC and its streams ask the server directly from the browser.

| Route | What it answers | Kept for |
|---|---|---|
| `/api/live` | The state of the node: blocks, rates, round trips | 1 s |
| `/api/nodes` | The list of nodes. It is long, so it has a route of its own | 10 s |
| `/api/coins`, `/api/coins/[mint]` | New coins as the node reads them in the blocks, and one of them with the last 60 transactions that name it | 2 s |
| `/api/market/[...path]` | Prices, volume, trades, holders, pools and candles, from the engine. Beside a list of coins stand their links, and what an old coin costs in the pools that our engine does not run yet | 2 to 30 s |
| `/api/candles/[mint]` | The candles of a coin, from the engine | 2 s |
| `/api/explorer/…` | The explorer's overview, a block with all of its transactions, a transaction, an address | 1 to 60 s, an old block 1 hour |
| `/api/rpc` | The RPC under the site's own address, with fewer methods | Never |
| `/api/fees`, `/api/schedule` | What the last blocks paid for priority, and who makes the next ones | 2 s, 10 s |
| `/api/stream` | Blocks, trades and fees as they come (server-sent events) | Never |
| `/api/about/[mint]` | Name, picture, description and links of a coin. They are read from the mint's metadata; the file behind it lies where the coin's creator has put it, on IPFS or Arweave as a rule | 1 hour |
| `/api/coin-image/[mint]` | The picture of a coin, fetched by our server from the address in its metadata | 1 day |
| `/api/holders/[mint]` | Who holds a coin, who made the most with it and who came first, a hundred at a time in the order you ask for, and what is known of one of them: what it paid, made and sold, and who sent it its first SOL | 2 s, 15 s |
| `/api/forensics/[mint]` | Which wallets bought a coin together, which passed it on, and what they still hold | 8 s |
| `/api/safety/[mint]`, `/api/maker/[wallet]` | How much speaks against buying a coin, from 0 to 100, and what that is; and what else its creator has launched | 30 s |
| `/api/tokens`, `/api/tokens/[mint]`, `/api/tokens/search` | The tokens of the swap card | 15 to 20 s |
| `/api/pools`, `/api/pools/[address]` | The pools of our own swap program | 5 s, 1 s |
| `/api/curve/[mint]`, `/api/launch-curve/[mint]`, `/api/venues/[one]/[other]` | The curve or the pools behind a coin at pump.fun, Raydium, Meteora and Orca, with all that the browser needs to work out a swap to the last unit and to build it | 1 s |
| `/api/wallet/[address]` | The balances of a wallet | Never |
| `/api/blockhash` | A blockhash to sign with, and the rent of a new pool | Never |
| `/api/send` | Hands a signed transaction to our node. It takes swaps at the programs above, and transfers into and out of the Instant Wallet | Never |
| `/api/tx/[signature]` | How far a transaction is: not seen yet, in a block with its result still open, gone through, or failed. The last two are only said once our engine has run it or the state has the validators' own result | Never |
| `/api/coin`, `/api/bank` | The project's own coin | 5 s |
| `/api/launchpad`, `/api/launchpad/pairs`, `/api/launchpad/pairs/[mint]` | The coins of the launchpad and their prices, what a new one can be paired with, and the terms of one pair | 3 s, 30 s, 1 s |
| `/api/launchpad/rounds/[mint]` | What was burned or paid out of a coin's fees. The service that does it is not in this repository, and without it the answer is empty | 3 to 20 s |
| `/api/replay` | What the engine is doing | 1 s |
| `/api/studio/[action]` | The way to the compiler | Never |

[`lib/node.ts`](../web/src/lib/node.ts) asks the node and the engine, only as often as the table says, and keeps the last good answer of each, so a restart does not empty the page. [`lib/rpc.ts`](../web/src/lib/rpc.ts) asks the RPC.

What a swap brings in one of our own pools is worked out in the browser. `lib/curve.ts` has the formulas of `amm/curve.blood`, so a change to one needs the same change in the other.

For coins of pump.fun the site goes to pump.fun's own programs, to the curve or to the pool behind it. [`lib/pump.ts`](../web/src/lib/pump.ts) works out what a swap brings, with every rounding as those programs do it, and [`lib/pump-trade.ts`](../web/src/lib/pump-trade.ts) builds the instruction. A coin there can be paired with another one, and that one with a third: [`lib/pump-way.ts`](../web/src/lib/pump-way.ts) goes all the way from SOL to the coin, or back, in one instruction. Launches at Raydium LaunchLab and Meteora DBC work the same way ([`lib/launch-curves.ts`](../web/src/lib/launch-curves.ts), [`lib/launch-curves-trade.ts`](../web/src/lib/launch-curves-trade.ts)). Any other coin is swapped at Raydium, Meteora or Orca: [`lib/venue-read.ts`](../web/src/lib/venue-read.ts) finds the pools and reads them, [`lib/venue.ts`](../web/src/lib/venue.ts) has their formulas, [`lib/venue-trade.ts`](../web/src/lib/venue-trade.ts) the instructions. In Raydium's CLMM, Meteora's DLMM and the pools of Orca the money lies in steps along the price. There a swap walks from one to the next, and [`lib/venue-walk.ts`](../web/src/lib/venue-walk.ts) walks the same way. [`lib/quote.ts`](../web/src/lib/quote.ts) asks all of them at once, also for a way over SOL or USDC, and takes whoever gives the most. [`lib/carry.ts`](../web/src/lib/carry.ts) puts the two swaps of such a way into one transaction if they fit.

The tests hold these formulas against accounts and results recorded from mainnet, to the last unit.

A swap is signed by a wallet extension or by the Instant Wallet ([`lib/trade-wallet.ts`](../web/src/lib/trade-wallet.ts)), whose key is made in the browser and stays there. [`lib/journey.ts`](../web/src/lib/journey.ts) follows it until it is in a block. If that takes longer than a few seconds it is sent again: the same signature lands only once.

## Pictures in large pixels

The drawings are made of large pixels, and nothing in them is smoother than that: no blur, no glow, no round gradients. Most of them are a field of numbers that point into one palette.

- [`lib/pixels.ts`](../web/src/lib/pixels.ts) has the palette, 14 inks from black over blood to bone, and `Field`, one byte for every pixel. `mix` picks between two neighbouring inks with an ordered 4 by 4 dither. `noise` gives the same number for the same input, so a scene is laid out the same way after every reload.
- [`lib/use-pixels.ts`](../web/src/lib/use-pixels.ts) paints a field into a canvas that has exactly as many pixels as the field, and CSS stretches it. It only paints while the canvas is on screen, and once a second for readers who ask for less motion.
- [`lib/shore.ts`](../web/src/lib/shore.ts) is the sea on the front page. What stands still is painted once, and every frame starts from a copy of it. What moves is the network: a drop falls for every block that passed, and a star flares up when its node answers.
- [`lib/night.ts`](../web/src/lib/night.ts) is the same night behind the title of the screener.
- [`lib/docs/scenes.ts`](../web/src/lib/docs/scenes.ts) gives every chapter of the docs the living picture of what it is about, and [`scripts/docs-stills.mjs`](../web/scripts/docs-stills.mjs) takes the small ones on their cards.
- [`lib/panorama.ts`](../web/src/lib/panorama.ts) is the night that the large pictures of the other pages begin with. What stands in it is a file of its own for every page: the magnifying glass of `/verify` ([`lib/lens.ts`](../web/src/lib/lens.ts)), the tubes of `/clients` ([`lib/sill.ts`](../web/src/lib/sill.ts)), the scaffold of `/record` ([`lib/scaffold.ts`](../web/src/lib/scaffold.ts)), the shelves of `/source` ([`lib/library.ts`](../web/src/lib/library.ts)).
- [`lib/rack.ts`](../web/src/lib/rack.ts) is the row of tubes, one for every slot and four to a leader. It fills rectangles with the same inks, straight on its canvas.

Small pictures such as the heart are written down as text in `lib/art.ts`, a character for every pixel.

The rack moves as fast as the chain. A tube's place follows from its slot number, and the speed from a line through the last 32 blocks. It plays about three seconds behind the slowest of them, so it knows what comes next and never has to jump back. A tube is full at 1,100 shreds. It gets its white top when every signature held. A dashed one is a slot without a block, or one whose block the node did not read. The rack stands still under the pointer, so that you can read a tube.

## Where the screener's numbers come from

The node finds these by itself, in the blocks:

- new coins on pump.fun: name, symbol, creator, slot, and when the block was made
- how many transactions named a coin, in all and in steps of three seconds over the last two minutes
- how many different wallets signed those, up to 5,000
- the last 60 of them, each marked as create, buy, sell or other

It follows 2,000 coins. A "buy" is one that was sent: the node does not run transactions, so it cannot say whether it went through.

The engine ([`svm/`](../svm)) does run them. It takes the accounts of a pool from the state server, which has them from the validators' snapshots, and runs every transaction of every block from there. Prices, volume, candles, trades and pools come from the swaps among them at pump.fun, PumpSwap, Raydium, Meteora and Orca. After a stop or a missing block it does not know what a pool holds until its accounts have come again. Then it says when the last price was true and gives none for now, and in the chart that time stays a hole.

Most of an old and large coin can lie in pools whose money stands in steps along the price: Raydium's CLMM, Meteora's DLMM, Orca. There the engine takes the price out of the pool's own account, and a trade is what the two vaults gained and lost, if that was paid at the price before or after it. Whoever only puts money in or takes it out has traded nothing. Only the money near the price says how deep such a pool is. A coin costs what its own pool says as long as there is real money in it. Another pool makes the price when it holds ten times as much, or when the coin has no pool of its own; then the deepest one does.

The engine meets a pool when somebody trades there. For a coin that nobody has traded since then, [`lib/unread/`](../web/src/lib/unread) reads the accounts of its pools, so it still has a price, a market cap and its liquidity, though no trades.

The holders come from the state server. It counts the token accounts of a coin by owner and tells apart what lies in pools, in locks and at dead addresses, for those are no holders. Exchanges and programs keep coins for others: they stand in the list by name, have a part of the bar of their own, and take no place among the largest. What a holder paid and made comes from the engine, as far back as it has followed the coin.

The engine also finds the new coins of two more launchpads, Meteora DBC and Raydium LaunchLab, and tells them in the same form as the node does those of pump.fun (`/market/pads`). `/api/coins` lays the two lists together.

The list has a tab with the coins you gave a star. They stay in your browser. Its other tabs, sorting and filters stand in the address, so a link shows the same list.

## Who belongs together

![The bubble map of a coin. Every holder is a bubble: the ring is the most it ever had, what fills it is what it has now. Five groups are outlined, and beside the map stands what each of them bought or sent together and what it still holds](images/map.jpg)

[`lib/forensics/judge.ts`](../web/src/lib/forensics/judge.ts) decides which wallets belong together, and how sure that is:

- **A bundle** is a proof: they bought in one transaction, or in one bundle.
- **Linked** are wallets of which one sent the other coins, whose money ends up in one place after they have sold, or that got their first SOL from the same purse.
- **Nothing** follows from a purse that has started more than a hundred wallets, such as an exchange, a bridge or a bot, nor from buying in the same slot. The till of a market that the engine does not know ties nobody either: it is an address without a key. And whoever changed coins with three or more of them ties nobody as long as it is not known who that is.

Every line on the map says why it is there and links the transaction, so that you can look for yourself. The map can be played back from the launch to now. Of a coin that is older than the engine's books the first trades are missing. Then the sums say that they are the least it can be, and the page does not claim that nobody bundled the launch.

[`lib/forensics/lay.ts`](../web/src/lib/forensics/lay.ts) lays the bubbles out, [`paint.ts`](../web/src/lib/forensics/paint.ts) draws them. The holders, the traders, the early buyers and the risk read the same picture, so all of the page says the same.

## The risk of a coin

[`lib/risk.ts`](../web/src/lib/risk.ts) says how much speaks against buying a coin now, from 0 to 100. Every thing it finds takes its part of what the others have left, so one that is bad enough is enough. It looks at:

- **the way out:** how much all holders together can get out of its pools, how far it has fallen, and when it was traded last
- **the launch:** how much of it was bundled, what of that is sold, and what those wallets still hold
- **the large ones:** what the ten largest wallets, the creator, the early ones and the groups on the map hold
- **its owner:** whether more can be minted, a wallet be frozen, coins be taken back or the liquidity be pulled, and how many other coins the creator has launched

Beside the number stand the reasons, the heaviest first. If nobody knows what lies in its pools, and nothing else speaks against it, there is no number: what is unknown must not look safe.

## The screener's own address

A host that starts with `screener.` shows the screener at `/` and a coin at `/<address>`. All other pages lead back to the main site. At home that is http://screener.localhost:4710. [`proxy.ts`](../web/src/proxy.ts) does the routing. In a component that also shows up on the screener, link with `Way` instead of `Link`, and the links lead to the right host.

`proxy.ts` also answers the preview bots of chat apps and social networks. They get a picture and nothing else, so that is all a shared link shows. The link of a coin shows the coin: its own picture, ticker and name, the market cap with its change over a day, and the candles as a skyline on the shore of our front page. [`lib/coin-card.ts`](../web/src/lib/coin-card.ts) draws it dot by dot from what our engine says at that moment. Every other page shows `public/og.jpg`.

## Keep the docs pages true

The chapters under `/docs` quote the source and name its constants. After a change in `node/` or `amm/`, run this from the root folder:

```sh
node web/src/lib/docs/check.mjs
```

It lists every quote and every number that no longer matches.
