import { base58 } from "./base58.ts";
import type { ForensicsReport } from "./forensics-read.ts";
import { LOCKS } from "./locks.ts";

// Pure on-chain safety decoder, LP lock classifier, holder concentration analyzer, and risk scorer.
// Runs in Node tests and server routes alike without server-only or @solana/web3.js dependencies.

export type SafetyRisk = { name: string; says: string; bad: boolean };

export type SafetyReport = {
  score: number; // 0..100 (0 = cleanest, 100 = highest risk)
  locked: number | null; // 0..100
  lockKind: "curve" | "burned" | "locked" | "unlocked" | null;
  mintable: boolean | null;
  freezable: boolean | null;
  mutable: boolean | null;
  transferFeePct: number | null;
  permanentDelegate: boolean;
  transferHook: boolean;
  top10Pct: number | null;
  top1Pct: number | null;
  devPct: number | null;
  snipersPct: number | null;
  lpMint: string | null;
  risks: SafetyRisk[];
  forensics: ForensicsReport | null;
};

export type MintSafety = {
  isToken2022: boolean;
  mintable: boolean;
  freezable: boolean;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  supply: bigint;
  decimals: number;
  transferFeePct: number | null;
  transferFeeAuthorityActive: boolean;
  closeAuthority: boolean;
  defaultFrozen: boolean;
  permanentDelegate: boolean;
  transferHook: boolean;
  metadataMutable: boolean | null;
};

export type PoolLpInfo = {
  dex: string;
  lpMint: string;
};

export type PoolLpState = PoolLpInfo & {
  poolLpSupply: bigint | null;
  protocolMinLp: bigint;
  vaults: [string, string] | null;
  coinCreator: string | null;
};

export type PumpCurveState = {
  active: boolean;
  complete: boolean;
  virtualTokenReserves: bigint;
  realTokenReserves: bigint;
  creator: string | null;
};

export type TokenAccountInfo = {
  mint: string;
  owner: string;
  amount: bigint;
};

export type LpHolder = {
  owner: string;
  amount: bigint;
  ownerProgram?: string | null;
};

export type LpLockInput = {
  onBondingCurve?: boolean;
  lpMintSupply: bigint | null;
  poolLpSupply?: bigint | null;
  protocolMinLp?: bigint;
  poolHasLiquidity?: boolean;
  holders: LpHolder[];
};

export type ChainHolder = {
  tokenAccount: string;
  owner: string | null;
  ownerProgram?: string | null;
  amount: bigint;
};

export type ConcentrationInput = {
  supply: bigint;
  holders: ChainHolder[];
  excludeAddresses?: ReadonlySet<string>;
  creatorAddress?: string | null;
  creatorBalance?: bigint | null;
};

export type ConcentrationResult = {
  top10Pct: number | null;
  top1Pct: number | null;
  devPct: number | null;
};

export type SafetyScoreInput = {
  mintable: boolean | null;
  freezable: boolean | null;
  mutable: boolean | null;
  transferFeePct: number | null;
  permanentDelegate: boolean;
  transferHook: boolean;
  defaultFrozen?: boolean;
  closeAuthority?: boolean;
  locked: number | null;
  lockKind: SafetyReport["lockKind"];
  top10Pct: number | null;
  top1Pct: number | null;
  devPct: number | null;
  snipersPct: number | null;
  lpMint: string | null;
  forensics?: ForensicsReport | null;
};

export type ScoreSafetyInput = SafetyScoreInput;

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const METAPLEX_PROGRAM = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const PUMP_SWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
export const RAYDIUM_AMM_PROGRAM = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
export const RAYDIUM_CPMM_PROGRAM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
export const RAYDIUM_CLMM_PROGRAM = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
export const METEORA_DAMM_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
export const METEORA_DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
export const METEORA_POOLS_PROGRAM = "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB";
export const ORCA_WHIRLPOOL_PROGRAM = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
export const BLOOD_AMM_PROGRAM = "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const INCINERATOR_ADDRESS = "1nc1nerator11111111111111111111111111111111";

export const BURN_ADDRESSES: ReadonlySet<string> = new Set([
  SYSTEM_PROGRAM,
  INCINERATOR_ADDRESS,
]);

