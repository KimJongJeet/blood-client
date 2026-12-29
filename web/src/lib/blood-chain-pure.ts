// Pure Solana chain math and binary SPL / Token-2022 mint supply decoder.
// Kept free of `server-only` and path aliases so Node `node --test` imports it directly.

export const SOLANA_ACCOUNT_STORAGE_OVERHEAD = 128;
export const SOLANA_LAMPORTS_PER_BYTE_YEAR = 3480;
export const SOLANA_RENT_EXEMPTION_THRESHOLD = 2;

const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SPL_TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** Solana's immutable native Wrapped SOL mint account (decimals=9, isInitialized=1, no authorities). */
export const WSOL_MINT_ADDRESS = "So11111111111111111111111111111111111111112";
export const IMMUTABLE_WSOL_MINT_OWNER = SPL_TOKEN_PROGRAM_ID;
export const IMMUTABLE_WSOL_MINT_DATA_BASE64 =
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

export interface DecodedMintSupply {
  amount: string;
  decimals: number;
}

/**
 * Computes the exact Solana rent-exemption minimum balance (in lamports) for an account of `dataLen` bytes.
 * Clamps non-finite or negative lengths to 0.
 */
export function calcSolanaRentExemption(dataLen: number): number {
  const safeLen = Number.isFinite(dataLen) && dataLen > 0 ? Math.floor(dataLen) : 0;
  return (
    (SOLANA_ACCOUNT_STORAGE_OVERHEAD + safeLen) *
    SOLANA_LAMPORTS_PER_BYTE_YEAR *
    SOLANA_RENT_EXEMPTION_THRESHOLD
  );
}

/**
 * Decodes `amount` (raw u64 supply as decimal string) and `decimals` (0..18) directly from an SPL Token
 * or Token-2022 Mint account's raw bytes, avoiding `getTokenSupply` RPC calls when the mint account is
 * already served by Blood SVM RAM or Level 3 Blood State NVMe.
 */
export function decodeMintSupplyBytes(
  owner: string,
  bytes: Uint8Array,
): DecodedMintSupply | null {
  if (owner !== SPL_TOKEN_PROGRAM_ID && owner !== SPL_TOKEN_2022_PROGRAM_ID) {
    return null;
  }
  const isValidMintLength = bytes.length === 82 || (bytes.length > 165 && bytes[165] === 1);
  if (!isValidMintLength) {
    return null;
  }
  if (bytes[45] !== 1) {
    return null;
  }
  const decimals = bytes[44];
  if (decimals > 18) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const amount = view.getBigUint64(36, true).toString();
  return { amount, decimals };
}
