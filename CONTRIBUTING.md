# Contributing

## Set up

You need Linux, or Windows with Ubuntu in WSL, Node.js 24 or newer, `rsync`, and Blood 0.0.23. The [README](README.md#run-it) has the commands. Then `npm run play` builds the node, starts it and opens the site on http://localhost:4710.

If your distribution in WSL is not called Ubuntu, put its name into `WSL_DISTRO`. Builds go to `~/.cache/blood-client`. Set `BLOOD_CLIENT_WORK` to another folder if a build should not disturb a node that is running.

The swap program needs a few more tools. [docs/amm.md](docs/amm.md#build-it-yourself) lists them.

## Where to start reading

[docs/node.md](docs/node.md) explains how the node works. Then, in this order:

1. [`node/main.blood`](node/main.blood): the sockets and the one loop that everything runs in.
2. [`node/client.blood`](node/client.blood): gossip. Whom we ping, whom we ask, what we believe.
3. [`node/ledger.blood`](node/ledger.blood): the way of a block, from the first shred to the last signature.
4. [`node/helpers.blood`](node/helpers.blood): who gets our questions, and who has to go.
5. [`node/shred.blood`](node/shred.blood), [`node/block.blood`](node/block.blood) and [`node/transaction.blood`](node/transaction.blood): the formats.

For the swap program start with [docs/amm.md](docs/amm.md), then [`amm/curve.blood`](amm/curve.blood) and [`amm/pool.blood`](amm/pool.blood). For the site start with [docs/site.md](docs/site.md). [docs/notes.md](docs/notes.md) has what we learned about Solana's network and about Blood. The [docs on the site](https://bloodclient.app/docs) come with drawings.

## What a change needs

A test in the same folder. Tests of the node stand beside the code in `*_tests.blood`, and `node/fixtures/` has packets captured from mainnet.

| You changed | Run |
|---|---|
| `node/` | `npm test`, `npm run check`, `npm run lint` |
| `svm/` | `bash svm/blood.sh test`, `node svm/conformance/official.mjs`, `bash svm/sbpf-suite/run.sh` |
| `amm/` | `npm run amm test`, `npm run amm check`, `npm run amm lint` |
| `web/` | `npm --prefix web test`, `npm --prefix web run build` |

The [README](README.md#tests) has the tests of the other folders. Of Firedancer's vectors for the loader 186 do not agree yet, so `official.mjs` still ends with an error. With your change there should be no more of them.

The formulas of the AMM exist twice, in `amm/curve.blood` and in `web/src/lib/curve.ts`. Change both. If you touch something that the docs on the site quote, `node web/src/lib/docs/check.mjs` tells you.

## Rules of the node

A change must not break these:

- **Everything off the network is hostile.** Reads are bounded, and so is every table. A map whose keys come from strangers is a `std.SecureMap` with a secret key.
- **No peer decides how much memory we take.** Check a count against the bytes that are really there before you use it.
- **Be polite.** At most 40 pings a second over the whole network, and one a minute to any one node. 20 pulls a second for the first 30 seconds, 5 after that. At most 1,024 questions for shreds on the road, and no node gets a second one within 50 ms before it has answered the first.
- **The identity key never touches the disk.** It is made at start and is gone when the node stops.
- **No IP address leaves through the feed.**
- **Nothing is sent to a private address** or to a port below 1024, whatever a record says.
- **Never ask an RPC.** Not for a shortcut and not as a fallback.
- **Decisions touch no socket and no clock.** Only `main.blood`, `hello.blood` and `web.blood` do. The rest gets bytes and the time as arguments, which is what makes it testable.
- **Say only what was checked.** A block that passed has good hashes, good signatures and a parent that fits. Whose turn it was it knows from the list of leaders only, and the stakes behind that list are a validator's word. Whether a transaction went through takes replay.

## What is welcome now

- **A bank hash of our own.** The engine in [`svm/`](svm) runs every transaction, but it holds only the accounts that blocks have named since it began. What is missing is the sum over every account of Solana, and what a block changes without a transaction: the leader's fees, the clock. Held against the chain's, that hash would make every account exact at the newest block, and tell at once which transactions failed. This is the largest piece, and most of what is missing waits for it.
- **Alpenglow's certificates.** [`votor.blood`](node/votor.blood) can check one, and it knows the stakes and the keys of the validators. Nothing brings it the certificates of the live network yet.
- **Other platforms.** So far the node is built and run on Linux on x86-64. Blood itself also supports Linux on arm64 and macOS on Apple silicon.

These are large, so open an issue first and say which part you want to start with. A security problem does not belong in an issue: [SECURITY.md](SECURITY.md) says where to send it.
