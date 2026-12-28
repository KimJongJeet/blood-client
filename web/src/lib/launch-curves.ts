import { drop, type Fill, landing, type Tax } from "./pump.ts";

// What a swap on a Raydium LaunchLab or Meteora Dynamic Bonding Curve (DBC) brings, to the last unit. The state comes
// from /api/launch-curve; here is only the pure arithmetic of the two programs, with every rounding matching on-chain.
// No Solana library in here, so pages that only quote prices do not load one.

export type LaunchCurveKind = "launchlab" | "dbc";

export const LAUNCH_CURVE_NAME: Record<LaunchCurveKind, string> = {
  launchlab: "Raydium LaunchLab",
  dbc: "Meteora DBC",
};

/** What a launchpad coin trades against: SOL for most of them, another token for some. */
export interface LaunchCurveQuote {
  mint: string;
  decimals: number;
  /** Whether it belongs to Token-2022, the newer of the two token programs. */
  newer: boolean;
  tax: Tax | null;
}

/** Active Raydium LaunchLab constant-product curve parameters. Fee rates are in millionths (1_000_000 = 100%). */
export interface LaunchLabCurve {
  config: string;
  platform: string;
  creator: string;
  curveType: 0;
  virtualBase: string;
  virtualQuote: string;
  realBase: string;
  realQuote: string;
  totalBaseSell: string;
  totalFundRaising: string;
  protocolFeeRate: number;
  platformFeeRate: number;
  creatorFeeRate: number;
}

/** Active Meteora DBC fee rate limiter state, set only while the limiter window is open for buys. */
export interface DbcRateLimiter {
  cliffFeeNumerator: number;
  feeIncrementBps: number;
  referenceAmount: string;
  /** Dynamic volatility fee component in billionths, added on top of the rate-limited base fee. */
  variableFeeNumerator: number;
}

/** Active Meteora DBC multi-segment concentrated-liquidity bonding curve. Prices are Q64.64 sqrt prices. */
export interface DbcCurve {
  config: string;
  baseReserve: string;
  quoteReserve: string;
  sqrtPrice: string;
  sqrtStartPrice: string;
  migrationSqrtPrice: string;
  migrationQuoteThreshold: string;
  /** 0 = QuoteToken (fee on input for buys, output for sells), 1 = OutputToken (always fee on output). */
  collectFeeMode: 0 | 1;
  /** Total fee numerator in billionths (1_000_000_000 = 100%), combining base scheduler and dynamic volatility fee. */
  feeNumerator: number;
  /** Set only when base_fee_mode is RateLimiter and the current slot/time is still within the limiter window. */
  rateLimiter: DbcRateLimiter | null;
  /** Active curve segments: [upperSqrtPrice, liquidity], contiguous non-zero prefix from PoolConfig.curve. */
  points: [sqrtPrice: string, liquidity: string][];
}

/** One active LaunchLab or Meteora DBC bonding curve, as /api/launch-curve returns it. */
export interface LaunchCurve {
  kind: LaunchCurveKind;
  address: string;
  mint: string;
  decimals: number;
  newer: boolean;
  tax: Tax | null;
  quote: LaunchCurveQuote;
  baseVault: string;
  quoteVault: string;
  launchlab: LaunchLabCurve | null;
  dbc: DbcCurve | null;
}

const BPS_WHOLE = 10_000n;
const LAUNCHLAB_FEE_DENOM = 1_000_000n;
const DBC_FEE_DENOM = 1_000_000_000n;
const DBC_MAX_FEE = 990_000_000n;
const Q128 = 1n << 128n;
const U64_MAX = (1n << 64n) - 1n;

const up = (n: bigint, by: bigint) => (n + by - 1n) / by;

/** What has to be sent for an amount to arrive when the token keeps a transfer fee. */
function sending({ tax }: { tax: Tax | null }, amount: bigint): bigint {
  if (!tax || amount === 0n) return amount;
  const most = amount + BigInt(tax.most);
  if (tax.rate >= 10_000) return most;
  const sent = up(amount * BPS_WHOLE, BPS_WHOLE - BigInt(tax.rate));
  return sent < most ? sent : most;
}

function launchLabTotalFeeRate(ll: LaunchLabCurve): bigint {
  return BigInt(ll.protocolFeeRate + ll.platformFeeRate + ll.creatorFeeRate);
}

