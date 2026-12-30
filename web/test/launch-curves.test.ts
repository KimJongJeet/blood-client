import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_INSTRUCTIONS_PUBKEY, type TransactionInstruction } from "@solana/web3.js";
import { accountOf, TOKEN, TOKEN_2022, WSOL } from "../src/lib/amm.ts";
import type { Get, Raw } from "../src/lib/book.ts";
import {
  dbcRateLimiterFeeNumerator,
  fillLaunchCurve,
  LAUNCH_CURVE_NAME,
  type LaunchCurve,
  launchCurveFee,
} from "../src/lib/launch-curves.ts";
import {
  DBC_CONFIG_DISC,
  DBC_CONFIG_SIZE,
  DBC_POOL_DISC,
  DBC_POOL_SIZE,
  LAUNCHLAB_CONFIG_DISC,
  LAUNCHLAB_PLATFORM_DISC,
  LAUNCHLAB_POOL_DISC,
  LAUNCHLAB_POOL_SIZE,
  readLaunchCurve,
} from "../src/lib/launch-curves-read.ts";
import {
  DBC_AUTH,
  DBC_EVENTS,
  LAUNCH_CURVE_TAGS,
  LAUNCHLAB,
  LAUNCHLAB_AUTH,
  LAUNCHLAB_EVENTS,
  launchCurveCore,
  launchCurveSwap,
  launchLabCreatorFeeVault,
  launchLabPlatformFeeVault,
  METEORA_DBC,
} from "../src/lib/launch-curves-trade.ts";
import { curveOf, PUMP } from "../src/lib/pump-trade.ts";
import type { Find } from "../src/lib/venue-read.ts";

const USER = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

const discOf = (name: string) => createHash("sha256").update(name).digest("hex").slice(0, 16);

function writeU128LE(buf: Buffer, offset: number, value: bigint) {
  buf.writeBigUInt64LE(value & ((1n << 64n) - 1n), offset);
  buf.writeBigUInt64LE(value >> 64n, offset + 8);
}

function makeMintRaw(decimals: number, owner: PublicKey = TOKEN, transferFee?: { bps: number; max: bigint; epoch?: bigint }): Raw {
  const size = transferFee ? 278 : 82;
  const buf = Buffer.alloc(size);
  buf[44] = decimals;
  buf[45] = 1; // is_initialized
  if (transferFee) {
    // Token-2022 TLV header at 166: type = 1 (TransferFeeConfig), length = 108
    buf.writeUInt16LE(1, 166);
    buf.writeUInt16LE(108, 168);
    // Old & new transfer fees at 166 + 4 + 72 = 242 and +18 = 260
    const writeFee = (at: number, ep: bigint) => {
      buf.writeBigUInt64LE(ep, at);
      buf.writeBigUInt64LE(transferFee.max, at + 8);
      buf.writeUInt16LE(transferFee.bps, at + 16);
    };
    writeFee(242, 0n);
    writeFee(260, transferFee.epoch ?? 0n);
  }
  return { owner: owner.toBase58(), data: buf };
}

function makeClockRaw(slot: bigint, epoch: bigint, time: bigint): Raw {
  const buf = Buffer.alloc(40);
  buf.writeBigUInt64LE(slot, 0);
  buf.writeBigUInt64LE(epoch, 16);
  buf.writeBigUInt64LE(time, 32);
  return { owner: "Sysvar1111111111111111111111111111111111111", data: buf };
}

interface LaunchLabFixtureOpts {
  status?: number;
  curveType?: number;
  baseMint?: PublicKey;
  quoteMint?: PublicKey;
  baseOwner?: PublicKey;
  quoteOwner?: PublicKey;
  baseTax?: { bps: number; max: bigint };
  quoteTax?: { bps: number; max: bigint };
  virtualBase?: bigint;
  virtualQuote?: bigint;
  realBase?: bigint;
  realQuote?: bigint;
  totalBaseSell?: bigint;
  totalFundRaising?: bigint;
  protocolFeeRate?: bigint;
  platformFeeRate?: bigint;
  creatorFeeRate?: bigint;
  poolDisc?: string;
}