/** Known on-chain token / LP lock and vesting programs on Solana. */
export const LOCK_PROGRAMS: ReadonlySet<string> = new Set([
  "strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m", // Streamflow
  "LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE", // Raydium Lock (Burn & Earn)
  "LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn", // Meteora Lock
  "UNCX77nSAAzfWSj57t88P488F3uG9x5b9r8qH8yP8uX", // UNCX Network
  "vesFcnNXtfS9JMtspbe9SkMJiRiSPwsywuWMjYwxQ2K", // Smithii Vesting / Lock
]);

/** Known PDA signer authorities owned by lock programs (no account data of their own). */
export const LOCK_AUTHORITIES: ReadonlySet<string> = new Set([
  "3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH", // Raydium Lock CPMM authority PDA
  "H6VQ36njKai3jCQn1Jxth1QmXUcBq38gw6UxHfFh3WSZ", // Raydium Lock CLMM authority PDA
]);

/** Known DEX / AMM / launchpad programs whose pool PDAs should be excluded from wallet concentration. */
export const MARKET_PROGRAMS: ReadonlySet<string> = new Set([
  PUMP_PROGRAM,
  PUMP_SWAP_PROGRAM,
  RAYDIUM_AMM_PROGRAM,
  RAYDIUM_CPMM_PROGRAM,
  RAYDIUM_CLMM_PROGRAM,
  METEORA_DAMM_PROGRAM,
  METEORA_DLMM_PROGRAM,
  METEORA_POOLS_PROGRAM,
  ORCA_WHIRLPOOL_PROGRAM,
  BLOOD_AMM_PROGRAM,
  "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY", // Phoenix
  "srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX", // OpenBook v1
  "opnb2LAfJYbRMAHHvqjCwQxanZn7ReEHp1k81EohpZb", // OpenBook v2
  "2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c", // Lifinity v2
  "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", // Raydium LaunchLab
  "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN", // Meteora DBC
]);

/** One account signs for every pool of its program, so whatever is in the pools stands under its address. The programs by it. */
export const SIGNS_FOR: Readonly<Record<string, string>> = {
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1": RAYDIUM_AMM_PROGRAM,
  GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL: RAYDIUM_CPMM_PROGRAM,
  HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC: METEORA_DAMM_PROGRAM,
  FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM: "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN",
  WLHv2UAZm6z4KyaaELi5pjdbJh6RESMva1Rnn8pJVVh: "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj",
};
export const MARKET_AUTHORITIES: ReadonlySet<string> = new Set(Object.keys(SIGNS_FOR));

const PUMP_CURVE_DISC = [0x17, 0xb7, 0xf8, 0x37, 0x60, 0xd8, 0xac, 0x60] as const;
const PUMP_SWAP_POOL_DISC = [0xf1, 0x9a, 0x6d, 0x04, 0x11, 0xb1, 0x6d, 0xbc] as const;
const CPMM_MIN_LP = 100n;
const DEAD_PREFIX = /^dead/i;

function matchesDisc(bytes: Uint8Array, disc: readonly number[]): boolean {
  if (bytes.length < disc.length) return false;
  for (let i = 0; i < disc.length; i++) if (bytes[i] !== disc[i]) return false;
  return true;
}

function isNonZeroKey(bytes: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset + 32 > bytes.length) return false;
  for (let i = 0; i < 32; i++) if (bytes[offset + i] !== 0) return true;
  return false;
}

function readPubkey(bytes: Uint8Array, offset: number): string | null {
  if (!isNonZeroKey(bytes, offset)) return null;
  return base58(bytes.subarray(offset, offset + 32));
}

function roundPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 100) / 100;
}

function ratioPct(part: bigint, whole: bigint): number {
  if (whole <= 0n || part <= 0n) return 0;
  if (part >= whole) return 100;
  return roundPct(Number((part * 10_000n) / whole) / 100);
}

function formatPct(value: number): string {
  const clean = roundPct(value);
  if (clean < 1 && clean > 0) return String(clean);
  const oneDecimal = Math.round(clean * 10) / 10;
  return Number.isInteger(oneDecimal) ? String(oneDecimal) : oneDecimal.toFixed(1);
}

/** Returns true if an address is a known burn sink (system program, incinerator, or dead* vanity sink). */
export function isBurnAddress(address: string): boolean {
  if (!address) return false;
  return BURN_ADDRESSES.has(address) || (address.length >= 32 && DEAD_PREFIX.test(address));
}

