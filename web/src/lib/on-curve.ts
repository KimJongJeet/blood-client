import { decodeBase58 } from "./base58.ts";

// Nobody can have the key to an address that lies beside the curve of the keys, so it belongs to a program. `PublicKey.isOnCurve` says the
// same and takes five times as long, which counts with the thousands of owners of a few coins.

const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const ALL = 0xffff_ffffn;

/** 1 if there is a number whose square is `a`, by the prime `n` (the symbol of Jacobi). */
function symbolOf(a: bigint, n: bigint): number {
  let sign = 1;
  while (a) {
    let [low, twos] = [Number(a & ALL), 0];
    for (; !low; low = Number(a & ALL), twos += 32) a >>= 32n;
    const zeros = 31 - Math.clz32(low & -low);
    a >>= BigInt(zeros);
    const [over, under] = [Number(a & 3n), Number(n & 7n)];
    if ((twos + zeros) % 2 && (under === 3 || under === 5)) sign = -sign;
    if (over === 3 && under % 4 === 3) sign = -sign;
    [a, n] = [n % a, a];
  }
  return n === 1n ? sign : 0;
}

/** Whether somebody may have the key to this address, which is given as it is written or as its 32 bytes. */
export function isOnCurve(address: string | Uint8Array): boolean {
  const bytes = typeof address === "string" ? decodeBase58(address) : address;
  if (bytes.length !== 32) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, 32);
  const half = view.getBigUint64(24, true);
  // The highest bit says on which side the point lies, and the rest is how high.
  const y = ((half & 0x7fff_ffff_ffff_ffffn) << 192n) | (view.getBigUint64(16, true) << 128n) | (view.getBigUint64(8, true) << 64n) | view.getBigUint64(0, true);
  if (y >= P) return false;
  const square = (y * y) % P;
  const [over, under] = [(square + P - 1n) % P, (D * square + 1n) % P];
  // In the middle there is no other side.
  return over ? symbolOf((over * under) % P, P) === 1 : half >> 63n === 0n;
}