function makeLaunchLabChain(opts: LaunchLabFixtureOpts = {}) {
  const poolKey = PublicKey.unique();
  const configKey = PublicKey.unique();
  const platformKey = PublicKey.unique();
  const baseMint = opts.baseMint ?? PublicKey.unique();
  const quoteMint = opts.quoteMint ?? WSOL;
  const baseVault = PublicKey.unique();
  const quoteVault = PublicKey.unique();
  const creator = PublicKey.unique();

  const poolBuf = Buffer.alloc(LAUNCHLAB_POOL_SIZE);
  Buffer.from(opts.poolDisc ?? LAUNCHLAB_POOL_DISC, "hex").copy(poolBuf, 0);
  poolBuf[17] = opts.status ?? 0;
  poolBuf[18] = 6;
  poolBuf[19] = 9;
  poolBuf.writeBigUInt64LE(1_000_000_000_000_000n, 21);
  poolBuf.writeBigUInt64LE(opts.totalBaseSell ?? 793_100_000_000_000n, 29);
  poolBuf.writeBigUInt64LE(opts.virtualBase ?? 1_073_025_605_596_382n, 37);
  poolBuf.writeBigUInt64LE(opts.virtualQuote ?? 30_000_852_951n, 45);
  poolBuf.writeBigUInt64LE(opts.realBase ?? 73_920_965_545n, 53);
  poolBuf.writeBigUInt64LE(opts.realQuote ?? 2_066_921n, 61);
  poolBuf.writeBigUInt64LE(opts.totalFundRaising ?? 85_000_000_000n, 69);
  configKey.toBuffer().copy(poolBuf, 141);
  platformKey.toBuffer().copy(poolBuf, 173);
  baseMint.toBuffer().copy(poolBuf, 205);
  quoteMint.toBuffer().copy(poolBuf, 237);
  baseVault.toBuffer().copy(poolBuf, 269);
  quoteVault.toBuffer().copy(poolBuf, 301);
  creator.toBuffer().copy(poolBuf, 333);

  const configBuf = Buffer.alloc(371);
  Buffer.from(LAUNCHLAB_CONFIG_DISC, "hex").copy(configBuf, 0);
  configBuf[16] = opts.curveType ?? 0;
  configBuf.writeBigUInt64LE(opts.protocolFeeRate ?? 2_500n, 27);
  quoteMint.toBuffer().copy(configBuf, 83);

  const platformBuf = Buffer.alloc(944);
  Buffer.from(LAUNCHLAB_PLATFORM_DISC, "hex").copy(platformBuf, 0);
  platformBuf.writeBigUInt64LE(opts.platformFeeRate ?? 12_500n, 104);
  platformBuf.writeBigUInt64LE(opts.creatorFeeRate ?? 0n, 720);

  const accounts = new Map<string, Raw>([
    [poolKey.toBase58(), { owner: LAUNCHLAB.toBase58(), data: poolBuf }],
    [configKey.toBase58(), { owner: LAUNCHLAB.toBase58(), data: configBuf }],
    [platformKey.toBase58(), { owner: LAUNCHLAB.toBase58(), data: platformBuf }],
    [baseMint.toBase58(), makeMintRaw(6, opts.baseOwner ?? TOKEN, opts.baseTax)],
    [quoteMint.toBase58(), makeMintRaw(quoteMint.equals(WSOL) ? 9 : 6, opts.quoteOwner ?? TOKEN, opts.quoteTax)],
    [SYSVAR_CLOCK_PUBKEY.toBase58(), makeClockRaw(486_966_386n, 900n, 1_798_454_425n)],
  ]);

  const find: Find = async (program, size, keys, from, to) =>
    [...accounts.entries()]
      .filter(([, raw]) => raw.owner === program.toBase58() && raw.data.length === size)
      .filter(([, raw]) => keys.every(([at, key]) => key.equals(new PublicKey(raw.data.subarray(at, at + 32)))))
      .map(([addr, raw]) => ({ address: new PublicKey(addr), data: raw.data.subarray(from, to) }));

  const get: Get = async (keys) => keys.map((k) => accounts.get(k.toBase58()) ?? null);

  return { poolKey, configKey, platformKey, baseMint, quoteMint, baseVault, quoteVault, creator, find, get, accounts };
}

interface DbcFixtureOpts {
  baseMint?: PublicKey;
  quoteMint?: PublicKey;
  baseOwner?: PublicKey;
  baseTax?: { bps: number; max: bigint };
  baseReserve?: bigint;
  quoteReserve?: bigint;
  sqrtPrice?: bigint;
  sqrtStartPrice?: bigint;
  migrationSqrtPrice?: bigint;
  migrationQuoteThreshold?: bigint;
  activationPoint?: bigint;
  activationType?: number;
  clockSlot?: bigint;
  clockTime?: bigint;
  isMigrated?: number;
  migrationProgress?: number;
  cliffFee?: bigint;
  firstFactor?: number;
  secondFactor?: bigint;
  thirdFactor?: bigint;
  baseFeeMode?: number;
  collectFeeMode?: number;
  dynInit?: number;
  vfa?: bigint;
  varFeeControl?: number;
  binStep?: number;
  points?: [bigint, bigint][];
  poolDisc?: string;
  configDisc?: string;
}