/** Returns true if a holder wallet or its owning on-chain program is a recognized LP/token locker, or one of the bank's own locks. */
export function isLockAccount(owner: string, ownerProgram?: string | null): boolean {
  if (owner && (LOCK_PROGRAMS.has(owner) || LOCK_AUTHORITIES.has(owner) || LOCKS?.accounts.includes(owner))) return true;
  if (ownerProgram && LOCK_PROGRAMS.has(ownerProgram)) return true;
  return false;
}

/**
 * Decodes an SPL Token or Token-2022 mint account, including Token-2022 TLV safety extensions.
 * Returns null if the owner is not a token program or the buffer is not a valid initialized mint.
 */
export function parseMintSafety(bytes: Uint8Array, owner: string, currentEpoch?: bigint): MintSafety | null {
  const isToken2022 = owner === TOKEN_2022_PROGRAM;
  if (!isToken2022 && owner !== TOKEN_PROGRAM) return null;
  if (bytes.length < 82) return null;
  // A 165-byte SPL account is a Token Account, never a Mint.
  if (bytes.length === 165) return null;
  if (isToken2022 && bytes.length > 165 && bytes[165] !== 1) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mintAuthOpt = view.getUint32(0, true);
  const freezeAuthOpt = view.getUint32(46, true);
  if ((mintAuthOpt !== 0 && mintAuthOpt !== 1) || (freezeAuthOpt !== 0 && freezeAuthOpt !== 1)) return null;
  if (bytes[45] !== 1) return null;

  const mintable = mintAuthOpt !== 0;
  const freezable = freezeAuthOpt !== 0;
  const mintAuthority = mintable ? base58(bytes.subarray(4, 36)) : null;
  const freezeAuthority = freezable ? base58(bytes.subarray(50, 82)) : null;
  const supply = view.getBigUint64(36, true);
  const decimals = bytes[44];

  let transferFeePct: number | null = null;
  let transferFeeAuthorityActive = false;
  let closeAuthority = false;
  let defaultFrozen = false;
  let permanentDelegate = false;
  let transferHook = false;
  let metadataMutable: boolean | null = null;

  if (isToken2022 && bytes.length > 166 && bytes[165] === 1) {
    for (let at = 166; at + 4 <= bytes.length; ) {
      const kind = view.getUint16(at, true);
      const length = view.getUint16(at + 2, true);
      if (kind === 0) break;
      const start = at + 4;
      const end = start + length;
      if (end > bytes.length) break;

      if (kind === 1 && length >= 108) {
        // TransferFeeConfig: configAuth(32), withdrawAuth(32), withheld(8), olderFee(18), newerFee(18).
        transferFeeAuthorityActive = isNonZeroKey(bytes, start);
        const olderEpoch = view.getBigUint64(start + 72, true);
        const olderBps = view.getUint16(start + 88, true);
        const newerEpoch = view.getBigUint64(start + 90, true);
        const newerBps = view.getUint16(start + 106, true);
        let activeBps: number;
        if (currentEpoch !== undefined) {
          activeBps = currentEpoch >= newerEpoch
            ? (newerEpoch === 0n && newerBps === 0 && olderBps > 0 ? olderBps : newerBps)
            : Math.max(olderBps, newerBps);
        } else {
          activeBps = newerEpoch > olderEpoch ? newerBps : Math.max(olderBps, newerBps);
        }
        transferFeePct = roundPct(Math.min(activeBps, 10_000) / 100);
      } else if (kind === 3 && length >= 32) {
        // MintCloseAuthority: close_authority(32).
        closeAuthority = isNonZeroKey(bytes, start);
      } else if (kind === 6 && length >= 1) {
        // DefaultAccountState: state(1), where 2 == AccountState::Frozen.
        defaultFrozen = bytes[start] === 2;
      } else if (kind === 12 && length >= 32) {
        // PermanentDelegate: delegate(32).
        permanentDelegate = isNonZeroKey(bytes, start);
      } else if (kind === 14 && length >= 64) {
        // TransferHook: authority(32), program_id(32).
        transferHook = isNonZeroKey(bytes, start + 32);
      } else if (kind === 19 && length >= 32) {
        // TokenMetadata: update_authority(32), mint(32), ...
        metadataMutable = isNonZeroKey(bytes, start);
      }

      at = end;
    }
  }

  return {
    isToken2022,
    mintable,
    freezable,
    mintAuthority,
    freezeAuthority,
    supply,
    decimals,
    transferFeePct,
    transferFeeAuthorityActive,
    closeAuthority,
    defaultFrozen,
    permanentDelegate,
    transferHook,
    metadataMutable,
  };
}

