import type { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { ask, Said, sleep, Unsaid } from "./ask.ts";
import { base58 } from "./base58.ts";
import { BLOOD_DIRECT_RPC_URL, getBloodStateSnapshot } from "./blood-socket.ts";
import { atNode } from "./door.ts";
import { JITO_TIP_ACCOUNTS } from "./jito.ts";
import { follow, type Given, type Journey, lookAt, PATIENCE_MS, Untold } from "./journey.ts";
import { pickJitoTipAccount } from "./mev-shield.ts";
import { clampPriorityFee, DEFAULT_PRIORITY_FEE_UL } from "./priority-fee-read.ts";
import type { Quote } from "./quote.ts";
import { buildWsSubscribe, DEFAULT_WS_URL, LOCAL_WS_URL, parseWsNotification } from "./stream-read.ts";
import { SOL_MINT, type Token, USDC_MINT } from "./token.ts";
import { CLOSED } from "./why.ts";

// Everything a visitor signs: built here, signed in the wallet, and followed on its way to the chain until it is done.
// The Solana library is loaded with the first signature, not with the page.

/**
 * Where a transaction is on its way. `step` counts from 0 when there is more than one to sign. It is "sending" as long as its
 * result is open, in a block or not, and "unknown" once time is up. That is neither of the two ends: whoever shows it says
 * where to look it up, and goes on asking with `askOn`.
 */
export type Stage =
  | { at: "signing"; step: number; steps: number }
  | { at: "sending"; step: number; steps: number; journey: Journey }
  | Unknown
  | { at: "done"; journey: Journey }
  | { at: "failed"; why: string };
export interface Unknown {
  at: "unknown";
  step: number;
  steps: number;
  journey: Journey;
}

type Tell = (stage: Stage) => void;
type Signer = "active" | "external" | "instant";

export interface SwapOptions {
  /** Priority fee in microLamports per compute unit (clamped 1_000..15_000_000). */
  priorityFeeMicroLamports?: number;
  /** Route transaction privately through Jito MEV Shield (`bundleOnly: true`) with an embedded tip instruction. */
  mevShield?: boolean;
  /** Jito tip amount in lamports (used when `mevShield` is true). */
  jitoTipLamports?: number;
  /** Run 0-RPC local sBPF dry-run before broadcasting so doomed swaps do not burn gas or Jito tips. */
  dryRun?: boolean;
  /** Whether the wallet signs transactions of version 1, which may be three times as long. */
  long?: boolean;
}

/** The active wallet does not sign transactions as long as this one, and there is no way in shorter ones. The site's own wallet
 *  does: `openWalletDialog("instant")` leads there. */
export class OtherWallet extends Said {
  constructor(name: string) {
    super(`${name} cannot sign this one yet. Use the Blood Instant Wallet.`);
  }
}

/** Room for the checks that a wallet puts in front of a transaction, what nearly every swap may use together with that, and
 *  what the chain allows at the most. */
const [ROOM, UNITS, MOST_UNITS] = [200_000, 400_000, 1_400_000];
/** Fallback priority fee in microLamports/CU when the live oracle is not yet available (0.00004 SOL per 400k CU). */
const TIP = DEFAULT_PRIORITY_FEE_UL;
/** Safety ceiling on the one-shot signature WebSocket lifetime so it can never outlive `follow()`. */
const WS_MAX_LIFE_MS = PATIENCE_MS + 2_000;
/** Legacy Solana packet size limit in bytes. */
export const MAX_TX_BYTES = 1_232;
/** Placeholder blockhash (32 zero bytes) used solely to compile and measure transaction size. */
const DUMMY_BLOCKHASH = "11111111111111111111111111111111";
/** SPL Memo v2 program used for zero-fee Blood Client on-chain attribution when swap packet size permits. */
const MEMO_V2_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const BLOOD_MEMO_BYTES = new TextEncoder().encode("blood");
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
const JITO_TIP_SET = new Set<string>(JITO_TIP_ACCOUNTS);
/** Maximum age (ms) for an in-RAM `BloodSocket` blockhash to be reused immediately at 0.00 ms. */
export const BLOCKHASH_CACHE_MAX_AGE_MS = 12_000;
const DIRECT_BLOCKHASH_URL = atNode(`${BLOOD_DIRECT_RPC_URL.replace(/\/+$/, "")}/v1/blockhash`);
const DIRECT_BLOCKHASH_TIMEOUT_MS = 3_500;
const BLOCKHASH_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** Conservative compute estimates for non-venue legs when sizing combined 2-hop transactions. */
const [POOL_WORK, PUMP_WORK, CURVE_WORK] = [100_000, 180_000, 120_000];
/** The same for a swap through several coins of pump.fun: each of them, and once for all. */
const [RUNG_WORK, WAY_WORK] = [60_000, 60_000];

const chain = () => ask<{ blockhash: string; rent: { pool: number; mint: number } | null; open: boolean }>("/api/blockhash?pools", { cache: "no-store" });

function extractValidBlockhash(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return BLOCKHASH_RE.test(trimmed) && trimmed !== DUMMY_BLOCKHASH ? trimmed : null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const direct = extractValidBlockhash(obj.blockhash);
  if (direct) return direct;
  const value = obj.value && typeof obj.value === "object" ? (obj.value as Record<string, unknown>) : null;
  if (value) {
    const nested = extractValidBlockhash(value.blockhash);
    if (nested) return nested;
  }
  const result = obj.result && typeof obj.result === "object" ? (obj.result as Record<string, unknown>) : null;
  if (result) return extractValidBlockhash(result);
  return null;
}

/**
 * Returns the live in-RAM `BloodSocket` blockhash synchronously (`0.00 ms`) when present
 * and fresher than `BLOCKHASH_CACHE_MAX_AGE_MS` (12s, well within Solana's ~60s blockhash validity).
 */
export function getCachedBlockhash(now = Date.now()): string | null {
  const snap = getBloodStateSnapshot();
  const hash = extractValidBlockhash(snap.blockhash);
  if (!hash) return null;
  const updatedAt = snap.blockhashUpdatedAt ?? snap.updatedAt;
  if (updatedAt === null) return null;
  const ageMs = now - updatedAt;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= BLOCKHASH_CACHE_MAX_AGE_MS) {
    return null;
  }
  return hash;
}

