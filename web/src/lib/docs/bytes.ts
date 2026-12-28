// Bytes as the docs show and hash them.

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export const hex = (bytes: ArrayLike<number>) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Pairs of digits with a space between them. */
export const pairs = (bytes: ArrayLike<number>) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(" ");

export function little(bytes: ArrayLike<number>): bigint {
  let sum = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) sum = sum * 256n + BigInt(bytes[i]);
  return sum;
}

/** The reader's own browser hashes this. */
export async function sha256(...parts: (Uint8Array | string)[]): Promise<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  const all = parts.map((part) => (typeof part === "string" ? encoder.encode(part) : part));
  const whole = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of all) {
    whole.set(part, at);
    at += part.length;
  }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", whole));
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** The 32 bytes behind a key as Solana prints it. */
export function fromBase58(text: string): Uint8Array<ArrayBuffer> {
  let n = 0n;
  for (const letter of text) n = n * 58n + BigInt(ALPHABET.indexOf(letter));
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--, n >>= 8n) out[i] = Number(n & 255n);
  return out;
}
