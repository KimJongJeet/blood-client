"use client";

import { CaretDown, CaretRight, Check, Lightning, PencilSimple, SlidersHorizontal, Warning } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { doSwap, type Stage } from "@/lib/carry";
import { amountOf, readHoldings, useHoldings } from "@/lib/holdings";
import type { Market } from "@/lib/market";
import { usePools } from "@/lib/pools";
import type { WalletPosition } from "@/lib/position";
import { pumpCoin, type Quote, quote, venuesOf } from "@/lib/quote";
import { brief, dollars, fromUnits, nice, percent, SOL_MINT, type Token, toNumber, toUnits, USDC_MINT } from "@/lib/token";
import { findToken, SOL_TOKEN, USDC_TOKEN, useCommon } from "@/lib/tokens";
import { connectWallet, openWalletDialog, setWalletMode, useWalletOptions, wallet } from "@/lib/wallet";
import { Glass } from "../Glass";
import { SolMark, UsdcMark, VenueMark } from "../icons/BrandIcons";
import { Act, busy } from "../trade/Act";
import { clean } from "../trade/Amount";
import { levelOf, LOW, usable } from "../trade/AmountGlass";
import { Rates } from "../trade/Rates";
import { TokenFace } from "../trade/TokenPicker";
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
/** LocalStorage key for customizable buy presets. */
const PRESETS_KEY = "blood.buyPresets";
const DEFAULT_BUY_PRESETS = [0.1, 0.25, 0.5, 1];
const SELL_PERCENTS = [25, 50, 75, 100] as const;

export type QuickOrder = {
  side: "buy" | "sell";
  pct?: number;       // e.g. 50 or 100 (percent of held token balance)
  solAmount?: number; // e.g. 0.5 SOL
  nonce: number;      // increments so repeated clicks trigger effect
};

interface Asked {
  key: string;
  quote: Quote | null;
  why: string | null;
}

const short = (n: number) => (nice(n).length > 8 ? brief(n) : nice(n));

const formatPreset = (n: number) => Number(n.toPrecision(6)).toString();

/** Exact integer percentage of a token balance, dust-free at 100%. */
function unitsForPercent(balance: bigint, pct: number): bigint {
  if (balance <= 0n || pct <= 0) return 0n;
  if (pct >= 100) return balance;
  return (balance * BigInt(Math.round(pct * 100))) / 10_000n;
}