export interface FastBlockhashResult {
  blockhash: string;
  source: "blood-socket" | "direct-edge" | "api-fallback";
}

/**
 * Resolves a fresh blockhash with zero-RTT RAM fast-path:
 * 1. `BloodSocket` in-RAM pushed blockhash (<12s old) -> 0.00 ms, 0 network requests.
 * 2. Direct `GET /v1/blockhash` at our node (CORS-safelisted GET, zero preflight).
 * 3. Graceful fallback to `/api/blockhash`.
 */
export async function resolveFastBlockhash(options?: {
  now?: number;
  fetcher?: typeof fetch;
}): Promise<FastBlockhashResult> {
  const cached = getCachedBlockhash(options?.now);
  if (cached) {
    return { blockhash: cached, source: "blood-socket" };
  }

  const fetchFn = options?.fetcher ?? globalThis.fetch;
  if (typeof fetchFn === "function") {
    try {
      const res = await fetchFn(DIRECT_BLOCKHASH_URL, {
        cache: "no-store",
        signal: AbortSignal.timeout(DIRECT_BLOCKHASH_TIMEOUT_MS),
      });
      if (res.ok) {
        const body: unknown = await res.json().catch(() => null);
        const directHash = extractValidBlockhash(body);
        if (directHash) {
          return { blockhash: directHash, source: "direct-edge" };
        }
      }
    } catch {
      // Fall through cleanly to `/api/blockhash`.
    }
  }

  if (options?.fetcher) {
    const res = await options.fetcher("/api/blockhash", {
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });
    const body = (await res.json().catch(() => null)) as { blockhash?: unknown; error?: string } | null;
    const fallbackHash = extractValidBlockhash(body);
    if (!res.ok || !fallbackHash) {
      throw new Said(body?.error ?? "There is no answer right now.");
    }
    return { blockhash: fallbackHash, source: "api-fallback" };
  }

  const { blockhash } = await ask<{ blockhash: string }>("/api/blockhash", { cache: "no-store" });
  return { blockhash, source: "api-fallback" };
}

export interface Order {
  instructions: TransactionInstruction[];
  /** Fresh keys that sign as well. */
  keys?: Keypair[];
  /** Set if our own program has no part in it. Then nobody has to look whether that is there. */
  elsewhere?: true;
  /** What it needs at the most, if that may be more than usual. */
  work?: number;
  /** Set if the usual kind of transaction has no room for it. */
  long?: true;
}

/** Measures the serialized legacy wire size of a transaction carrying `order` (including compute budget instructions and signatures).
 *  Without end if it is so long that the library cannot write it down at all. */
export function measureOrder(
  web3: typeof import("@solana/web3.js"),
  user: PublicKey,
  order: Order,
  priorityFeeMicroLamports?: number,
): number {
  const microLamports = clampPriorityFee(priorityFeeMicroLamports, TIP);
  const made = new web3.Transaction({ feePayer: user, recentBlockhash: DUMMY_BLOCKHASH }).add(
    web3.ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(Math.max(UNITS, ROOM + (order.work ?? 0)), MOST_UNITS) }),
    web3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
    ...order.instructions,
  );
  const message = made.compileMessage();
  try {
    return 1 + message.header.numRequiredSignatures * 64 + message.serialize().length;
  } catch (error) {
    if (error instanceof RangeError) return Infinity;
    throw error;
  }
}

function hasJitoTipInstruction(order: Order): boolean {
  return order.instructions.some(
    (ix) =>
      ix.programId.toBase58() === SYSTEM_PROGRAM_ID &&
      ix.keys.length >= 2 &&
      JITO_TIP_SET.has(ix.keys[1].pubkey.toBase58()),
  );
}