/**
 * Decodes `is_mutable` from a Metaplex Token Metadata account (`MetadataV1`, `key === 4`).
 * Safely traverses variable-length Borsh fields (`name`, `symbol`, `uri`, `seller_fee_basis_points`,
 * `Option<Vec<Creator>>`, `primary_sale_happened`) before reading `is_mutable`.
 */
export function parseMetaplexMutable(bytes: Uint8Array): boolean | null {
  if (bytes.length < 65 || bytes[0] !== 4) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 65;

  // Skip name, symbol, and uri (each u32 LE length + UTF-8 bytes).
  for (let i = 0; i < 3; i++) {
    if (at + 4 > bytes.length) return null;
    const len = view.getUint32(at, true);
    at += 4;
    if (len > bytes.length - at) return null;
    at += len;
  }

  // Skip seller_fee_basis_points (u16).
  if (at + 2 > bytes.length) return null;
  at += 2;

  // Skip Option<Vec<Creator>> (1-byte tag; if 1, u32 count followed by count * 34 bytes).
  if (at + 1 > bytes.length) return null;
  const hasCreators = bytes[at++];
  if (hasCreators !== 0 && hasCreators !== 1) return null;
  if (hasCreators === 1) {
    if (at + 4 > bytes.length) return null;
    const count = view.getUint32(at, true);
    at += 4;
    if (count > Math.floor((bytes.length - at) / 34)) return null;
    at += count * 34;
  }

  // Skip primary_sale_happened (bool).
  if (at + 1 > bytes.length) return null;
  const primarySale = bytes[at++];
  if (primarySale !== 0 && primarySale !== 1) return null;

  // Read is_mutable (bool).
  if (at + 1 > bytes.length) return null;
  const mutable = bytes[at];
  if (mutable !== 0 && mutable !== 1) return null;
  return mutable === 1;
}

/** Decodes a standard SPL Token / Token-2022 token account's mint, owner, and balance. */
export function parseTokenAccount(bytes: Uint8Array, owner: string): TokenAccountInfo | null {
  if (owner !== TOKEN_PROGRAM && owner !== TOKEN_2022_PROGRAM) return null;
  if (bytes.length < 72) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    mint: base58(bytes.subarray(0, 32)),
    owner: base58(bytes.subarray(32, 64)),
    amount: view.getBigUint64(64, true),
  };
}

/** Decodes a pump.fun bonding curve account to detect active curves and creator address. */
export function parsePumpCurve(owner: string, bytes: Uint8Array): PumpCurveState | null {
  if (owner !== PUMP_PROGRAM || bytes.length < 49 || !matchesDisc(bytes, PUMP_CURVE_DISC)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const virtualTokenReserves = view.getBigUint64(8, true);
  const realTokenReserves = view.getBigUint64(24, true);
  const complete = bytes[48] === 1;
  const creator = bytes.length >= 81 ? readPubkey(bytes, 49) : null;
  return {
    active: !complete && virtualTokenReserves > 0n,
    complete,
    virtualTokenReserves,
    realTokenReserves,
    creator,
  };
}

/**
 * Extracts LP mint, pool-tracked LP supply, vaults, and coin creator from PumpSwap, Raydium AMM v4,
 * or Raydium CPMM pool accounts using mainnet-verified byte offsets.
 */
export function parsePoolLpState(owner: string, bytes: Uint8Array): PoolLpState | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (owner === PUMP_SWAP_PROGRAM) {
    if (bytes.length < 139 || !matchesDisc(bytes, PUMP_SWAP_POOL_DISC)) return null;
    const lpMint = readPubkey(bytes, 107);
    if (!lpMint) return null;
    const baseVault = bytes.length >= 171 ? readPubkey(bytes, 139) : null;
    const quoteVault = bytes.length >= 203 ? readPubkey(bytes, 171) : null;
    return {
      dex: "PumpSwap",
      lpMint,
      poolLpSupply: bytes.length >= 211 ? view.getBigUint64(203, true) : null,
      protocolMinLp: 0n,
      vaults: baseVault && quoteVault ? [baseVault, quoteVault] : null,
      coinCreator: bytes.length >= 243 ? readPubkey(bytes, 211) : null,
    };
  }

  if (owner === RAYDIUM_AMM_PROGRAM) {
    if (bytes.length < 496) return null;
    const lpMint = readPubkey(bytes, 464);
    if (!lpMint) return null;
    const vaultA = readPubkey(bytes, 336);
    const vaultB = readPubkey(bytes, 368);
    return {
      dex: "Raydium",
      lpMint,
      poolLpSupply: bytes.length >= 728 ? view.getBigUint64(720, true) : null,
      protocolMinLp: 0n,
      vaults: vaultA && vaultB ? [vaultA, vaultB] : null,
      coinCreator: null,
    };
  }

  if (owner === RAYDIUM_CPMM_PROGRAM) {
    if (bytes.length < 168) return null;
    const lpMint = readPubkey(bytes, 136);
    if (!lpMint) return null;
    const vault0 = readPubkey(bytes, 72);
    const vault1 = readPubkey(bytes, 104);
    return {
      dex: "Raydium CPMM",
      lpMint,
      poolLpSupply: bytes.length >= 341 ? view.getBigUint64(333, true) : null,
      protocolMinLp: CPMM_MIN_LP,
      vaults: vault0 && vault1 ? [vault0, vault1] : null,
      coinCreator: null,
    };
  }

  return null;
}