/** Resolves the native quote asset for a coin: SOL by default, USDC for SOL itself, or non-SOL quote if paired elsewhere. */
async function payerOf(mint: string): Promise<Token> {
  if (mint === SOL_MINT) return USDC_TOKEN;
  const coin = await pumpCoin(mint).catch(() => null);
  const other = coin && coin.at !== "away" ? coin.quote.mint : (await venuesOf(mint, SOL_MINT).catch(() => null))?.against;
  return (other && other !== SOL_MINT && (await findToken(other))) || SOL_TOKEN;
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
  const walletOptions = useWalletOptions();
  const isInstant = Boolean(address && instant);
  const externalWalletName = externalWalletId
    ? walletOptions.find(({ id }) => id === externalWalletId)?.name ?? null
    : null;
  const common = useCommon();
  const holdings = useHoldings();
  const pools = usePools() ?? [];

  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [payer, setPayer] = useState<Token>(() => (token.mint === SOL_MINT ? USDC_TOKEN : SOL_TOKEN));
  const [text, setText] = useState("");
  const [slippage, setSlippage] = useState(SLIPPAGES[1]);
  const [slippageOpen, setSlippageOpen] = useState(false);
  const [routeOpen, setRouteOpen] = useState(false);
  const [buyPresets, setBuyPresets] = useState<number[]>(DEFAULT_BUY_PRESETS);
  const [editingPresets, setEditingPresets] = useState(false);
  const [draftPresets, setDraftPresets] = useState<string[]>(() => DEFAULT_BUY_PRESETS.map(formatPreset));
  const [stage, setStage] = useState<Stage | null>(null);
  const [asked, setAsked] = useState<Asked>({ key: "", quote: null, why: null });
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

  // Hydrate persisted buy presets on client mount to guarantee zero SSR mismatch.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(PRESETS_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (
        Array.isArray(parsed) &&
        parsed.length === 4 &&
        parsed.every((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 1_000_000)
      ) {
        setBuyPresets(parsed);
        setDraftPresets(parsed.map(formatPreset));
      }
    } catch {
      // Ignore unavailable or malformed localStorage.
    }
  }, []);

  // Resolve quote payer whenever the coin mint changes, and reset transient order state on coin switch.
  useEffect(() => {
    let cancelled = false;
    const fallback = token.mint === SOL_MINT ? USDC_TOKEN : SOL_TOKEN;
    setPayer(fallback);
    if (prevMint.current !== token.mint) {
      prevMint.current = token.mint;
      pendingOrder.current = null;
      setSide("buy");
      setText("");
      setStage(null);
      setAsked({ key: "", quote: null, why: null });
      setEditingPresets(false);
    }
    if (token.mint !== SOL_MINT) {
      void payerOf(token.mint).then((resolved) => {
        if (!cancelled) setPayer(resolved);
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
  const maxUsable = usable(from, balance ?? 0n, KEEP);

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
        const most = usable(payer, curPayerBal, KEEP);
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
    const timer = setTimeout(async () => {
      try {
        const best = await quote(known.current, from, to, units, slippage, stop.signal);
        if (!stop.signal.aborted) setAsked({ key, quote: best, why: null });
      } catch (error) {
        if (!stop.signal.aborted) setAsked({ key, quote: null, why: error instanceof Error ? error.message : null });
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
    if (t.mint === token.mint) return market?.price ?? token.price ?? common.find(({ mint }) => mint === t.mint)?.price ?? null;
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

  const act = async () => {
    const user = address ?? (await connectWallet());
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
        ready = await quote(known.current, from, to, units, slippage, stop.signal);
        setAsked({ key, quote: ready, why: null });
      } catch (error) {
        setFetchingNow(false);
        return setStage({ at: "failed", why: error instanceof Error ? error.message : "Could not quote this order." });
      }
      setFetchingNow(false);
    }
    const outNum = toNumber(ready.out, ready.to.decimals);
    setGot(`${side === "buy" ? "Bought" : "Received"} ~${nice(outNum)} ${to.symbol}`);
    await doSwap(user, ready, setStage);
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
      {address && (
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
                  <span className="text-white/65 transition-colors group-hover/inst:text-white">0 popups</span>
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
                      className="inline-flex h-7 items-center whitespace-nowrap px-1 text-[11.5px] font-medium text-white/55 transition-colors hover:text-white focus-visible:outline-offset-1"
                    >
                      Ext
                    </button>
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              <span className="truncate text-white/55">Wallet popup mode</span>
              <button
                type="button"
                onClick={() => {
                  if (instantAddress) setWalletMode("instant");
                  else openWalletDialog("instant");
                }}
                title={
                  instantAddress
                    ? "Switch to your Blood Instant Wallet for 1-click zero-popup trades"
                    : "Create a self-custodial Instant Wallet for 1-click zero-popup trades"
                }
                className="group/en inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap px-1 text-[12px] font-semibold text-up transition-colors hover:text-white focus-visible:outline-offset-1"
              >
                <Lightning size={12} weight="fill" aria-hidden className="shrink-0 text-up" />
                <span>Enable 1-click</span>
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
          <div className="flex h-4 items-center justify-between gap-2 text-[11.5px] leading-none">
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
                <TokenFace token={from} className="size-5 text-[11px]" />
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
                className="h-7 rounded-[6px] border border-white/12 bg-well px-2 text-[11.5px] font-semibold text-white/75 transition-colors hover:border-white/30 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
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

        {/* Compact quote & execution meta row (24px) */}
        <div className="mt-1.5 flex items-center justify-between gap-2 text-[11.5px]">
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
              <span className="block truncate text-white/50">0% fee · Direct to leader</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setSlippageOpen((open) => !open)}
              aria-expanded={slippageOpen}
              title="Slippage tolerance"
              className={`flex h-6 items-center gap-1 rounded-[6px] border px-1.5 font-semibold tabular-nums transition-colors ${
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
              onClick={() => setRouteOpen((open) => !open)}
              aria-expanded={routeOpen}
              title="Route & execution details"
              className={`flex h-6 items-center gap-1 rounded-[6px] px-1 font-semibold transition-colors ${
                routeOpen ? "text-white" : "text-white/60 hover:text-white"
              }`}
            >
              {best?.way[0] && <VenueMark venue={best.way[0]} size={12} className="shrink-0" />}
              Route
              <CaretDown size={11} weight="bold" className={`transition-transform duration-200 ${routeOpen ? "rotate-180" : ""}`} />
            </button>
          </div>
        </div>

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
              <dl className="mt-1.5 grid gap-1 border-t border-white/[0.08] pt-1.5 text-[11.5px]">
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
                          <VenueMark venue={hop} size={12} className="shrink-0" />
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
                <DetailLine name="Venue fee">{best ? percent(best.fee) : "-"}</DetailLine>
              </dl>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Primary Blood CTA (40px) + live courier progress */}
        <div className="[&>button]:!mt-1.5 [&>button]:!h-10 [&>button]:!rounded-[8px] [&>button]:!text-[14px] [&_[aria-live]>div>div]:!mt-2 [&_[aria-live]>div>div]:!rounded-[8px] [&_[aria-live]>div>div]:!px-2.5 [&_[aria-live]>div>div]:!py-2 [&_[aria-live]>div>div]:!text-[12px]">
          <Act
            stage={stage}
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
