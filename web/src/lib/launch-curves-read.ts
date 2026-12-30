import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { TOKEN_2022, WSOL } from "./amm.ts";
import { type Book, book, type Get, type Raw, taxOf, unread } from "./book.ts";
import type { DbcCurve, DbcRateLimiter, LaunchCurve, LaunchCurveKind, LaunchLabCurve } from "./launch-curves.ts";
import { LAUNCHLAB, METEORA_DBC } from "./launch-curves-trade.ts";
import { curveOf, PUMP } from "./pump-trade.ts";
import type { Find } from "./venue-read.ts";

// Discovers and reads active Raydium LaunchLab and Meteora Dynamic Bonding Curve (DBC) pools from on-chain accounts.

export const LAUNCHLAB_POOL_SIZE = 429;
export const LAUNCHLAB_POOL_DISC = "f7ede3f5d7c3de46";
export const LAUNCHLAB_CONFIG_DISC = "95089ccaa0fcb0d9";
export const LAUNCHLAB_PLATFORM_DISC = "a04e8000f853e6a0";

export const DBC_POOL_SIZE = 424;
export const DBC_POOL_DISC = "d5e005d16245775c";
export const DBC_CONFIG_SIZE = 1048;
export const DBC_CONFIG_DISC = "1a6c0e7b74e6812b";

const LAUNCHLAB_FEE_DENOM = 1_000_000n;
const DBC_MAX_FEE = 990_000_000n;
const Q64 = 1n << 64n;
const MAX_EXPONENTIAL = 0x80000;
const MAX_CURVE_POINTS = 20;

interface Spot {
  kind: LaunchCurveKind;
  address: PublicKey;
  config: PublicKey;
  platform?: PublicKey;
  quoteMint?: PublicKey;
}

const known = new Map<string, { until: number; spot: Spot | null }>();
const MOST_KNOWN = 3_000;
const [STAYS_MS, NONE_MS] = [600_000, 15_000];

/** Exact port of Meteora DBC fee_math::pow for base < Q64 and non-negative integer exponent. */
function powQ64(base: bigint, exp: number): bigint | null {
  if (exp === 0) return Q64;
  if (exp < 0 || exp >= MAX_EXPONENTIAL) return null;
  let result = Q64;
  let squared = base;
  for (let bit = 0; bit < 19; bit++) {
    if (bit > 0) squared = (squared * squared) >> 64n;
    if ((exp >> bit) & 1) result = (result * squared) >> 64n;
  }
  return result === 0n ? null : result;
}

/** Exact port of Meteora DBC fee_math::get_fee_in_period. */
function expFeeInPeriod(cliff: bigint, reductionFactor: bigint, period: number): bigint | null {
  const bps = (reductionFactor << 64n) / 10_000n;
  if (bps > Q64) return null;
  const powered = powQ64(Q64 - bps, period);
  if (powered === null) return null;
  return (powered * cliff) >> 64n;
}

/** Computes Meteora DBC dynamic volatility fee numerator in billionths. */
function dbcVariableFee(pool: Book, config: Book): bigint {
  if (config.u8(136) === 0) return 0n;
  const vfa = pool.u128(40);
  const variableFeeControl = BigInt(config.u32(148));
  const binStep = BigInt(config.u16(152));
  const sq = (vfa * binStep) ** 2n;
  const vFee = sq * variableFeeControl;
  return (vFee + 99_999_999_999n) / 100_000_000_000n;
}