function fillLaunchLab(curve: LaunchCurve, ll: LaunchLabCurve, amount: bigint, buys: boolean): Fill | null {
  if (ll.curveType !== 0) return null;
  const feeRate = launchLabTotalFeeRate(ll);
  if (feeRate < 0n || feeRate >= LAUNCHLAB_FEE_DENOM) return null;

  const [virtualBase, virtualQuote, realBase, realQuote, totalBaseSell] = [
    BigInt(ll.virtualBase),
    BigInt(ll.virtualQuote),
    BigInt(ll.realBase),
    BigInt(ll.realQuote),
    BigInt(ll.totalBaseSell),
  ];
  const baseRes = virtualBase - realBase;
  const quoteRes = virtualQuote + realQuote;
  if (baseRes <= 0n || quoteRes <= 0n) return null;

  if (buys) {
    const remaining = totalBaseSell - realBase;
    if (remaining <= 0n) return null;
    const vaultIn = landing(curve.quote, amount);
    if (vaultIn <= 0n) return null;
    const fee = up(vaultIn * feeRate, LAUNCHLAB_FEE_DENOM);
    let net = vaultIn - fee;
    if (net <= 0n) return null;

    let gross = (net * baseRes) / (quoteRes + net);
    let pays = amount;
    if (gross > remaining) {
      if (baseRes <= remaining) return null;
      gross = remaining;
      let exactNet = up(quoteRes * remaining, baseRes - remaining);
      if (exactNet === 0n) exactNet = 1n;
      const vaultRealIn = feeRate === 0n ? exactNet : up(exactNet * LAUNCHLAB_FEE_DENOM, LAUNCHLAB_FEE_DENOM - feeRate);
      pays = sending(curve.quote, vaultRealIn);
      if (pays > amount) return null;
      net = exactNet;
    }
    const out = landing(curve, gross);
    if (out <= 0n || out > U64_MAX) return null;
    const impact = drop(gross, (Number(net) * Number(baseRes)) / Number(quoteRes));
    return { out, pays, impact };
  }

  if (realBase <= 0n || realQuote <= 0n) return null;
  const vaultIn = landing(curve, amount);
  if (vaultIn <= 0n || vaultIn > realBase) return null;
  const gross = (vaultIn * quoteRes) / (baseRes + vaultIn);
  if (gross <= 0n || gross > realQuote) return null;
  const fee = up(gross * feeRate, LAUNCHLAB_FEE_DENOM);
  const vaultOut = gross - fee;
  if (vaultOut <= 0n) return null;
  const out = landing(curve.quote, vaultOut);
  if (out <= 0n || out > U64_MAX) return null;
  const impact = drop(gross, (Number(vaultIn) * Number(quoteRes)) / Number(baseRes));
  return { out, pays: amount, impact };
}

/** Exact port of Meteora DBC FeeRateLimiter::get_fee_numerator_from_included_fee_amount. */
export function dbcRateLimiterFeeNumerator(rl: DbcRateLimiter, inputAmount: bigint): bigint {
  const cliff = BigInt(rl.cliffFeeNumerator);
  const ref = BigInt(rl.referenceAmount);
  let baseFee: bigint;
  if (ref <= 0n || inputAmount <= ref || rl.feeIncrementBps <= 0) {
    baseFee = cliff;
  } else {
    const inc = (BigInt(rl.feeIncrementBps) * DBC_FEE_DENOM) / BPS_WHOLE;
    const maxIndex = (DBC_MAX_FEE - cliff) / inc;
    const diff = inputAmount - ref;
    const a = diff / ref;
    const b = diff % ref;
    let feeNumeratorSum: bigint;
    if (a < maxIndex) {
      const num1 = cliff + cliff * a + (inc * a * (a + 1n)) / 2n;
      const num2 = cliff + inc * (a + 1n);
      feeNumeratorSum = ref * num1 + b * num2;
    } else {
      const num1 = cliff + cliff * maxIndex + (inc * maxIndex * (maxIndex + 1n)) / 2n;
      const left = (a - maxIndex) * ref + b;
      feeNumeratorSum = ref * num1 + left * DBC_MAX_FEE;
    }
    const tradingFee = up(feeNumeratorSum, DBC_FEE_DENOM);
    baseFee = up(tradingFee * DBC_FEE_DENOM, inputAmount);
  }
  const total = baseFee + BigInt(rl.variableFeeNumerator);
  return total > DBC_MAX_FEE ? DBC_MAX_FEE : total;
}