/** Extracts the LP token mint address and DEX name from a supported pool account. */
export function extractPoolLpMint(owner: string, bytes: Uint8Array): PoolLpInfo | null {
  const state = parsePoolLpState(owner, bytes);
  return state ? { dex: state.dex, lpMint: state.lpMint } : null;
}

/**
 * Classifies pool liquidity lock percentage (0..100) and kind (`curve`, `burned`, `locked`, `unlocked`).
 * Accounts for SPL-burned LP tokens (where LP mint supply shrinks relative to pool-tracked LP supply,
 * or reaches zero on PumpSwap pools with live liquidity) as well as incinerator wallets and lock programs.
 */
export function classifyLpLock(input: LpLockInput): { locked: number | null; lockKind: SafetyReport["lockKind"] } {
  if (input.onBondingCurve) return { locked: 100, lockKind: "curve" };
  if (input.lpMintSupply === null || input.lpMintSupply < 0n) return { locked: null, lockKind: null };

  const minLp = input.protocolMinLp ?? 0n;
  const circulating = input.lpMintSupply;
  const rawPoolLp = input.poolLpSupply ?? 0n;
  const adjustedPoolLp = rawPoolLp > minLp ? rawPoolLp - minLp : 0n;

  if (circulating === 0n) {
    if (adjustedPoolLp > 0n || input.poolHasLiquidity) {
      return { locked: 100, lockKind: "burned" };
    }
    return { locked: null, lockKind: null };
  }

  const burnedFromSupply = adjustedPoolLp > circulating ? adjustedPoolLp - circulating : 0n;
  const totalLp = circulating + burnedFromSupply;

  let burnedInHolders = 0n;
  let lockedInPrograms = 0n;
  let seenCirculating = 0n;

  for (const holder of input.holders) {
    if (holder.amount <= 0n) continue;
    const remaining = circulating - seenCirculating;
    if (remaining <= 0n) break;
    const amount = holder.amount > remaining ? remaining : holder.amount;
    seenCirculating += amount;

    if (isBurnAddress(holder.owner)) {
      burnedInHolders += amount;
    } else if (isLockAccount(holder.owner, holder.ownerProgram)) {
      lockedInPrograms += amount;
    }
  }

  const totalBurned = burnedFromSupply + burnedInHolders;
  const totalSecured = totalBurned + lockedInPrograms > totalLp ? totalLp : totalBurned + lockedInPrograms;
  const locked = ratioPct(totalSecured, totalLp);

  if (locked >= 80) {
    return { locked, lockKind: totalBurned >= lockedInPrograms ? "burned" : "locked" };
  }
  return { locked, lockKind: "unlocked" };
}

/**
 * Computes non-market Top 10, Top 1, and creator concentration percentages from on-chain token accounts.
 * Excludes pool vaults, bonding curves, burn sinks, lock escrows, and DEX program PDAs.
 */