/** Computes Meteora DBC current total fee numerator and optional active rate limiter parameters. */
function dbcFeeState(pool: Book, config: Book, currentPoint: bigint): { feeNumerator: number; rateLimiter: DbcRateLimiter | null } | null {
  const activationPoint = pool.u64(296);
  if (currentPoint < activationPoint) return null;

  const cliff = config.u64(104);
  const secondFactor = config.u64(112);
  const thirdFactor = config.u64(120);
  const firstFactor = config.u16(128);
  const baseFeeMode = config.u8(130);
  const variableFee = dbcVariableFee(pool, config);

  let baseFee: bigint;
  let rateLimiter: DbcRateLimiter | null = null;

  if (baseFeeMode === 0) {
    // FeeSchedulerLinear: firstFactor = number_of_period, secondFactor = period_frequency, thirdFactor = reduction_factor
    const passed = secondFactor === 0n ? 0n : (currentPoint - activationPoint) / secondFactor;
    const period = passed < BigInt(firstFactor) ? passed : BigInt(firstFactor);
    const reduction = thirdFactor * period;
    if (reduction > cliff) return null;
    baseFee = cliff - reduction;
  } else if (baseFeeMode === 1) {
    // FeeSchedulerExponential
    const passed = secondFactor === 0n ? 0n : (currentPoint - activationPoint) / secondFactor;
    const period = passed < BigInt(firstFactor) ? passed : BigInt(firstFactor);
    const computed = expFeeInPeriod(cliff, thirdFactor, Number(period));
    if (computed === null) return null;
    baseFee = computed;
  } else if (baseFeeMode === 2) {
    // RateLimiter (deprecated): active windows are unverified on mainnet and require Instructions sysvar validation,
    // so only emit once the limiter window has expired or is disabled (flat cliff fee).
    const isZero = thirdFactor === 0n && secondFactor === 0n && firstFactor === 0;
    if (!isZero && currentPoint <= activationPoint + secondFactor) return null;
    baseFee = cliff;
  } else {
    return null;
  }

  const total = baseFee + variableFee;
  const capped = total > DBC_MAX_FEE ? DBC_MAX_FEE : total;
  return { feeNumerator: Number(capped), rateLimiter };
}

function decodeLaunchLab(
  address: PublicKey,
  mint: PublicKey,
  poolRaw: Raw,
  configRaw: Raw,
  platformRaw: Raw,
  baseMintRaw: Raw,
  quoteMintRaw: Raw,
  epoch: bigint,
): LaunchCurve | null {
  const [pool, config, platform] = [book(poolRaw), book(configRaw), book(platformRaw)];
  if (pool.kind !== LAUNCHLAB_POOL_DISC || pool.size !== LAUNCHLAB_POOL_SIZE) return null;
  if (config.kind !== LAUNCHLAB_CONFIG_DISC || config.size < 35) return null;
  if (platform.kind !== LAUNCHLAB_PLATFORM_DISC || platform.size < 728) return null;
  // Only status === 0 (Fund) is tradeable on the curve.
  if (pool.u8(17) !== 0) return null;
  // Strictly emit verified constant-product curves (curveType === 0).
  if (config.u8(16) !== 0) return null;
  if (!pool.key(205).equals(mint)) return null;

  const totalBaseSell = pool.u64(29);
  const virtualBase = pool.u64(37);
  const virtualQuote = pool.u64(45);
  const realBase = pool.u64(53);
  const realQuote = pool.u64(61);
  if (totalBaseSell <= realBase || virtualBase <= realBase || virtualQuote + realQuote <= 0n) return null;

  const protocolFeeRate = config.u64(27);
  const platformFeeRate = platform.u64(104);
  const creatorFeeRate = platform.u64(720);
  if (protocolFeeRate + platformFeeRate + creatorFeeRate >= LAUNCHLAB_FEE_DENOM) return null;

  const quoteMint = pool.key(237);
  const launchlab: LaunchLabCurve = {
    config: pool.key(141).toBase58(),
    platform: pool.key(173).toBase58(),
    creator: pool.key(333).toBase58(),
    curveType: 0,
    virtualBase: String(virtualBase),
    virtualQuote: String(virtualQuote),
    realBase: String(realBase),
    realQuote: String(realQuote),
    totalBaseSell: String(totalBaseSell),
    totalFundRaising: String(pool.u64(69)),
    protocolFeeRate: Number(protocolFeeRate),
    platformFeeRate: Number(platformFeeRate),
    creatorFeeRate: Number(creatorFeeRate),
  };

  return {
    kind: "launchlab",
    address: address.toBase58(),
    mint: mint.toBase58(),
    decimals: baseMintRaw.data[44] ?? pool.u8(18),
    newer: baseMintRaw.owner === TOKEN_2022.toBase58(),
    tax: taxOf(baseMintRaw, epoch),
    quote: {
      mint: quoteMint.toBase58(),
      decimals: quoteMintRaw.data[44] ?? pool.u8(19),
      newer: quoteMintRaw.owner === TOKEN_2022.toBase58(),
      tax: taxOf(quoteMintRaw, epoch),
    },
    baseVault: pool.key(269).toBase58(),
    quoteVault: pool.key(301).toBase58(),
    launchlab,
    dbc: null,
  };
}