function fillDbc(curve: LaunchCurve, dbc: DbcCurve, amount: bigint, buys: boolean): Fill | null {
  if (!dbc.points.length) return null;
  const inToken = buys ? curve.quote : curve;
  const outToken = buys ? curve : curve.quote;
  const excludedTransferIn = landing(inToken, amount);
  if (excludedTransferIn <= 0n || excludedTransferIn > U64_MAX) return null;

  const feeNum = buys && dbc.rateLimiter ? dbcRateLimiterFeeNumerator(dbc.rateLimiter, excludedTransferIn) : BigInt(dbc.feeNumerator);
  if (feeNum < 0n || feeNum >= DBC_FEE_DENOM) return null;

  const feesOnInput = dbc.collectFeeMode === 0 && buys;
  const actualIn = feesOnInput ? excludedTransferIn - up(excludedTransferIn * feeNum, DBC_FEE_DENOM) : excludedTransferIn;
  if (actualIn <= 0n) return null;

  let curP = BigInt(dbc.sqrtPrice);
  if (curP <= 0n) return null;
  const startP = BigInt(dbc.sqrtStartPrice);
  const stopP = BigInt(dbc.migrationSqrtPrice);
  const pts = dbc.points.map(([s, l]) => [BigInt(s), BigInt(l)] as const);

  let totalOut = 0n;
  let left = actualIn;

  if (buys) {
    if (curP >= stopP) return null;
    for (const [sp, liq] of pts) {
      if (sp === 0n || liq === 0n) break;
      const refP = stopP < sp ? stopP : sp;
      if (refP > curP) {
        const maxIn = up(liq * (refP - curP), Q128);
        if (left < maxIn) {
          const nextP = curP + ((left << 128n) / liq);
          const segOut = (liq * (nextP - curP)) / (curP * nextP);
          totalOut += segOut;
          curP = nextP;
          left = 0n;
          break;
        }
        const nextP = refP;
        const segOut = (liq * (nextP - curP)) / (curP * nextP);
        totalOut += segOut;
        curP = nextP;
        left -= maxIn;
        if (nextP === stopP) break;
      }
    }
    if (left !== 0n || totalOut <= 0n || totalOut > U64_MAX) return null;
    if (totalOut > BigInt(dbc.baseReserve)) return null;
  } else {
    for (let i = pts.length - 2; i >= 0; i--) {
      const [sp, liqI] = pts[i];
      const [, liqNext] = pts[i + 1];
      if (sp === 0n || liqI === 0n) continue;
      if (sp < curP) {
        if (liqNext === 0n) return null;
        const maxIn = up(liqNext * (curP - sp), sp * curP);
        if (left < maxIn) {
          const nextP = up(liqNext * curP, liqNext + left * curP);
          const segOut = (liqNext * (curP - nextP)) >> 128n;
          totalOut += segOut;
          curP = nextP;
          left = 0n;
          break;
        }
        const nextP = sp;
        const segOut = (liqNext * (curP - nextP)) >> 128n;
        totalOut += segOut;
        curP = nextP;
        left -= maxIn;
      }
    }
    if (left !== 0n) {
      const liq0 = pts[0]?.[1] ?? 0n;
      if (liq0 === 0n) return null;
      let nextP = up(liq0 * curP, liq0 + left * curP);
      if (nextP < startP) {
        nextP = startP;
        const used = up(liq0 * (curP - nextP), nextP * curP);
        left -= used;
      } else {
        left = 0n;
      }
      const segOut = (liq0 * (curP - nextP)) >> 128n;
      totalOut += segOut;
      curP = nextP;
    }
    if (left !== 0n || totalOut <= 0n || totalOut > U64_MAX) return null;
    if (totalOut > BigInt(dbc.quoteReserve)) return null;
  }

  const outputBeforeTax = feesOnInput ? totalOut : totalOut - up(totalOut * feeNum, DBC_FEE_DENOM);
  if (outputBeforeTax <= 0n) return null;
  const out = landing(outToken, outputBeforeTax);
  if (out <= 0n || out > U64_MAX) return null;

  const spot = (Number(dbc.sqrtPrice) / 2 ** 64) ** 2;
  const fair = buys ? (spot > 0 ? Number(actualIn) / spot : 0) : Number(actualIn) * spot;
  const impact = drop(totalOut, fair);
  return { out, pays: amount, impact };
}

/** What a swap on a LaunchLab or Meteora DBC curve brings. `buys`: quote -> base; `!buys`: base -> quote. */
export function fillLaunchCurve(curve: LaunchCurve, amount: bigint, buys: boolean): Fill | null {
  if (amount <= 0n || amount > U64_MAX) return null;
  if (curve.kind === "launchlab" && curve.launchlab) return fillLaunchLab(curve, curve.launchlab, amount, buys);
  if (curve.kind === "dbc" && curve.dbc) return fillDbc(curve, curve.dbc, amount, buys);
  return null;
}

/** Total fee rate of a swap on the curve, where 0.01 is one percent. */
export function launchCurveFee(curve: LaunchCurve, buys: boolean): number {
  if (curve.kind === "launchlab" && curve.launchlab) {
    const { protocolFeeRate, platformFeeRate, creatorFeeRate } = curve.launchlab;
    return (protocolFeeRate + platformFeeRate + creatorFeeRate) / Number(LAUNCHLAB_FEE_DENOM);
  }
  if (curve.kind === "dbc" && curve.dbc) {
    // For rate-limited buys, feeNumerator already holds the base cliff + dynamic volatility fee floor.
    void buys;
    return curve.dbc.feeNumerator / Number(DBC_FEE_DENOM);
  }
  return 0;
}