function makeDbcChain(opts: DbcFixtureOpts = {}) {
  const poolKey = PublicKey.unique();
  const configKey = PublicKey.unique();
  const baseMint = opts.baseMint ?? PublicKey.unique();
  const quoteMint = opts.quoteMint ?? WSOL;
  const baseVault = PublicKey.unique();
  const quoteVault = PublicKey.unique();
  const creator = PublicKey.unique();

  const poolBuf = Buffer.alloc(DBC_POOL_SIZE);
  Buffer.from(opts.poolDisc ?? DBC_POOL_DISC, "hex").copy(poolBuf, 0);
  writeU128LE(poolBuf, 40, opts.vfa ?? 0n);
  configKey.toBuffer().copy(poolBuf, 72);
  creator.toBuffer().copy(poolBuf, 104);
  baseMint.toBuffer().copy(poolBuf, 136);
  baseVault.toBuffer().copy(poolBuf, 168);
  quoteVault.toBuffer().copy(poolBuf, 200);
  poolBuf.writeBigUInt64LE(opts.baseReserve ?? 995_000_000_000_000n, 232);
  poolBuf.writeBigUInt64LE(opts.quoteReserve ?? 199_694_597n, 240);
  writeU128LE(poolBuf, 280, opts.sqrtPrice ?? 116_831_408_498_675_518n);
  poolBuf.writeBigUInt64LE(opts.activationPoint ?? 1_776_369_751n, 296);
  poolBuf[304] = opts.baseOwner?.equals(TOKEN_2022) ? 1 : 0;
  poolBuf[305] = opts.isMigrated ?? 0;
  poolBuf[308] = opts.migrationProgress ?? 0;

  const configBuf = Buffer.alloc(DBC_CONFIG_SIZE);
  Buffer.from(opts.configDisc ?? DBC_CONFIG_DISC, "hex").copy(configBuf, 0);
  quoteMint.toBuffer().copy(configBuf, 8);
  configBuf.writeBigUInt64LE(opts.cliffFee ?? 20_000_000n, 104);
  configBuf.writeBigUInt64LE(opts.secondFactor ?? 0n, 112);
  configBuf.writeBigUInt64LE(opts.thirdFactor ?? 0n, 120);
  configBuf.writeUInt16LE(opts.firstFactor ?? 0, 128);
  configBuf[130] = opts.baseFeeMode ?? 0;
  configBuf[136] = opts.dynInit ?? 0;
  configBuf.writeUInt32LE(opts.varFeeControl ?? 0, 148);
  configBuf.writeUInt16LE(opts.binStep ?? 1, 152);
  configBuf[232] = opts.collectFeeMode ?? 0;
  configBuf[234] = opts.activationType ?? 1;
  configBuf[235] = 6;
  configBuf.writeBigUInt64LE(opts.migrationQuoteThreshold ?? 85_000_000_000n, 264);
  writeU128LE(configBuf, 280, opts.migrationSqrtPrice ?? 331_528_587_780_093_443n);
  writeU128LE(configBuf, 392, opts.sqrtStartPrice ?? 116_325_822_282_447_401n);
  const points: [bigint, bigint][] = opts.points ?? [
    [331_528_587_780_093_443n, 1_345_761_454_620_819_900_000_000_000_000_000n],
    [79_226_673_521_066_979_257_578_248_091n, 500_000_000_000_000_000_000_000_000_000_000n],
  ];
  points.forEach(([sp, liq], i) => {
    writeU128LE(configBuf, 408 + i * 32, sp);
    writeU128LE(configBuf, 408 + i * 32 + 16, liq);
  });

  const accounts = new Map<string, Raw>([
    [poolKey.toBase58(), { owner: METEORA_DBC.toBase58(), data: poolBuf }],
    [configKey.toBase58(), { owner: METEORA_DBC.toBase58(), data: configBuf }],
    [baseMint.toBase58(), makeMintRaw(6, opts.baseOwner ?? TOKEN, opts.baseTax)],
    [quoteMint.toBase58(), makeMintRaw(quoteMint.equals(WSOL) ? 9 : 6, TOKEN)],
    [SYSVAR_CLOCK_PUBKEY.toBase58(), makeClockRaw(opts.clockSlot ?? 486_966_387n, 900n, opts.clockTime ?? 1_798_454_426n)],
  ]);

  const find: Find = async (program, size, keys, from, to) =>
    [...accounts.entries()]
      .filter(([, raw]) => raw.owner === program.toBase58() && raw.data.length === size)
      .filter(([, raw]) => keys.every(([at, key]) => key.equals(new PublicKey(raw.data.subarray(at, at + 32)))))
      .map(([addr, raw]) => ({ address: new PublicKey(addr), data: raw.data.subarray(from, to) }));

  const get: Get = async (keys) => keys.map((k) => accounts.get(k.toBase58()) ?? null);

  return { poolKey, configKey, baseMint, quoteMint, baseVault, quoteVault, find, get, accounts };
}

const signersOf = (ixs: TransactionInstruction[]) => [
  ...new Set(ixs.flatMap(({ keys }) => keys.filter(({ isSigner }) => isSigner).map(({ pubkey }) => pubkey.toBase58()))),
];