function decodeDbc(
  address: PublicKey,
  mint: PublicKey,
  configKey: PublicKey,
  poolRaw: Raw,
  configRaw: Raw,
  baseMintRaw: Raw,
  quoteMintRaw: Raw,
  clock: Book,
): LaunchCurve | null {
  const [pool, config] = [book(poolRaw), book(configRaw)];
  // Strictly accept standard VirtualPool + PoolConfig only (reject TransferHookPool / ConfigWithTransferHook).
  if (pool.kind !== DBC_POOL_DISC || pool.size !== DBC_POOL_SIZE) return null;
  if (config.kind !== DBC_CONFIG_DISC || config.size !== DBC_CONFIG_SIZE) return null;
  if (!pool.key(136).equals(mint) || !pool.key(72).equals(configKey)) return null;
  // Must not be migrated or past PreBondingCurve.
  if (pool.u8(305) !== 0 || pool.u8(308) !== 0) return null;

  const baseReserve = pool.u64(232);
  const quoteReserve = pool.u64(240);
  const sqrtPrice = pool.u128(280);
  const migrationQuoteThreshold = config.u64(264);
  const migrationSqrtPrice = config.u128(280);
  const sqrtStartPrice = config.u128(392);
  if (quoteReserve >= migrationQuoteThreshold) return null;
  if (sqrtPrice === 0n || sqrtPrice >= migrationSqrtPrice || sqrtPrice < sqrtStartPrice) return null;

  const collectFeeMode = config.u8(232);
  if (collectFeeMode !== 0 && collectFeeMode !== 1) return null;
  const activationType = config.u8(234);
  if (activationType !== 0 && activationType !== 1) return null;

  const [slot, epoch, time] = [clock.u64(0), clock.u64(16), clock.u64(32)];
  const currentPoint = activationType === 0 ? slot : time;
  const feeState = dbcFeeState(pool, config, currentPoint);
  if (!feeState) return null;

  const points: [string, string][] = [];
  for (let i = 0; i < MAX_CURVE_POINTS; i++) {
    const sp = config.u128(408 + i * 32);
    const liq = config.u128(408 + i * 32 + 16);
    if (sp === 0n || liq === 0n) break;
    points.push([String(sp), String(liq)]);
  }
  if (!points.length) return null;

  const quoteMint = config.key(8);
  const dbc: DbcCurve = {
    config: configKey.toBase58(),
    baseReserve: String(baseReserve),
    quoteReserve: String(quoteReserve),
    sqrtPrice: String(sqrtPrice),
    sqrtStartPrice: String(sqrtStartPrice),
    migrationSqrtPrice: String(migrationSqrtPrice),
    migrationQuoteThreshold: String(migrationQuoteThreshold),
    collectFeeMode,
    feeNumerator: feeState.feeNumerator,
    rateLimiter: feeState.rateLimiter,
    points,
  };

  return {
    kind: "dbc",
    address: address.toBase58(),
    mint: mint.toBase58(),
    decimals: baseMintRaw.data[44] ?? config.u8(235),
    newer: baseMintRaw.owner === TOKEN_2022.toBase58(),
    tax: taxOf(baseMintRaw, epoch),
    quote: {
      mint: quoteMint.toBase58(),
      decimals: quoteMintRaw.data[44] ?? 9,
      newer: quoteMintRaw.owner === TOKEN_2022.toBase58(),
      tax: taxOf(quoteMintRaw, epoch),
    },
    baseVault: pool.key(168).toBase58(),
    quoteVault: pool.key(200).toBase58(),
    launchlab: null,
    dbc,
  };
}

function remember(name: string, spot: Spot | null, stays = spot !== null) {
  known.delete(name);
  if (known.size >= MOST_KNOWN) known.delete(known.keys().next().value!);
  known.set(name, { until: Date.now() + (stays ? STAYS_MS : NONE_MS), spot });
}

/** Whether pump.fun has made this coin. Then it has no other curve: each of these programs only sells coins that it made. */
async function isOfPump(mint: PublicKey, get: Get): Promise<boolean> {
  const curve = curveOf(mint);
  const [account] = await get([curve], [curve]);
  return account?.owner === PUMP.toBase58();
}

