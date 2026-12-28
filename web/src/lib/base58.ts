const LETTERS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < LETTERS.length; i++) DECODE[LETTERS.charCodeAt(i)] = i;

/** Bytes in base58, the way Solana writes keys, hashes and signatures. */
export function base58(bytes: Uint8Array): string {
  let text = "";
  for (let n = bytes.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n); n > 0n; n /= 58n) text = LETTERS[Number(n % 58n)] + text;
  // Every zero at the start is a letter of its own.
  const first = bytes.findIndex((byte) => byte > 0);
  return "1".repeat(first < 0 ? bytes.length : first) + text;
}

/** Decodes a Solana base58 string back into raw bytes, preserving leading zero bytes. */
export function decodeBase58(text: string): Uint8Array {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("Base58 string cannot be empty.");
  }

  let zeros = 0;
  while (zeros < text.length && text.charCodeAt(zeros) === 49 /* '1' */) zeros++;

  let value = 0n;
  for (let i = zeros; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const digit = code < 128 ? DECODE[code] : -1;
    if (digit < 0) throw new Error("Invalid base58 character.");
    value = value * 58n + BigInt(digit);
  }

  const tail: number[] = [];
  for (; value > 0n; value >>= 8n) tail.push(Number(value & 0xffn));

  const out = new Uint8Array(zeros + tail.length);
  for (let i = 0; i < tail.length; i++) out[zeros + i] = tail[tail.length - 1 - i];
  return out;
}