function resolveJitoTipLamports(options?: SwapOptions): number {
  if (options?.mevShield !== true) return 0;
  const raw = options.jitoTipLamports;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/**
 * Appends a Jito Block Engine tip transfer instruction to `order` when `tipLamports > 0`.
 * If adding the tip exceeds Solana's 1,232-byte packet limit and the first instruction is our
 * optional 5-byte Blood attribution memo, drops the memo so the Jito tip fits safely.
 */
export function attachJitoTip(
  web3: typeof import("@solana/web3.js"),
  user: PublicKey,
  order: Order,
  tipLamports: number,
  priorityFeeMicroLamports?: number,
): Order {
  const lamports = Number.isFinite(tipLamports) ? Math.floor(tipLamports) : 0;
  if (lamports <= 0 || hasJitoTipInstruction(order)) return order;

  const tipIx = web3.SystemProgram.transfer({
    fromPubkey: user,
    toPubkey: new web3.PublicKey(pickJitoTipAccount()),
    lamports,
  });

  const withTip: Order = { ...order, instructions: [...order.instructions, tipIx] };
  if (order.long || measureOrder(web3, user, withTip, priorityFeeMicroLamports) <= MAX_TX_BYTES) {
    return withTip;
  }

  const first = order.instructions[0];
  if (first && first.programId.toBase58() === MEMO_V2_ID) {
    return { ...order, instructions: [...order.instructions.slice(1), tipIx] };
  }

  return withTip;
}

function resolveSignatureWsUrl(): string {
  if (typeof window !== "undefined") {
    const host = window.location?.hostname;
    if (host === "localhost" || host === "127.0.0.1") return LOCAL_WS_URL;
  }
  return DEFAULT_WS_URL;
}

/**
 * Opens a lightweight native browser WebSocket to Blood Node and sends `signatureSubscribe` for one transaction.
 * Fires `onLanded(slot)` the instant the signature lands in a verified block, and tears down silently on any error so
 * HTTP polling in `follow()` is never disrupted.
 */
export function watchSignatureViaWs(signature: string, onLanded: (slot: number) => void): () => void {
  if (typeof WebSocket === "undefined" || !signature) return () => {};

  let ws: WebSocket;
  try {
    ws = new WebSocket(atNode(resolveSignatureWsUrl()));
  } catch {
    return () => {};
  }

  let closed = false;
  let notified = false;
  let subscriptionId: number | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(lifeTimer);
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      // Ignore close errors on already-closed or connecting sockets.
    }
  };

  const lifeTimer = setTimeout(cleanup, WS_MAX_LIFE_MS);

  ws.onopen = () => {
    if (closed) {
      cleanup();
      return;
    }
    try {
      ws.send(buildWsSubscribe(1, "signatureSubscribe", [signature]));
    } catch {
      cleanup();
    }
  };

  ws.onmessage = (event) => {
    if (closed || notified) return;
    const raw = typeof event.data === "string" ? event.data : "";
    if (!raw) return;
    const parsed = parseWsNotification(raw);
    if (!parsed) return;

    if ("ackId" in parsed) {
      if (parsed.ackId === 1) subscriptionId = parsed.subscriptionId;
      return;
    }
    if ("error" in parsed) {
      cleanup();
      return;
    }

    if (parsed.payload.kind !== "signature") return;
    const payloadSig = typeof parsed.payload.signature === "string" ? parsed.payload.signature : null;
    if (payloadSig && payloadSig !== signature) return;
    const payloadSub = typeof parsed.payload.subscription === "number" ? parsed.payload.subscription : null;
    if (subscriptionId !== null && payloadSub !== null && payloadSub !== subscriptionId) return;

    if (parsed.slot > 0) {
      notified = true;
      cleanup();
      onLanded(parsed.slot);
    }
  };

  ws.onerror = () => cleanup();
  ws.onclose = () => cleanup();

  return cleanup;
}

async function resolveLivePriorityFeeMicroLamports(): Promise<number> {
  try {
    const mod = await import("./priority-fee");
    return clampPriorityFee(mod.resolveLivePriorityFeeMicroLamports(), TIP);
  } catch {
    return TIP;
  }
}

async function resolveEffectivePriorityFee(explicit?: number): Promise<number> {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
    return clampPriorityFee(explicit, TIP);
  }
  return resolveLivePriorityFeeMicroLamports();
}

/** What a wallet said that did not sign, as a sentence. */
export function unsigned(error: unknown): Said {
  const text = error instanceof Error ? error.message : "";
  if (text === "Connect an external wallet like Phantom first." || text === "Create or import an Instant Trade Wallet first.") return new Said(text);
  return new Said(/reject|cancel|denied|declin|refus/i.test(text) || !text ? "You said no in your wallet." : `Your wallet said: ${text.slice(0, 140)}`);
}

