import { type AccountMeta, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import { accountOf, makeAccount, type MintOf, TOKEN, TOKEN_2022, unwrap, WSOL, wrap } from "./amm.ts";
import { fillLaunchCurve, type LaunchCurve } from "./launch-curves.ts";

// Instruction builders for Raydium LaunchLab and Meteora Dynamic Bonding Curve (DBC) swaps.

export const LAUNCHLAB = new PublicKey("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj");
export const METEORA_DBC = new PublicKey("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN");

const pda = (program: PublicKey, ...seeds: (string | PublicKey)[]) =>
  PublicKey.findProgramAddressSync(
    seeds.map((seed) => (typeof seed === "string" ? Buffer.from(seed) : seed.toBuffer())),
    program,
  )[0];

export const LAUNCHLAB_AUTH = pda(LAUNCHLAB, "vault_auth_seed");
export const LAUNCHLAB_EVENTS = pda(LAUNCHLAB, "__event_authority");
export const DBC_AUTH = pda(METEORA_DBC, "pool_authority");
export const DBC_EVENTS = pda(METEORA_DBC, "__event_authority");

export const launchLabPlatformFeeVault = (platform: PublicKey, quoteMint: PublicKey) =>
  pda(LAUNCHLAB, "platform_fee_vault_seed", platform, quoteMint);

export const launchLabCreatorFeeVault = (creator: PublicKey, quoteMint: PublicKey) =>
  pda(LAUNCHLAB, "creator_fee_vault_seed", creator, quoteMint);

/** Instruction names and 8-byte Anchor discriminators. */
export const LAUNCH_CURVE_TAGS = {
  launchlab: {
    buy: ["buy_exact_in", "faea0d7bd59c13ec"],
    sell: ["sell_exact_in", "9527de9bd37c981a"],
  },
  dbc: {
    swap: ["swap", "f8c69e91e17587c8"],
  },
} as const;

const read = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const write = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const sign = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: false });
const pay = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: true });

function encodeU64s(tag: string, ...values: bigint[]): Buffer {
  const bytes = Buffer.concat([Buffer.from(tag, "hex"), Buffer.alloc(values.length * 8)]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  values.forEach((value, i) => view.setBigUint64(8 + i * 8, value, true));
  return bytes;
}

export interface LaunchCurveOrder {
  curve: LaunchCurve;
  /** True for quote -> base (buy), false for base -> quote (sell). */
  buys: boolean;
  amount: bigint;
  least: bigint;
}

function tokenOf(token: { mint: string; newer: boolean }): MintOf {
  return { mint: new PublicKey(token.mint), program: token.newer ? TOKEN_2022 : TOKEN };
}

/** Core program swap instruction(s) only, assuming user input/output token accounts already exist and are funded. */
export function launchCurveCore(user: PublicKey, { curve, buys, amount, least }: LaunchCurveOrder): TransactionInstruction[] {
  const base = tokenOf(curve);
  const quote = tokenOf(curve.quote);
  const pool = new PublicKey(curve.address);
  const baseVault = new PublicKey(curve.baseVault);
  const quoteVault = new PublicKey(curve.quoteVault);
  const userBase = accountOf(user, base);
  const userQuote = accountOf(user, quote);

  if (curve.kind === "launchlab") {
    const ll = curve.launchlab;
    if (!ll) throw new Error("Missing LaunchLab curve parameters.");
    const config = new PublicKey(ll.config);
    const platform = new PublicKey(ll.platform);
    const creator = new PublicKey(ll.creator);
    const tag = buys ? LAUNCH_CURVE_TAGS.launchlab.buy[1] : LAUNCH_CURVE_TAGS.launchlab.sell[1];
    // Cap buy amountIn to the curve's maximum fillable quote if the order exceeds the remaining tokens on the curve.
    const fill = buys ? fillLaunchCurve(curve, amount, true) : null;
    const effectiveIn = fill && fill.pays < amount ? fill.pays : amount;
    return [
      new TransactionInstruction({
        programId: LAUNCHLAB,
        keys: [
          pay(user),
          read(LAUNCHLAB_AUTH),
          read(config),
          read(platform),
          write(pool),
          write(userBase),
          write(userQuote),
          write(baseVault),
          write(quoteVault),
          read(base.mint),
          read(quote.mint),
          read(base.program),
          read(quote.program),
          read(LAUNCHLAB_EVENTS),
          read(LAUNCHLAB),
          read(SystemProgram.programId),
          write(launchLabPlatformFeeVault(platform, quote.mint)),
          write(launchLabCreatorFeeVault(creator, quote.mint)),
        ],
        data: encodeU64s(tag, effectiveIn, least, 0n),
      }),
    ];
  }

  const dbc = curve.dbc;
  if (!dbc) throw new Error("Missing Meteora DBC curve parameters.");
  const config = new PublicKey(dbc.config);
  const [inputAccount, outputAccount] = buys ? [userQuote, userBase] : [userBase, userQuote];
  const keys: AccountMeta[] = [
    read(DBC_AUTH),
    read(config),
    write(pool),
    write(inputAccount),
    write(outputAccount),
    write(baseVault),
    write(quoteVault),
    read(base.mint),
    read(quote.mint),
    sign(user),
    read(base.program),
    read(quote.program),
    // No referral token account: Anchor optional account is encoded as the program's own ID.
    read(METEORA_DBC),
    read(DBC_EVENTS),
    read(METEORA_DBC),
  ];
  // Active rate-limited buys require the Instructions sysvar to validate single-swap enforcement.
  if (buys && dbc.rateLimiter) keys.push(read(SYSVAR_INSTRUCTIONS_PUBKEY));

  return [
    new TransactionInstruction({
      programId: METEORA_DBC,
      keys,
      data: encodeU64s(LAUNCH_CURVE_TAGS.dbc.swap[1], amount, least),
    }),
  ];
}

/** Full standalone swap transaction instructions, including WSOL wrapping, ATA creation, core swap, and WSOL unwrapping. */
export function launchCurveSwap(user: PublicKey, order: LaunchCurveOrder): TransactionInstruction[] {
  const { curve, buys, amount } = order;
  const base = tokenOf(curve);
  const quote = tokenOf(curve.quote);
  const [into, outOf] = buys ? [quote, base] : [base, quote];
  const fill = buys && curve.kind === "launchlab" ? fillLaunchCurve(curve, amount, true) : null;
  const wrapAmount = fill && fill.pays < amount ? fill.pays : amount;
  return [
    ...(into.mint.equals(WSOL) ? wrap(user, wrapAmount) : []),
    makeAccount(user, user, outOf),
    ...launchCurveCore(user, order),
    ...(into.mint.equals(WSOL) || outOf.mint.equals(WSOL) ? [unwrap(user)] : []),
  ];
}
