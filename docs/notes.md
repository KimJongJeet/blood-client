# Notes

What the live network taught us, and what to know before you write Blood.

The numbers were measured on Solana's mainnet from 26 to 28 December 2026, on a small server in Frankfurt and on a PC behind a home line of 5 MB/s. How the node works as a whole is in [node.md](node.md), and the swap program has [amm.md](amm.md).

- [Solana's network](#solanas-network)
- [Writing Blood](#writing-blood)

## Solana's network

### Getting in

An entrypoint answers newcomers over TCP on port 8001. The question has 21 bytes: four zero bytes, eight 16-bit ports that it should probe (zeros if there is nothing to probe), and a newline. The answer has at most 27: four zero bytes, the address it sees you at, a 1, and the shred version of the network.

You need that shred version. Every contact record you send has to carry it. The whole exchange is in [`hello.blood`](../node/hello.blood).

### The first question to a stranger is lost

A node answers no pull request before it knows that your address is yours. It sends you a ping instead: 132 bytes with a 32-byte token in it. The pong carries the SHA-256 of `SOLANA_PING_PONG` and that token, signed with your key.

So plan to ask twice. When a ping comes from an address that we have just asked, the node sends the pong and asks again right behind it. After that the peer answers for about 20 minutes. Agave allows 1,280 seconds.

The repair port has pings of its own, with other message numbers. The first question to a new helper is only there to get that over with.

### Pulls

- A pull request covers one 64th of all record hashes. Solana refuses one that covers more.
- It carries a Bloom filter of the records you already have: 8 keys, 7,424 bits. Draw new keys for every filter. A record that one filter hides by chance then comes with the next.
- The records of an answer stand one behind the other, and none says how long it is. To find the second you have to read the first to its end, whatever kind it is.
- A varint has exactly one valid encoding. Refuse a padded one, as Solana does.
- A contact record can name any address. Check it before you send something there, or a stranger makes you send packets into your own network. We skip private ranges and every port below 1024.
- Twenty pulls a second for the first half minute fill the table. Five a second after that keep every record younger than a minute.

On 26 December we compared our list with `getClusterNodes`. 3,678 nodes were in both, with the same version for every one.

### Most of what comes back is old

Pull answers still carry votes that are months old and epoch slots that are weeks old. Only the snapshot hashes are fresh. Do not take the newest slot in gossip for the current one.

The node takes the newest snapshot slot that at least eight nodes hold. That number moves in steps and trails the chain, so it is a place to start and no more. The node reads the block there, takes the time it was made from its footer, and counts on at 218 ms a slot. That gives the block which is being made right now.

### 218 ms, and no name on a block

Solana has run on Alpenglow since 21 October 2026. A slot takes about 218 ms, so there are 4.6 blocks a second, and a leader has four in a row. A block is a header, the entries, and a footer with the time it was made. There is one tick, at the very end.

No block says who made it. What you have is a signature over the Merkle root of a set of 32 shreds, and a signature does not say whose it is. The leader schedule would tell, but it follows from the stakes, and those are in the accounts. Whoever holds a snapshot can work it out. Our state server does that and hands the list to the node.

Without the list, the node tries the keys it knows from gossip until one fits, those that led most often first. It does that once for every turn of four slots. Before it starts, three nodes have to show the same first set with the same signature.

This tells you who signed a block. It does not tell you whether it was their turn. A leader that is not in the table yet costs its four slots, and the block behind them, because the parent of that one is missing. This happens in the first half minute after a start.

### A block that holds can still go

Every signature in a block can be good, and the network goes on without it. You notice when a later block names an older one as its parent: every slot between the two was skipped. The node then takes back what it had passed. A block names its parent by id, so there is no doubt which version of a slot the network built on.

### A window of questions, not a pace

A shred has 1,203 bytes. The question for one has 160, and the answer 1,207: the shred, and behind it the four bytes of your nonce. Reading every block by asking alone took 3,200 questions a second on 27 December 2026, and 4,800 four days later.

We sent them in bursts, and then at a set rate. Both fetched more than the line carried. The rest got lost, was asked for again, and made it worse.

Now at most 1,024 questions are on the road. Their answers are 1.2 MB, a quarter of a second on a line of 5 MB/s. The next question leaves when an answer is in or overdue, and the oldest block comes first. A shred that did not come is asked for again at two nodes.

The nonce says whom we asked and when: a tag for the helper in the upper 16 bits, the time in steps of 65 µs in the lower 16. So every answer shows by itself how long it took. It counts as overdue after the round trip and a grace on top, which follows how late answers have been lately, but is never under 20 ms or over 500 ms.

### Who has to go

Up to 400 of the 600 nearest nodes help us. None of them gets a second question within 50 ms before it has answered the first. Of two drawn at random, the one that answers more often gets the question. One time in eight the first one gets it anyway, so that nobody is forgotten.

A helper has to go when it is too far away, when it has served for ten minutes, or when it answers less than half as often as the others.

The last rule needs an exception. When all of them together answer less than three questions in four, our own line loses the answers, and it is wrong to blame the helpers. Then only those go who said nothing for 20 seconds while others spoke.

### Receive buffers

In a data centre hundreds of nodes are one or two milliseconds away, and a whole answer lands at once. Linux gives a socket a receive buffer of 208 KB. With that we lost 18% of all packets. With 8 MB we lost none:

```sh
sudo sysctl -w net.core.rmem_default=8388608
```

Set it before the node starts. The node does not do it for you.

### Measure the line with the node held still

The node needs 3.3 MB/s on the PC. One evening the line carried 2.6 MB/s: about half of the blocks were left out, and the rest came 3 to 4 seconds late. When blocks go missing, look at the line first. `kill -STOP` holds the node still while you measure, and `kill -CONT` lets it go on.

### Clocks

The clock of a PC is easily half a second off. Ours was off by 0.48 s, and every block looked that much older or fresher than it was. The node asks a time server every ten minutes ([`watch.blood`](../node/watch.blood)). Apart from DNS, that is all it asks outside of Solana's network.

### Round trips

On a busy machine a pong waits before anybody reads it. Raw readings put hundreds of nodes at 400 ms and more. Two things helped. A packet gets its time when it comes out of the socket, not when its turn comes. And a slow reading counts less than a quick one:

```blood
/// The round trip to keep after one that took `took_us`. A quicker one counts at once. A slower one
/// says more about a busy machine than about the distance, so it moves the number by an eighth.
pub fn steady(known_us: u64, took_us: u64) -> u64 {
    if known_us == 0 || took_us < known_us { return took_us }
    (known_us * 7 + took_us) / 8
}
```

### What a block cannot tell

A block also holds the transactions that failed, and it does not say which ones did. About 1% of the launches on pump.fun fail. In a rush, nearly half of the transactions around a coin do. Before replay you can count how many buys were sent, but not how many went through.

### How it was checked

On 27 December we compared blocks with what the cluster has on record. The times count from the leader's timestamp in the block.

| | Server in Frankfurt | PC at home |
|---|---|---|
| Same parent, leader and number of transactions | 209 of 209 | 216 of 216 |
| Half of the blocks done within | 0.28 s | 0.72 s |
| Questions a second | 3,200, of which 99% were answered | 2,700 |
| Traffic in | 4.2 MB/s | 3.3 MB/s |
| Load | 31% of a core | 17% of a core |

On the PC we compared the number of signatures as well, and it was the same in all 216. On the server nine in ten blocks were done within 0.36 s, and the slowest took 0.49 s. Traffic out was 0.67 MB/s there, nearly all of it questions.

## Writing Blood

This is about Blood 0.0.23. Blood is pre-alpha and promises no compatibility before 1.0, so some of it will be out of date soon.

Start with `blood guide`. It prints short cards about the language from the binary itself, without a network. `blood guide traps` lists what it commonly refuses, and what to write instead.

### There are no imports

A file starts with its namespace, and all files of a namespace see each other's private functions and constants. `value.blood` has this line, and `block.blood`, `transaction.blood` and `coins.blood` use it without another word:

```blood
priv const SIGNATURE: u64 = 64
```

So a private constant needs a name that no other file of the namespace has. The same goes for helpers in tests: `identity(n)` stands in `packet_tests.blood` and serves the tests of blocks and gossip, too. Only methods are private to their file, such as `priv fn Client.on_ping`.

### `needs` keeps decisions away from sockets

A function that uses the network, the clock or the disk of `std.sys` has to say so, and so does everybody who calls it, up to `main`:

```blood
priv fn deliver(socket: std.os.Fd, mut outbox: Vec<Letter>) -> u64 needs { std.sys.Net } {
```

In the node only `main.blood`, `hello.blood` and `web.blood` have such functions. All that decides something gets bytes and the time as arguments, and puts what it wants to send into an outbox:

```blood
pub fn Client.on_packet(mut c: Client, from: std.sys.SocketAddr, packet: [u8], now: Now) {
```

That is why the tests can feed it packets captured from mainnet, or a crowd of made-up nodes in which some lie, and need no network. Put a call of `std.sys.Net` in there, and it does not compile.

### A file descriptor cannot be forgotten

`Fd` is linear: the compiler refuses a function that can end without closing it or handing it on. Put the `defer` right behind the line that opens it. Then every `?` below is safe:

```blood
let fd = std.sys.Net.connect(entry, .Some(std.os.Timespec { sec: 5, nsec: 0 }))?
defer std.sys.Net.close_quiet(move fd)
```

To keep descriptors in a map, `web.blood` turns them into plain numbers with `std.os.into_raw` and back with `std.os.from_raw`. In between nobody reminds you to close them.

### Read packets with `Reader` and `?`

Every read gives an `Option`, and `?` leaves the function with `.None` at the first byte that is missing. A packet that was cut short is refused, and there is no index to get wrong:

```blood
/// Reads an entrypoint's answer: four zero bytes, our address, then maybe the shred version.
pub fn read_welcome(answer: [u8]) -> Option<Welcome> {
    let r = std.bytes.Reader.new(answer)
    r.skip(4)?
    let ip = read_ip(mut r)?
    if r.u8()? != 1 { return .None }
    let shred_version = r.u16_le()?
    if shred_version == 0 { return .None }
    .Some(Welcome { ip, shred_version })
}
```

On an `Option`, `?` only works in a function that returns an `Option`. In one that fails with an error of its own, use `??`:

```blood
let count = r.u64_le() ?? fail Flaw.Unreadable
```

### A sum that does not fit ends the program

`+`, `-` and `*` are checked, in release builds too, and a result that does not fit stops the process. If a number from a packet gets into a sum unchecked, anybody can switch your node off from outside. Divide before you believe a count:

```blood
/// Skips a list written as a 64-bit count and then `size` bytes for each item.
priv fn skip_list(mut r: std.bytes.Reader, size: u64) -> Option<()> {
    let count = r.u64_le()?
    if count > r.remaining() / size { return .None }
    r.skip(count * size)
}
```

Or set a limit where the number comes in. `value.blood` refuses clocks and slots from 10^15 up, as Solana does, and later sums with them cannot overflow.

Where a sum has to wrap, as in a hash, say so for the whole function:

```blood
/// FNV-1a that starts from `key`.
@overflow(wrap)
pub fn fnv(key: u64, bytes: [u8]) -> u64 {
    let h = key
    for b in bytes {
        h ^= b.to_u64()
        h *= 0x100000001b3
    }
    h
}
```

Conversions are not checked. `x.to_u8()` drops what does not fit and says nothing.

### A map with strangers' keys wants a secret

`Map` hashes without a seed. Whoever chooses the keys can choose ones that all land in one place, and then every lookup walks through all of them. `std.SecureMap` takes a secret. A type of your own has to say how it is hashed:

```blood
/// A public key as a map key. The map is keyed with a secret, so strangers cannot pick keys that
/// pile up in one place.
@derive(Copy, Eq)
priv struct NodeKey { bytes: [u8; 32] }

impl std.SipHash for NodeKey {
    fn sip_hash(x: NodeKey, key: std.crypto.SipKey) -> u64 { key.hash13(x.bytes) }
}
```

One plain `Map` is left in the node. Its keys are file descriptors, and those come from the kernel.

### A small function can cost a call

The compiler cuts a program into parts. A small library function marked `@inline` is not at hand in all of them, and where it is missing, every use is a real call. Which parts those are changes with whatever you add to the program.

For us it was `std.u64.add_carry`, two steps deep in the Ed25519 check. After we had added QUIC, with nothing changed in the check itself, one took 160 µs in place of 45, and the node began to miss blocks. The cure is a copy of your own for the few functions that run millions of times a second:

```blood
@inline(always)
```

[`ed25519.blood`](../node/ed25519.blood) is the library's code with two such copies. It takes 30 µs, wherever it ends up. So before you put a new build online, let it run beside the old one and compare how much of a core each takes.

### Small things

- `let` can be changed, as `h` in `fnv` above. A parameter cannot, unless it says `mut` or `move`.
- Integer types have no `.max`. Use `std.num.max(a, b)` and `std.u64.MAX`.
- The arms of a `catch` name the type of the error: `Stopped.NoEntrypoint => ..`, not `.NoEntrypoint => ..`.
- A `loop` without a `break` or `return` is refused. `while true` is not.
- `blood test` does not optimise. With `--release` the signature checks are many times faster, and `npm run play` builds the node that way.
- In WSL, keep the package on the Linux disk. Under `/mnt/c` the compiler is many times slower, so [`node/blood.sh`](../node/blood.sh) works on a copy.
- Blood's own documentation calls its cryptography unaudited. The node takes SHA-256, AES-GCM, HKDF and X25519 from there, and its Ed25519 check is a copy of the library's.

### From Blood to Solana

Blood has no target for Solana. [`amm/build.mjs`](../amm/build.mjs) takes the LLVM code that Blood prints for Linux, cuts the runtime out, and has Solana's LLVM make sBPF v3 of the rest. The steps are in [amm.md](amm.md#from-blood-to-sbpf). Two things to know if you try the same:

Blood compiles what `main` reaches. So the program has a `main` that Solana never runs, and all it does is name the entrypoint:

```blood
/// Solana never runs this. Blood compiles what `main` reaches, so it has to name the entrypoint.
pub fn main() { if std.perf.now_ns() == 0 { let _ = entrypoint(0) } }
```

Solana's VM has no 128-bit arithmetic, and a swap needs the product of two 64-bit numbers. [`wide.blood`](../amm/wide.blood) works it out in halves:

```blood
@overflow(wrap)
pub fn multiply(a: u64, b: u64) -> Wide {
    let (a1, a0) = (a >> 32, a & HALF)
    let (b1, b0) = (b >> 32, b & HALF)
    let low = a0 * b0
    // Neither sum can pass 2^64: (2^32 - 1)^2 + 2 * (2^32 - 1) is 2^64 - 1.
    let middle = a1 * b0 + (low >> 32)
    let cross = a0 * b1 + (middle & HALF)
    Wide { high: a1 * b1 + (middle >> 32) + (cross >> 32), low: (cross << 32) | (low & HALF) }
}
```

The program has 16,496 bytes. A swap costs 8,663 compute units with the token transfers in it.
