import type { Field } from "@/components/docs/ByteMap";
import sample from "./sample.json";
import type { Tone } from "./tone";

// The fields of every packet and record that the docs take apart. Offsets follow from the sizes.

/** Sample bytes as the byte map wants them. */
export const hexOf = (text: string) => Buffer.from(text, "base64").toString("hex");

type Piece = [name: string, size: number, tone: Tone, note: string, value?: string];

/** Pieces that follow each other from the first byte on. */
export function inRow(pieces: Piece[]): Field[] {
  let at = 0;
  return pieces.map(([name, size, tone, note, value]) => {
    const field: Field = { name, at, size, tone, note, value };
    at += size;
    return field;
  });
}

export const sizeOf = (fields: readonly Field[]) => fields.reduce((sum, field) => sum + field.size, 0);

export const PULL = inRow([
  ["Tag", 4, "number", "0, a pull request."],
  ["How many keys", 8, "number", "8. Every record sets eight bits."],
  ["Hash keys", 64, "key", "Fresh random numbers for every request. A record that was hidden by chance shows up the next time."],
  ["Mark", 1, "number", "1, the bits follow."],
  ["How many words", 8, "number", "116"],
  ["Filter", 928, "seal", "7,424 bits: what we hold in this part of the hash space."],
  ["Length", 8, "number", "7,424 bits"],
  ["Bits set", 8, "number", "How full the filter is.", String(sample.pullSet)],
  ["Part", 8, "hash", "Which of the 64 parts we ask for. The top six bits say it, the others are ones."],
  ["Bits of the part", 4, "number", "6, because two to the sixth is 64."],
  ["Signature", 64, "seal", "Ours, over the record behind it."],
  ["Our contact record", 69, "data", "Who asks. It lists no address and no socket, so nobody calls us."],
]);

export const PING = inRow([
  ["Tag", 4, "number", "4 is a ping, 5 is a pong."],
  ["Key", 32, "key", "Who sends it."],
  ["Token", 32, "hash", "In a ping, 32 bytes nobody can guess: a hash of our secret and a counter. In a pong, the hash of that token."],
  ["Signature", 64, "seal", "Over the 32 bytes before it."],
]);

export const REQUEST = inRow([
  ["Tag", 4, "number", "8 asks for one shred, 9 for the last one the peer holds."],
  ["Signature", 64, "seal", "Over the tag and everything behind the signature."],
  ["Our key", 32, "key", "Who asks."],
  ["Their key", 32, "key", "Whom we ask. Nobody can pass our question on to somebody else."],
  ["Time", 8, "time", "Milliseconds. An old question is not answered."],
  ["Nonce", 4, "hash", "Half of it is a secret number for this helper, the other half the time it left. It comes back behind the answer."],
  ["Slot", 8, "number", "Which block.", sample.slot.toLocaleString("en-US")],
  ["Index", 8, "number", "Which shred of it.", String(sample.shred.index)],
]);

const CONTACT: Record<string, [string, Tone, string, string?]> = {
  signature: ["Signature", "seal", "Over every byte behind it."],
  kind: ["Kind", "number", "11, a contact record."],
  identity: ["Key", "key", "The node's name, before base58."],
  wallclock: ["Wallclock", "time", "When it was signed, in milliseconds. A newer one takes its place."],
  started: ["Started", "time", "When the node started, in microseconds."],
  "shred version": ["Shred version", "number", "The network it is on.", "50,093"],
  software: ["Software", "data", "Release, commit, features and client.", "4.5.0, commit 4960f2ab, client 3"],
  addresses: ["Addresses", "still", "A list. We do not show it, here or in the feed."],
  sockets: ["Sockets", "hash", "Ten services. Each has a tag, the address it is at, and how far its port lies above the last one."],
  extensions: ["Extensions", "still", "None."],
};