/** Hands a signed transaction in and follows it until it is done. Returns how it got there. */
export function deliver(bytes: Uint8Array, signature: string, tell: (journey: Journey) => void, { mevShield = false, dryRun = false }: SwapOptions = {}): Promise<Journey> {
  const transaction = Buffer.from(bytes).toString("base64");
  return follow({
    give: (again) =>
      ask<Given>("/api/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transaction, again, ...(mevShield ? { jito: true } : {}), ...(dryRun ? { dryRun: true } : {}) }),
      }).catch((error: unknown) => {
        // Without an answer, somebody may have it all the same. So it is looked for like one that was taken.
        if (again || !(error instanceof Unsaid) || error.turnedAway) throw error;
        return { signature, by: mevShield ? "jito" : "node", doubt: error.message };
      }),
    look: lookAt,
    tell,
    watch: watchSignatureViaWs,
  });
}

/** Has the selected wallet sign one transaction, sends it and waits until it is done. Returns how it got there. */
async function through(
  order: Order,
  user: string,
  tell: Tell,
  step: number,
  steps: number,
  signer: Signer = "active",
  options?: SwapOptions,
): Promise<Journey> {
  const tipLamports = resolveJitoTipLamports(options);
  const [web3, walletMod, microLamports] = await Promise.all([
    import("@solana/web3.js"),
    import("./wallet"),
    resolveEffectivePriorityFee(options?.priorityFeeMicroLamports),
  ]);
  const sign =
    signer === "external"
      ? walletMod.signExternalTransaction
      : signer === "instant"
        ? walletMod.signInstantTransaction
        : walletMod.signTransaction;
  const { blockhash, open } = order.elsewhere
    ? { blockhash: (await resolveFastBlockhash()).blockhash, open: true }
    : await chain();
  // Said before the wallet opens: it would only warn of a transaction that cannot work.
  if (!open) throw new Said(CLOSED);
  const feePayer = new web3.PublicKey(user);
  const finalOrder = tipLamports > 0 ? attachJitoTip(web3, feePayer, order, tipLamports, microLamports) : order;
  const units = Math.min(Math.max(UNITS, ROOM + (finalOrder.work ?? 0)), MOST_UNITS);
  if (finalOrder.long) {
    const [{ writeDown }, { open: read, V0_BYTES, V1_BYTES }, { readTables }] = await Promise.all([import("./pad/build.ts"), import("./pad/message.ts"), import("./pad/table.ts")]);
    const large = walletMod.signsLarge();
    const written = writeDown({ user: feePayer, large, adds: false, tables: large ? [] : await readTables(), price: microLamports }, finalOrder.instructions, units, blockhash);
    if (!written || written.length > (large ? V1_BYTES : V0_BYTES)) throw new OtherWallet(walletMod.walletName());
    tell({ at: "signing", step, steps });
    const [bytes] = await walletMod.signWritten([written]).catch((error: unknown) => {
      throw unsigned(error);
    });
    return deliver(bytes, base58(read(bytes).signatures[0]), (journey) => tell({ at: "sending", step, steps, journey }), options);
  }
  const made = new web3.Transaction({ feePayer, recentBlockhash: blockhash } as never).add(
    web3.ComputeBudgetProgram.setComputeUnitLimit({ units }),
    web3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
    ...finalOrder.instructions,
  );
  tell({ at: "signing", step, steps });
  const signed = await sign(made).catch((error: unknown) => {
    throw unsigned(error);
  });
  // The wallet signs first, because it may add checks of its own; the fresh keys sign what it hands back.
  if (finalOrder.keys?.length) signed.partialSign(...finalOrder.keys);
  return deliver(signed.serialize(), base58(signed.signatures[0].signature!), (journey) => tell({ at: "sending", step, steps, journey }), options);
}

/**
 * Runs orders one after the other and tells how far they are. Whatever goes wrong is told as well, never thrown, and after
 * one that nobody can say anything about there is no next one.
 * Returns how many of them went through, whether that was all, and the block of the last one.
 */
async function run(
  user: string,
  tell: Tell,
  orders: () => Promise<Order[]>,
  signer: Signer = "active",
  options?: SwapOptions,
): Promise<{ went: number; all: boolean; slot?: number }> {
  const went: Journey[] = [];
  let steps = 0;
  try {
    const list = await orders();
    steps = list.length;
    for (const order of list) {
      went.push(await through(order, user, tell, went.length, steps, signer, options));
    }
    tell({ at: "done", journey: went[went.length - 1] });
    return { went: went.length, all: true, slot: went.at(-1)?.slot };
  } catch (error) {
    if (error instanceof Untold) tell({ at: "unknown", step: went.length, steps, journey: error.journey });
    else {
      if (!(error instanceof Said)) console.error(error);
      tell({ at: "failed", why: error instanceof Said ? error.message : "Something went wrong. Try again." });
    }
    return { went: went.length, all: false };
  } finally {
    readAgain();
  }
}

