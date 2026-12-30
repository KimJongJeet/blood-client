import assert from "node:assert/strict";
import { test } from "node:test";
import { KNOWN_FUNDERS, parseNodeForensics } from "../src/lib/forensics-read.ts";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_LOOKUP = new Map<string, bigint>([...BASE58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]));

function decodeBase58(input: string): Uint8Array | null {
  if (!input) return null;
  let value = 0n;
  for (let i = 0; i < input.length; i++) {
    const digit = BASE58_LOOKUP.get(input[i]);
    if (digit === undefined) return null;
    value = value * 58n + digit;
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  while (leadingZeros < input.length && input[leadingZeros] === "1") leadingZeros++;
  const out = new Uint8Array(leadingZeros + bytes.length);
  out.set(bytes, leadingZeros);
  return out;
}

function encodeBase58(bytes: Uint8Array): string {
  let num = 0n;
  for (const byte of bytes) num = (num << 8n) | BigInt(byte);
  let out = "";
  while (num > 0n) {
    out = BASE58_ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out;
}

/** Deterministic valid 32-byte base58 Solana pubkey generator for tests. */
function testWallet(seed: number): string {
  const bytes = new Uint8Array(32);
  bytes[0] = 0x42;
  bytes[1] = (seed >> 8) & 0xff;
  bytes[2] = seed & 0xff;
  for (let i = 3; i < 32; i++) bytes[i] = ((seed * 31 + i * 17) & 0xff) || 1;
  return encodeBase58(bytes);
}

const BINANCE_1 = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const BINANCE_2 = "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S";
const OKX_1 = "5VCwKtCXgCJ6kit5FybXjvriW3xELsFDhYrPSqtJNmcD";
const CHANGENOW = "G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t";
const FIXEDFLOAT = "5ndLnEYqSFiA5yUFHo6LVZ1eWc6Rhh11K5CfJNkoHEPs";
const DEBRIDGE_DST = "dst5MGcFPoBeREFAA5E3tU5ij8m5uVYwkzkSAbsLbNo";
const PRIVACY_CASH_POOL = "4AV2Qzp3N4c9RfzyEbNZs2wqWfW4EwKnnxFAZCndvfGh";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

const MINT = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const CREATOR = testWallet(1);
const W = Array.from({ length: 65 }, (_, i) => testWallet(100 + i));

test("KNOWN_FUNDERS contains only valid 32-byte base58 mainnet addresses with valid metadata", () => {
  assert.ok(KNOWN_FUNDERS.size >= 50, `Expected >= 50 verified funders, got ${KNOWN_FUNDERS.size}`);

  let cexCount = 0;
  let bridgeCount = 0;
  let mixerCount = 0;
  let botCount = 0;

  for (const [address, info] of KNOWN_FUNDERS) {
    assert.match(address, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, `Invalid base58 format: ${address}`);
    const decoded = decodeBase58(address);
    assert.ok(decoded, `Failed base58 decode: ${address}`);
    assert.equal(decoded.length, 32, `Expected 32-byte pubkey for ${address}, got ${decoded.length}`);
    assert.ok(info.label.trim().length > 0, `Empty label for ${address}`);
    assert.ok(
      info.kind === "cex" || info.kind === "bridge" || info.kind === "mixer" || info.kind === "bot",
      `Unexpected funder kind for ${address}: ${info.kind}`,
    );
    if (info.kind === "cex") cexCount++;
    if (info.kind === "bridge") bridgeCount++;
    if (info.kind === "mixer") mixerCount++;
    if (info.kind === "bot") botCount++;
  }

  assert.ok(cexCount >= 20);
  assert.ok(bridgeCount >= 14);
  assert.ok(mixerCount >= 3);
  assert.ok(botCount >= 10);
  assert.deepEqual(KNOWN_FUNDERS.get(BINANCE_1), { label: "Binance", kind: "cex" });
  assert.deepEqual(KNOWN_FUNDERS.get(OKX_1), { label: "OKX", kind: "cex" });
  assert.deepEqual(KNOWN_FUNDERS.get(CHANGENOW), { label: "ChangeNOW", kind: "bridge" });
  assert.deepEqual(KNOWN_FUNDERS.get(FIXEDFLOAT), { label: "FixedFloat", kind: "bridge" });
  assert.deepEqual(KNOWN_FUNDERS.get(PRIVACY_CASH_POOL), { label: "Privacy Cash", kind: "mixer" });
  assert.deepEqual(KNOWN_FUNDERS.get("9yMwSPk9mrXSN7yDHUuZurAh1sjbJsfpUqjZ7SvVtdco"), {
    label: "Trojan",
    kind: "bot",
  });
  assert.deepEqual(KNOWN_FUNDERS.get("CCTPmbSD7gX1bxKPAmg77w8oFzNFpaQiQUWD43TKaecd"), {
    label: "Circle CCTP",
    kind: "bridge",
  });
});

test("parseNodeForensics decodes Blood node tuple payloads and sanitizes malformed rows", () => {
  const parsed = parseNodeForensics({
    at: 1_800_005_000,
    since: 1_800_000_000,
    sol: 150,
    whole: 1,
    birthSlot: 310_000_000,
    maker: CREATOR,
    supply: 1_000_000_000,
    wallets: [
      [W[0], 50_000_000, 310_000_000, 2, 0, 0, 1],
      [W[1], 30_000_000, 310_000_003, 0, 0, 30_000_000, 1],
      ["not-an-address", 999, 1, 1, 0, 0, 0],
      // Duplicate wallet row merges max amount and earliest slot
      [W[0], 60_000_000, 310_000_002, 3, 1, 5_000_000, 0],
    ],
    transfers: [
      [CREATOR, W[1], 30_000_000, 310_000_003],
      [W[0], W[0], 100, 310_000_004], // self-transfer ignored
      ["bad", W[1], 100, 310_000_004],
    ],
  });

  assert.ok(parsed);
  assert.equal(parsed.whole, true);
  assert.equal(parsed.birthSlot, 310_000_000);
  assert.equal(parsed.maker, CREATOR);
  assert.equal(parsed.supply, 1_000_000_000);
  assert.equal(parsed.wallets.length, 2);
  assert.deepEqual(parsed.wallets[0], {
    address: W[0],
    amount: 60_000_000,
    firstSlot: 310_000_000,
    buys: 3,
    sells: 1,
    received: 5_000_000,
    early: true,
  });
  assert.deepEqual(parsed.transfers, [{ from: CREATOR, to: W[1], amount: 30_000_000, slot: 310_000_003 }]);

  // Partial node state: whole=0, birthSlot=0, system-program maker
  const partial = parseNodeForensics({
    whole: 0,
    birthSlot: 0,
    maker: SYSTEM_PROGRAM,
    supply: 0,
    wallets: [],
    transfers: [],
  });
  assert.ok(partial);
  assert.equal(partial.whole, false);
  assert.equal(partial.birthSlot, null);
  assert.equal(partial.maker, null);
  assert.equal(partial.supply, null);

  assert.equal(parseNodeForensics(null), null);
  assert.equal(parseNodeForensics({}), null);
  assert.equal(parseNodeForensics({ wallets: "bad" }), null);
});

test("parseNodeForensics decodes zero-RPC Blood SVM funders (1-hop, 2-hop, KNOWN_FUNDERS) and mint/LP safety", () => {
  const parent = testWallet(700);
  const parsed = parseNodeForensics({
    whole: 1,
    birthSlot: 512_000_000,
    maker: CREATOR,
    supply: 1_000_000_000,
    wallets: [[W[0], 50_000_000, 512_000_000, 1, 0, 0, 1]],
    transfers: [],
    funders: [
      [W[0], parent, 2.5, 1_798_470_000, 511_999_000],
      [parent, BINANCE_1, 14.0, 1_798_469_500, 511_998_000],
      [CREATOR, CHANGENOW, 3.2, 1_798_469_800, 511_998_500],
      // Invalid rows ignored cleanly
      ["bad", parent, 1.0, 1_798_470_000, 1],
      [W[1], W[1], 1.0, 1_798_470_000, 1],
      [W[2], SYSTEM_PROGRAM, 1.0, 1_798_470_000, 1],
    ],
    safety: {
      mintable: false,
      freezable: false,
      mutable: false,
      transferFeePct: 2.5,
      permanentDelegate: true,
      transferHook: false,
      defaultFrozen: false,
      closeAuthority: false,
      lockKind: "burned",
      locked: 100,
      lpMint: W[10],
    },
  });

  assert.ok(parsed);
  assert.equal(parsed.funders?.size, 3);

  const w0Funder = parsed.funders?.get(W[0]);
  assert.equal(w0Funder?.funder, parent);
  assert.equal(w0Funder?.fundedSol, 2.5);
  assert.equal(w0Funder?.fundedAt, 1_798_470_000);
  assert.equal(w0Funder?.funderKind, "wallet");
  assert.equal(w0Funder?.funderLabel, null);

  const parentFunder = parsed.funders?.get(parent);
  assert.equal(parentFunder?.funder, BINANCE_1);
  assert.equal(parentFunder?.funderKind, "cex");
  assert.equal(parentFunder?.funderLabel, "Binance");

  const creatorFunder = parsed.funders?.get(CREATOR);
  assert.equal(creatorFunder?.funder, CHANGENOW);
  assert.equal(creatorFunder?.funderKind, "bridge");
  assert.equal(creatorFunder?.funderLabel, "ChangeNOW");

  assert.deepEqual(parsed.safety, {
    mintable: false,
    freezable: false,
    mutable: false,
    transferFeePct: 2.5,
    permanentDelegate: true,
    transferHook: false,
    defaultFrozen: false,
    closeAuthority: false,
    lockKind: "burned",
    locked: 100,
    lpMint: W[10],
  });
});
