"use client";

import { ArrowUpRight, CaretDown, CaretRight, Check, Lightning, PencilSimple, Shield, ShieldCheck, SlidersHorizontal, Warning } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Unsaid } from "@/lib/ask";
import { doSwap, type Stage } from "@/lib/carry";
import { amountOf, readHoldings, useHoldings } from "@/lib/holdings";
import type { Market } from "@/lib/market";
import { formatTipSol, JITO_TIP_PRESETS } from "@/lib/mev-shield";
import { usePools } from "@/lib/pools";
import type { WalletPosition } from "@/lib/position";
import { afterMiss, type Asked, feeWords, launchedOn, payFor, pumpCoin, quote, venuesOf } from "@/lib/quote";
import { brief, dollars, fromUnits, nice, percent, SOL_MINT, type Token, toNumber, toUnits, USDC_MINT } from "@/lib/token";
import { findToken, SOL_TOKEN, USDC_TOKEN, useCommon } from "@/lib/tokens";
import {
  getTradeWalletState,
  SERVER_TRADE_WALLET_STATE,
  subscribeTradeWallet,
} from "@/lib/trade-wallet";
import { useMevShield } from "@/lib/use-mev-shield";
import { connectWallet, openWalletDialog, setWalletMode, signsLarge, useWalletOptions, wallet } from "@/lib/wallet";
import { Glass } from "../Glass";
import { SolMark, UsdcMark, VenueMark } from "../icons/BrandIcons";
import { Act, busy } from "../trade/Act";
import { clean } from "../trade/Amount";
import { levelOf, LOW, usable } from "../trade/AmountGlass";
import { Rates } from "../trade/Rates";
import { TokenFace } from "../trade/TokenPicker";
import { Way } from "../Way";
import { PositionStrip } from "./PositionStrip";

/** Slippage options in hundredths of a percent. */
const SLIPPAGES = [50, 100, 300, 1000];
/** SOL kept in the wallet for fees and rent when Max is used. */
const KEEP = 10_000_000n;
/** Minimum SOL balance (0.005 SOL) below which Instant Wallet buy orders prompt direct funding. */
const INSTANT_MIN_SOL = 5_000_000n;
/** Price impact threshold at which a warning is surfaced. */
const HEAVY = 0.1;
/** Quote refresh cadence while the tab is visible. */
const PACE_MS = 9_000;
/** And this soon after nobody could say one for a new order. */
const SOON_MS = 2_500;
/** Priority fee oracle refresh cadence while the tab is visible. */
const FEE_POLL_MS = 6_000;
const FEE_TIMEOUT_MS = 4_000;
/** LocalStorage key for persisted Blood 0-RPC priority fee tier. */
const PRIORITY_FEE_KEY = "blood.priorityFee.v1";
/** LocalStorage key for customizable buy presets. */
const PRESETS_KEY = "blood.buyPresets";
const DEFAULT_BUY_PRESETS = [0.1, 0.25, 0.5, 1];
const SELL_PERCENTS = [25, 50, 75, 100] as const;

type PriorityFeeTier = "auto" | "fast" | "turbo" | "ultra";
const PRIORITY_FEE_TIERS: readonly PriorityFeeTier[] = ["auto", "fast", "turbo", "ultra"] as const;
const PRIORITY_FEE_LABELS: Record<PriorityFeeTier, string> = {
  auto: "Auto",
  fast: "Fast",
  turbo: "Turbo",
  ultra: "Ultra",
};

interface FeeOracle {
  fast: number | null;
  turbo: number | null;
  ultra: number | null;
  source: "blood-svm" | "rpc-fallback" | null;
}

const EMPTY_FEE_ORACLE: FeeOracle = { fast: null, turbo: null, ultra: null, source: null };

function clampFee(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function computePriorityFee(tier: PriorityFeeTier, oracle: FeeOracle): number {
  switch (tier) {
    case "fast":
      return clampFee(Math.max(oracle.fast ?? 150_000, 50_000), 1_000, 8_000_000);
    case "turbo":
      return clampFee(Math.max(oracle.turbo ?? 300_000, 150_000), 1_000, 12_000_000);
    case "ultra":
      return clampFee(Math.max(oracle.ultra ?? 1_000_000, 500_000), 1_000, 15_000_000);
    case "auto":
    default:
      return clampFee(Math.max(oracle.fast ?? 100_000, 25_000), 1_000, 5_000_000);
  }
}

function parsePriorityTier(raw: string | null): PriorityFeeTier | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = trimmed.toLowerCase();
  if (direct === "auto" || direct === "fast" || direct === "turbo" || direct === "ultra") {
    return direct;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const candidate =
      typeof parsed === "string"
        ? parsed
        : parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).tier
          : null;
    if (typeof candidate === "string") {
      const normalized = candidate.trim().toLowerCase();
      if (normalized === "auto" || normalized === "fast" || normalized === "turbo" || normalized === "ultra") {
        return normalized;
      }
    }
  } catch {
    // Ignore malformed stored values.
  }
  return null;
}

function readFeeQuote(entry: unknown): number | null {
  if (typeof entry === "number" && Number.isFinite(entry) && entry >= 0) return Math.round(entry);
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const val = (entry as Record<string, unknown>).microLamportsPerCu;
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) return Math.round(val);
  }
  return null;
}

function parseFeeOraclePayload(raw: unknown): FeeOracle | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const tiers =
    obj.tiers && typeof obj.tiers === "object" && !Array.isArray(obj.tiers)
      ? (obj.tiers as Record<string, unknown>)
      : obj;
  const fast = readFeeQuote(tiers.fast);
  const turbo = readFeeQuote(tiers.turbo);
  const ultra = readFeeQuote(tiers.ultra);
  if (fast === null && turbo === null && ultra === null) return null;
  return {
    fast,
    turbo,
    ultra,
    source: obj.source === "rpc-fallback" ? "rpc-fallback" : "blood-svm",
  };
}

function formatCompactFee(microLamports: number): string {
  if (!Number.isFinite(microLamports) || microLamports <= 0) return "0";
  if (microLamports >= 999_500) {
    return `${Number((microLamports / 1_000_000).toFixed(1))}M`;
  }
  if (microLamports >= 1_000) {
    const k = microLamports / 1_000;
    return k >= 100 ? `${Math.round(k)}k` : `${Number(k.toFixed(1))}k`;
  }
  return String(Math.round(microLamports));
}

function formatFeeSol(microLamports: number): string {
  const sol = (microLamports * 200_000) / 1e15;
  if (!Number.isFinite(sol) || sol <= 0) return "0 SOL";
  if (sol < 0.000001) return "<0.000001 SOL";
  if (sol >= 0.01) return `${sol.toFixed(4).replace(/\.?0+$/, "")} SOL`;
  return `${sol.toFixed(6).replace(/\.?0+$/, "")} SOL`;
}