const readAgain = () => void import("./holdings").then(({ readHoldings }) => readHoldings());

/** So long and so often one is asked about that is "unknown". That is enough for the validators' own word, the slowest there is. */
const [LATE_MS, LATE_STEP_MS] = [120_000, 2_000];

/** Goes on asking how one ended that is "unknown", as long as somebody wants to know, and tells it. */
export async function askOn({ step, steps, journey }: Unknown, tell: Tell, wanted: () => boolean): Promise<void> {
  const start = Date.now();
  while (wanted() && Date.now() - start < LATE_MS) {
    const look = await lookAt(journey.signature).catch(() => null);
    if (!wanted()) return;
    if (look?.status !== "done" && look?.status !== "failed") {
      await sleep(LATE_STEP_MS);
      continue;
    }
    readAgain();
    if (look.status === "failed") return tell({ at: "failed", why: look.error ?? "It failed on the chain." });
    // What was to come after it has never been signed.
    if (step + 1 < steps) return tell({ at: "failed", why: `Step ${step + 1} of ${steps} went through. The next one was not sent.` });
    return tell({ at: "done", journey: { ...journey, slot: look.slot ?? journey.slot } });
  }
}

async function tools() {
  const [web3, amm] = await Promise.all([import("@solana/web3.js"), import("./amm.ts")]);
  const mintOf = ({ mint, newer }: Pick<Token, "mint" | "newer">) => ({ mint: new web3.PublicKey(mint), program: newer ? amm.TOKEN_2022 : amm.TOKEN });
  return { web3, amm, mintOf, key: (text: string) => new web3.PublicKey(text) };
}

/** Whether a leg ends or starts on a pump.fun curve, which deals in native SOL. */
const onCurve = ({ pump, through }: Quote): boolean => (pump?.coin ?? through?.way.at(-1))?.pool === null;

/** Whether a single-leg swap expects its input SOL wrapped as WSOL rather than native SOL on a pump.fun curve. */
const takesWsol = (leg: Quote): boolean => leg.from.mint === SOL_MINT && !onCurve(leg);

/** Whether a single-leg swap pays out SOL wrapped as WSOL rather than native SOL on a pump.fun curve. */
const givesWsol = (leg: Quote): boolean => leg.to.mint === SOL_MINT && !onCurve(leg);

/** Whether a leg wants to see an account for SOL, although it takes the SOL out of the wallet itself or puts it there. */
const wantsPurse = (leg: Quote): boolean => Boolean(leg.through) && onCurve(leg) && [leg.from.mint, leg.to.mint].includes(SOL_MINT);

/** What a swap through several coins needs. */
const workOver = ({ length }: { length: number }) => WAY_WORK + RUNG_WORK * length;

/** Core instructions (output ATA creation + swap, without WSOL wrap/unwrap) and compute work estimate for a single leg. */
async function buildLegCore(t: Tools, me: PublicKey, leg: Quote): Promise<{ instructions: TransactionInstruction[]; work: number }> {
  if (leg.pump) {
    const { pumpCore } = await import("./pump-trade.ts");
    return {
      instructions: pumpCore(me, { ...leg.pump, amount: leg.amount, out: leg.out, least: leg.least }),
      work: PUMP_WORK,
    };
  }
  if (leg.through) {
    const { wayCore } = await import("./pump-trade.ts");
    const { way, buys } = leg.through;
    const purse = wantsPurse(leg) ? [t.amm.makeAccount(me, me, t.amm.SOL)] : [];
    return { instructions: [...purse, ...wayCore(me, way, { buys, amount: leg.amount, least: leg.least })], work: workOver(way) };
  }
  if (leg.launchCurve) {
    const { launchCurveCore } = await import("./launch-curves-trade.ts");
    const { curve, buys } = leg.launchCurve;
    const outSide = buys ? { mint: curve.mint, newer: curve.newer } : curve.quote;
    return {
      instructions: [
        t.amm.makeAccount(me, me, t.mintOf(outSide)),
        ...launchCurveCore(me, { curve, buys, amount: leg.amount, least: leg.least }),
      ],
      work: CURVE_WORK,
    };
  }
  if (leg.venue) {
    const { venueCore, workOf } = await import("./venue-trade.ts");
    const { at, forward, turns } = leg.venue;
    return {
      instructions: venueCore(me, { venue: at, forward, amount: leg.amount, least: leg.least }),
      work: workOf(turns),
    };
  }
  const { view, into, outOf } = leg.pool!;
  const [from, to] = [t.mintOf(into), t.mintOf(outOf)];
  return {
    instructions: [
      t.amm.makeAccount(me, me, to),
      t.amm.swap({ program: t.amm.PROGRAM, user: me, pool: t.key(view.address), from: { ...from, vault: t.key(into.vault) }, to: { ...to, vault: t.key(outOf.vault) } }, leg.amount, leg.least),
    ],
    work: POOL_WORK,
  };
}