/** Looks for the curve of a coin. If one of the two cannot be asked, what the other one has still counts, but not its no. */
async function discover(mint: PublicKey, find: Find): Promise<Spot | null> {
  const answers = await Promise.allSettled([
    find(LAUNCHLAB, LAUNCHLAB_POOL_SIZE, [[205, mint]], 0, LAUNCHLAB_POOL_SIZE),
    find(METEORA_DBC, DBC_POOL_SIZE, [[136, mint]], 0, DBC_POOL_SIZE),
  ]);
  const [llMatches, dbcMatches] = answers.map((one) => (one.status === "fulfilled" ? one.value : []));

  for (const { address, data } of llMatches) {
    const pool = book({ data });
    if (pool.kind === LAUNCHLAB_POOL_DISC && pool.u8(17) === 0) {
      return { kind: "launchlab", address, config: pool.key(141), platform: pool.key(173), quoteMint: pool.key(237) };
    }
  }

  for (const { address, data } of dbcMatches) {
    const pool = book({ data });
    if (pool.kind === DBC_POOL_DISC && pool.u8(305) === 0 && pool.u8(308) === 0) {
      return { kind: "dbc", address, config: pool.key(72) };
    }
  }

  const failed = answers.find((one) => one.status === "rejected");
  if (failed) throw failed.reason;
  return null;
}

/** Null if one of these is not there. Throws if nobody can tell. */
function allThere<T extends (Raw | null | undefined)[]>(accounts: T): { [K in keyof T]: Raw } | null {
  if (accounts.includes(undefined)) throw unread();
  return accounts.includes(null) ? null : (accounts as { [K in keyof T]: Raw });
}

/**
 * Reads an active Raydium LaunchLab or Meteora DBC curve for `mint`, or null if none is active and verified. Throws if that
 * cannot be told right now.
 */
export async function readLaunchCurve(mint: PublicKey, find: Find, get: Get): Promise<LaunchCurve | null> {
  const name = mint.toBase58();
  const cached = known.get(name);
  let spot: Spot | null;
  if (cached && cached.until > Date.now()) {
    spot = cached.spot;
  } else {
    const ofPump = await isOfPump(mint, get);
    spot = ofPump ? null : await discover(mint, find);
    remember(name, spot, ofPump || spot !== null);
  }
  if (!spot) return null;

  if (spot.kind === "launchlab") {
    const still = [spot.config, spot.platform!, mint, spot.quoteMint!];
    const there = allThere(await get([spot.address, ...still, SYSVAR_CLOCK_PUBKEY], still));
    if (!there) return null;
    const [poolRaw, configRaw, platformRaw, baseMintRaw, quoteMintRaw, clockRaw] = there;
    const curve = decodeLaunchLab(spot.address, mint, poolRaw, configRaw, platformRaw, baseMintRaw, quoteMintRaw, book(clockRaw).u64(16));
    if (!curve) remember(name, null);
    return curve;
  }

  const guessQuote = spot.quoteMint ?? WSOL;
  const still = [spot.config, mint, guessQuote];
  const [guessedQuoteRaw, ...others] = await get([guessQuote, spot.address, spot.config, mint, SYSVAR_CLOCK_PUBKEY], still);
  const there = allThere(others);
  if (!there) return null;
  const [poolRaw, configRaw, baseMintRaw, clockRaw] = there;
  const configBook = book(configRaw);
  if (configBook.kind !== DBC_CONFIG_DISC || configBook.size !== DBC_CONFIG_SIZE) return null;

  const actualQuote = configBook.key(8);
  let quoteMintRaw = guessedQuoteRaw;
  if (!actualQuote.equals(guessQuote)) {
    spot.quoteMint = actualQuote;
    const [fetchedQuote] = await get([actualQuote], [actualQuote]);
    quoteMintRaw = fetchedQuote;
  } else if (!spot.quoteMint) {
    spot.quoteMint = actualQuote;
  }
  if (quoteMintRaw === undefined) throw unread();
  if (!quoteMintRaw) return null;

  return decodeDbc(spot.address, mint, spot.config, poolRaw, configRaw, baseMintRaw, quoteMintRaw, book(clockRaw));
}