export type QuickOrder = {
  side: "buy" | "sell";
  pct?: number;       // e.g. 50 or 100 (percent of held token balance)
  solAmount?: number; // e.g. 0.5 SOL
  nonce: number;      // increments so repeated clicks trigger effect
};

const short = (n: number) => (nice(n).length > 8 ? brief(n) : nice(n));

const formatPreset = (n: number) => Number(n.toPrecision(6)).toString();

/** Exact integer percentage of a token balance, dust-free at 100%. */
function unitsForPercent(balance: bigint, pct: number): bigint {
  if (balance <= 0n || pct <= 0) return 0n;
  if (pct >= 100) return balance;
  return (balance * BigInt(Math.round(pct * 100))) / 10_000n;
}

/** Where a step of a swap happens, without the token that it leads to: that one may be called anything. */
const placeOf = (step: string) => step.split(" to ")[0];

/** Resolves the native quote asset for a coin: SOL by default, USDC for SOL itself, or non-SOL quote if paired elsewhere. With it
 *  comes what a swap on pump.fun costs, if the coin is one of theirs. */
async function payerOf(mint: string): Promise<{ payer: Token; fee: number | null }> {
  if (mint === SOL_MINT) return { payer: USDC_TOKEN, fee: null };
  const coin = await pumpCoin(mint).then((one) => (one?.at === "away" ? null : one), () => null);
  const { mint: other, fee } = coin ? await payFor(coin) : { mint: (await venuesOf(mint, SOL_MINT).catch(() => null))?.against, fee: null };
  return { payer: (other && other !== SOL_MINT && (await findToken(other))) || SOL_TOKEN, fee };
}