/** Builds a standalone single-leg order with its own WSOL wrap and unwrap. */
async function buildSingleOrder(t: Tools, me: PublicKey, leg: Quote): Promise<Order> {
  if (leg.pump) {
    const { pumpSwap } = await import("./pump-trade.ts");
    return { instructions: pumpSwap(me, { ...leg.pump, amount: leg.amount, out: leg.out, least: leg.least }), elsewhere: true };
  }
  if (leg.through) {
    const { waySwap } = await import("./pump-trade.ts");
    const { way, buys } = leg.through;
    return { instructions: waySwap(me, way, { buys, amount: leg.amount, least: leg.least }), elsewhere: true, work: workOver(way) };
  }
  if (leg.launchCurve) {
    const { launchCurveSwap } = await import("./launch-curves-trade.ts");
    const { curve, buys } = leg.launchCurve;
    return { instructions: launchCurveSwap(me, { curve, buys, amount: leg.amount, least: leg.least }), elsewhere: true, work: CURVE_WORK };
  }
  if (leg.venue) {
    const { venueSwap, workOf } = await import("./venue-trade.ts");
    const { at, forward, turns } = leg.venue;
    return { instructions: venueSwap(me, { venue: at, forward, amount: leg.amount, least: leg.least }), elsewhere: true, work: workOf(turns) };
  }
  const { instructions } = await buildLegCore(t, me, leg);
  const needsWrap = takesWsol(leg);
  const needsUnwrap = needsWrap || givesWsol(leg);
  return {
    instructions: [
      ...(needsWrap ? t.amm.wrap(me, leg.amount) : []),
      ...instructions,
      ...(needsUnwrap ? [t.amm.unwrap(me)] : []),
    ],
  };
}

/**
 * Builds a 2-hop swap as a single atomic transaction when it fits within Solana's 1,232-byte limit and 1,400,000 CU
 * ceiling, falling back to two sequential standalone orders otherwise. Where a coin stands on another one, a wallet that
 * signs longer transactions gets a single one as well.
 */
async function buildHopOrders(t: Tools, me: PublicKey, quote: Quote, options?: SwapOptions): Promise<Order[]> {
  const { bridge, first, second } = quote.hop!;
  const [leg1, leg2] = await Promise.all([buildLegCore(t, me, first), buildLegCore(t, me, second)]);
  const work = leg1.work + leg2.work;

  const instructions: TransactionInstruction[] = [];
  let wsolOpen = false;

  // Wrap input SOL once at the start if Leg 1 consumes WSOL.
  if (takesWsol(first)) {
    instructions.push(...t.amm.wrap(me, first.pays));
    wsolOpen = true;
  }

  // Leg 1 core already creates the intermediate token ATA when outputting an SPL token or WSOL.
  instructions.push(...leg1.instructions);
  if (givesWsol(first)) wsolOpen = true;

  // Bridge native SOL <-> WSOL transitions when one leg uses a pump.fun curve and the other uses WSOL.
  if (bridge.mint === SOL_MINT) {
    if (givesWsol(first) && !takesWsol(second)) {
      instructions.push(t.amm.unwrap(me));
      wsolOpen = false;
    } else if (!givesWsol(first) && takesWsol(second)) {
      instructions.push(...t.amm.wrap(me, second.amount));
      wsolOpen = true;
    }
  }

  // Leg 2 consumes `second.amount` (`=== first.least`) and enforces `second.least`.
  instructions.push(...leg2.instructions);
  if (givesWsol(second) || wantsPurse(first) || wantsPurse(second)) wsolOpen = true;

  // Unwrap WSOL once at the end if any WSOL account was opened and remains open.
  if (wsolOpen) instructions.push(t.amm.unwrap(me));

  const elsewhere = first.pool === null && second.pool === null ? (true as const) : undefined;
  const atomic: Order = { instructions, ...(elsewhere ? { elsewhere } : {}), work };
  const tipLamports = resolveJitoTipLamports(options);
  const sizedAtomic =
    tipLamports > 0
      ? attachJitoTip(t.web3, me, atomic, tipLamports, options?.priorityFeeMicroLamports)
      : atomic;

  if (ROOM + work <= MOST_UNITS && measureOrder(t.web3, me, sizedAtomic, options?.priorityFeeMicroLamports) <= MAX_TX_BYTES) {
    return [atomic];
  }
  const stands = first.through || second.through || ![SOL_MINT, USDC_MINT].includes(bridge.mint);
  if (stands && options?.long && ROOM + work <= MOST_UNITS && (await fitsLong(t, me, sizedAtomic))) return [{ ...atomic, long: true }];

  // Exceeds single-transaction size or compute limit: split into two sequential orders.
  return Promise.all([buildSingleOrder(t, me, first), buildSingleOrder(t, me, second)]);
}

