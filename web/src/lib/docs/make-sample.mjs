// Cuts the pieces that the docs draw out of the block in node/fixtures. Run it by hand when those change:
//   node web/src/lib/docs/make-sample.mjs
// It reads and verifies the block on its own, without the node's code, and stops when anything does not hold.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join as path } from "node:path";

const HERE = import.meta.dirname;
const FIXTURES = path(HERE, "..", "..", "..", "..", "node", "fixtures");
const SIZE = 1203;
const LEADER = "9hQqNe3DQTiwhspatewA8EXhz12e6sq5UJVJ2qNRwnTf";
const NEXT = "DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy";
/** The set whose thirty-two shreds the reader can take apart, and the one shown on its own. */
const SET = 5;
const PLACE = 21;

const hold = (what, truth) => {
  if (!truth) throw new Error(`does not hold: ${what}`);
};
const sha = (...parts) => parts.reduce((hash, part) => hash.update(part), createHash("sha256")).digest();
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const base58 = (bytes) => {
  let text = "";
  for (let n = BigInt(`0x${bytes.toString("hex")}`); n > 0n; n /= 58n) text = ALPHABET[Number(n % 58n)] + text;
  return "1".repeat(bytes.findIndex((byte) => byte !== 0)) + text;
};
const unbase58 = (text) => Buffer.from([...text].reduce((n, c) => n * 58n + BigInt(ALPHABET.indexOf(c)), 0n).toString(16).padStart(64, "0"), "hex");
const signed = (key, seal, message) =>
  verify(null, message, createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key]), format: "der", type: "spki" }), seal);

// Shreds and their proofs.

const LEAF = Buffer.from("\0SOLANA_MERKLE_SHREDS_LEAF", "latin1");
const NODE = Buffer.from("\x01SOLANA_MERKLE_SHREDS_NODE", "latin1");
const branch = (left, right) => sha(NODE, left.subarray(0, 20), right.subarray(0, 20));

function shredsOf(name) {
  const file = readFileSync(path(FIXTURES, `${name}.bin`));
  return Array.from({ length: file.length / SIZE }, (_, i) => {
    const bytes = file.subarray(i * SIZE, (i + 1) * SIZE);
    const proof = { 0x96: 1083, 0xb6: 1019 }[bytes[64]];
    const index = bytes.readUInt32LE(73);
    let root = sha(LEAF, bytes.subarray(64, proof));
    for (let step = 0; step < 6; step++) {
      const other = bytes.subarray(proof + step * 20, proof + step * 20 + 20);
      root = ((index % 32) >> step) & 1 ? branch(other, root) : branch(root, other);
    }
    return { bytes, index, root, slot: Number(bytes.readBigUInt64LE(65)), flags: bytes[85], seal: bytes.subarray(0, 64), before: bytes.subarray(proof - 32, proof), data: bytes.subarray(88, bytes.readUInt16LE(86)) };
  });
}

const shreds = shredsOf("block");
const [, tail, head] = shredsOf("neighbours");
const sets = Array.from({ length: shreds.length / 32 }, (_, i) => shreds.slice(i * 32, i * 32 + 32));
const leader = unbase58(LEADER);
sets.forEach((set, i) => {
  hold(`set ${i} has one root`, set.every((shred) => shred.root.equals(set[0].root)));
  hold(`set ${i} is the leader's`, signed(leader, set[0].seal, set[0].root));
  hold(`set ${i} names the one before`, set[0].before.equals(i ? sets[i - 1][0].root : tail.root));
});

// The run of bytes inside: a header, entries, a footer, a tick.

const body = Buffer.concat(shreds.map((shred) => shred.data));
let at = 0;
const take = (n) => body.subarray(at, (at += n));
const u8 = () => take(1)[0];
const u16 = () => take(2).readUInt16LE();
const u64 = () => Number(take(8).readBigUInt64LE());
const varint = () => {
  let [value, shift, byte] = [0, 0, 0];
  do {
    byte = u8();
    value |= (byte & 127) << shift;
    shift += 7;
  } while (byte & 128);
  return value;
};

