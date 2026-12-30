import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { isOnCurve } from "../src/lib/on-curve.ts";

const P = 2n ** 255n - 19n;
const keyAt = (y: bigint, side: 0 | 1) => {
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => Number((y >> BigInt(8 * i)) & 255n));
  bytes[31] |= side << 7;
  return new PublicKey(bytes).toBase58();
};

test("an address of a program is told from one with a key, the way Solana itself does", () => {
  const program = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
  for (let i = 0; i < 20; i++) {
    assert.equal(isOnCurve(Keypair.generate().publicKey.toBase58()), true);
    assert.equal(isOnCurve(PublicKey.findProgramAddressSync([Buffer.from([i])], program)[0].toBase58()), false);
  }
  const any = Array.from({ length: 300 }, () => new PublicKey(randomBytes(32)).toBase58());
  // The lowest and the highest ones, those on the edge of the prime, and what is no number of the curve any more.
  const odd = [0n, 1n, 2n, 3n, 4n, P - 2n, P - 1n, P, P + 1n, P + 18n].flatMap((y) => [keyAt(y, 0), keyAt(y, 1)]);
  for (const one of [...any, ...odd]) assert.equal(isOnCurve(one), PublicKey.isOnCurve(one), one);
  // As bytes too, wherever they lie in what was read.
  for (const one of odd) assert.equal(isOnCurve(Buffer.concat([Buffer.from([1, 2, 3]), new PublicKey(one).toBytes()]).subarray(3)), PublicKey.isOnCurve(one), one);
});