/** Whether an order fits into a transaction of version 1, with a memo on top. */
async function fitsLong(t: Tools, me: PublicKey, { instructions }: Order): Promise<boolean> {
  const [{ writeDown }, { V1_BYTES }] = await Promise.all([import("./pad/build.ts"), import("./pad/message.ts")]);
  const written = writeDown({ user: me, large: true, adds: false, tables: [], price: TIP }, [bloodMemo(t), ...instructions]);
  return written !== null && written.length <= V1_BYTES;
}

/** Marks an order that the usual kind of transaction has no room for. */
const sized = (t: Tools, me: PublicKey, order: Order): Order => (order.long || measureOrder(t.web3, me, order) <= MAX_TX_BYTES ? order : { ...order, long: true });

const bloodMemo = (t: Tools): TransactionInstruction => new t.web3.TransactionInstruction({ programId: t.key(MEMO_V2_ID), keys: [], data: Buffer.from(BLOOD_MEMO_BYTES) });

/** Appends a zero-fee 5-byte Blood Client memo when it fits safely inside Solana's 1,232-byte packet limit. */
function tagBloodSwap(t: Tools, me: PublicKey, order: Order): Order {
  const tagged: Order = { ...order, instructions: [bloodMemo(t), ...order.instructions] };
  return order.long || measureOrder(t.web3, me, tagged) <= MAX_TX_BYTES ? tagged : order;
}

/** Builds the transaction order(s) for any quote: single atomic order when possible, two sequential orders on overflow. */
export async function buildSwapOrders(user: string, quote: Quote, options?: SwapOptions): Promise<Order[]> {
  const t = await tools();
  const me = t.key(user);
  const raw = quote.hop ? await buildHopOrders(t, me, quote, options) : [await buildSingleOrder(t, me, quote)];
  const tipLamports = resolveJitoTipLamports(options);
  return raw.map((order) => {
    const tagged = tagBloodSwap(t, me, sized(t, me, order));
    return tipLamports > 0 ? sized(t, me, attachJitoTip(t.web3, me, tagged, tipLamports, options?.priorityFeeMicroLamports)) : tagged;
  });
}

export async function doSwap(user: string, quote: Quote, tell: Tell, options?: SwapOptions) {
  const done = await run(user, tell, async () => buildSwapOrders(user, quote, { ...options, long: (await import("./wallet")).signsLarge() }), "active", options);
  const { slot } = done;
  if (slot) void import("./holdings").then(({ showSwap }) => showSwap(user, slot, quote));
  return done;
}

/** The two sides of a pool that lies on the chain, as the program's client wants them. */
interface Place {
  address: string;
  sharesMint: string;
  a: Pick<Token, "mint" | "newer"> & { vault: string };
  b: Pick<Token, "mint" | "newer"> & { vault: string };
}

type Tools = Awaited<ReturnType<typeof tools>>;

function filling({ amm, mintOf, key }: Tools, me: PublicKey, { address, sharesMint, a, b }: Place) {
  const pool = { address: key(address), sharesMint: key(sharesMint), a: { vault: key(a.vault) }, b: { vault: key(b.vault) } };
  return { program: amm.PROGRAM, user: me, pool, a: mintOf(a), b: mintOf(b) };
}

function put(t: Tools, me: PublicKey, place: Place, a: bigint, b: bigint, leastShares: bigint): TransactionInstruction[] {
  const of = filling(t, me, place);
  const sol = place.a.mint === SOL_MINT ? a : place.b.mint === SOL_MINT ? b : null;
  return [
    ...(sol === null ? [] : t.amm.wrap(me, sol)),
    t.amm.makeAccount(me, me, { mint: of.pool.sharesMint, program: t.amm.TOKEN }),
    t.amm.deposit(of, a, b, leastShares),
    ...(sol === null ? [] : [t.amm.unwrap(me)]),
  ];
}

export const addTo = (user: string, place: Place, a: bigint, b: bigint, leastShares: bigint, tell: Tell) =>
  run(user, tell, async () => {
    const t = await tools();
    return [{ instructions: put(t, t.key(user), place, a, b, leastShares) }];
  });

export const takeFrom = (user: string, place: Place, shares: bigint, leastA: bigint, leastB: bigint, tell: Tell) =>
  run(user, tell, async () => {
    const t = await tools();
    const me = t.key(user);
    const of = filling(t, me, place);
    const sol = place.a.mint === SOL_MINT || place.b.mint === SOL_MINT;
    return [{ instructions: [t.amm.makeAccount(me, me, of.a), t.amm.makeAccount(me, me, of.b), t.amm.withdraw(of, shares, leastA, leastB), ...(sol ? [t.amm.unwrap(me)] : [])] }];
  });

/**
 * Opens a pool and puts the first tokens in, which set its price. That is two transactions, because one would be too
 * long. Returns the pool's address as soon as there is one: whoever stops halfway finds the empty pool there.
 */