function transaction() {
  const from = at;
  const pieces = [];
  const piece = (name, start) => pieces.push([name, at - start]);
  const seals = [];
  let [key, message, signers, kind] = [0, 0, 0, "v1"];
  if (body[at] === 0x81) {
    u8();
    signers = u8();
    take(2);
    const settings = take(4).readUInt32LE();
    piece("mark, counts and settings", from);
    take(32);
    piece("recent block hash", at - 32);
    const [instructions, keys] = [u8(), u8()];
    piece("how many instructions and accounts", at - 2);
    key = at;
    take(keys * 32);
    piece("accounts", key);
    const rest = at;
    for (let bit = 0; bit < 5; bit++) if ((settings >> bit) & 1) take(4);
    piece("settings", rest);
    const start = at;
    const heads = take(instructions * 4);
    for (let i = 0; i < instructions; i++) take(heads[i * 4 + 1] + heads.readUInt16LE(i * 4 + 2));
    piece("instructions", start);
    message = [from, at];
    for (let i = 0; i < signers; i++) seals.push([key + i * 32, at + i * 64]);
    take(signers * 64);
    piece("signatures", at - signers * 64);
  } else {
    signers = u8();
    piece("how many signatures", from);
    const first = at;
    take(signers * 64);
    piece("signatures", first);
    const start = at;
    kind = body[at] > 127 ? "v0" : "legacy";
    take(kind === "v0" ? 4 : 3);
    const keys = varint();
    piece(kind === "v0" ? "mark and counts" : "counts", start);
    key = at;
    take(keys * 32);
    piece("accounts", key);
    take(32);
    piece("recent block hash", at - 32);
    const calls = at;
    for (let i = varint(); i > 0; i--) {
      u8();
      take(varint());
      take(varint());
    }
    piece("instructions", calls);
    if (kind === "v0") {
      const tables = at;
      for (let i = varint(); i > 0; i--) {
        take(32);
        take(varint());
        take(varint());
      }
      piece("lookup tables", tables);
    }
    message = [start, at];
    for (let i = 0; i < signers; i++) seals.push([key + i * 32, first + i * 64]);
  }
  for (const [who, seal] of seals) hold("a transaction signature", signed(body.subarray(who, who + 32), body.subarray(seal, seal + 64), body.subarray(...message)));
  return { kind, size: at - from, signers, pieces, seals: seals.map(([, seal]) => body.subarray(seal, seal + 64)) };
}

const start = tail.data.subarray(16, 48);
let last = start;
const entries = [];
const transactions = [];
let [header, footer, tick, parentId] = [];
let end = 0;
sets.forEach((set) => {
  end += set.reduce((sum, shred) => sum + shred.data.length, 0);
  if (!(set[31].flags & 0x40)) return;
  const from = at;
  const count = u64();
  if (count === 0) {
    at = end;
    if (!header) {
      header = body.subarray(from, end);
      parentId = header.subarray(22, 54);
      hold("the header names the parent", Number(header.readBigUInt64LE(14)) === shreds[0].slot - 1);
    } else footer = body.subarray(from, end);
    return;
  }
  for (let i = 0; i < count; i++) {
    const [hashes, hash, load] = [u64(), take(32), u64()];
    const inside = Array.from({ length: load }, transaction);
    let level = inside.flatMap((one) => one.seals.map((seal) => sha(Buffer.of(0), seal)));
    while (level.length > 1) level = Array.from({ length: Math.ceil(level.length / 2) }, (_, k) => sha(Buffer.of(1), level[2 * k], level[2 * k + 1] ?? level[2 * k]));
    hold("the chain of entry hashes", hashes === 1 && hash.equals(load ? sha(last, level[0]) : sha(last)));
    last = hash;
    transactions.push(...inside);
    if (load) entries.push([hash.toString("hex", 0, 4), inside.map((one) => ["legacy", "v0", "v1"].indexOf(one.kind)).join("")]);
    else tick = body.subarray(from, end);
  }
  hold("a part ends where its last shred says", at === end);
});