test("Anchor discriminators and PDAs match official program specs", () => {
  assert.equal(LAUNCH_CURVE_TAGS.launchlab.buy[1], discOf("global:buy_exact_in"));
  assert.equal(LAUNCH_CURVE_TAGS.launchlab.sell[1], discOf("global:sell_exact_in"));
  assert.equal(LAUNCH_CURVE_TAGS.dbc.swap[1], discOf("global:swap"));

  assert.equal(LAUNCHLAB_POOL_DISC, discOf("account:PoolState"));
  assert.equal(LAUNCHLAB_CONFIG_DISC, discOf("account:GlobalConfig"));
  assert.equal(LAUNCHLAB_PLATFORM_DISC, discOf("account:PlatformConfig"));
  assert.equal(DBC_POOL_DISC, discOf("account:VirtualPool"));
  assert.equal(DBC_CONFIG_DISC, discOf("account:PoolConfig"));

  // Official constant pool_authority from Meteora DBC IDL.
  assert.equal(DBC_AUTH.toBase58(), "FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
  assert.deepEqual(LAUNCH_CURVE_NAME, { launchlab: "Raydium LaunchLab", dbc: "Meteora DBC" });
});

test("LaunchLab: decodes mainnet-equivalent state and reproduces exact simulated buy & sell outputs", async () => {
  // Exact parameters from live mainnet pool 114cttHr3d3LTZJhMFxmta14tXRtAyhC4e3i6ZJz17E (1.50% fee).
  const fixture = makeLaunchLabChain({
    virtualBase: 1_073_025_605_596_382n,
    virtualQuote: 30_000_852_951n,
    realBase: 73_920_965_545n,
    realQuote: 2_066_921n,
    totalBaseSell: 793_100_000_000_000n,
    protocolFeeRate: 2_500n,
    platformFeeRate: 12_500n,
    creatorFeeRate: 0n,
  });
  const curve = (await readLaunchCurve(fixture.baseMint, fixture.find, fixture.get))!;
  assert.ok(curve);
  assert.equal(curve.kind, "launchlab");
  assert.equal(curve.address, fixture.poolKey.toBase58());
  assert.equal(curve.newer, false);
  assert.equal(launchCurveFee(curve, true), 0.015);
  assert.equal(launchCurveFee(curve, false), 0.015);

  // Verified 0-diff against mainnet simulateTransaction for 0.01 SOL and 0.1 SOL buys.
  const buySmall = fillLaunchCurve(curve, 10_000_000n, true)!;
  assert.equal(buySmall.pays, 10_000_000n);
  assert.equal(buySmall.out, 352_135_912_102n);
  assert.ok(buySmall.impact > 0 && buySmall.impact < 0.01);

  const buyMed = fillLaunchCurve(curve, 100_000_000n, true)!;
  assert.equal(buyMed.pays, 100_000_000n);
  assert.equal(buyMed.out, 3_510_988_564_178n);

  // Post-buy sell of 80% of bought tokens (matches mainnet simulateTransaction diff=0).
  const postBuyCurve: LaunchCurve = {
    ...curve,
    launchlab: {
      ...curve.launchlab!,
      realBase: String(73_920_965_545n + buyMed.out),
      realQuote: String(2_066_921n + 98_500_000n),
    },
  };
  const sellAmt = (buyMed.out * 8n) / 10n;
  const sellFill = fillLaunchCurve(postBuyCurve, sellAmt, false)!;
  assert.equal(sellFill.pays, sellAmt);
  assert.equal(sellFill.out, 77_668_829n);
  assert.ok(sellFill.impact > 0 && sellFill.impact < 0.01);
});

test("LaunchLab: includes creator fee, caps buys exceeding totalBaseSell, and rejects invalid/migrated curves", async () => {
  // Creator fee check (matches mainnet pool 11ijau8XuufmPQqwG51K87nN17gziAvofc6iFtzCBzf: 0.25% + 0.75% + 0.05% = 1.05%).
  const withCreator = makeLaunchLabChain({
    realBase: 0n,
    realQuote: 13n,
    protocolFeeRate: 2_500n,
    platformFeeRate: 7_500n,
    creatorFeeRate: 500n,
  });
  const curve = (await readLaunchCurve(withCreator.baseMint, withCreator.find, withCreator.get))!;
  assert.equal(launchCurveFee(curve, true), 0.0105);
  assert.equal(fillLaunchCurve(curve, 10_000_000n, true)!.out, 353_792_860_481n);

  // Huge buy exceeding remaining totalBaseSell caps output to remaining and lowers pays < amount.
  const hugeBuy = 200_000_000_000n;
  const capped = fillLaunchCurve(curve, hugeBuy, true)!;
  assert.equal(capped.out, 793_100_000_000_000n);
  assert.ok(capped.pays > 0n && capped.pays < hugeBuy);

  // Verify launchCurveCore encodes capped pays as amountIn rather than uncapped amount.
  const [coreIx] = launchCurveCore(USER, { curve, buys: true, amount: hugeBuy, least: capped.out });
  assert.equal(coreIx.data.readBigUInt64LE(8), capped.pays);
  assert.equal(coreIx.data.readBigUInt64LE(16), capped.out);

  // Selling more than realBase or zero returns null.
  assert.equal(fillLaunchCurve(curve, 1n, false), null);
  assert.equal(fillLaunchCurve(curve, 0n, true), null);

  // Migrated (status = 1, 2) and non-constant-product (curveType = 1, 2) must return null.
  const migrated = makeLaunchLabChain({ status: 2 });
  assert.equal(await readLaunchCurve(migrated.baseMint, migrated.find, migrated.get), null);

  const pendingMig = makeLaunchLabChain({ status: 1 });
  assert.equal(await readLaunchCurve(pendingMig.baseMint, pendingMig.find, pendingMig.get), null);

  const fixedCurve = makeLaunchLabChain({ curveType: 1 });
  assert.equal(await readLaunchCurve(fixedCurve.baseMint, fixedCurve.find, fixedCurve.get), null);

  const linearCurve = makeLaunchLabChain({ curveType: 2 });
  assert.equal(await readLaunchCurve(linearCurve.baseMint, linearCurve.find, linearCurve.get), null);
});

test("LaunchLab: Token-2022 transfer fee rounds input and output conservatively", async () => {
  const taxed = makeLaunchLabChain({
    baseOwner: TOKEN_2022,
    baseTax: { bps: 500, max: 10n ** 15n }, // 5% transfer fee on base token
  });
  const curve = (await readLaunchCurve(taxed.baseMint, taxed.find, taxed.get))!;
  assert.equal(curve.newer, true);
  assert.deepEqual(curve.tax, { rate: 500, most: String(10n ** 15n) });

  const untaxed = makeLaunchLabChain({ baseOwner: TOKEN });
  const plain = (await readLaunchCurve(untaxed.baseMint, untaxed.find, untaxed.get))!;
  const taxedBuy = fillLaunchCurve(curve, 10_000_000n, true)!;
  const plainBuy = fillLaunchCurve(plain, 10_000_000n, true)!;
  // Buyer receives 95% of gross base tokens after 5% Token-2022 transfer tax.
  assert.equal(taxedBuy.out, plainBuy.out - (plainBuy.out * 500n + 9_999n) / 10_000n);
});

test("Meteora DBC: reproduces exact mainnet-verified 10 SOL buy & multi-segment curve/fee modes", async () => {
  // Exact parameters from live mainnet pool 11CaUmLDo1AA2496FVGduEUqzPWMuvy1KkPs224c8xM (2.0% fee).
  const mainnetDbc = makeDbcChain({
    baseReserve: 999_999_999_995_813_414n,
    quoteReserve: 23n,
    sqrtPrice: 2_671_626_397_619_306n,
    sqrtStartPrice: 2_671_626_397_608_568n,
    migrationSqrtPrice: 13_043_817_825_332_782n,
    migrationQuoteThreshold: 85_000_000_000n,
    activationType: 0,
    activationPoint: 355_507_130n,
    clockSlot: 486_966_386n,
    cliffFee: 20_000_000n,
    collectFeeMode: 0,
    points: [
      [13_043_817_825_332_782n, 2_788_610_429_129_541_236_056_211_485_014_957n],
      [79_226_673_521_066_979_257_578_248_091n, 3_564_887_827_891_610_725_676_111_386n],
    ],
  });
  const liveCurve = (await readLaunchCurve(mainnetDbc.baseMint, mainnetDbc.find, mainnetDbc.get))!;
  assert.equal(liveCurve.kind, "dbc");
  assert.equal(launchCurveFee(liveCurve, true), 0.02);
  // Verified 0-diff against mainnet simulateTransaction for 0.01 SOL and 10 SOL buys.
  assert.equal(fillLaunchCurve(liveCurve, 10_000_000n, true)!.out, 467_003_049_759_455n);
  const bigBuy = fillLaunchCurve(liveCurve, 10_000_000_000n, true)!;
  assert.equal(bigBuy.out, 322_746_710_236_938_223n);
  assert.equal(bigBuy.pays, 10_000_000_000n);
  assert.ok(bigBuy.impact > 0 && bigBuy.impact < 1);

  // Multi-segment curve with dynamic volatility fee + linear fee scheduler (99% cliff -> 2% min after 20 periods + 0.4% dynamic).
  const startP = 2_000_000_000_000_000n;
  const midP = 5_000_000_000_000_000n;
  const endP = 15_000_000_000_000_000n;
  const liq1 = 1_000_000_000_000_000_000_000_000_000_000_000n; // 1e33
  const liq2 = 2_000_000_000_000_000_000_000_000_000_000_000n; // 2e33

  const dynFixture = makeDbcChain({
    sqrtStartPrice: startP,
    sqrtPrice: 3_000_000_000_000_000n,
    migrationSqrtPrice: endP,
    baseReserve: 1_000_000_000_000_000_000n,
    quoteReserve: 10_000_000_000n,
    cliffFee: 990_000_000n,
    firstFactor: 20,
    secondFactor: 1n,
    thirdFactor: 48_500_000n,
    baseFeeMode: 0,
    dynInit: 1,
    vfa: 2_000_000n,
    varFeeControl: 100_000,
    binStep: 1,
    collectFeeMode: 0,
    points: [
      [midP, liq1],
      [endP, liq2],
    ],
  });
  const dynCurve = (await readLaunchCurve(dynFixture.baseMint, dynFixture.find, dynFixture.get))!;
  assert.equal(dynCurve.kind, "dbc");
  // Base fee = 990M - 20 * 48.5M = 20M (2.0%), dynamic = (2_000_000^2 * 100_000) / 1e11 = 4_000_000 (0.4%) => 2.4%
  assert.equal(dynCurve.dbc!.feeNumerator, 24_000_000);
  assert.equal(launchCurveFee(dynCurve, true), 0.024);

  // Buy crossing segment boundary (midP) and sell below current price.
  const buy = fillLaunchCurve(dynCurve, 15_000_000_000n, true)!;
  assert.ok(buy.out > 0n);
  assert.equal(buy.pays, 15_000_000_000n);
  assert.ok(buy.impact > 0 && buy.impact < 1);

  const sell = fillLaunchCurve(dynCurve, 100_000_000_000_000n, false)!;
  assert.ok(sell.out > 0n);
  assert.equal(sell.pays, 100_000_000_000_000n);

  // Exponential fee scheduler (baseFeeMode = 1): cliff = 50% (500M), reduction = 1000 bps (10%), 2 periods -> 50% * 0.9^2 = 40.5%
  const expFixture = makeDbcChain({
    cliffFee: 500_000_000n,
    firstFactor: 5,
    secondFactor: 10n,
    thirdFactor: 1_000n,
    baseFeeMode: 1,
    activationPoint: 1_000n,
    clockTime: 1_025n, // 2 elapsed periods
    activationType: 1,
  });
  const expCurve = (await readLaunchCurve(expFixture.baseMint, expFixture.find, expFixture.get))!;
  assert.ok(expCurve.dbc!.feeNumerator <= 405_000_000 && expCurve.dbc!.feeNumerator >= 404_999_990);

  // OutputToken fee mode (collectFeeMode = 1): fee is deducted from base output on buy instead of quote input.
  const outFeeFixture = makeDbcChain({
    collectFeeMode: 1,
    cliffFee: 20_000_000n, // 2%
  });
  const quoteFeeFixture = makeDbcChain({
    collectFeeMode: 0,
    cliffFee: 20_000_000n, // 2%
  });
  const [outFeeCurve, quoteFeeCurve] = [
    (await readLaunchCurve(outFeeFixture.baseMint, outFeeFixture.find, outFeeFixture.get))!,
    (await readLaunchCurve(quoteFeeFixture.baseMint, quoteFeeFixture.find, quoteFeeFixture.get))!,
  ];
  const buyOutFee = fillLaunchCurve(outFeeCurve, 1_000_000_000n, true)!;
  const buyQuoteFee = fillLaunchCurve(quoteFeeCurve, 1_000_000_000n, true)!;
  assert.ok(buyOutFee.out > 0n && buyQuoteFee.out > 0n && buyOutFee.out < buyQuoteFee.out);
});

test("Meteora DBC: guards active RateLimiter in readLaunchCurve, accepts expired RateLimiter, and computes tiered rate-limiter math", async () => {
  // Active deprecated RateLimiter window returns null from readLaunchCurve (unverified active window guard).
  const activeRlFixture = makeDbcChain({
    baseFeeMode: 2,
    collectFeeMode: 0,
    cliffFee: 10_000_000n,
    firstFactor: 100,
    secondFactor: 600n,
    thirdFactor: 1_000_000_000n,
    activationType: 1,
    activationPoint: 1_000n,
    clockTime: 1_100n,
  });
  assert.equal(await readLaunchCurve(activeRlFixture.baseMint, activeRlFixture.find, activeRlFixture.get), null);

  // Pure tiered rate-limiter fee formula & sysvar attachment when rateLimiter state is explicitly populated.
  const rl = { cliffFeeNumerator: 10_000_000, feeIncrementBps: 100, referenceAmount: "1000000000", variableFeeNumerator: 0 };
  assert.equal(dbcRateLimiterFeeNumerator(rl, 1_000_000_000n), 10_000_000n);
  assert.equal(dbcRateLimiterFeeNumerator(rl, 2_000_000_000n), 15_000_000n);

  // Expired rate limiter window emits cleanly with flat cliff fee and needs no sysvar.
  const expiredFixture = makeDbcChain({
    baseFeeMode: 2,
    cliffFee: 10_000_000n,
    firstFactor: 100,
    secondFactor: 600n,
    thirdFactor: 1_000_000_000n,
    activationType: 1,
    activationPoint: 1_000n,
    clockTime: 2_000n,
  });
  const expiredCurve = (await readLaunchCurve(expiredFixture.baseMint, expiredFixture.find, expiredFixture.get))!;
  assert.equal(expiredCurve.dbc!.rateLimiter, null);
  assert.equal(expiredCurve.dbc!.feeNumerator, 10_000_000);
  assert.equal(launchCurveCore(USER, { curve: expiredCurve, buys: true, amount: 1_000_000_000n, least: 1n })[0].keys.length, 15);

  // When rateLimiter is present on a curve, buy appends SYSVAR_INSTRUCTIONS_PUBKEY (16 keys) while sell stays 15 keys.
  const withRlCurve: LaunchCurve = { ...expiredCurve, dbc: { ...expiredCurve.dbc!, rateLimiter: rl } };
  const [buyIx] = launchCurveCore(USER, { curve: withRlCurve, buys: true, amount: 1_000_000_000n, least: 1n });
  assert.equal(buyIx.keys.length, 16);
  assert.ok(buyIx.keys[15].pubkey.equals(SYSVAR_INSTRUCTIONS_PUBKEY));
  assert.equal(launchCurveCore(USER, { curve: withRlCurve, buys: false, amount: 1_000_000n, least: 1n })[0].keys.length, 15);
});

test("an account that nobody can read is not the same as one that is not there", async () => {
  for (const chain of [makeLaunchLabChain(), makeDbcChain(), makeDbcChain({ quoteMint: USDC })]) {
    const { baseMint, find, get, accounts } = chain;
    const lacking = (lost: string, as: null | undefined): Get => async (keys, still) =>
      (await get(keys, still)).map((raw, i) => (keys[i].toBase58() === lost ? as : raw));
    assert.ok(await readLaunchCurve(baseMint, find, get));
    for (const lost of accounts.keys()) {
      await assert.rejects(readLaunchCurve(baseMint, find, lacking(lost, undefined)), { message: "The accounts cannot be read right now" });
    }
    assert.equal(await readLaunchCurve(baseMint, find, lacking(chain.poolKey.toBase58(), null)), null);
  }
});

test("a program that cannot be asked does not hide the curve of the other one, but then nobody can say that there is none", async () => {
  for (const chain of [makeLaunchLabChain(), makeDbcChain()]) {
    const [mine, other] = chain.accounts.get(chain.poolKey.toBase58())!.owner === METEORA_DBC.toBase58() ? [METEORA_DBC, LAUNCHLAB] : [LAUNCHLAB, METEORA_DBC];
    const without = (gone: PublicKey): Find => async (program, ...rest) => {
      if (program.equals(gone)) throw new Error("no answer");
      return chain.find(program, ...rest);
    };
    await assert.rejects(readLaunchCurve(chain.baseMint, without(mine), chain.get), /no answer/);
    assert.ok(await readLaunchCurve(chain.baseMint, without(other), chain.get));
  }
});

test("a coin of pump.fun has no other curve, and nobody looks for one", async () => {
  const mint = PublicKey.unique();
  const find: Find = async () => assert.fail("asked for its curve");
  const get: Get = async (keys) => keys.map((key) => (key.equals(curveOf(mint)) ? { owner: PUMP.toBase58(), data: Buffer.alloc(151) } : null));
  assert.equal(await readLaunchCurve(mint, find, get), null);
});

test("only the pool and the clock of a launch curve have to be read as they are right now", async () => {
  for (const chain of [makeLaunchLabChain(), makeDbcChain(), makeDbcChain({ quoteMint: USDC })]) {
    const now = new Set<string>();
    const get: Get = async (keys, still = []) => {
      const calm = still.map((key) => key.toBase58());
      for (const key of keys) if (!calm.includes(key.toBase58())) now.add(key.toBase58());
      return chain.get(keys);
    };
    assert.ok(await readLaunchCurve(chain.baseMint, chain.find, get));
    assert.deepEqual([...now].sort(), [chain.poolKey.toBase58(), SYSVAR_CLOCK_PUBKEY.toBase58()].sort());
  }
});

test("Meteora DBC: guards migrated, TransferHookPool, pre-activation, and out-of-liquidity swaps", async () => {
  // Migrated pool
  const migrated = makeDbcChain({ isMigrated: 1 });
  assert.equal(await readLaunchCurve(migrated.baseMint, migrated.find, migrated.get), null);

  // Post-bonding progress
  const postBonding = makeDbcChain({ migrationProgress: 1 });
  assert.equal(await readLaunchCurve(postBonding.baseMint, postBonding.find, postBonding.get), null);

  // TransferHookPool discriminator (must be rejected!)
  const hookPool = makeDbcChain({ poolDisc: discOf("account:TransferHookPool") });
  assert.equal(await readLaunchCurve(hookPool.baseMint, hookPool.find, hookPool.get), null);

  // Reached migration quote threshold
  const full = makeDbcChain({ quoteReserve: 85_000_000_000n, migrationQuoteThreshold: 85_000_000_000n });
  assert.equal(await readLaunchCurve(full.baseMint, full.find, full.get), null);

  // Not yet activated
  const future = makeDbcChain({ activationType: 1, activationPoint: 2_000_000_000n, clockTime: 1_798_454_426n });
  assert.equal(await readLaunchCurve(future.baseMint, future.find, future.get), null);

  // Huge buy crossing past migrationSqrtPrice returns null (ExactIn rejects partial fills).
  const normal = makeDbcChain();
  const curve = (await readLaunchCurve(normal.baseMint, normal.find, normal.get))!;
  assert.equal(fillLaunchCurve(curve, 10_000_000_000_000n, true), null);
  // Huge sell exceeding quoteReserve returns null.
  assert.equal(fillLaunchCurve(curve, 1_000_000_000_000_000n, false), null);
});

test("Instruction assembly: LaunchLab and DBC keys, data, wrap/unwrap, and non-WSOL quote handling", async () => {
  // 1. LaunchLab WSOL buy & sell
  const llFixture = makeLaunchLabChain({ baseOwner: TOKEN_2022 });
  const llCurve = (await readLaunchCurve(llFixture.baseMint, llFixture.find, llFixture.get))!;

  const llBuySwap = launchCurveSwap(USER, { curve: llCurve, buys: true, amount: 50_000_000n, least: 123_456n });
  assert.deepEqual(signersOf(llBuySwap), [USER.toBase58()]);
  // wrap = [makeWsolAta, transfer, syncNative], makeBaseAta, core, unwrap => 6 instructions
  assert.equal(llBuySwap.length, 6);
  const llBuyCore = llBuySwap[4];
  assert.ok(llBuyCore.programId.equals(LAUNCHLAB));
  assert.equal(llBuyCore.keys.length, 18);
  assert.ok(llBuyCore.keys[0].pubkey.equals(USER) && llBuyCore.keys[0].isSigner && llBuyCore.keys[0].isWritable);
  assert.ok(llBuyCore.keys[1].pubkey.equals(LAUNCHLAB_AUTH));
  assert.ok(llBuyCore.keys[4].pubkey.equals(llFixture.poolKey) && llBuyCore.keys[4].isWritable);
  assert.ok(llBuyCore.keys[11].pubkey.equals(TOKEN_2022));
  assert.ok(llBuyCore.keys[12].pubkey.equals(TOKEN));
  assert.ok(llBuyCore.keys[13].pubkey.equals(LAUNCHLAB_EVENTS));
  assert.ok(llBuyCore.keys[15].pubkey.equals(SystemProgram.programId));
  assert.ok(llBuyCore.keys[16].pubkey.equals(launchLabPlatformFeeVault(llFixture.platformKey, WSOL)) && llBuyCore.keys[16].isWritable);
  assert.ok(llBuyCore.keys[17].pubkey.equals(launchLabCreatorFeeVault(llFixture.creator, WSOL)) && llBuyCore.keys[17].isWritable);
  assert.equal(llBuyCore.data.length, 32);
  assert.equal(llBuyCore.data.subarray(0, 8).toString("hex"), LAUNCH_CURVE_TAGS.launchlab.buy[1]);
  assert.equal(llBuyCore.data.readBigUInt64LE(8), 50_000_000n);
  assert.equal(llBuyCore.data.readBigUInt64LE(16), 123_456n);
  assert.equal(llBuyCore.data.readBigUInt64LE(24), 0n);

  const llSellSwap = launchCurveSwap(USER, { curve: llCurve, buys: false, amount: 999n, least: 10n });
  // makeWsolAta, sell_exact_in, unwrap => 3 instructions
  assert.equal(llSellSwap.length, 3);
  assert.equal(llSellSwap[1].data.subarray(0, 8).toString("hex"), LAUNCH_CURVE_TAGS.launchlab.sell[1]);

  // 2. LaunchLab non-WSOL quote (USDC): no wrap/unwrap!
  const usdcFixture = makeLaunchLabChain({ quoteMint: USDC });
  const usdcCurve = (await readLaunchCurve(usdcFixture.baseMint, usdcFixture.find, usdcFixture.get))!;
  assert.equal(usdcCurve.quote.mint, USDC.toBase58());
  const usdcBuy = launchCurveSwap(USER, { curve: usdcCurve, buys: true, amount: 5_000_000n, least: 1n });
  // Only makeBaseAta + core
  assert.equal(usdcBuy.length, 2);
  assert.ok(usdcBuy[1].programId.equals(LAUNCHLAB));

  // 3. Meteora DBC WSOL buy & sell
  const dbcFixture = makeDbcChain({ baseOwner: TOKEN_2022 });
  const dbcCurve = (await readLaunchCurve(dbcFixture.baseMint, dbcFixture.find, dbcFixture.get))!;

  const dbcBuySwap = launchCurveSwap(USER, { curve: dbcCurve, buys: true, amount: 25_000_000n, least: 777n });
  assert.deepEqual(signersOf(dbcBuySwap), [USER.toBase58()]);
  assert.equal(dbcBuySwap.length, 6);
  const dbcBuyCore = dbcBuySwap[4];
  assert.ok(dbcBuyCore.programId.equals(METEORA_DBC));
  assert.equal(dbcBuyCore.keys.length, 15);
  assert.ok(dbcBuyCore.keys[0].pubkey.equals(DBC_AUTH));
  assert.ok(dbcBuyCore.keys[1].pubkey.equals(dbcFixture.configKey));
  assert.ok(dbcBuyCore.keys[2].pubkey.equals(dbcFixture.poolKey) && dbcBuyCore.keys[2].isWritable);
  // On buy: input = user WSOL ATA, output = user base ATA
  assert.ok(dbcBuyCore.keys[3].pubkey.equals(accountOf(USER, { mint: WSOL, program: TOKEN })));
  assert.ok(dbcBuyCore.keys[4].pubkey.equals(accountOf(USER, { mint: dbcFixture.baseMint, program: TOKEN_2022 })));
  assert.ok(dbcBuyCore.keys[9].pubkey.equals(USER) && dbcBuyCore.keys[9].isSigner && !dbcBuyCore.keys[9].isWritable);
  assert.ok(dbcBuyCore.keys[10].pubkey.equals(TOKEN_2022));
  assert.ok(dbcBuyCore.keys[11].pubkey.equals(TOKEN));
  assert.ok(dbcBuyCore.keys[12].pubkey.equals(METEORA_DBC));
  assert.ok(dbcBuyCore.keys[13].pubkey.equals(DBC_EVENTS));
  assert.ok(dbcBuyCore.keys[14].pubkey.equals(METEORA_DBC));
  assert.equal(dbcBuyCore.data.length, 24);
  assert.equal(dbcBuyCore.data.subarray(0, 8).toString("hex"), LAUNCH_CURVE_TAGS.dbc.swap[1]);
  assert.equal(dbcBuyCore.data.readBigUInt64LE(8), 25_000_000n);
  assert.equal(dbcBuyCore.data.readBigUInt64LE(16), 777n);

  // On sell: input = user base ATA, output = user WSOL ATA
  const [dbcSellCore] = launchCurveCore(USER, { curve: dbcCurve, buys: false, amount: 500n, least: 5n });
  assert.ok(dbcSellCore.keys[3].pubkey.equals(accountOf(USER, { mint: dbcFixture.baseMint, program: TOKEN_2022 })));
  assert.ok(dbcSellCore.keys[4].pubkey.equals(accountOf(USER, { mint: WSOL, program: TOKEN })));

  // Non-WSOL DBC quote (USDC) triggers second get for quote mint and skips WSOL wrap/unwrap.
  const dbcUsdcFixture = makeDbcChain({ quoteMint: USDC });
  const dbcUsdcCurve = (await readLaunchCurve(dbcUsdcFixture.baseMint, dbcUsdcFixture.find, dbcUsdcFixture.get))!;
  assert.equal(dbcUsdcCurve.quote.mint, USDC.toBase58());
  assert.equal(launchCurveSwap(USER, { curve: dbcUsdcCurve, buys: true, amount: 1_000_000n, least: 1n }).length, 2);

  // Unknown mint returns null
  assert.equal(await readLaunchCurve(PublicKey.unique(), dbcFixture.find, dbcFixture.get), null);
});