export function computeHolderConcentration(input: ConcentrationInput): ConcentrationResult {
  if (input.supply <= 0n) return { top10Pct: null, top1Pct: null, devPct: null };

  const excluded = input.excludeAddresses;
  const byWallet = new Map<string, bigint>();

  for (const holder of input.holders) {
    if (holder.amount <= 0n) continue;
    if (excluded?.has(holder.tokenAccount)) continue;
    if (holder.owner) {
      if (excluded?.has(holder.owner)) continue;
      if (MARKET_AUTHORITIES.has(holder.owner)) continue;
      if (isBurnAddress(holder.owner)) continue;
      if (isLockAccount(holder.owner, holder.ownerProgram)) continue;
    }
    if (holder.ownerProgram && MARKET_PROGRAMS.has(holder.ownerProgram)) continue;

    const key = holder.owner ?? holder.tokenAccount;
    byWallet.set(key, (byWallet.get(key) ?? 0n) + holder.amount);
  }

  const sorted = [...byWallet.values()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const top1 = sorted[0] ?? 0n;
  const top10 = sorted.slice(0, 10).reduce((sum, amt) => sum + amt, 0n);

  let devPct: number | null = null;
  if (input.creatorBalance !== undefined && input.creatorBalance !== null && input.creatorBalance >= 0n) {
    devPct = ratioPct(input.creatorBalance, input.supply);
  } else if (input.creatorAddress && byWallet.has(input.creatorAddress)) {
    devPct = ratioPct(byWallet.get(input.creatorAddress) ?? 0n, input.supply);
  }

  return {
    top10Pct: ratioPct(top10, input.supply),
    top1Pct: ratioPct(top1, input.supply),
    devPct,
  };
}

type WeightedRisk = SafetyRisk & { weight: number };

/** Produces the deterministic 0..100 safety score and prioritized human-readable risk report. */
export function scoreSafety(input: SafetyScoreInput): SafetyReport {
  const locked = input.locked === null ? null : roundPct(input.locked);
  const transferFeePct = input.transferFeePct === null ? null : roundPct(input.transferFeePct);
  const top10Pct = input.top10Pct === null ? null : roundPct(input.top10Pct);
  const top1Pct = input.top1Pct === null ? null : roundPct(input.top1Pct);
  const devPct = input.devPct === null ? null : roundPct(input.devPct);
  const snipersPct = input.snipersPct === null ? null : roundPct(input.snipersPct);

  const items: WeightedRisk[] = [];
  let total = 0;

  const add = (weight: number, bad: boolean, name: string, says: string) => {
    total += weight;
    items.push({ name, says, bad, weight });
  };

  if (input.mintable === true) {
    add(35, true, "Mint authority active", "The owner can mint unlimited new tokens.");
  }

  if (input.freezable === true) {
    add(30, true, "Freeze authority active", "The owner can freeze holder wallets and block selling.");
  }

  if (input.permanentDelegate) {
    add(35, true, "Permanent delegate active", "A delegate can transfer or burn tokens from any wallet.");
  }

  if (input.defaultFrozen) {
    add(30, true, "Accounts start frozen", "Token-2022 default account state is frozen.");
  }

  if (input.transferHook) {
    add(15, false, "Transfer hook program", "External code runs on every token transfer.");
  }

  if (transferFeePct !== null && transferFeePct > 5) {
    add(25, true, "High transfer fee", `Every transfer takes ${formatPct(transferFeePct)}% of the amount.`);
  } else if (transferFeePct !== null && transferFeePct > 0) {
    add(10, false, "Transfer fee active", `Every transfer takes ${formatPct(transferFeePct)}% of the amount.`);
  }

  if (input.lockKind === "unlocked" && locked !== null && locked < 80) {
    const severe = locked < 20;
    add(
      25,
      severe,
      severe ? "Liquidity is unlocked" : "Partially unlocked liquidity",
      severe
        ? "Most pool liquidity is not burned or locked and can be pulled."
        : `Only ${formatPct(locked)}% of pool liquidity is locked or burned.`,
    );
  }

  if (top10Pct !== null && top10Pct > 50) {
    add(25, true, "High top 10 concentration", `Top 10 non-market wallets hold ${formatPct(top10Pct)}% of supply.`);
  } else if (top10Pct !== null && top10Pct > 30) {
    add(12, false, "Elevated top 10 share", `Top 10 non-market wallets hold ${formatPct(top10Pct)}% of supply.`);
  }

  if (top1Pct !== null && top1Pct > 20) {
    add(20, true, "Large single holder", `The largest non-market wallet holds ${formatPct(top1Pct)}% of supply.`);
  } else if (top1Pct !== null && top1Pct > 10) {
    add(10, false, "Notable top holder", `The largest non-market wallet holds ${formatPct(top1Pct)}% of supply.`);
  }

  if (devPct !== null && devPct > 10) {
    add(15, true, "High creator share", `The token creator still holds ${formatPct(devPct)}% of supply.`);
  } else if (devPct !== null && devPct > 5) {
    add(8, false, "Creator holds supply", `The token creator holds ${formatPct(devPct)}% of supply.`);
  }

  if (snipersPct !== null && snipersPct > 15) {
    add(15, true, "Heavy sniper holdings", `Early snipers hold ${formatPct(snipersPct)}% of supply.`);
  } else if (snipersPct !== null && snipersPct > 5) {
    add(8, false, "Sniper holdings", `Early snipers hold ${formatPct(snipersPct)}% of supply.`);
  }

  const forensics = input.forensics ?? null;
  if (forensics) {
    const block0Pct = roundPct(forensics.block0Bundlers.pct);
    const block0Count = forensics.block0Bundlers.count;
    if (block0Pct >= 20) {
      add(
        30,
        true,
        "Heavy launch bundle",
        `${block0Count} block-0 ${block0Count === 1 ? "wallet holds" : "wallets hold"} ${formatPct(block0Pct)}% of supply.`,
      );
    } else if (block0Pct >= 8) {
      add(
        15,
        false,
        "Launch bundle detected",
        `${block0Count} block-0 ${block0Count === 1 ? "wallet holds" : "wallets hold"} ${formatPct(block0Pct)}% of supply.`,
      );
    }

    const delayedPct = roundPct(forensics.delayedBundlers.pct);
    const delayedCount = forensics.delayedBundlers.count;
    if (delayedPct >= 15) {
      add(
        15,
        true,
        "Early sniper wave",
        `${delayedCount} early launch ${delayedCount === 1 ? "wallet holds" : "wallets hold"} ${formatPct(delayedPct)}% of supply.`,
      );
    } else if (delayedPct >= 6) {
      add(
        8,
        false,
        "Delayed launch buyers",
        `${delayedCount} early launch ${delayedCount === 1 ? "wallet holds" : "wallets hold"} ${formatPct(delayedPct)}% of supply.`,
      );
    }

    const hiddenPct = roundPct(forensics.hiddenSplits.pct);
    const hiddenCount = forensics.hiddenSplits.count;
    if (hiddenPct >= 12) {
      add(
        30,
        true,
        "Hidden transfer splits",
        `${hiddenCount} zero-buy ${hiddenCount === 1 ? "wallet holds" : "wallets hold"} ${formatPct(hiddenPct)}% received by direct transfer.`,
      );
    } else if (hiddenPct >= 4) {
      add(
        15,
        false,
        "Direct transfer splits",
        `${hiddenCount} ${hiddenCount === 1 ? "wallet holds" : "wallets hold"} ${formatPct(hiddenPct)}% received without buying.`,
      );
    }

    const clusteredPct = roundPct(forensics.clusteredPct);
    const clusterCount = forensics.clusters.length;
    if (clusteredPct >= 25) {
      add(
        25,
        true,
        "Large linked wallet cluster",
        `${clusterCount} connected ${clusterCount === 1 ? "group holds" : "groups hold"} ${formatPct(clusteredPct)}% of supply.`,
      );
    } else if (clusteredPct >= 12) {
      add(
        12,
        false,
        "Linked wallet clusters",
        `${clusterCount} connected ${clusterCount === 1 ? "group holds" : "groups hold"} ${formatPct(clusteredPct)}% of supply.`,
      );
    }

    const bridgePct = roundPct(forensics.bridgeFunded.pct);
    const bridgeCount = forensics.bridgeFunded.count;
    if (bridgePct >= 10) {
      add(
        20,
        true,
        "Bridge / CEX-washed cluster",
        `${bridgeCount} ${bridgeCount === 1 ? "wallet" : "wallets"} funded via bridges or coordinated CEX withdrawals ${bridgeCount === 1 ? "holds" : "hold"} ${formatPct(bridgePct)}%.`,
      );
    } else if (bridgePct >= 4) {
      add(
        10,
        false,
        "Bridge / CEX-funded wallets",
        `${bridgeCount} ${bridgeCount === 1 ? "wallet" : "wallets"} funded via bridges or coordinated CEX withdrawals ${bridgeCount === 1 ? "holds" : "hold"} ${formatPct(bridgePct)}%.`,
      );
    }

    const freshPct = roundPct(forensics.freshWallets.pct);
    const freshCount = forensics.freshWallets.count;
    if (freshPct >= 20) {
      add(
        15,
        true,
        "Fresh wallet concentration",
        `${freshCount} ${freshCount === 1 ? "wallet" : "wallets"} funded <24h before launch ${freshCount === 1 ? "holds" : "hold"} ${formatPct(freshPct)}%.`,
      );
    } else if (freshPct >= 10) {
      add(
        8,
        false,
        "Fresh launch wallets",
        `${freshCount} ${freshCount === 1 ? "wallet" : "wallets"} funded <24h before launch ${freshCount === 1 ? "holds" : "hold"} ${formatPct(freshPct)}%.`,
      );
    }

    if (forensics.multiHopTrees) {
      const hop2Pct = roundPct(forensics.multiHopTrees.pct);
      const hop2Count = forensics.multiHopTrees.count;
      if (hop2Count >= 2 && hop2Pct >= 10) {
        add(
          25,
          true,
          "Multi-hop sybil network",
          `${hop2Count} wallets trace back to a shared 2-hop funder holding ${formatPct(hop2Pct)}% of supply.`,
        );
      } else if (hop2Count >= 2 && hop2Pct >= 3) {
        add(
          12,
          false,
          "2-hop funding tree",
          `${hop2Count} wallets trace back to a shared 2-hop funder holding ${formatPct(hop2Pct)}% of supply.`,
        );
      }
    }

    if (forensics.syncWaves) {
      const syncPct = roundPct(forensics.syncWaves.pct);
      const syncCount = forensics.syncWaves.count;
      if (syncCount >= 3 && syncPct >= 10) {
        add(
          20,
          true,
          "Synchronized buy wave",
          `${syncCount} wallets bought in the same launch slot window holding ${formatPct(syncPct)}% of supply.`,
        );
      } else if (syncCount >= 3 && syncPct >= 3) {
        add(
          10,
          false,
          "Synchronized buy wave",
          `${syncCount} wallets bought in the same launch slot window holding ${formatPct(syncPct)}% of supply.`,
        );
      }
    }

    if (forensics.creatorFunder) {
      const cf = forensics.creatorFunder;
      if (cf.kind === "mixer" || cf.grandparentKind === "mixer") {
        const direct = cf.kind === "mixer";
        const label = direct ? cf.label : cf.grandparentLabel;
        const source = label ? `${label} mixer` : "a shielded mixer";
        add(
          25,
          true,
          "Creator funded via mixer",
          direct
            ? `The creator wallet received initial SOL from ${source}.`
            : `The creator's funding wallet traces back to ${source}.`,
        );
      } else if (cf.kind === "bridge" || cf.grandparentKind === "bridge") {
        const direct = cf.kind === "bridge";
        const label = direct ? cf.label : cf.grandparentLabel;
        const source = label ? label : "a cross-chain bridge";
        add(
          12,
          false,
          "Creator funded via bridge",
          direct
            ? `The creator wallet received initial SOL from ${source}.`
            : `The creator's funding wallet traces back to ${source}.`,
        );
      }
    }
  }

  if (input.mutable === true) {
    add(5, false, "Metadata is mutable", "The update authority can still change the token name, logo or links.");
  }

  if (input.closeAuthority) {
    add(5, false, "Mint close authority", "The close authority can close this mint once supply reaches zero.");
  }

  items.sort((a, b) => Number(b.bad) - Number(a.bad) || b.weight - a.weight);

  return {
    score: Math.min(100, Math.max(0, Math.round(total))),
    locked,
    lockKind: input.lockKind,
    mintable: input.mintable,
    freezable: input.freezable,
    mutable: input.mutable,
    transferFeePct,
    permanentDelegate: input.permanentDelegate,
    transferHook: input.transferHook,
    top10Pct,
    top1Pct,
    devPct,
    snipersPct,
    lpMint: input.lpMint,
    risks: items.slice(0, 8).map(({ name, says, bad }) => ({ name, says, bad })),
    forensics,
  };
}