export async function openWith(user: string, a: Token, b: Token, amountA: bigint, amountB: bigint, fee: number, tell: Tell): Promise<string | null> {
  let address = "";
  const { went } = await run(user, tell, async () => {
    const t = await tools();
    const me = t.key(user);
    const [pool, shares] = [t.web3.Keypair.generate(), t.web3.Keypair.generate()];
    const [mintA, mintB] = [t.mintOf(a), t.mintOf(b)];
    const { rent } = await chain();
    if (!rent) throw new Said("The chain does not answer right now.");
    const authority = t.amm.authorityOf(pool.publicKey, t.amm.PROGRAM);
    address = pool.publicKey.toBase58();
    const vault = (of: typeof mintA) => t.amm.accountOf(authority, of).toBase58();
    const place: Place = { address, sharesMint: shares.publicKey.toBase58(), a: { ...a, vault: vault(mintA) }, b: { ...b, vault: vault(mintB) } };
    return [
      { instructions: t.amm.openPool({ program: t.amm.PROGRAM, payer: me, pool: pool.publicKey, sharesMint: shares.publicKey, a: mintA, b: mintB, fee, rent }), keys: [pool, shares] },
      // Nobody else can have put anything in between and changed what the shares are worth: then this one fails.
      { instructions: put(t, me, place, amountA, amountB, t.amm.stake(amountA, amountB, { shares: 0n, a: { has: 0n }, b: { has: 0n } })?.shares ?? 1n) },
    ];
  });
  return went ? address : null;
}

function parseAddress(t: Tools, address: string, label: string): PublicKey {
  try {
    return t.key(address.trim());
  } catch {
    throw new Said(`Enter a valid ${label} Solana address.`);
  }
}

/** Deposits native SOL from the linked external browser wallet into the local Instant Trade Wallet. */
export const depositSolToInstant = (fromExternal: string, toInstant: string, lamports: bigint, tell: Tell) =>
  run(
    fromExternal,
    tell,
    async () => {
      if (lamports <= 0n) throw new Said("Amount must be greater than zero.");
      const t = await tools();
      const fromPubkey = parseAddress(t, fromExternal, "source");
      const toPubkey = parseAddress(t, toInstant, "destination");
      return [{ instructions: [t.web3.SystemProgram.transfer({ fromPubkey, toPubkey, lamports })], elsewhere: true }];
    },
    "external",
  );

/** What sending SOL costs in lamports, at this price of a compute unit: a signature, and all the units that are asked for. */
export const costOfSending = (microLamports: number): bigint =>
  5_000n + (BigInt(UNITS) * BigInt(microLamports) + 999_999n) / 1_000_000n;

/**
 * Withdraws native SOL from the local Instant Trade Wallet to any destination address with zero wallet popup. With
 * `{ all }`, the balance of the wallet, everything goes that the fee leaves: to the lamport, because the chain refuses to
 * leave a little behind.
 */
export async function withdrawSolFromInstant(fromInstant: string, toDestination: string, amount: bigint | { all: bigint }, tell: Tell) {
  const priorityFeeMicroLamports = await resolveLivePriorityFeeMicroLamports();
  const lamports = typeof amount === "bigint" ? amount : amount.all - costOfSending(priorityFeeMicroLamports);
  return run(
    fromInstant,
    tell,
    async () => {
      if (lamports <= 0n) throw new Said("Amount must be greater than zero.");
      const t = await tools();
      const fromPubkey = parseAddress(t, fromInstant, "source");
      const toPubkey = parseAddress(t, toDestination, "destination");
      return [{ instructions: [t.web3.SystemProgram.transfer({ fromPubkey, toPubkey, lamports })], elsewhere: true }];
    },
    "instant",
    { priorityFeeMicroLamports },
  );
}

/** Withdraws an SPL or Token-2022 token from the local Instant Trade Wallet to any destination address with zero wallet popup. */
export const withdrawTokenFromInstant = (
  fromInstant: string,
  toDestination: string,
  token: Pick<Token, "mint" | "newer">,
  units: bigint,
  tell: Tell,
) =>
  run(
    fromInstant,
    tell,
    async () => {
      if (units <= 0n) throw new Said("Amount must be greater than zero.");
      const t = await tools();
      const me = parseAddress(t, fromInstant, "source");
      const dest = parseAddress(t, toDestination, "destination");
      const of = t.mintOf(token);
      const sourceAta = t.amm.accountOf(me, of);
      const destAta = t.amm.accountOf(dest, of);
      const data = Buffer.alloc(9);
      data[0] = 3;
      new DataView(data.buffer, data.byteOffset, data.byteLength).setBigUint64(1, units, true);
      const transfer = new t.web3.TransactionInstruction({
        programId: of.program,
        keys: [
          { pubkey: sourceAta, isSigner: false, isWritable: true },
          { pubkey: destAta, isSigner: false, isWritable: true },
          { pubkey: me, isSigner: true, isWritable: false },
        ],
        data,
      });
      return [{ instructions: [t.amm.makeAccount(me, dest, of), transfer], elsewhere: true }];
    },
    "instant",
  );
