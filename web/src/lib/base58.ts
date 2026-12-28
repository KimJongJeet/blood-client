const LETTERS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Bytes in base58, the way Solana writes keys, hashes and signatures. */
export function base58(bytes: Uint8Array): string {
  let text = "";
  for (let n = bytes.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n); n > 0n; n /= 58n) text = LETTERS[Number(n % 58n)] + text;
  // Every zero at the start is a letter of its own.
  const first = bytes.findIndex((byte) => byte > 0);
  return "1".repeat(first < 0 ? bytes.length : first) + text;
}