// The block's name, and the block that builds on it.

const ending = Buffer.alloc(44);
ending.writeBigUInt64LE(BigInt(shreds[0].slot - 1));
parentId.copy(ending, 8);
ending.writeUInt32LE(sets.length, 40);
const levels = [[...sets.map((set) => set[0].root), sha(ending)]];
while (levels.at(-1).length > 1) {
  const below = levels.at(-1);
  levels.push(Array.from({ length: Math.ceil(below.length / 2) }, (_, k) => branch(below[2 * k], below[2 * k + 1] ?? below[2 * k])));
}
const id = levels.at(-1)[0];
hold("the next block names ours", head.data.subarray(22, 54).equals(id));
hold("the next block is the next leader's", signed(unbase58(NEXT), head.seal, head.root));

// Packets as the node writes them, from keys made up for the drawing.

const identity = (name) => {
  const seed = sha(name);
  const secret = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  return { key: createPublicKey(secret).export({ format: "der", type: "spki" }).subarray(12), sign: (message) => sign(null, message, secret) };
};
const u32le = (n) => Buffer.from(Uint32Array.of(n).buffer);
const u64le = (n) => Buffer.from(BigUint64Array.of(BigInt(n)).buffer);
const leb = (n) => {
  const out = [];
  let rest = BigInt(n);
  for (; rest >= 128n; rest >>= 7n) out.push(Number(rest & 127n) | 128);
  return Buffer.from([...out, Number(rest)]);
};
const [me, peer] = [identity("me"), identity("peer")];
const MADE = 1798269097548;

const token = sha("secret", u64le(1));
const ping = Buffer.concat([u32le(4), peer.key, token, peer.sign(token)]);
const answer = sha("SOLANA_PING_PONG", token);
const pong = Buffer.concat([u32le(5), me.key, answer, me.sign(answer)]);

const wish = [me.key, peer.key, u64le(MADE + 4000), u32le(0x5e7a11d1), u64le(shreds[0].slot), u64le(SET * 32 + PLACE)];
const request = Buffer.concat([u32le(8), me.sign(Buffer.concat([u32le(8), ...wish])), ...wish]);

const BITS = 7424;
const PART = 23;
const keys = Array.from({ length: 8 }, (_, i) => sha(`filter ${i}`).readBigUInt64LE());
const words = new BigUint64Array(116);
let set = 0;
for (let i = 0, held = 0; held < 118; i++) {
  const hash = sha(`record ${i}`);
  if (hash[7] >> 2 !== PART) continue;
  held++;
  for (const key of keys) {
    const spot = Number(hash.reduce((h, byte) => BigInt.asUintN(64, (h ^ BigInt(byte)) * 0x100000001b3n), key) % BigInt(BITS));
    if (!((words[spot >> 6] >> BigInt(spot & 63)) & 1n)) set++;
    words[spot >> 6] |= 1n << BigInt(spot & 63);
  }
}
const contact = Buffer.concat([u32le(11), me.key, leb(MADE), u64le((MADE - 3_600_000) * 1000), Buffer.from(Uint16Array.of(50093).buffer), leb(0), leb(1), leb(0), u32le(0), u32le(0), leb(0xb10d), leb(0), leb(0), leb(0)]);
const mask = (BigInt(PART) << 58n) | (2n ** 58n - 1n);
const pull = Buffer.concat([u32le(0), u64le(8), ...keys.map(u64le), Buffer.of(1), u64le(116), Buffer.from(words.buffer), u64le(BITS), u64le(set), u64le(mask), u32le(6), me.sign(contact), contact]);

// Another node's signed record, cut the way node/feed.blood cuts it. Its addresses stay out.

