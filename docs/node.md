# How the node works

The node in [`node/`](../node) joins Solana's network, gets every block from other nodes and checks it by itself. It never asks an RPC server. It is one program, written in Blood with nothing but its standard library. One thread does everything, and four more help it with the signatures.

It holds no accounts and runs no transactions. So a block that "passed" means exactly this: every shred came in under the leader's signature, the hashes lead without a gap from the parent's last hash to the end of the block, every transaction has a valid shape, and every signature in it is good. The rest is under [What it cannot check yet](#what-it-cannot-check-yet).

Numbers without a date are constants in the code. Those with a date were [measured](#measured). The site explains the same with drawings: <https://bloodclient.app/docs>.

![The block that was checked last under a magnifying glass, a cell for every shred, and beside it the five steps of its check](images/verify.jpg)

## Run it alone

`npm run play` starts the node together with the site. This is the node alone, on Linux or in WSL:

```sh
bash node/blood.sh build --release
~/.cache/blood-client/bin/bloodclient
```

[`blood.sh`](../node/blood.sh) copies the package to `~/.cache/blood-client` and builds it there. `BLOOD_CLIENT_WORK` names another folder. Build with `--release`: the signature checks are many times faster with it.

| Setting | Default | |
|---|---|---|
| `PORT` | `4790` | TCP port of the feed |
| `HOST` | `127.0.0.1` | IP address the feed listens on |
| `GOSSIP_PORT` | unset | UDP port for gossip, on a machine with a public address. The node then lists itself on the network. Unset, it takes any free port, lists no address and only asks |
| `TVU_PORT` | unset | UDP port for shreds, together with `GOSSIP_PORT`. Other nodes then send them [without being asked](#turbine) |
| `PUBLIC_IP` | what the entrypoint sees | The address it lists |
| `VERIFY_WORKERS` | `4` | Threads that check signatures, 8 at most. With 0 the main thread does it |
| `SEND_KEY` | unset | At least 32 letters. Whoever knows them may [hand in transactions](#to-the-leader). Unset, nobody can |
| `TPU_IDENTITY_KEY_FILE` | unset | A key pair that the node shows the leaders it brings transactions to. Unset, it shows its own of this run |
| `TAP_KEEP_MB` | `1024` | Memory for the blocks of the last minutes, for a [state server](../state) that was away. 0 keeps none |
| `BTAP_SHM_PATH` | unset | A file in `/dev/shm` that gives every block to other programs on the machine |

An empty variable counts as unset. If a setting is wrong, a socket fails or no entrypoint answers, the node says so on stderr and exits with code 1.

On a server with many validators nearby, widen the receive buffer. Their answers land all at once there. With Linux's default of 208 KB, 18% of all packets were dropped, with 8 MB none (December 2026):

```sh
sudo sysctl -w net.core.rmem_default=8388608
```

## The loop

[`main.blood`](../node/main.blood) has five sockets and one readiness queue: UDP for gossip, for repair, for Turbine and for the lines to the leaders, TCP for the feed. Every round does this:

1. Read the sockets that are ready: first transactions and the lines to the leaders, then answers to our own questions, then Turbine and gossip. A round takes at most 512 packets from a UDP socket, and 128 from the one for Turbine, so none of them holds up the others. Shreds are taken in at once. Gossip packets go into a queue with the time they came in. One of them can cost half a millisecond of signature checks, and a pong that waits behind it must not look like a longer road.
2. Read a block that is whole now.
3. Work on the queue from gossip for a quarter of a millisecond.
4. Every 50 ms, tick: look after the helpers and the lane of blocks, send the pulls and pings that are due.
5. Once a second, render the feed.
6. Do one slice of work on the blocks, about a millisecond. The first of these that has something to do gets the slice: send up to 32 questions, try 32 keys on a leader's signature, read one block, check 32 transaction signatures.
7. Look after the lines to the leaders, and send what is due there.

The files that decide something, [`client.blood`](../node/client.blood), [`helpers.blood`](../node/helpers.blood), [`ledger.blood`](../node/ledger.blood) and [`courier.blood`](../node/courier.blood), touch no socket and no clock. They get a packet and the time, and put letters into an outbox. So the tests can drive them with captured packets and with a made-up network of sixty nodes.

```mermaid
flowchart TB
  E(["Entrypoint"]) -->|"TCP: shred version, public address"| H["hello.blood"]
  N(["Nodes"]) <-->|"UDP: pull, push, ping, pong"| C["client.blood<br/>gossip"]
  H --> C
  C --> R["roster.blood<br/>the nodes it knows"]
  R -->|"who is near"| A["helpers.blood<br/>whom to ask"]
  R -->|"keys to try"| L["ledger.blood<br/>the lane of blocks"]
  P(["Up to 400 near nodes"]) <-->|"UDP: questions, shreds"| A
  T(["Turbine"]) -->|"UDP: shreds"| L
  S(["state/"]) -->|"whose turn it is"| L
  A <--> L
  L --> B["shred.blood, block.blood<br/>proofs, entries, hashes, signatures"]
  L -->|"blocks that passed"| K["coins.blood<br/>new coins"]
  L -->|"who leads, what is in a block"| D["courier.blood<br/>signed transactions"]
  D <-->|"UDP: QUIC"| V(["The leader"])
  C --> F["feed.blood, web.blood<br/>JSON over HTTP"]
  L --> F
  K --> F
  F <--> D
  classDef box fill:#18181a,stroke:#d3202b,color:#f7f4f3
  class E,N,P,T,S,H,C,R,A,L,B,K,F,D,V box
```

## Hello

[`hello.blood`](../node/hello.blood) goes through Solana's five public entrypoints, TCP port 8001, until one answers. The question has 21 bytes: four zeros, eight ports left at zero so that nothing gets probed, and a newline. The answer holds two things:

- the public address the node is seen at,
- the shred version of the network. Every contact record and every shred carries it, and what carries another one is left out.

At every start the node makes a new Ed25519 key pair. That is its identity on the network.

## Gossip

### Pull

A pull request says: of this part of all record hashes, send me what I do not hold. The hashes are cut into 64 parts by the top six bits of their first word, and the requests go through the parts in turn. What the node holds of a part stands in a Bloom filter of 7,424 bits with eight hash keys ([`filter.blood`](../node/filter.blood)). The keys are new in every request, so a record that one filter hides by chance comes with a later one. The request ends in the node's own signed contact record and fits one packet of 1,232 bytes.

The node sends 20 pulls a second for its first 30 seconds and 5 a second after that. While it knows fewer than 64 nodes it asks an entrypoint, later a random node.

A peer that does not know the node yet sends a ping before it answers. The node signs a hash of the ping's token and asks again at once. From then on the peer answers for about twenty minutes, and such peers are preferred.

### Verify

Pull responses and push messages carry signed records, one after another. A record does not say how long it is, so finding the next one means reading this one to its end. [`value.blood`](../node/value.blood) knows six kinds: vote, lowest slot, epoch slots, duplicate shred, snapshot hashes and contact. At the first record it cannot read it drops the rest of the packet.

Two kinds change something in the roster ([`roster.blood`](../node/roster.blood)):

- **Contact:** who a node is, where it answers, which software it runs. It needs the right shred version and a time within ten minutes of now.
- **Snapshot hashes:** the newest slot a node holds a snapshot of. It needs a node that is in the roster already.

Both have to be newer than the record at hand and signed by the key they name. The signature is checked last, so old copies cost next to nothing. A forged record is counted and dropped.

The roster holds 8,192 nodes. When it is full, strangers are turned away. A node leaves when its last contact record and its last pong are both older than ten minutes.

### Ping

Every tick pings the next two nodes in line, and no node more than once a minute. A pong counts only from the node that was pinged and only for its token. A quicker round trip counts at once. A slower one moves the number by an eighth, because it says more about a busy machine than about the distance.

### The clock

A block carries the time it was made, and the clock of a PC is easily half a second off. So [`watch.blood`](../node/watch.blood) asks `time.cloudflare.com` over NTP at the start and every ten minutes after that.

## The lane of blocks

A slot takes about 218 ms, and a leader has four in a row, a turn. [`ledger.blood`](../node/ledger.blood) keeps a lane with one place for every slot. Shreds come in in any order. Blocks leave at the front, in the order of the chain.

Three places behind the last end it saw are always open, so that the first shred of a block is asked for the moment it is out. When the newest place is 260 ms old, another one opens: a slot that shows nothing does not hold up the next ones. The lane has 32 places (`LANE_MAX`), seven seconds of the chain.

## Turbine

On a machine with a public address, the node lists a port for shreds (`TVU_PORT`) in its contact record. Other nodes then send it the shreds of a block as they come out, without being asked. They pass the same checks as an answer to a question.

A set travels as 32 data shreds and 32 coding shreds. Any 32 of the 64 are enough to work out the missing data shreds ([`fec.blood`](../node/fec.blood)). A shred for a slot that has no place in the lane yet opens one if the leader is known and signed it, at most 12 slots ahead.

Nobody has to send us anything, and not everything arrives. So the node also asks.

## Asking for shreds

Validators ask each other for shreds they lost. That is the repair protocol ([`repair.blood`](../node/repair.blood)), and the node uses it for what Turbine did not bring. Without `TVU_PORT` that is every shred. It opens every conversation itself, so repair needs no port that can be reached from outside.

A question has 160 bytes:

| Bytes | |
|---|---|
| 4 | Kind: 8 asks for one shred, 9 for the last one the peer holds of a slot |
| 64 | Signature over everything else |
| 32, 32 | The node's key, the peer's key |
| 8 | Time |
| 4 | A number that the peer sends back |
| 8, 8 | Slot, index |

The answer has 1,207 bytes: the shred, then the number. One half of the number belongs to this one helper, and nobody else knows it. The other half is the time the question left, in steps of 65 microseconds, so every answer shows how long it took.

### A window of questions

Sent in bursts or at a set pace, the questions fetch more than a thin line carries. The rest gets lost, is asked for again, and makes it worse. So at most 1,024 shreds are on the road at once (`WINDOW`), which is 1.2 MB of answers. The next question leaves when an answer is in or overdue, for the oldest block first.

An answer is overdue after the helper's round trip plus what answers have taken on top of that lately, between 20 and 500 ms. The second time, the node asks two helpers for the same shred.

As long as the end of a block is not known, the node also looks how far it goes, by asking two helpers for the last shred they hold of it: every 12 ms for the block that is being made, every 50 ms for the others. A place that has shown nothing for a second is looked at every 250 ms.

### Helpers

The nodes it asks are its helpers ([`helpers.blood`](../node/helpers.blood)): up to 400, out of the 600 nearest that list a public repair address. One machine counts once, however many keys it has. A newcomer first gets one question that only makes it check the node's address. If it does not react to three of them, it is left alone for two minutes. Reading begins when 200 helpers are ready, or half of them in a smaller network, but at least 12.

Between two ticks a helper gets one question, and another one as soon as it has answered, 16 at most. Of two drawn at random, the one that answers more often gets it. One time in eight the first one gets it anyway, so that nobody is forgotten.

A helper has to go when

- it left the roster or answers at another address now,
- it is not among the nearest 600 any more,
- it has served for ten minutes and is the one that served longest,
- it answers less than half as often as the others.

The second and the third rule only count while every place is taken. The last one holds while the helpers answer three questions in four on average (`TRUST_FAIR`). Below that the node's own line loses the answers. Then only a helper has to go that said nothing for twenty seconds while others spoke (`SILENT_NS`).

## Finding the leader

No block says who made it. Whose turn it is follows from the stakes, and those are in the accounts, which the node does not have. The state server beside it does ([`state/`](../state)): it draws the list of leaders from the stakes that the network froze for the epoch and hands the node the turns ahead, again and again ([`schedule.blood`](../node/schedule.blood)). The leader on the list counts, and whatever another key has signed is thrown away. After a start the node waits up to 15 seconds for the first list.

For a turn that the list does not cover, or alone on a PC, the node finds the leader without it. The leader signed the shreds, so the node looks for the key that fits:

1. It asks for the first three shreds of the slot, each from another helper. Three helpers have to show the same root with the same signature. One alone could have made it up. What Turbine brings does not count here, because anybody can send it.
2. It tries the keys of the roster on that signature. Only nodes with a turbine socket are tried, and those that led most often come first.
3. The key that fits holds for all four slots of the turn. If none does, the turn is given up.

A list that is wrong must not stop the node either. If three helpers agree on another signature in three turns in a row, and nothing that fits the list came in between, they count for more until it fits again.

Without the list, a leader that is not in the roster yet costs its four slots and the block behind them, whose parent is missing then. That happens in the first half minute after a start.

## Checking a shred

A data shred has 1,203 bytes ([`shred.blood`](../node/shred.blood)):

| Bytes | |
|---|---|
| 0 to 63 | The leader's signature over the root of the set |
| 64 | Kind: `0x96`, or `0xb6` for one that also carries the signature of whoever passed it on |
| 65 to 72 | Slot |
| 73 to 76 | Index in the block |
| 77 to 78 | Shred version |
| 79 to 82 | Index of the first shred of the set |
| 83 to 84 | How many slots back the parent is |
| 85 | Flags: `0x40` ends a part of the block, `0x80` ends the block |
| 86 to 87 | Where the data ends |
| from 88 | Room for the data, 963 bytes, or 899 in kind `0xb6` |
| the next 32 | Root of the set before |
| the next 120 | Proof: six hashes of 20 bytes |
| the last 64 | Only in kind `0xb6`: the signature of whoever passed it on |

A coding shred has 1,228 bytes and is of kind `0x66` or `0x76`. It has the same root and the same signature.

Thirty-two data shreds form a set. They are the leaves in one half of a SHA-256 tree. The other half belongs to the coding shreds. The leader signs the root. `read_shred` refuses impossible shapes, hashes the bytes from 64 up to the proof, and climbs the six steps to the root. Then `Block.take` in [`block.blood`](../node/block.blood) lets the shred in when

- it belongs to this slot,
- it is the first of its set and the leader's signature over its root is good, or it is a later one and leads to the root that is already there,
- it names the same parent as the shreds before it,
- it does not lie behind the end of the block, and does not claim an end in the middle.

So no set has to wait for another one, and a set takes one good signature. What does not get in is asked for again.

## Naming the block

The block id is the root of a second tree. Its leaves are the roots of all sets in order, and a last one that hashes the parent's slot, the parent's id and the number of sets. The header of the next block names this id as its parent. That is how the node knows that the network built on the very same block.

## Entries and the hash chain

A block is read once every shred is in and the last hash of its parent is known. The parent does not have to be whole for that: its last set holds nothing but a tick, and the first shred of that set has the tick's hash.

The order inside is fixed: a header, entries, a footer, one tick at the very end. What must be true:

- Every set names the root of the set before.
- The header names the same parent slot as the shreds.
- Every entry carries a hash over the hash before it and the root of a tree over the signatures of its transactions. The first one goes on from the last hash of the parent. The tick hashes only the one before it.
- Every transaction can be read to its end: legacy, v0 or v1. [`transaction.blood`](../node/transaction.blood) refuses the shapes a validator refuses.

The footer has the time the leader made the block. It also has the bank hash. The node hands it on and cannot check it.

## Signatures

Then comes every signature of every transaction, Ed25519. Four threads of their own check them ([`verify_pool.blood`](../node/verify_pool.blood)), most of them while the rest of the block still comes in. When the last one holds, the block has passed. The feed gives the time from the leader's timestamp to this moment.

## How a slot ends

```mermaid
flowchart TB
  O["Its place in the lane is open:<br/>find the leader, ask for shreds"]
  O -->|"every shred is in"| G["Is its parent here?"]
  O -->|"nothing new for 3 seconds, or<br/>nobody in the roster signed it"| M["missed"]
  O -->|"a later block is built<br/>on an earlier one"| S["skipped"]
  G -->|"no"| M
  G -->|"yes"| R["Read it: sets, order,<br/>entries, hash chain"]
  R -->|"it cannot be read"| M
  R -->|"order or hashes are wrong"| X["refused"]
  R --> V["Check every signature"]
  V -->|"one is bad"| X
  V -->|"all are good"| P["passed"]
  P -->|"the next block is built<br/>on an earlier one"| S
  classDef box fill:#18181a,stroke:#d3202b,color:#f7f4f3
  class O,G,M,S,R,X,V,P box
```

| It is | When |
|---|---|
| passed | Every check held, and it follows from its parent. The run of blocks gets one longer |
| skipped | A later block names an earlier one as its parent: the network went on without this slot. An empty place leaves at once. One with shreds in it leaves when nothing new came in for a second. A block that had passed already is taken back |
| missed | Nothing new came in for three seconds, nobody in the roster signed it, it cannot be read, its parent is not here, or it was left out at a landing |
| refused | The sets, the order of the parts, a hash or a signature is wrong. Its shreds only got in under the leader's signature, so the leader made it like that |

A block that cannot be read may be of a kind that is newer than the node. So it is missed and not refused. A missed or refused block ends the run, a skipped slot does not.

## Landing

The node starts with one old block: the one at the newest snapshot slot that eight nodes hold. The time in its footer and 218 ms a slot tell which block is being made right now. The lane starts over with that one. Its parent is not here, so it only gives the next block its start, and it is in none of the counts.

It lands again in two cases:

- **The lane is full.** The line or the machine does not keep up. The node leaves those blocks out and goes on with the newest one.
- **Ten seconds without anything new.** The node does not know any more where the newest block is, and starts over from a snapshot slot.

Every slot from the front of the lane to the new place counts as missed.

## New coins

Every block that passed is gone through once more for new pump.fun coins ([`launch.blood`](../node/launch.blood), [`coins.blood`](../node/coins.blood)).

- **A launch** is pump.fun's instruction `create_v2`. It has the name, the symbol and the creator, and the new coin is its first account. With more than 16 accounts, the 17th is what the coin trades against.
- **Through another program:** the instruction names pump.fun and the new coin, and has a name, a symbol and a link in a row. What the coin trades against stays unknown then.
- **Naming.** From then on the node counts the transactions that name the coin among their own keys, and keeps 40 bars of three seconds for the last two minutes.
- **Wallets.** Every key that signs such a transaction counts once, up to 5,000. Only a keyed hash of eight bytes is kept.
- **The tape** has the last 60 of these transactions, and what each asks pump.fun for: create, buy or sell, on the curve or in the pool. Everything else that names the coin is "other", a trade through another program too.
- **Room.** 2,000 coins have a place. When it is full, the coin leaves that was quiet for the longest, but never one younger than two minutes.

When a block is taken back, its coins go with it and its transactions leave the tapes.

The node cannot tell whether a launch or a trade went through. A "buy" is one that was sent.

## To the leader

The node can also hand a signed transaction to whoever makes the next blocks ([`courier.blood`](../node/courier.blood)). No RPC stands on that way.

1. **A blockhash.** `/blockhash` gives out the hash of the block ten blocks back. Every leader knows it by then, and it is good for 140 more. While the node does not follow the chain, there is none.
2. **Take it in.** `POST /send` takes a transaction from somebody who knows the `SEND_KEY`. It keeps 2,048 of them, and lets in a thousand a second, or 80 at once. The shape and every signature are checked first.
3. **Find the leader.** The list says who leads now and who comes next. Without it, the ledger tells the courier which key signed the first set of the turn. The address for transactions stands in the leader's contact record.
4. **Call.** Whoever asks for a blockhash with the `SEND_KEY` is about to sign. For a minute after that, and for as long as something waits, the node calls every new leader and keeps the lines open. With the list it calls the next five ahead of time, too. So a transaction usually finds a line that is open.
5. **Hand over.** Every transaction gets a stream of its own. It goes to the leader again after 80 ms, after 200 ms and then every 400 ms, six times in a turn at most, and to every new leader until it turns up.
6. **Look for it.** Every block that passed is searched for the signatures. It is over when 150 blocks came after its blockhash. If the network goes on without the block it was in, it waits again.

A transaction in a block may have failed there: about every third does. The node does not run it, so it cannot tell.

### How a transaction ended

`signatureSubscribe` at `/ws` still answers that. The node asks the engine at the other end of the pipe, which runs every block ([`endings.blood`](../node/endings.blood)):

- **The answer** goes out once the engine has run the block, with the error if there was one. That is a few tenths of a second after the next leader has built on it. Whatever `commitment` a request names, the answer means that and no more.
- **As long as nobody knows, nothing goes out**, and the subscription stays open. That is so without an engine, for a transaction of which the engine itself was not certain, and for the first one to three minutes after a start of either program. The engine makes small mistakes right behind the snapshot that it begins with. A second run from a newer one puts them right, and until the node has seen one, it does not take the engine's word.
- **`receivedSignature`** says only that the signature is in a block. It goes to those who ask for it with `enableReceivedNotification`.

The engine takes its snapshots from the state server ([`state/`](../state)). Without one there is no second run, so there are no answers either.

### QUIC and TLS 1.3

They are written from RFC 9000, 9001, 9002 and 8446, on top of X25519, HKDF, AES-128-GCM and SHA-256 from Blood's standard library ([`quic.blood`](../node/quic.blood), [`handshake.blood`](../node/handshake.blood)). The node offers exactly one of each, because Firedancer has nothing else: `TLS_AES_128_GCM_SHA256`, X25519, Ed25519, and `solana-tpu` as the protocol. The tests use the examples of RFC 9001 and RFC 8448.

A line lives for a minute and carries a few kilobytes. So some of QUIC is left out: new keys on an open line, data before the handshake is done, moving to another address, other versions, and datagrams of more than 1,200 bytes.

### Whose door it is

TLS shows a key. The node takes any key that the other side can sign with, as Agave's own client does. It could insist on the leader's key, but most leaders do not show it: many of them take their transactions through a block builder, who has one key for all. We knocked at 646 doors that stand for 98% of the stake, on 28 December 2026:

| | Only the leader's own key | Any key they can sign with |
|---|---|---|
| Doors that opened | 93 | 645 |
| Their part of that stake | 11.9% | all but one node |

The address stands in a record that the leader signed. So the leader vouches for the door, only not for the key behind it. Somebody on the way in between could read a transaction or drop it, but not change it. The next leader gets it again.

[`knock.blood`](../node/knock.blood) is the program that knocks. `bash node/blood.sh knock` builds it.

## The feed

Plain JSON over HTTP/1.1, `GET` for everything but `/send` ([`web.blood`](../node/web.blood)). The pages are rendered ahead and everybody gets the same bytes, so a crowd costs little more than one reader. Only the page of a single coin is made when somebody asks. At most 2,048 connections are open. Whoever asks nothing is let go after 30 seconds, and after two minutes if the connection was to be kept.

| Page | Rendered | |
|---|---|---|
| `/live` | every second | The node, the network and the blocks |
| `/nodes` | every five seconds | `nodes`: every node as `[id, key, client number, release, round trip in ms, 1 if it has a turbine socket]` |
| `/coins` | every second | `coins`: the newest 120, the 120 named most in the last two minutes and the 60 named most ever, newest first |
| `/coin/<address>` | when asked for | `coin`: one row like those in `/coins`. `tape`: its last transactions, newest first |
| `/blockhash` | when asked for | `slot`, `blockhash`, and `left`, for how many blocks more it is good. 503 while the node does not follow the chain |
| `/blockhash/<hash>` | when asked for | Whether that one is still good |
| `/schedule` | when asked for | The leaders of the turns ahead |
| `/physics`, `/physics/<slot>` | when asked for | How the last 64 slots came in, set by set |
| `/finality` | when asked for | The newest block for which the node has checked the votes that make it final: `slot`, `blockId`, the `stake` that voted for it, `of` how much, in how many `rounds`, and `checkUs`, how long the check of the votes took |
| `/alpenglow` | when asked for | How many validators' keys and how much stake it knows, and what [`rotor.blood`](../node/rotor.blood) reckons |
| `/ws` | as it happens | A WebSocket with `slotSubscribe`, `blocksSubscribe` and `signatureSubscribe`, which needs the engine ([how a transaction ended](#how-a-transaction-ended)) |
| `/market/…` | when asked for | What the engine in [`svm/`](../svm) knows. The node hands the question on. 503 without an engine |
| `POST /send` | | Takes the bytes of a signed transaction, with the header `x-send-key`. 200 when it is taken, 400 when it is none, 401 with another key, 404 when the node has no `SEND_KEY`, 429 or 503 when there are too many |
| `/sent/<signature>` | when asked for | `state`: `waiting`, `read` or `over`. `leaders`: how many have all of it. Once it is read, `slot`, and `ms` from the moment it came in |

Times are milliseconds since 1970. What `/live` has:

| Field | |
|---|---|
| `me`, `at`, `up` | The node's key, when the page was made, seconds since the start |
| `nodes` | Nodes in the roster |
| `slot` | The newest snapshot slot that eight nodes hold. It moves in steps and trails the chain, so it is not the current slot |
| `packets`, `bytes`, `sent`, `rate` | Gossip packets in, their bytes, packets out, packets in for each of the last 60 seconds |
| `records`, `verified`, `rejected` | Records read, those that were new and good, forged records, pings and pongs |
| `pongs`, `answering`, `rtt`, `beats` | Pongs, nodes that answered in the last five minutes, their middle round trip, the pongs since the last page as `[node id, ms]` |
| `clients`, `versions` | `[client number, name, nodes]`, and the ten most common releases as `[release, nodes]` |
| `sample` | The last good contact record as hex, field by field. Its addresses are blanked |
| `lane` | Blocks on their way: `[slot, shreds in, shreds in all, signatures checked, signatures in all]`, 0 for what is not known yet |
| `passed`, `skipped`, `missed`, `refused` | How slots ended since the start |
| `run` | The blocks in a row that passed: `[first slot, how many]` |
| `asked`, `answered`, `helpers` | Questions for shreds, answers of all kinds, helpers that are ready |
| `blocks` | The last 32 that passed, oldest first: `[slot, block id, [node id, key, client number] of the leader, shreds, transactions, signatures, made at, ms until it was checked, parent slot]` |
| `block` | One checked block from inside. It stays for at least two and a half seconds, a refused one for a minute |
| `courier` | Leaders `called`, lines `opened`, `strangers` with another key, `silent` ones, transactions `taken`, `read` in a block, `over` |
| `endings` | For those who wait for a transaction at `/ws`: how often they were `told` how it ended, how often nobody knew (`unknown`), how many are `waiting`, and `from` which slot on the engine's word counts, 0 while it does not |
| `prophet` | The list of leaders: its `epoch`, the `turns` it reaches ahead, `strict` if it follows from the stakes that the network froze, `overruled` while our helpers count for more, `hits`, the slots it named the leader of, and `strict_rejects` and `misses`, the shreds of another key that were thrown away while it was strict and while it was not |
| `tvuShreds`, `codingShreds`, `fecRecovered` | Shreds that Turbine brought, coding shreds, and data shreds worked out from them |
| `verifyWorkers`, `verifyParallel`, `verifyMidSlotHits` | Threads for signatures, signatures they checked, and how many of those were done before the block was whole |
| `finality` | What `/finality` says |
| `bankHash` | The bank hash in the footer of the last block. Not checked |

`block` has `slot`, `parent`, `id`, `phase`, `leader`, `transactions`, `signatures`, `checked`, `made` and `late`, and also: `have`, a 32-bit number for every set with a bit for every shred; `loads`, the transactions of every entry; `sealed`, the number of sets under a good signature; `heir` and `next`, the block built on it and its leader; `flaw`, what was wrong with a refused one.

`/coins` and `/coin/<address>` also have `at`, `since`, the time of the first block that was read for coins, and `seen`, the number of coins since then. A row in `/coins`:

`[slot, made at, ms until the block was checked, coin, creator, what it trades against or null, name, symbol, transactions that named it, [bars], wallets]`

A row on a tape:

`[signature, slot, made at, first signer, "create" | "buy" | "sell" | "other"]`

## Files

| File | What it does |
|---|---|
| [`main.blood`](../node/main.blood) | The settings, the sockets and the loop |
| [`hello.blood`](../node/hello.blood) | First contact with an entrypoint |
| [`client.blood`](../node/client.blood) | Gossip: what a packet changes, whom to pull from, whom to ping |
| [`packet.blood`](../node/packet.blood) | The gossip packets: pull request, records, ping, pong. The node's key pair |
| [`value.blood`](../node/value.blood) | The signed records: where each one ends, who signed it |
| [`contact.blood`](../node/contact.blood) | The contact record: read and write |
| [`filter.blood`](../node/filter.blood) | The Bloom filter of a pull request |
| [`roster.blood`](../node/roster.blood) | The nodes it knows, and which addresses may get a packet |
| [`repair.blood`](../node/repair.blood) | The repair protocol: questions, ping, pong |
| [`helpers.blood`](../node/helpers.blood) | Which nodes are asked for shreds, whose turn it is, who has to go |
| [`ledger.blood`](../node/ledger.blood) | The lane: what to ask for, who made a block, how far its check is, how a slot ends |
| [`schedule.blood`](../node/schedule.blood) | The list of leaders |
| [`shred.blood`](../node/shred.blood) | One shred: its shape and its proof. The block id |
| [`fec.blood`](../node/fec.blood) | Missing data shreds out of coding shreds: Reed-Solomon |
| [`block.blood`](../node/block.blood) | A block out of its shreds: sets, header, entries, footer, hash chain, signatures |
| [`transaction.blood`](../node/transaction.blood) | The three kinds of transactions: where they end, who signed which bytes |
| [`seal.blood`](../node/seal.blood) | Whether a key signed a message |
| [`verify_pool.blood`](../node/verify_pool.blood) | The threads that check signatures |
| [`ed25519.blood`](../node/ed25519.blood) | The Ed25519 check itself: the one of Blood's library, with its smallest steps [put in line](notes.md#a-small-function-can-cost-a-call) |
| [`courier.blood`](../node/courier.blood) | Transactions on their way to a leader |
| [`quic.blood`](../node/quic.blood) | A line to a leader: QUIC, as much of it as that takes |
| [`handshake.blood`](../node/handshake.blood) | The handshake of TLS 1.3 |
| [`certificate.blood`](../node/certificate.blood) | The certificate a Solana node shows |
| [`protect.blood`](../node/protect.blood) | The cover over a QUIC packet |
| [`aes.blood`](../node/aes.blood) | One block of AES-128. It looks nothing up by a secret, so its time tells nothing about the key |
| [`spans.blood`](../node/spans.blood) | Which packets came in, which bytes still have to leave |
| [`knock.blood`](../node/knock.blood) | A program of its own that tries the doors of leaders |
| [`launch.blood`](../node/launch.blood) | New coins in a transaction, and what it asks pump.fun to do with one |
| [`coins.blood`](../node/coins.blood) | The coins it remembers, their tapes and their pages |
| [`feed.blood`](../node/feed.blood) | `/live` and `/nodes` |
| [`feed_blocks.blood`](../node/feed_blocks.blood) | The part of `/live` about blocks |
| [`web.blood`](../node/web.blood) | The HTTP server |
| [`ws.blood`](../node/ws.blood) | The WebSocket |
| [`endings.blood`](../node/endings.blood) | How the transactions ended that somebody waits for, as the engine tells it |
| [`physics.blood`](../node/physics.blood) | How the last 64 slots came in |
| [`pipe.blood`](../node/pipe.blood) | The way to the engine in `svm/` and back |
| [`tap.blood`](../node/tap.blood), [`shm_ring.blood`](../node/shm_ring.blood) | Whole blocks for the state server, over HTTP or through shared memory |
| [`dig.blood`](../node/dig.blood), [`dig_main.blood`](../node/dig_main.blood) | A program of its own that asks other validators for old blocks |
| [`shelf.blood`](../node/shelf.blood), [`shelf_main.blood`](../node/shelf_main.blood) | A server of its own that keeps the pictures and texts of the launchpad's coins |
| [`shelf_keeper.blood`](../node/shelf_keeper.blood) | Asks the state server which of those coins are out, and lets go what nobody launched with |
| [`finality.blood`](../node/finality.blood) | The proof in the footer of a block that an older one is final |
| [`votor.blood`](../node/votor.blood), [`bls12381.blood`](../node/bls12381.blood) | The certificates of Alpenglow and their signatures |
| [`rotor.blood`](../node/rotor.blood) | Alpenglow's way of spreading shreds, reckoned with the round trips we measure |
| [`watch.blood`](../node/watch.blood) | The time of day |
| [`wire.blood`](../node/wire.blood) | Varints, keys, IP addresses |
| [`base58.blood`](../node/base58.blood) | Keys as text, and back |
| [`package.blood`](../node/package.blood) | Name, version and entry of the package |
| [`blood.sh`](../node/blood.sh) | Runs `test`, `check`, `lint` and `build` on a copy of the package |

The 293 tests run with `npm test`:

| File | What it tests |
|---|---|
| [`wire_tests.blood`](../node/wire_tests.blood) | Varints, keys, addresses |
| [`packet_tests.blood`](../node/packet_tests.blood) | Contact records, signatures, ping and pong, the filter, the pull request |
| [`value_tests.blood`](../node/value_tests.blood) | A captured packet for every kind of record |
| [`client_tests.blood`](../node/client_tests.blood) | The decisions in gossip, the feed, the HTTP server |
| [`helpers_tests.blood`](../node/helpers_tests.blood) | Which answers count, who is asked, who has to go |
| [`shred_tests.blood`](../node/shred_tests.blood) | Every shred of a captured block, and changed bits |
| [`transaction_tests.blood`](../node/transaction_tests.blood) | The three kinds of transactions, whole, cut and bent |
| [`block_tests.blood`](../node/block_tests.blood) | The captured block in any order, broken chains, shreds that do not belong to it |
| [`ledger_tests.blood`](../node/ledger_tests.blood) | The lane in a network of sixty nodes: empty slots, liars, holes, silence |
| [`schedule_tests.blood`](../node/schedule_tests.blood) | The list of leaders: whole, cut, unsorted, over the end of an epoch |
| [`fec_tests.blood`](../node/fec_tests.blood) | Up to 32 lost shreds of a set, worked out byte for byte |
| [`verify_pool_tests.blood`](../node/verify_pool_tests.blood) | The threads say the same as one alone |
| [`coins_tests.blood`](../node/coins_tests.blood) | Seven real launches, the coins, their pages |
| [`ws_tests.blood`](../node/ws_tests.blood), [`physics_tests.blood`](../node/physics_tests.blood) | The WebSocket, the page of the last slots |
| [`endings_tests.blood`](../node/endings_tests.blood) | Transactions that failed or whose block was dropped, and an engine that is away, too slow or not sure |
| [`pipe_tests.blood`](../node/pipe_tests.blood), [`tap_tests.blood`](../node/tap_tests.blood), [`shm_ring_tests.blood`](../node/shm_ring_tests.blood) | Blocks on their way to the engine and the state server |
| [`dig_tests.blood`](../node/dig_tests.blood), [`dig_main_tests.blood`](../node/dig_main_tests.blood) | Asking for old blocks |
| [`shelf_tests.blood`](../node/shelf_tests.blood) | Pictures and texts that come in whole, cut, slowly, too long or many at once, and which of them stay |
| [`finality_tests.blood`](../node/finality_tests.blood) | The proofs out of four blocks of mainnet, and the same ones with something changed |
| [`votor_tests.blood`](../node/votor_tests.blood), [`rotor_tests.blood`](../node/rotor_tests.blood) | Alpenglow's certificates and relays |
| [`main_tests.blood`](../node/main_tests.blood) | The node hears that it is to end |
| [`watch_tests.blood`](../node/watch_tests.blood) | The clock |
| [`courier_tests.blood`](../node/courier_tests.blood) | Transactions in a made-up network: who is called, what is handed over again, when it is over |
| [`quic_tests.blood`](../node/quic_tests.blood) | A line to a server of our own, with packets that get lost, come late, twice or damaged |
| [`handshake_tests.blood`](../node/handshake_tests.blood) | The handshake, whole and bent |
| [`protect_tests.blood`](../node/protect_tests.blood), [`aes_tests.blood`](../node/aes_tests.blood) | The examples of the standards |
| [`certificate_tests.blood`](../node/certificate_tests.blood) | Certificates, whole and cut |
| [`ed25519_tests.blood`](../node/ed25519_tests.blood) | Our copy of the check against the library's |

[`fixtures/`](../node/fixtures) was captured from mainnet: `block.bin` has the 416 data shreds of slot 486108995, `neighbours.bin` two shreds of the block before and one of the block after, `launches.hex` seven transactions that make a coin, `results.hex` what the engine wrote down of four transactions in slot 487898505. The other files have a gossip packet each, one for every kind of record.

## Rules that hold

- **Everything off the network is hostile.** Every read ends where the packet ends, and every table has a limit. A count in a packet never reserves memory. Hash maps that strangers can fill are keyed with a secret of this run.
- **Polite by default.** At most 40 pings a second across the whole network and one a minute to any node. At most 20 pulls a second in the first 30 seconds and 5 after that, plus the repeat after a ping. A helper gets the next question when 50 ms are over or it has answered, and no more than 16 in that time.
- **The key stays in memory.** It is made at the start and never written down. The program opens no file but the two that the settings name, `TPU_IDENTITY_KEY_FILE` and `BTAP_SHM_PATH`.
- **No IP address leaves the node through the feed.**
- **No RPC.** Outside of Solana's network the node only uses DNS and a time server.
- **No packet into private networks.** An address out of a record is used only if it is a public IPv4 address and the port is 1024 or higher.
- **Say only what was checked.** The feed calls a block "passed" for the checks in this text and for no others.

## What must hold for which input

### Gossip

| Input | What happens | Test |
|---|---|---|
| A record cut anywhere | It is refused | [packet](../node/packet_tests.blood) |
| A varint that is padded, overlong or too wide | It is refused | [wire](../node/wire_tests.blood) |
| A record with a changed bit, or signed by another key | It is counted in `rejected`, and the roster stays as it is | [client](../node/client_tests.blood), [packet](../node/packet_tests.blood) |
| The same record again, or an older one | It is ignored | [client](../node/client_tests.blood) |
| A record with another shred version | It is left out | [client](../node/client_tests.blood) |
| A pong for another token, from another key, or a second time | It is ignored | [client](../node/client_tests.blood) |
| One node that claims a slot far ahead | `slot` stays where eight nodes agree | [client](../node/client_tests.blood) |
| An address in a private network, or a port below 1024 | It is not public and never used | [client](../node/client_tests.blood) |
| More nodes than the roster holds | Strangers are turned away | none yet |
| An answer from the time server without a question, or a second one | It is ignored | [watch](../node/watch_tests.blood) |

### Shreds and blocks

| Input | What happens | Test |
|---|---|---|
| A shred with one changed bit | It leads to another root or is no shred at all, and never gets in. Two fields are outside the tree: the leader's signature, checked once for each set, and that of whoever passed the shred on, which is not used | [shred](../node/shred_tests.blood), [block](../node/block_tests.blood) |
| A shred of another slot or another leader | It never gets in | [block](../node/block_tests.blood) |
| A shred behind the end of its block, an end in the middle, another parent | It never gets in | [block](../node/block_tests.blood) |
| The shreds of a block in any order | The same block | [block](../node/block_tests.blood) |
| A set or an entry that does not follow from the one before | Refused, `flaw` is "broken chain of hashes" | [block](../node/block_tests.blood) |
| A transaction that is cut or has an impossible header | The block cannot be read, so it is missed | [transaction](../node/transaction_tests.blood), for the transaction |
| A signature that is not the payer's | Refused, `flaw` is "bad signature" | [ledger](../node/ledger_tests.blood) |
| A slot or a whole turn without a block | Skipped, and the run goes on | [ledger](../node/ledger_tests.blood) |
| A block with a hole | Missed after three seconds, and the run starts again behind it | [ledger](../node/ledger_tests.blood) |
| A block that the next leader does not build on | It is taken back | [ledger](../node/ledger_tests.blood) |
| A leader nobody knows, without the list of leaders | Its turn and the block behind it are missed | [ledger](../node/ledger_tests.blood) |
| Shreds that another key has signed than the one whose turn it is | They never get in once the list is proven | [ledger](../node/ledger_tests.blood) |
| Up to 32 lost data shreds of a set, with as many coding shreds | They are worked out, and the set is whole | [fec](../node/fec_tests.blood) |
| Turbine shreds for slots far ahead, or with a forged signature | They open no place in the lane, and no more than eight signatures are checked for it in 10 ms | [ledger](../node/ledger_tests.blood) |
| A full lane, or ten seconds of silence | The node lands on the newest block, and every slot in between is missed | [ledger](../node/ledger_tests.blood) |

### To the leader

| Input | What happens | Test |
|---|---|---|
| A handshake that is wrong by one bit | The line is closed, and nothing was sent on it | [handshake](../node/handshake_tests.blood), [quic](../node/quic_tests.blood) |
| A packet that is lost, late, doubled or damaged, on either side | The transaction arrives once, and whole | [quic](../node/quic_tests.blood) |
| Random bytes, under the right keys too | The line ends or goes on, and the node runs on | [quic](../node/quic_tests.blood) |
| A leader that allows less than a transaction needs | It waits for the allowance | [quic](../node/quic_tests.blood) |
| A transaction with a changed bit, or one that is cut | It is refused | [courier](../node/courier_tests.blood) |
| No `SEND_KEY`, or one that is wrong by a letter | It is refused, and no leader is called | [courier](../node/courier_tests.blood) |
| A private address in a leader's record | It is never called | [courier](../node/courier_tests.blood) |
| A block that the network went on without | Its transactions go to the leaders again, and whoever waits for one hears of the block that it lands in afterwards | [courier](../node/courier_tests.blood), [endings](../node/endings_tests.blood) |
| A transaction that failed in its block | Whoever waits for it hears why, and never `err: null` | [endings](../node/endings_tests.blood) |
| An engine that is away, too slow, has just begun or was not certain | Nothing goes out | [endings](../node/endings_tests.blood) |
| A page of the engine that is cut, longer, of another version or of another block | Nothing on it counts | [endings](../node/endings_tests.blood) |

### Helpers

| Input | What happens | Test |
|---|---|---|
| A packet from a stranger, with a wrong number or of another length | It is not read | [helpers](../node/helpers_tests.blood) |
| More than 16 answers of one helper between two ticks | The rest is not read | [helpers](../node/helpers_tests.blood) |
| Helpers that change what they send, or sign a first set of their own | No block changes. A helper that only lies soon has to go | [ledger](../node/ledger_tests.blood) |
| A helper that never reacts | Three questions, then two minutes of rest | [helpers](../node/helpers_tests.blood) |
| A helper that does not answer | It has to go | [helpers](../node/helpers_tests.blood) |
| A line that loses most answers | Nobody has to go for it, except after twenty seconds of silence | [helpers](../node/helpers_tests.blood) |

### Coins and feed

| Input | What happens | Test |
|---|---|---|
| A launch that is cut or bent | No harm is done | [coins](../node/coins_tests.blood) |
| More coins than there is room for | The one that was quiet for the longest leaves, never one younger than two minutes | [coins](../node/coins_tests.blood) |
| A block that is taken back | Its coins and its transactions go with it | [coins](../node/coins_tests.blood) |
| Quotes, backslashes and line breaks in a name | They are escaped, and the page stays valid JSON | [coins](../node/coins_tests.blood) |
| Another path, another method | 404, 405 | [client](../node/client_tests.blood) |

## What it cannot check yet

- **The stakes behind the list of leaders.** The leader's signature proves who made a block, and the list says that it was this node's turn. The list follows from the stakes, and those we take from the snapshots of the validators. To work them out ourselves, every transaction would have to run here. Without the list, the node relies on three helpers that show the same first set.
- **Who the voters are.** The footer of a block brings the votes for an older one, and the node checks their signatures and adds up the stake behind them ([`finality.blood`](../node/finality.blood)). The keys and the stakes of the validators come from the snapshots, like the stakes behind the list of leaders.
- **The bank hash** in the footer, the state of all accounts after the block. That takes replay: running every transaction of every block. [A program of its own](../svm/README.md#every-block-in-full) does that beside the node.
- **What a transaction did.** The node knows no balances and no prices, and not whether a transaction went through. For one that somebody waits for it takes the engine's word. The keys that a transaction names through a lookup table stay hidden, too.

## Measured

| Date | What | Result |
|---|---|---|
| 26 December 2026 | The roster next to `getClusterNodes` | 3,678 nodes were in both lists, every one with the same version |
| 27 December 2026 | A small server in Frankfurt with eight shared CPUs, the first ten minutes | 2,461 blocks in a row, none missed, none refused |
| | 209 blocks next to the cluster's own record | All had the same parent, leader and number of transactions. Half were checked within 0.28 s of the leader's timestamp, nine in ten within 0.36 s, the slowest took 0.49 s |
| | Load on that server | 3,200 questions a second, 4.2 MB/s in, 0.67 MB/s out, 31% of one core |
| 27 December 2026 | A PC behind a line of 5 MB/s, 216 blocks next to the cluster's own record | All had the same parent, leader and number of transactions and signatures. Half were checked within 0.72 s of the leader's timestamp |
| | Load on that PC | 2,700 questions and 1,900 signatures a second, 17% of one core |
| 28 December 2026 | Coins next to the cluster's own record | In 155 blocks 22 of 23 coins, each in the right slot. The launch of the other one had failed. 3,255 of 3,255 transactions that named the busiest coin in 25 seconds |
| | Time for the coins | 0.25 ms for the captured block with its 247 transactions while 2,000 coins have a place, up to 0.6 ms if all of it names one coin. 0.4 ms for the page of one coin |
| 30 December 2026 | Our server in Amsterdam, 68 minutes with Turbine and repair together | 18,664 blocks in a row, none missed, none refused. The list of leaders was right for every one of them |
| | What came in | 3,100 shreds a second over Turbine, and 1,700 a second worked out from coding shreds. 5,400 questions a second besides |
| | Memory, after two and a half hours | 1.6 GiB. 1 GiB of it are the blocks of the last minutes, which it keeps for a state server that was away (`TAP_KEEP_MB`) |
| 31 December 2026 | A second node on the same server, five minutes with repair alone | 1,327 blocks in a row, none missed, none refused. The node beside it had the same id, parent, shreds, transactions and signatures for each |
| | Load on that server | 4,800 questions a second, 98% of them answered, 39% of one core |

A line that carries less than the blocks need fills the lane, and the node leaves blocks out.