/** Blood-native coin-page execution module: Buy/Sell modes, one-click presets, live routing, and embedded position strip. */
export function TradeBox({
  token,
  market,
  sol,
  position,
  quickOrder,
  onOpenPosition,
}: {
  token: Token;
  market: Market | null;
  sol: number | null;
  position: WalletPosition;
  quickOrder?: QuickOrder | null;
  onOpenPosition?: () => void;
}) {
  const { address, instant, instantAddress, externalAddress, externalWalletId } = wallet.use();
  const vault = useSyncExternalStore(
    subscribeTradeWallet,
    getTradeWalletState,
    () => SERVER_TRADE_WALLET_STATE,
  );
  const walletOptions = useWalletOptions();
  const isInstant = Boolean(address && instant);
  const externalWalletName = externalWalletId
    ? walletOptions.find(({ id }) => id === externalWalletId)?.name ?? null
    : null;
  const common = useCommon();
  const holdings = useHoldings();
  const pools = usePools();
  const mev = useMevShield();

  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [payer, setPayer] = useState<Token>(() => (token.mint === SOL_MINT ? USDC_TOKEN : SOL_TOKEN));
  const [poolFee, setPoolFee] = useState<number | null>(null);
  const [text, setText] = useState("");
  const [slippage, setSlippage] = useState(SLIPPAGES[1]);
  const [openPanel, setOpenPanel] = useState<"slippage" | "fee" | "mev" | "route" | null>(null);
  const [feeTier, setFeeTier] = useState<PriorityFeeTier>("auto");
  const [feeOracle, setFeeOracle] = useState<FeeOracle>(EMPTY_FEE_ORACLE);
  const [buyPresets, setBuyPresets] = useState<number[]>(DEFAULT_BUY_PRESETS);
  const [editingPresets, setEditingPresets] = useState(false);
  const [draftPresets, setDraftPresets] = useState<string[]>(() => DEFAULT_BUY_PRESETS.map(formatPreset));
  const [stage, setStage] = useState<Stage | null>(null);
  const [asked, setAsked] = useState<Asked>({ key: "", quote: null, why: null, at: 0 });
  const [round, setRound] = useState(0);
  const [got, setGot] = useState("");
  const [fetchingNow, setFetchingNow] = useState(false);

  const field = useRef<HTMLInputElement>(null);
  const known = useRef(pools);
  known.current = pools;
  const immediateQuote = useRef(false);
  const lastNonce = useRef<number | null>(null);
  const pendingOrder = useRef<QuickOrder | null>(null);
  const prevMint = useRef(token.mint);
  const prevAddress = useRef(address);

  // Clear stale non-busy execution state when switching between Instant and external wallets.
  useEffect(() => {
    if (prevAddress.current === address) return;
    prevAddress.current = address;
    setStage((current) => (busy(current) ? current : null));
  }, [address]);

  // Hydrate persisted buy presets and priority fee tier on client mount to guarantee zero SSR mismatch.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(PRESETS_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (
          Array.isArray(parsed) &&
          parsed.length === 4 &&
          parsed.every((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 1_000_000)
        ) {
          setBuyPresets(parsed);
          setDraftPresets(parsed.map(formatPreset));
        }
      }
    } catch {
      // Ignore unavailable or malformed localStorage.
    }
    try {
      const savedTier = parsePriorityTier(localStorage.getItem(PRIORITY_FEE_KEY));
      if (savedTier) setFeeTier(savedTier);
    } catch {
      // Ignore unavailable localStorage.
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PRIORITY_FEE_KEY) return;
      const next = parsePriorityTier(event.newValue);
      if (next) setFeeTier(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Poll Blood SVM's 0-RPC priority fee oracle (/api/fees) on mount and every 6s while visible.
  useEffect(() => {
    let active = true;
    let controller: AbortController | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const loadFees = async () => {
      if (!active || document.hidden) return;
      controller?.abort();
      if (timeoutId !== null) clearTimeout(timeoutId);
      const nextController = new AbortController();
      controller = nextController;
      timeoutId = setTimeout(() => nextController.abort(), FEE_TIMEOUT_MS);
      try {
        const response = await fetch("/api/fees", {
          cache: "no-store",
          signal: nextController.signal,
        });
        if (!response.ok || !active) return;
        const parsed = parseFeeOraclePayload(await response.json().catch(() => null));
        if (parsed && active) setFeeOracle(parsed);
      } catch {
        // Silent fallback to built-in tier floors when offline or restarting.
      } finally {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
      }
    };

    void loadFees();
    const intervalId = setInterval(() => void loadFees(), FEE_POLL_MS);
    const onVisible = () => {
      if (!document.hidden) void loadFees();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      active = false;
      clearInterval(intervalId);
      if (timeoutId !== null) clearTimeout(timeoutId);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  useEffect(() => launchedOn(token.mint, market?.launchpad), [token.mint, market?.launchpad]);

  // Resolve quote payer whenever the coin mint changes, and reset transient order state on coin switch.
  useEffect(() => {
    let cancelled = false;
    const fallback = token.mint === SOL_MINT ? USDC_TOKEN : SOL_TOKEN;
    setPayer(fallback);
    setPoolFee(null);
    if (prevMint.current !== token.mint) {
      prevMint.current = token.mint;
      pendingOrder.current = null;
      setSide("buy");
      setText("");
      setStage(null);
      setAsked({ key: "", quote: null, why: null, at: 0 });
      setEditingPresets(false);
    }
    if (token.mint !== SOL_MINT) {
      void payerOf(token.mint).then((resolved) => {
        if (cancelled) return;
        setPayer(resolved.payer);
        setPoolFee(resolved.fee);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [token.mint]);

  const from = side === "buy" ? payer : token;
  const to = side === "buy" ? token : payer;
  const payerBalance = address ? amountOf(holdings, payer) : null;
  const tokenBalance = address ? amountOf(holdings, token) : null;
  const balance = side === "buy" ? payerBalance : tokenBalance;
  const solReserve = mev.config.enabled ? KEEP + BigInt(mev.tipLamports) : KEEP;
  const maxUsable = usable(from, balance ?? 0n, solReserve);

  const applyQuickOrder = (order: QuickOrder, curTokenBal: bigint | null, curPayerBal: bigint | null): boolean => {
    setSide(order.side);
    setEditingPresets(false);
    if (!busy(stage)) setStage(null);

    if (order.side === "buy") {
      if (order.solAmount != null && order.solAmount > 0) {
        const nextAmount =
          payer.mint === USDC_MINT && sol && sol > 0
            ? clean((order.solAmount * sol).toFixed(2), payer)
            : clean(String(order.solAmount), payer);
        immediateQuote.current = true;
        setText(nextAmount);
        return true;
      }
      if (order.pct != null && order.pct > 0) {
        if (curPayerBal === null) return false;
        const most = usable(payer, curPayerBal, solReserve);
        const amount = unitsForPercent(most, order.pct);
        immediateQuote.current = true;
        setText(amount > 0n ? fromUnits(amount, payer.decimals) : "");
        return true;
      }
      return true;
    }

    // Sell quick order
    if (order.pct != null && order.pct > 0) {
      if (curTokenBal === null) return false;
      const amount = unitsForPercent(curTokenBal, order.pct);
      immediateQuote.current = true;
      setText(amount > 0n ? fromUnits(amount, token.decimals) : "");
      return true;
    }
    return true;
  };

  // React to external quickOrder triggers (e.g. PositionStrip Sell 50% / 100% or quick Buy).
  useEffect(() => {
    if (!quickOrder || quickOrder.nonce === lastNonce.current) return;
    lastNonce.current = quickOrder.nonce;
    const applied = applyQuickOrder(quickOrder, tokenBalance, payerBalance);
    if (!applied && address) {
      pendingOrder.current = quickOrder;
      void readHoldings();
    } else {
      pendingOrder.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickOrder?.nonce]);

  // Complete a deferred quickOrder once wallet holdings arrive.
  useEffect(() => {
    const order = pendingOrder.current;
    if (!order) return;
    if (applyQuickOrder(order, tokenBalance, payerBalance)) {
      pendingOrder.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenBalance, payerBalance]);

  const units = toUnits(text, from.decimals);
  const key = `${from.mint} ${to.mint} ${units} ${slippage}`;

  // Fetch live quotes across Blood pools, pump.fun, Raydium, Meteora, LaunchLab & DBC.
  useEffect(() => {
    if (!units) return;
    const stop = new AbortController();
    const delay = immediateQuote.current ? 0 : 200;
    immediateQuote.current = false;
    let timer = setTimeout(async () => {
      try {
        const best = await quote(known.current, from, to, units, slippage, stop.signal, signsLarge());
        if (!stop.signal.aborted) setAsked({ key, quote: best, why: null, at: Date.now() });
      } catch (error) {
        if (stop.signal.aborted) return;
        setAsked((before) => afterMiss(before, key, error));
        // Whoever did not answer the first time may have the answer in a moment.
        if (error instanceof Unsaid && asked.key !== key) timer = setTimeout(() => setRound((n) => n + 1), SOON_MS);
      }
    }, delay);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
    // The pair, units, and slippage are all encoded in `key`.
  }, [key, round]);

  useEffect(() => {
    const timer = setInterval(() => void (document.hidden || setRound((n) => n + 1)), PACE_MS);
    return () => clearInterval(timer);
  }, []);

  const answer = units && asked.key === key ? asked : null;
  const best = answer?.quote ?? null;
  const quoting = units > 0n && !answer;

  const priceOf = (t: Token): number | null => {
    if (t.mint === token.mint) return market ? market.price : (token.price ?? common.find(({ mint }) => mint === t.mint)?.price ?? null);
    if (t.mint === SOL_MINT) return sol ?? common.find(({ mint }) => mint === SOL_MINT)?.price ?? t.price;
    if (t.mint === USDC_MINT) return common.find(({ mint }) => mint === USDC_MINT)?.price ?? 1;
    return common.find(({ mint }) => mint === t.mint)?.price ?? t.price;
  };

  const [payPrice, getPrice] = [priceOf(from), priceOf(to)];
  const pay = toNumber(units, from.decimals);
  const paid = best ? toNumber(best.pays, from.decimals) : 0;
  const receive = best ? toNumber(best.out, best.to.decimals) : 0;
  const heavyImpact = best !== null && best.impact >= HEAVY;
  const cappedCurve = best !== null && paid < pay * 0.99;

  const say =
    answer?.why ??
    (cappedCurve
      ? `Only ${nice(paid)} ${from.symbol} left on the curve; that is all you pay.`
      : heavyImpact
        ? `High price impact (${percent(best.impact)}). A smaller order gets a better rate.`
        : null);

  const level = levelOf(units, balance, pay * (payPrice ?? 1));
  const flowing = stage?.at === "sending" || stage?.at === "done";
  const bloodShare =
    stage?.at === "done"
      ? 0.92
      : stage?.at === "sending"
        ? 0.14
        : stage?.at === "signing"
          ? Math.max(level, 0.5)
          : units
            ? level
            : LOW;

  const settle = () => !busy(stage) && setStage(null);

  const type = (next: string, instant = false) => {
    pendingOrder.current = null;
    settle();
    if (instant) immediateQuote.current = true;
    setText(next);
  };

  const switchSide = (next: "buy" | "sell") => {
    if (next === side) return;
    pendingOrder.current = null;
    settle();
    setSide(next);
    setText("");
    setEditingPresets(false);
  };

  const pickMax = () => {
    if (balance === null || maxUsable <= 0n) return;
    type(fromUnits(maxUsable, from.decimals), true);
  };

  const pickSellPct = (pct: number) => {
    if (tokenBalance === null || tokenBalance <= 0n) return;
    const amount = unitsForPercent(tokenBalance, pct);
    type(amount > 0n ? fromUnits(amount, token.decimals) : "", true);
  };

  const startEditingPresets = () => {
    setDraftPresets(buyPresets.map(formatPreset));
    setEditingPresets(true);
  };

  const commitPresets = () => {
    const next = buyPresets.map((prev, i) => {
      const parsed = Number.parseFloat((draftPresets[i] ?? "").replace(",", "."));
      return Number.isFinite(parsed) && parsed > 0 && parsed <= 1_000_000 ? parsed : prev;
    });
    setBuyPresets(next);
    setDraftPresets(next.map(formatPreset));
    setEditingPresets(false);
    try {
      localStorage.setItem(PRESETS_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage write errors.
    }
  };

  const instantLowSol =
    isInstant &&
    side === "buy" &&
    payer.mint === SOL_MINT &&
    payerBalance !== null &&
    payerBalance < INSTANT_MIN_SOL;

  const showInstantFundAction =
    isInstant &&
    side === "buy" &&
    stage?.at === "failed" &&
    balance !== null &&
    units > 0n &&
    balance < units;

  const fundActionLabel =
    externalAddress && externalWalletName
      ? `Deposit from ${externalWalletName}`
      : "Fund wallet";

  const feeOpen = openPanel === "fee";
  const slippageOpen = openPanel === "slippage";
  const mevOpen = openPanel === "mev";
  const routeOpen = openPanel === "route";
  const priorityFeeMicroLamports = computePriorityFee(feeTier, feeOracle);

  const selectFeeTier = (next: PriorityFeeTier) => {
    setFeeTier(next);
    try {
      localStorage.setItem(PRIORITY_FEE_KEY, next);
    } catch {
      // Ignore storage write errors.
    }
  };

  const act = async () => {
    const vaultState = getTradeWalletState();
    if (vaultState.storageError && (isInstant || !address)) {
      openWalletDialog("instant");
      return setStage({
        at: "failed",
        why: "Browser storage failed. Do not deposit funds until storage works or your encrypted backup is saved.",
      });
    }
    if (vaultState.status === "legacy_unencrypted" && !address) {
      openWalletDialog("instant");
      return setStage({
        at: "failed",
        why: "Encrypt your legacy unencrypted Trade Wallet with a passcode before trading.",
      });
    }
    if (isInstant && vaultState.status === "locked") {
      openWalletDialog("instant");
      return setStage({
        at: "failed",
        why: "Trade Wallet is locked. Unlock it with your passcode to sign.",
      });
    }
    const user = address ?? (await connectWallet(vaultState.status === "locked" ? "instant" : "default"));
    if (!user || !address) return;
    if (instantLowSol) {
      openWalletDialog("fund");
      return;
    }
    if (!units || stage?.at === "done") {
      type("");
      return field.current?.focus();
    }
    if (balance !== null && balance < units) {
      return setStage({ at: "failed", why: `You have ${nice(toNumber(balance, from.decimals))} ${from.symbol} in this wallet.` });
    }
    let ready = best;
    if (!ready) {
      if (answer?.why) return setStage({ at: "failed", why: answer.why });
      if (fetchingNow) return;
      setFetchingNow(true);
      try {
        const stop = new AbortController();
        ready = await quote(known.current, from, to, units, slippage, stop.signal, signsLarge());
        setAsked({ key, quote: ready, why: null, at: Date.now() });
      } catch (error) {
        setFetchingNow(false);
        return setStage({ at: "failed", why: error instanceof Error ? error.message : "Could not quote this order." });
      }
      setFetchingNow(false);
    }
    const outNum = toNumber(ready.out, ready.to.decimals);
    setGot(`${side === "buy" ? "Bought" : "Received"} ~${nice(outNum)} ${to.symbol}`);
    await doSwap(user, ready, setStage, {
      priorityFeeMicroLamports,
      mevShield: mev.config.enabled,
      jitoTipLamports: mev.config.enabled ? mev.tipLamports : 0,
      dryRun: mev.config.dryRun,
    });
    await readHoldings();
    setRound((n) => n + 1);
  };

  const heldLabel = balance !== null ? nice(toNumber(balance, from.decimals)) : null;
  const shortSymbol = token.symbol.slice(0, 12);
  const ctaLabel = instantLowSol ? (
    "Deposit SOL to trade"
  ) : stage?.at === "done" ? (
    side === "buy" ? (
      "Buy again"
    ) : (
      "Sell again"
    )
  ) : !units ? (
    "Enter an amount"
  ) : fetchingNow ? (
    "Quoting…"
  ) : isInstant ? (
    <span className="inline-flex items-center gap-1.5">
      <Lightning size={14} weight="fill" aria-hidden className="shrink-0" />
      <span>{side === "buy" ? `Buy ${shortSymbol}` : `Sell ${shortSymbol}`}</span>
    </span>
  ) : side === "buy" ? (
    `Buy ${shortSymbol}`
  ) : (
    `Sell ${shortSymbol}`
  );

  return (
    <section aria-label={`Trade ${token.symbol}`} className="max-xl:card overflow-hidden bg-panel">
      {/* Buy / Sell segmented mode bar (34px) */}
      <div role="group" aria-label="Order side" className="grid grid-cols-2 border-b border-white/10 bg-panel">
        <button
          type="button"
          aria-pressed={side === "buy"}
          onClick={() => switchSide("buy")}
          className={`relative h-[34px] text-[13.5px] font-semibold transition-colors focus-visible:-outline-offset-2 ${
            side === "buy" ? "bg-[#1a1d1b] text-up" : "bg-panel text-white/55 hover:bg-white/[0.04] hover:text-white/85"
          }`}
        >
          Buy
          {side === "buy" && <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-up" />}
        </button>
        <button
          type="button"
          aria-pressed={side === "sell"}
          onClick={() => switchSide("sell")}
          className={`relative h-[34px] border-l border-white/10 text-[13.5px] font-semibold transition-colors focus-visible:-outline-offset-2 ${
            side === "sell" ? "bg-blood text-white" : "bg-panel text-white/55 hover:bg-white/[0.04] hover:text-white/85"
          }`}
        >
          Sell
        </button>
      </div>

      {/* Compact 1-click Instant Wallet mode bar (28px height, clean bare-text interactive controls, zero pill chips) */}
      {(address || vault.status !== "empty" || vault.storageError !== null) && (
        <div className="flex h-[28px] items-center justify-between gap-2 border-b border-white/10 bg-[#101012] px-2.5 text-[12px]">
          {isInstant ? (
            <>
              <button
                type="button"
                onClick={() => openWalletDialog("instant")}
                title="Manage Blood Instant Wallet"
                className="group/inst inline-flex h-7 min-w-0 items-center gap-1 text-left transition-colors focus-visible:outline-offset-1"
              >
                <Lightning size={12} weight="fill" aria-hidden className="shrink-0 text-up" />
                <span className="truncate">
                  <span className="font-semibold text-up">Instant</span>
                  <span className="mx-1 text-white/35">·</span>
                  <span className="text-white/65 transition-colors group-hover/inst:text-white">
                    {vault.status === "locked" ? "Locked" : "0 popups"}
                  </span>
                </span>
                <CaretRight size={11} weight="bold" aria-hidden className="shrink-0 text-white/35 transition-transform group-hover/inst:translate-x-0.5 group-hover/inst:text-white/75" />
              </button>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => openWalletDialog("fund")}
                  title="Deposit SOL into Instant Wallet"
                  className="inline-flex h-7 items-center whitespace-nowrap px-1.5 text-[12px] font-semibold text-up transition-colors hover:text-white focus-visible:outline-offset-1"
                >
                  + Fund
                </button>
                {externalAddress && (
                  <>
                    <span aria-hidden className="text-white/20">·</span>
                    <button
                      type="button"
                      onClick={() => setWalletMode("external")}
                      title="Switch to external extension wallet"
                      aria-label="Switch to external extension wallet"
                      className="inline-flex h-7 items-center whitespace-nowrap px-1 text-[12px] font-medium text-white/55 transition-colors hover:text-white focus-visible:outline-offset-1"
                    >
                      Ext
                    </button>
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              <span
                className={`truncate ${
                  vault.storageError
                    ? "text-down"
                    : vault.legacyPublicKey
                      ? "text-accent"
                      : "text-white/55"
                }`}
              >
                {vault.storageError
                  ? "Vault storage error"
                  : vault.legacyPublicKey
                    ? "Unencrypted legacy wallet"
                    : vault.status === "locked"
                      ? "Encrypted vault locked"
                      : address
                        ? "Wallet popup mode"
                        : "Encrypted Trade Wallet"}
              </span>
              <button
                type="button"
                onClick={() => {
                  if (vault.status === "unlocked" && instantAddress) setWalletMode("instant");
                  else openWalletDialog("instant");
                }}
                title={
                  vault.legacyPublicKey
                    ? "Encrypt your legacy unencrypted Trade Wallet with a passcode"
                    : vault.status === "locked"
                      ? "Unlock your Blood Instant Wallet with your passcode"
                      : instantAddress
                        ? "Switch to your Blood Instant Wallet for 1-click zero-popup trades"
                        : "Create or unlock a self-custodial Instant Wallet for 1-click zero-popup trades"
                }
                className="group/en inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap px-1 text-[12px] font-semibold text-up transition-colors hover:text-white focus-visible:outline-offset-1"
              >
                <Lightning size={12} weight="fill" aria-hidden className="shrink-0 text-up" />
                <span>
                  {vault.legacyPublicKey
                    ? "Encrypt wallet"
                    : vault.status === "locked"
                      ? "Unlock 1-click"
                      : "Enable 1-click"}
                </span>
                <CaretRight size={11} weight="bold" aria-hidden className="shrink-0 transition-transform group-hover/en:translate-x-0.5" />
              </button>
            </>
          )}
        </div>
      )}

      {/* Compact execution body */}
      <div className={address ? "px-2.5 py-1.5" : "p-2.5"}>
        {/* Blood pixel-liquid amount input (~62px) */}
        <Glass share={bloodShare} seconds={flowing ? 2.4 : 0.7} className="[&>span]:!rounded-[10px] [&>div]:!px-3 [&>div]:!py-2">
          <div className="flex h-4 items-center justify-between gap-2 text-[12px] leading-none">
            <span className="shrink-0 font-medium text-white/65">{side === "buy" ? "Pay" : "Sell"}</span>
            <div className="flex min-w-0 items-center gap-2 tabular-nums">
              {heldLabel !== null ? (
                <button
                  type="button"
                  onClick={pickMax}
                  disabled={maxUsable <= 0n}
                  title={`Wallet balance: ${heldLabel} ${from.symbol}`}
                  className="truncate text-white/65 transition-colors hover:text-white disabled:cursor-default disabled:hover:text-white/65"
                >
                  Bal {heldLabel}
                </button>
              ) : (
                <span className="text-white/60">Bal -</span>
              )}
              {pay > 0 && payPrice != null && (
                <span className="shrink-0 text-white/55">{dollars(pay * payPrice)}</span>
              )}
            </div>
          </div>
          <div className="mt-0.5 flex items-center gap-2">
            <input
              ref={field}
              value={text}
              onChange={(event) => type(clean(event.target.value, from))}
              aria-label={`${side === "buy" ? "Pay" : "Sell"} amount in ${from.symbol}`}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              className="figures h-[28px] w-full min-w-0 flex-1 bg-transparent text-[20px] !font-semibold leading-[28px] outline-none placeholder:text-white/40"
            />
            <span className="flex shrink-0 items-center gap-1.5 text-[13.5px] font-[650] text-white">
              {from.mint === SOL_MINT ? (
                <span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-full bg-white/[0.06]">
                  <SolMark size={13} />
                </span>
              ) : from.mint === USDC_MINT ? (
                <UsdcMark size={18} className="shrink-0" />
              ) : (
                <TokenFace token={from} className="size-5 text-[12px]" />
              )}
              <span className="max-w-[7ch] truncate">{from.symbol}</span>
            </span>
          </div>
        </Glass>

        {/* Quick amount presets (28px) */}
        {side === "buy" ? (
          editingPresets ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                commitPresets();
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") setEditingPresets(false);
              }}
              className="mt-1.5 grid grid-cols-[repeat(4,minmax(0,1fr))_auto] gap-1"
            >
              {draftPresets.map((val, i) => (
                <input
                  key={i}
                  value={val}
                  onChange={(event) => {
                    const cleaned = event.target.value.replace(",", ".").replace(/[^\d.]/g, "").slice(0, 8);
                    setDraftPresets((prev) => prev.map((item, idx) => (idx === i ? cleaned : item)));
                  }}
                  aria-label={`Buy preset ${i + 1}`}
                  inputMode="decimal"
                  autoComplete="off"
                  autoFocus={i === 0}
                  className="h-7 min-w-0 rounded-[6px] border border-accent/55 bg-well px-1 text-center text-[12px] font-semibold tabular-nums text-white outline-none focus:border-accent"
                />
              ))}
              <button
                type="submit"
                aria-label="Save buy presets"
                title="Save presets"
                className="flex h-7 items-center justify-center rounded-[6px] bg-blood px-2 text-white transition-colors hover:bg-blood/90"
              >
                <Check size={13} weight="bold" />
              </button>
            </form>
          ) : (
            <div className="mt-1.5 grid grid-cols-[repeat(4,minmax(0,1fr))_auto_auto] gap-1">
              {buyPresets.map((preset, i) => {
                const label = formatPreset(preset);
                const active = text === label;
                return (
                  <button
                    key={`${i}-${label}`}
                    type="button"
                    aria-pressed={active}
                    onClick={() => type(clean(label, from), true)}
                    className={`inline-flex h-7 min-w-0 items-center justify-center gap-1 overflow-hidden rounded-[6px] border px-1 text-[12px] font-semibold tabular-nums transition-colors ${
                      active
                        ? "border-up/60 bg-[#1a1d1b] text-up"
                        : "border-white/12 bg-well text-white/80 hover:border-white/30 hover:text-white"
                    }`}
                  >
                    {payer.mint === SOL_MINT ? (
                      <SolMark size={10} className="shrink-0" />
                    ) : payer.mint === USDC_MINT ? (
                      <UsdcMark size={10} className="shrink-0" />
                    ) : null}
                    <span className="truncate">{label}</span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={pickMax}
                disabled={balance === null || maxUsable <= 0n}
                title={balance !== null ? `Use max usable ${from.symbol}` : "Connect wallet to use Max"}
                className="h-7 rounded-[6px] border border-white/12 bg-well px-2 text-[12px] font-semibold text-white/75 transition-colors hover:border-white/30 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                Max
              </button>
              <button
                type="button"
                onClick={startEditingPresets}
                aria-label="Edit buy presets"
                title="Edit buy presets"
                className="grid size-7 place-items-center rounded-[6px] border border-white/12 bg-well text-white/55 transition-colors hover:border-white/30 hover:text-white"
              >
                <PencilSimple size={13} weight="bold" />
              </button>
            </div>
          )
        ) : (
          <div className="mt-1.5 grid grid-cols-4 gap-1.5">
            {SELL_PERCENTS.map((pct) => {
              const target = tokenBalance !== null && tokenBalance > 0n ? fromUnits(unitsForPercent(tokenBalance, pct), token.decimals) : null;
              const active = target !== null && text === target;
              return (
                <button
                  key={pct}
                  type="button"
                  aria-pressed={active}
                  onClick={() => pickSellPct(pct)}
                  disabled={tokenBalance === null || tokenBalance <= 0n}
                  className={`h-7 rounded-[6px] border text-[12px] font-semibold tabular-nums transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                    active
                      ? "border-blood bg-blood/25 text-white"
                      : "border-white/12 bg-well text-white/80 hover:border-accent/55 hover:bg-[#2a0b0f] hover:text-white"
                  }`}
                >
                  {pct}%
                </button>
              );
            })}
          </div>
        )}

        {/* Two crisp execution meta rows — zero truncated route copy on desktop or 390px mobile */}
        <div className="mt-1.5 space-y-1.5 text-[12px]">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              {say ? (
                <span title={say} className="flex min-w-0 items-center gap-1 tabular-nums text-accent">
                  <Warning size={12} weight="fill" className="shrink-0" />
                  <span className="truncate">
                    {best
                      ? `Receive ~${short(receive)} ${to.symbol} · ${cappedCurve ? "Curve cap" : `${percent(best.impact)} impact`}`
                      : say}
                  </span>
                </span>
              ) : best ? (
                <span
                  title={getPrice ? `Receive ~${nice(receive)} ${to.symbol} (${dollars(receive * getPrice)})` : `Receive ~${nice(receive)} ${to.symbol}`}
                  className="block truncate tabular-nums text-white/55"
                >
                  Receive <span className="font-semibold text-white">~{short(receive)} {to.symbol}</span>
                  {getPrice ? <span className="ml-1 text-white/45">{dollars(receive * getPrice)}</span> : null}
                </span>
              ) : quoting ? (
                <span className="block truncate text-white/45">Quoting {to.symbol}…</span>
              ) : (
                <span className="block truncate text-white/55">
                  {feeWords(asked.quote ?? { fee: poolFee })} · {mev.config.enabled ? "Jito private" : "Direct QUIC"}
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => setOpenPanel((cur) => (cur === "route" ? null : "route"))}
              aria-expanded={routeOpen}
              title="Route & execution details"
              className={`flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border px-1.5 font-semibold transition-colors ${
                routeOpen
                  ? "border-accent/60 bg-[#2a0b0f] text-white"
                  : "border-transparent text-white/70 hover:border-white/20 hover:text-white"
              }`}
            >
              {best?.way[0] && <VenueMark venue={placeOf(best.way[0])} size={12} className="shrink-0" />}
              Route
              <CaretDown size={11} weight="bold" className={`transition-transform duration-200 ${routeOpen ? "rotate-180" : ""}`} />
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setOpenPanel((cur) => (cur === "slippage" ? null : "slippage"))}
              aria-expanded={slippageOpen}
              title="Slippage tolerance"
              className={`flex h-6 items-center gap-1 whitespace-nowrap rounded-[6px] border px-1.5 font-semibold tabular-nums transition-colors ${
                slippageOpen
                  ? "border-accent/60 bg-[#2a0b0f] text-white"
                  : "border-white/12 text-white/75 hover:border-white/30 hover:text-white"
              }`}
            >
              <SlidersHorizontal size={11} weight="bold" />
              {percent(slippage / 10_000)}
            </button>
            <button
              type="button"
              onClick={() => setOpenPanel((cur) => (cur === "fee" ? null : "fee"))}
              aria-expanded={feeOpen}
              title={`Blood-first priority fee: ${PRIORITY_FEE_LABELS[feeTier]} (${priorityFeeMicroLamports.toLocaleString("en-US")} µL/CU · ${formatFeeSol(priorityFeeMicroLamports)} / 200k CU) · Click to change speed`}
              className={`flex h-6 items-center gap-1 whitespace-nowrap rounded-[6px] border px-1.5 font-semibold tabular-nums transition-colors ${
                feeOpen
                  ? "border-accent/60 bg-[#2a0b0f] text-white"
                  : "border-white/12 text-white/80 hover:border-white/30 hover:text-white"
              }`}
            >
              <Lightning
                size={11}
                weight="fill"
                aria-hidden
                className={feeOpen ? "text-accent" : "text-white/55"}
              />
              <span>{PRIORITY_FEE_LABELS[feeTier]}</span>
              <span className={feeOpen ? "text-white/90" : "text-white/65"}>
                {formatCompactFee(priorityFeeMicroLamports)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setOpenPanel((cur) => (cur === "mev" ? null : "mev"))}
              aria-expanded={mevOpen}
              aria-pressed={mev.config.enabled}
              title={
                mev.config.enabled
                  ? `MEV Shield (Jito) active · ${formatTipSol(mev.config.tipSol)} SOL tip${mev.config.dryRun ? " · local dry-run on" : ""} · Click to configure`
                  : `MEV Shield (Jito) off${mev.config.dryRun ? " · local dry-run on" : ""} · Click to configure`
              }
              className={`ml-auto flex h-6 items-center gap-1 whitespace-nowrap rounded-[6px] border px-1.5 font-semibold transition-colors ${
                mev.config.enabled
                  ? mevOpen
                    ? "border-up bg-[#0f1d16] text-up"
                    : "border-up/60 bg-[#0f1d16] text-up hover:border-up hover:text-white"
                  : mevOpen
                    ? "border-accent/60 bg-[#2a0b0f] text-white"
                    : "border-white/10 text-white/55 hover:border-white/30 hover:text-white/85"
              }`}
            >
              {mev.config.enabled ? (
                <ShieldCheck size={11} weight="fill" aria-hidden className="text-up" />
              ) : (
                <Shield size={11} weight="regular" aria-hidden className={mevOpen ? "text-accent" : "text-white/45"} />
              )}
              <span>{mev.config.enabled ? "MEV On" : "MEV Off"}</span>
            </button>
          </div>
        </div>

        {/* Collapsible MEV Shield (Jito) & 0-RPC pre-flight dry-run panel */}
        <AnimatePresence initial={false}>
          {mevOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="overflow-hidden"
            >
              <div className="mt-1.5 space-y-1.5 border-t border-white/[0.08] pt-1.5">
                <button
                  type="button"
                  role="switch"
                  aria-checked={mev.config.enabled}
                  onClick={() => mev.toggleEnabled()}
                  className={`flex w-full items-center justify-between gap-2 rounded-[6px] border px-2 py-1.5 text-left transition-colors ${
                    mev.config.enabled
                      ? "border-up/60 bg-[#0f1d16] text-white hover:border-up"
                      : "border-white/12 bg-well text-white/80 hover:border-white/30 hover:text-white"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ShieldCheck
                      size={14}
                      weight={mev.config.enabled ? "fill" : "bold"}
                      aria-hidden
                      className={`shrink-0 ${mev.config.enabled ? "text-up" : "text-white/50"}`}
                    />
                    <span className="min-w-0">
                      <span className="block truncate text-[12px] font-semibold leading-tight text-white">
                        MEV Shield (Jito)
                      </span>
                      <span className="block truncate text-[12px] leading-tight text-white/55">
                        Private bundle · tip only
                      </span>
                    </span>
                  </span>
                  <span
                    className={`shrink-0 text-[12px] font-semibold uppercase tracking-wide ${
                      mev.config.enabled ? "text-up" : "text-white/45"
                    }`}
                  >
                    {mev.config.enabled ? "On" : "Off"}
                  </span>
                </button>

                {mev.config.enabled && (
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[12px] text-white/55">
                      <span>Jito tip</span>
                      <span className="tabular-nums text-white/75">{formatTipSol(mev.config.tipSol)} SOL</span>
                    </div>
                    <div role="group" aria-label="Jito tip amount" className="grid grid-cols-4 gap-1">
                      {JITO_TIP_PRESETS.map((preset) => {
                        const active = Math.abs(mev.config.tipSol - preset) < 1e-9;
                        const label = formatTipSol(preset);
                        return (
                          <button
                            key={preset}
                            type="button"
                            aria-pressed={active}
                            onClick={() => mev.setTipSol(preset)}
                            title={`Set Jito bundle tip to ${label} SOL`}
                            className={`inline-flex h-7 min-w-0 items-center justify-center gap-0.5 rounded-[6px] border px-1 text-[12px] font-semibold tabular-nums transition-colors ${
                              active
                                ? "border-up/60 bg-[#0f1d16] text-up"
                                : "border-white/12 bg-well text-white/80 hover:border-white/30 hover:text-white"
                            }`}
                          >
                            <SolMark size={9} monochrome className={`shrink-0 ${active ? "text-up" : "text-white/55"}`} />
                            <span className="truncate">{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  role="switch"
                  aria-checked={mev.config.dryRun}
                  onClick={() => mev.setDryRun(!mev.config.dryRun)}
                  className={`flex w-full items-center justify-between gap-2 rounded-[6px] border px-2 py-1.5 text-left transition-colors ${
                    mev.config.dryRun
                      ? "border-accent/55 bg-[#2a0b0f] text-white hover:border-accent"
                      : "border-white/12 bg-well text-white/80 hover:border-white/30 hover:text-white"
                  }`}
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[12px] font-semibold leading-tight text-white">
                      Local Pre-Flight Dry-Run
                    </span>
                    <span className="block truncate text-[12px] leading-tight text-white/55">
                      Local sBPF check before send
                    </span>
                  </span>
                  <span
                    className={`shrink-0 text-[12px] font-semibold uppercase tracking-wide ${
                      mev.config.dryRun ? "text-accent" : "text-white/45"
                    }`}
                  >
                    {mev.config.dryRun ? "On" : "Off"}
                  </span>
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Collapsible 0-RPC priority fee tier selector */}
        <AnimatePresence initial={false}>
          {feeOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="overflow-hidden"
            >
              <div className="mt-1.5 border-t border-white/[0.08] pt-1.5">
                <div role="group" aria-label="Priority fee speed" className="grid grid-cols-4 gap-1">
                  {PRIORITY_FEE_TIERS.map((tier) => {
                    const ul = computePriorityFee(tier, feeOracle);
                    const active = feeTier === tier;
                    return (
                      <button
                        key={tier}
                        type="button"
                        aria-pressed={active}
                        onClick={() => selectFeeTier(tier)}
                        title={`${PRIORITY_FEE_LABELS[tier]}: ${ul.toLocaleString("en-US")} µL/CU (${formatFeeSol(ul)} / 200k CU)`}
                        className={`flex flex-col items-center justify-center rounded-[6px] border px-0.5 py-1 text-center tabular-nums transition-colors ${
                          active
                            ? "border-blood bg-blood/25 text-white"
                            : "border-white/12 bg-well text-white/80 hover:border-accent/55 hover:bg-[#2a0b0f] hover:text-white"
                        }`}
                      >
                        <span className="text-[12px] font-semibold leading-tight">
                          {PRIORITY_FEE_LABELS[tier]}
                        </span>
                        <span className={`mt-0.5 text-[12px] leading-none ${active ? "text-white/90" : "text-white/65"}`}>
                          {formatCompactFee(ul)} µL/CU
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[12px] tabular-nums text-white/65">
                  <span
                    className="truncate"
                    title={`${feeOracle.source === "rpc-fallback" ? "RPC fallback" : feeOracle.source === "blood-svm" ? "Blood SVM fee oracle" : "Default priority fee floor"} · Estimated priority fee for 200,000 CU`}
                  >
                    {feeOracle.source === "rpc-fallback" ? "RPC fallback" : feeOracle.source === "blood-svm" ? "Blood SVM oracle" : "Default fee floor"} · ~{formatFeeSol(priorityFeeMicroLamports)}
                  </span>
                  <Way
                    href="/rpc"
                    className="inline-flex shrink-0 items-center gap-0.5 font-medium text-white/80 transition-colors hover:text-white"
                  >
                    Blood RPC <ArrowUpRight size={11} weight="bold" aria-hidden />
                  </Way>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Collapsible slippage selector */}
        <AnimatePresence initial={false}>
          {slippageOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="overflow-hidden"
            >
              <div className="pt-1.5 [&_button]:!h-7 [&_button]:!rounded-[6px] [&_button]:!text-[12px] [&_label]:!h-7 [&_label]:!rounded-[6px] [&_label]:!px-1.5 [&_label]:!text-[12px]">
                <Rates name="Slippage" value={slippage} onChange={setSlippage} choices={SLIPPAGES} most={9_900} />
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Collapsible route & fee details */}
        <AnimatePresence initial={false}>
          {routeOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="overflow-hidden"
            >
              <dl className="mt-1.5 grid gap-1 border-t border-white/[0.08] pt-1.5 text-[12px]">
                {best && pay > 0 && (
                  <DetailLine name="Rate">
                    1 {from.symbol} ≈ {short(receive / (paid || pay))} {to.symbol}
                  </DetailLine>
                )}
                <DetailLine name="Route">
                  {best && best.way.length > 0 ? (
                    <span className="inline-flex flex-wrap items-center justify-end gap-x-1 gap-y-0.5">
                      {best.way.map((hop, idx) => (
                        <span key={`${idx}-${hop}`} className="inline-flex items-center gap-1">
                          {idx > 0 && <span className="text-white/35">-&gt;</span>}
                          <VenueMark venue={placeOf(hop)} size={12} className="shrink-0" />
                          <span>{hop}</span>
                        </span>
                      ))}
                    </span>
                  ) : (
                    <span className="inline-flex items-center justify-end gap-1.5">
                      <span className="inline-flex items-center gap-1" aria-hidden>
                        <VenueMark venue="blood" size={12} className="shrink-0" />
                        <VenueMark venue="pump" size={12} className="shrink-0" />
                        <VenueMark venue="raydium" size={12} className="shrink-0" />
                        <VenueMark venue="meteora" size={12} className="shrink-0" />
                      </span>
                      <span>Auto best route</span>
                    </span>
                  )}
                </DetailLine>
                <DetailLine name="Min received">
                  {best ? `${nice(toNumber(best.least, best.to.decimals))} ${best.to.symbol}` : `${percent(1 - slippage / 10_000)} of quoted`}
                </DetailLine>
                <DetailLine name="Price impact">
                  <span className={best && best.impact >= HEAVY ? "text-down" : best && best.impact >= 0.03 ? "text-accent" : ""}>
                    {best ? percent(best.impact) : "-"}
                  </span>
                </DetailLine>
                <DetailLine name="Priority fee">
                  {PRIORITY_FEE_LABELS[feeTier]} · {formatCompactFee(priorityFeeMicroLamports)} µL/CU
                </DetailLine>
                <DetailLine name="MEV Shield">
                  <span className={mev.config.enabled ? "text-up" : "text-white/60"}>
                    {mev.config.enabled ? `Jito · ${formatTipSol(mev.config.tipSol)} SOL` : "Off · Direct QUIC"}
                  </span>
                </DetailLine>
                <DetailLine name="Venue fee">{best ? percent(best.fee) : "-"}</DetailLine>
              </dl>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Primary Blood CTA (40px) + live courier progress */}
        <div className="[&>button]:!mt-1.5 [&>button]:!h-10 [&>button]:!rounded-[8px] [&>button]:!text-[14px] [&_[aria-live]>div>div]:!mt-2 [&_[aria-live]>div>div]:!rounded-[8px] [&_[aria-live]>div>div]:!px-2.5 [&_[aria-live]>div>div]:!py-2 [&_[aria-live]>div>div]:!text-[12px]">
          <Act
            stage={stage}
            tell={setStage}
            onClick={() => void act()}
            done={got}
            tone={
              instantLowSol
                ? "blood"
                : !units && stage?.at !== "done"
                  ? "idle"
                  : side === "buy"
                    ? "buy"
                    : "sell"
            }
          >
            {ctaLabel}
          </Act>
        </div>

        {/* Inline 1-click funding escape hatch when an Instant buy exceeds available balance */}
        {showInstantFundAction && (
          <button
            type="button"
            onClick={() => openWalletDialog("fund")}
            className="mt-1.5 flex h-8 w-full items-center justify-center gap-1.5 rounded-[7px] border border-up/45 bg-up/12 px-2.5 text-[12px] font-semibold text-up transition-colors hover:border-up/75 hover:bg-up/20 hover:text-white focus-visible:outline-offset-1"
          >
            <Lightning size={13} weight="fill" aria-hidden className="shrink-0" />
            <span>{fundActionLabel}</span>
          </button>
        )}
      </div>

      {/* Embedded wallet position strip (renders its own top 1px hairline) */}
      <div className="relative z-10 bg-panel">
        <PositionStrip
          position={position}
          symbol={token.symbol}
          connected={!!address}
          onConnect={() => void connectWallet()}
          onOpenPosition={onOpenPosition}
        />
      </div>
    </section>
  );
}

function DetailLine({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="shrink-0 text-white/50">{name}</dt>
      <dd className="text-right font-medium tabular-nums text-white/85 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}