export const RECORD = inRow(
  sample.contact.map(([name, hex]) => {
    const [title, tone, note, value] = CONTACT[name];
    return [title, hex.length / 2, tone, note, value];
  }),
);
export const RECORD_BYTES = sample.contact.map(([, hex]) => hex).join("");

const shred = Buffer.from(sample.shred.bytes, "base64");

export const SHRED = inRow([
  ["Signature", 64, "seal", "The leader's, over the root of the set. All 32 shreds of a set carry the same one."],
  ["Kind", 1, "number", "0x96, a data shred with six steps of proof. The other kind is 0xb6.", `0x${shred[64].toString(16)}`],
  ["Slot", 8, "number", "The block it belongs to.", Number(shred.readBigUInt64LE(65)).toLocaleString("en-US")],
  ["Index", 4, "number", "Its place in the block.", String(shred.readUInt32LE(73))],
  ["Version", 2, "number", "The shred version of the network.", shred.readUInt16LE(77).toLocaleString("en-US")],
  ["Set", 4, "number", "The index of the set's first shred.", String(shred.readUInt32LE(79))],
  ["Parent", 2, "number", "How many slots back the parent is.", String(shred.readUInt16LE(83))],
  ["Flags", 1, "key", "Whether a part or the block ends here."],
  ["End", 2, "number", "Where the data stops, counted from the first byte.", String(shred.readUInt16LE(86))],
  ["Data", 963, "data", "The piece of the block itself. A shred that is not full is filled up with zeros."],
  ["Root before", 32, "key", "The root of the set before this one."],
  ["Merkle proof", 120, "hash", "Six hashes of 20 bytes that lead from this shred to the root."],
]);

export const ENDING = inRow([
  ["Parent's slot", 8, "number", "The block we build on.", (sample.slot - 1).toLocaleString("en-US")],
  ["Parent's id", 32, "key", "Its block id, as our header names it.", sample.parentId],
  ["How many sets", 4, "number", "So that no set can be left out or added.", String(sample.roots.length)],
]);

const header = Buffer.from(sample.header, "base64");
export const HEADER = inRow([
  ["Zero", 8, "still", "Where an entry batch says how many entries come. Zero means that this is a mark."],
  ["Mark version", 2, "number", "1"],
  ["Kind", 1, "number", "1, a header."],
  ["Size", 2, "number", "Bytes from here on.", String(header.readUInt16LE(11))],
  ["Header version", 1, "number", "1"],
  ["Parent's slot", 8, "number", "The slot this block builds on.", Number(header.readBigUInt64LE(14)).toLocaleString("en-US")],
  ["Parent's id", 32, "key", "The block id of that very block.", sample.parentId],
]);

const footer = Buffer.from(sample.footer, "base64");
const agent = footer[54];
export const FOOTER = inRow([
  ["Zero", 8, "still", "A mark again."],
  ["Mark version", 2, "number", "1"],
  ["Kind", 1, "number", "0, a footer."],
  ["Size", 2, "number", "Bytes from here on.", String(footer.readUInt16LE(11))],
  ["Footer version", 1, "number", "1"],
  ["Bank hash", 32, "hash", "The state of every account after the block. Takes replay to verify."],
  ["Time", 8, "time", "When the leader closed the block, in nanoseconds.", new Date(Number(footer.readBigUInt64LE(46) / 1_000_000n)).toISOString().slice(11, 23) + " UTC"],
  ["Length", 1, "number", "Of the name behind it.", String(agent)],
  ["Software", agent, "data", "What the leader ran, with its commit. The node does not read it.", footer.toString("latin1", 55, 55 + agent)],
  ["More", footer.length - 55 - agent, "still", "Not read by the node yet."],
]);

export const TICK = inRow([
  ["Entries", 8, "number", "1 entry comes."],
  ["Hashes", 8, "number", "1 hash since the entry before."],
  ["Hash", 32, "hash", "SHA-256 of the entry before, and nothing else.", sample.last],
  ["Transactions", 8, "still", "0, so this is a tick."],
]);
