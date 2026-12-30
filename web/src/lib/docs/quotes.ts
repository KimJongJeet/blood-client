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
  addressKey: {
    file: "state/src/db.rs",
    text: raw`fn addr_sig_key(addr: &[u8; 32], slot: u64, tx_index: u32) -> [u8; 44] {
    let mut key = [0u8; 44];
    key[0..32].copy_from_slice(addr);
    key[32..40].copy_from_slice(&(!slot).to_be_bytes());
    key[40..44].copy_from_slice(&(!tx_index).to_be_bytes());
    key
}`,
  },
} as const satisfies Record<string, Quote>;

export type QuoteName = keyof typeof QUOTES;
