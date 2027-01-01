// Lines of the source, copied exactly. A file without a folder is one of the node. Only node/packet.blood travels with
// the site, so the docs keep their own copy; `node web/src/lib/docs/check.mjs` says when one of them no longer stands in its file.

const raw = String.raw;

export type Quote = { file: string; text: string };

export const QUOTES = {
  work: {
    file: "ledger.blood",
    text: raw`/// Does the most urgent thing for about a millisecond and says whether more is waiting. The loop looks
/// after the network between two of these.
pub fn Ledger.work(mut l: Ledger, me: Identity, mut roster: Roster, now: Now) -> bool {
    l.drain_tap_physics(now.ns)
    if now.ns - l.planned_ns >= PLAN_NS { l.plan(roster, now) }
    l.ask_some(me, now) || l.hunt_some(mut roster) || l.read_one() || l.check_some(now)
}`,
  },
  question: {
    file: "hello.blood",
    text: raw`    let question: [u8; 21] = [0; 21]
    question[20] = '\n'
    std.sys.Net.send(fd, question)?`,
  },
  welcome: {
    file: "hello.blood",
    text: raw`    let r = std.bytes.Reader.new(answer)
    r.skip(4)?
    let ip = read_ip(mut r)?
    if r.u8()? != 1 { return .None }
    let shred_version = r.u16_le()?
    if shred_version == 0 { return .None }
    .Some(Welcome { ip, shred_version })`,
  },
  filter: {
    file: "filter.blood",
    text: raw`/// Marks a record as one we hold.
pub fn Filter.add(mut f: Filter, hash: [u8; 32]) {
    for i in 0..8 {
        let at = fnv(f.keys[i], hash) % BITS
        let bit = 1u64 << (at & 63)
        if (f.words[at >> 6] & bit) == 0 {
            f.words[at >> 6] |= bit
            f.set += 1
        }
    }
}`,
  },
  pong: {
    file: "packet.blood",
    text: raw`/// What a node hashes with a ping's token to answer it.
pub fn pong_hash(token: [u8; 32]) -> [u8; 32] {
    let h = std.crypto.Sha256.new()
    h.update(b"SOLANA_PING_PONG")
    h.update(token)
    h.finish()
}`,
  },
  steady: {
    file: "client.blood",
    text: raw`pub fn steady(known_us: u64, took_us: u64) -> u64 {
    if known_us == 0 || took_us < known_us { return took_us }
    (known_us * 7 + took_us) / 8
}`,
  },
  landing: {
    file: "ledger.blood",
    text: raw`    let (mark, made_ms) = l.mark
    let since_ms = if now.ms > made_ms { now.ms - made_ms } else { 0 }
    let slot = mark + 1 + since_ms * 1000 / SLOT_US`,
  },
  overdue: {
    file: "helpers.blood",
    text: raw`    .Some(now.ns + h.all[i].rtt_us * 1000 + std.num.clamp(h.slack_ns + 4 * h.sway_ns, GRACE_MIN_NS, GRACE_MAX_NS))`,
  },
  shapes: {
    file: "shred.blood",
    text: raw`    let place = index % SET_SIZE
    if index >= SHREDS_MAX || set != index - place { return .None }
    if back == 0 || back > slot { return .None }
    if end < DATA_AT || end > proof - 32 { return .None }
    if ends_part && place != SET_SIZE - 1 { return .None }
    if ends_block && !ends_part { return .None }`,
  },
  climb: {
    file: "shred.blood",
    text: raw`    let root = shred_leaf_hash(bytes[SEAL..proof])
    for step in 0..STEPS {
        let at = proof + step * STEP
        let other = bytes[at..at + STEP]
        root = if (place >> step) & 1 == 0 { tree_node(root, other) } else { tree_node(other, root) }
    }`,
  },
  gate: {
    file: "block.blood",
    text: raw`    if opens {
        if b.ended && set >= b.have.len() { return .Wrong }
        if !seal_verified && !is_signed_by(b.maker, s.root, seal_of(bytes)) { return .Wrong }
    } else {
        if s.root != b.roots[set] || s.chained != b.links[set] { return .Wrong }
        if b.has(s.index) { return .Known }
    }`,
  },
  link: {
    file: "block.blood",
    text: raw`        if hashes != 1 || (out.sure && hash != entry_hash(out.last, body, out.signed, first)) { fail Flaw.BrokenChain }`,
  },
  suspects: {
    file: "ledger.blood",
    text: raw`/// The keys of the roster, those we saw lead most often last.
priv fn suspects(roster: Roster) -> Vec<[u8; 32]> {
    let ranks: Vec<(u64, u64)> = Vec.with_capacity(roster.nodes.len())
    for i in 0..roster.nodes.len() {
        if roster.nodes[i].contact.has(SOCKET_TVU) { ranks.push((roster.nodes[i].led, i)) }
    }
    ranks.sort()
    let out: Vec<[u8; 32]> = Vec.with_capacity(ranks.len())
    for (_, i) in ranks { out.push(roster.nodes[i].contact.key) }
    out
}`,
  },
  public: {
    file: "roster.blood",
    text: raw`    if !addr.is_v4() || addr.port() < 1024 { return false }
    let .V4(ip) = addr.ip() else { return false }
    let o = ip.octets()
    let (a, b) = (o[0], o[1])
    let private = a == 0 || a == 10 || a == 127 || a >= 224
        || (a == 100 && b >= 64 && b < 128)
        || (a == 169 && b == 254)
        || (a == 172 && b >= 16 && b < 32)
        || (a == 192 && (b == 168 || (b == 0 && o[2] == 0)))
        || (a == 198 && (b == 18 || b == 19))
    !private`,
  },
  trade: {
    file: "amm/curve.blood",
    text: raw`pub fn trade(amount: u64, has_in: u64, has_out: u64, fee: u64) -> Trade fails { Fault } {
    if amount == 0 || has_in == 0 || has_out == 0 { fail .NothingToDo }
    let kept = part_up(amount, fee, WHOLE) ?? 0
    if fee > FEE_MAX || kept >= amount { fail .NothingToDo }
    let paid = amount - kept
    if paid > std.u64.MAX - has_in { fail .TooMuch }
    let out = part(has_out, paid, has_in + paid) ?? 0
    if out == 0 { fail .TooLittle }
    Trade { out, fee: kept, owed: kept / 4 }
}`,
  },
  stake: {
    file: "amm/curve.blood",
    text: raw`pub fn stake(most_a: u64, most_b: u64, has_a: u64, has_b: u64, shares: u64) -> Stake fails { Fault } {
    let more = std.num.min(part(most_a, shares, has_a) ?? std.u64.MAX, part(most_b, shares, has_b) ?? std.u64.MAX)
    if more == 0 { fail .TooLittle }
    let (.Some(a), .Some(b)) = (part_up(more, has_a, shares), part_up(more, has_b, shares)) else { fail .TooMuch }
    Stake { a, b, shares: more }
}`,
  },
  formula: {
    file: "amm/pool.blood",
    text: raw`    // The formula already says so. This makes the program refuse if the formula were ever wrong.
    if !multiply(left_in, left_out).at_least(multiply(has_in, has_out)) { fail .NotCovered }`,
  },
  books: {
    file: "amm/pool.blood",
    text: raw`/// After every change the vault has to hold what the books say.
@overflow(trap)
priv fn check_books(pool: Account, side: Side, vault: Account) needs { std.Unsafe } fails { Fault } {
    if vault.u64(AMOUNT) < pool.u64(side.has) + pool.u64(side.owes) { fail .NotCovered }
}`,
  },
  multiply: {
    file: "amm/wide.blood",
    text: raw`pub fn multiply(a: u64, b: u64) -> Wide {
    let (a1, a0) = (a >> 32, a & HALF)
    let (b1, b0) = (b >> 32, b & HALF)
    let low = a0 * b0
    // Neither sum can pass 2^64: (2^32 - 1)^2 + 2 * (2^32 - 1) is 2^64 - 1.
    let middle = a1 * b0 + (low >> 32)
    let cross = a0 * b1 + (middle & HALF)
    Wide { high: a1 * b1 + (middle >> 32) + (cross >> 32), low: (cross << 32) | (low & HALF) }
}`,
  },
  extensions: {
    file: "amm/token.blood",
    text: raw`priv fn only_extensions(a: Account, kind: u8, from: u64, to: u64) -> bool needs { std.Unsafe } {
    let len = a.len()
    if len <= EXTENSIONS || len == SIGNERS_LEN || a.u8(KIND) != kind { return false }
    let at = EXTENSIONS
    while at + 4 <= len {
        let extension = a.u16(at)
        if extension == 0 { return true }
        if extension < from || extension > to { return false }
        at = at + 4 + a.u16(at + 2)
    }
    true
}`,
  },
  input: {
    file: "amm/input.blood",
    text: raw`    for i in 0..accounts {
        let mark = load_u8(at)
        if mark == NEW {
            store_u64(LIST + i * 8, at)
            at = at + HEAD + ((load_u64(at + 80) + 7) & 0xffff_ffff_ffff_fff8) + TAIL
        } else {
            store_u64(LIST + i * 8, load_u64(LIST + mark.to_u64() * 8))
            at = at + 8
        }
    }`,
  },
  charge: {
    file: "svm/machine.blood",
    text: raw`/// Takes units for a system call. ${"`None`"} if there are not enough: then nothing is left.
pub fn Machine.charge(mut m: Machine, units: u64) -> Option<()> {
    if units > m.units {
        m.units = 0
        return .None
    }
    m.units -= units
    .Some(())
}`,
  },
  newestFirst: {
    file: "state/pkg/history/volume.blood",
    text: raw`pub fn cmp_posting_desc(a: AddrPosting, b: AddrPosting) -> std.Ordering {
    if a.slot_offset > b.slot_offset { return std.Ordering.Less }
    if a.slot_offset < b.slot_offset { return std.Ordering.Greater }
    if a.generation > b.generation { return std.Ordering.Less }
    if a.generation < b.generation { return std.Ordering.Greater }
    std.Ordering.Equal
}`,
  },
  tip: {
    file: "web/src/lib/carry.ts",
    text: raw`export function attachJitoTip(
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
  if (order.long || measureOrder(web3, user, withTip, priorityFeeMicroLamports) <= MAX_TX_BYTES) {
    return withTip;
  }

  const first = order.instructions[0];
  if (first && first.programId.toBase58() === MEMO_V2_ID) {
    return { ...order, instructions: [...order.instructions.slice(1), tipIx] };
  }

  return withTip;
}`,
  },
  decoy: {
    file: "svm/origin.blood",
    text: raw`pub fn is_flat_decoy_fee(paid: u64, trade_sol: u64) -> bool {
    if paid == 1 { return true }
    if paid == 1_000 && (trade_sol == 0 || trade_sol > 250_000) { return true }
    // 101,000 lamports (~0.000101 SOL) is a documented Solana terminal-spoof constant; only allow it
    // inside the narrow 0.007..0.022 SOL trade band where a genuine 0.5%-1.5% fee naturally lands near 101k.
    if paid == 101_000 && (trade_sol == 0 || trade_sol < 7_000_000 || trade_sol > 22_000_000) { return true }
    false
}`,
  },
  hello: {
    file: "handshake.blood",
    text: raw`pub fn Handshake.start(host: [u8; 32], trust: Trust, random: [u8; 32], half: [u8; 32], parameters: [u8]) -> (Handshake, Vec<u8>) {
    let more = std.bytes.Bytes.with_capacity(256)
    push_extension(mut more, VERSIONS, [2, 0x03, 0x04])
    push_extension(mut more, SUPPORTED_GROUPS, [0, 2, 0x00, 0x1d])
    push_extension(mut more, SIGNATURE_KINDS, [0, 2, 0x08, 0x07])
    let share = std.bytes.Bytes.with_capacity(38)
    share.push_bytes([0, 36, 0x00, 0x1d, 0, 32])
    share.push_bytes(std.crypto.x25519_public(half))
    push_extension(mut more, KEY_SHARE, share)
    let trade = std.bytes.Bytes.with_capacity(13)
    trade.push_u16_be(SOLANA_TPU.len().to_u16())
    trade.push_bytes(SOLANA_TPU)
    push_extension(mut more, PROTOCOLS, trade)
    push_extension(mut more, QUIC_PARAMETERS, parameters)

    let body = std.bytes.Bytes.with_capacity(320)
    body.push_u16_be(TLS_1_2)
    body.push_bytes(random)
    // No session of before, one suite, no compression.
    body.push_bytes([0, 0, 2, 0x13, 0x01, 1, 0])
    body.push_u16_be(more.len().to_u16())
    body.push_bytes(more)
    let hello = std.bytes.Bytes.with_capacity(320)
    push_message(mut hello, HELLO, body)
    let said = std.crypto.Sha256.new()
    said.update(hello)
    (Handshake { client: [0; 32], server: [0; 32], parameters: [], shown: .None, host, trust, half, due: .Hello, said, root: [0; 32], asked: false }, hello.into_vec())
}`,
  },
  parcels: {
    file: "quic.blood",
    text: raw`        while !l.parcels[place].left.list.is_empty() {
            let (from, end) = l.parcels[place].left.list[0]
            let hdr = 1 + vint_size(place * 4 + 2) + vint_size(from) + vint_size(end - from)
            if frames.len() + hdr + 1 > room { return }
            let avail = room - frames.len() - hdr
            if !frames.is_empty() && end - from > avail && from == 0 && end - from + hdr + l.front_size(AT_LAST) + TAG_SIZE <= DATAGRAM_1RTT { return }
            let to = std.num.min(end, from + avail)
            // It says where the piece belongs and how long it is, and the last one that it is the last.
            frames.push_byte(if to == size { 0x0f } else { 0x0e })
            push_vint(mut frames, place * 4 + 2)
            push_vint(mut frames, from)
            push_vint(mut frames, to - from)
            frames.push_bytes(l.parcels[place].body[from..to])
            l.parcels[place].left.cut(from, to)
            l.parcels[place].sent = std.num.max(l.parcels[place].sent, to)
            parts.push(.Parcel { place, from, to })
        }`,
  },
} as const satisfies Record<string, Quote>;

export type QuoteName = keyof typeof QUOTES;