const records = Buffer.from(readFileSync(path(FIXTURES, "contacts.hex"), "utf8").trim(), "hex");
const card = (() => {
  let p = 44;
  const cuts = [];
  const cut = (name, from) => cuts.push([name, name === "addresses" ? "--".repeat(p - from) : records.toString("hex", from, p)]);
  const number = () => {
    let [value, shift, byte] = [0, 0, 0];
    do {
      byte = records[p++];
      value += (byte & 127) * 2 ** shift;
      shift += 7;
    } while (byte & 128);
    return value;
  };
  const step = (name, move) => {
    const from = p;
    move();
    cut(name, from);
  };
  const first = p;
  step("signature", () => (p += 64));
  step("kind", () => (p += 4));
  step("identity", () => (p += 32));
  step("wallclock", number);
  step("started", () => (p += 8));
  step("shred version", () => (p += 2));
  step("software", () => { number(); number(); number(); p += 8; number(); });
  step("addresses", () => { for (let n = number(); n > 0; n--) p += records.readUInt32LE(p) === 0 ? 8 : 20; });
  step("sockets", () => { for (let n = number(); n > 0; n--) { p += 2; number(); } });
  step("extensions", () => { for (let n = number(); n > 0; n--) { p++; p += number(); } });
  hold("the contact record", signed(records.subarray(first + 68, first + 100), records.subarray(first, first + 64), records.subarray(first + 64, p)));
  return cuts;
})();

const one = (kind, size) => {
  const found = transactions.filter((t) => t.kind === kind && t.signers === 1).sort((a, b) => Math.abs(a.size - size) - Math.abs(b.size - size))[0];
  return { kind, size: found.size, pieces: found.pieces };
};
const count = (kind) => transactions.filter((t) => t.kind === kind).length;
const base64 = (bytes) => bytes.toString("base64");

writeFileSync(path(HERE, "sample.json"), `${JSON.stringify({
  slot: shreds[0].slot,
  version: 50093,
  leader: LEADER,
  next: NEXT,
  nextSlot: head.slot,
  made: MADE,
  shreds: shreds.length,
  body: body.length,
  transactions: transactions.length,
  signatures: transactions.reduce((sum, t) => sum + t.signers, 0),
  kinds: { legacy: count("legacy"), v0: count("v0"), v1: count("v1") },
  largest: Math.max(...transactions.map((t) => t.size)),
  start: base58(start),
  last: base58(last),
  id: base58(id),
  parentId: base58(parentId),
  tail: tail.root.toString("hex"),
  roots: sets.map((set) => set[0].root.toString("hex")),
  fills: sets.map((set) => set.reduce((sum, shred) => sum + shred.data.length, 0)),
  closes: sets.map((set) => (set[31].flags & 0x40 ? 1 : 0)),
  levels: levels.slice(1).map((level) => level.map((hash) => hash.toString("hex"))),
  ending: base64(ending),
  endingHash: sha(ending).toString("hex"),
  header: base64(header),
  footer: base64(footer),
  tick: base64(tick),
  shred: { index: SET * 32 + PLACE, bytes: base64(shreds[SET * 32 + PLACE].bytes) },
  flags: [SET * 32 + PLACE, SET * 32 + 31, shreds.length - 1].map((i) => [i, shreds[i].flags]),
  entries,
  examples: [one("legacy", 480), one("v0", 620), one("v1", 560)],
  contact: card,
  ping: base64(ping),
  pong: base64(pong),
  request: base64(request),
  pull: base64(pull),
  pullSet: set,
})}\n`);
writeFileSync(path(HERE, "set.json"), `${JSON.stringify({ first: SET * 32, bytes: base64(Buffer.concat(sets[SET].map((shred) => shred.bytes))) })}\n`);
console.log(`slot ${shreds[0].slot}: ${sets.length} sets, ${entries.length} entries, ${transactions.length} transactions, block id ${base58(id)}`);
