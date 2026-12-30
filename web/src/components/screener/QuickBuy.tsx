"use client";

import { ArrowUpRight, CaretDown, Check, Lightning, ShieldCheck, SpinnerGap, WarningCircle, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { elsewhere } from "@/lib/block";
import { doSwap, type Stage } from "@/lib/carry";
import { readHoldings } from "@/lib/holdings";
import { formatTipSol, JITO_TIP_PRESETS, loadMevShieldConfig, solToTipLamports } from "@/lib/mev-shield";
import { pictureOf } from "@/lib/picture";
import { readPools } from "@/lib/pools";
import { feeWords, quote } from "@/lib/quote";
import { createStore } from "@/lib/store";
import { nice, SOL_MINT, type Token, toNumber, toUnits } from "@/lib/token";
import { findToken, SOL_TOKEN } from "@/lib/tokens";
import {
  getTradeWalletState,
  SERVER_TRADE_WALLET_STATE,
  subscribeTradeWallet,
} from "@/lib/trade-wallet";
import { useMevShield } from "@/lib/use-mev-shield";
import { connectWallet, openWalletDialog, setWalletMode, wallet } from "@/lib/wallet";
import { SolMark } from "../icons/BrandIcons";
import { Way } from "../Way";
import type { Line } from "./lines";
import {
  DEFAULT_QUICK_BUY,
  formatFeeMicroLamports,
  formatFeeSol,
  formatQuickSol,
  type LiveFeeTiers,
  parseQuickSol,
  QUICK_BUY_FEE_TIERS,
  QUICK_BUY_KEY,
  QUICK_BUY_PRESETS,
  QUICK_BUY_SLIPPAGES,
  type QuickBuyConfig,
  type QuickBuyFeeTier,
  resolveQuickBuyFeeMicroLamports,
  sanitizeQuickBuyConfig,
} from "./quick-buy-prefs";

/** Floating quick-buy execution state per mint + toolbar SOL/slippage/priority-fee store. */

type RowStatus = "idle" | "quoting" | "signing" | "sending" | "done" | "error";

export interface QuickBuyNotice {
  id: number;
  mint: string;
  symbol: string;
  status: Exclude<RowStatus, "idle">;
  text: string;
  meta?: string;
  signature?: string;
  action?: "fund";
}

interface CachedLiveFees {
  tiers: LiveFeeTiers;
  source: "blood-svm" | "rpc-fallback";
  fetchedAt: number;
}

const FEE_TIER_LABELS: Record<QuickBuyFeeTier, string> = {
  auto: "Auto",
  fast: "Fast",
  turbo: "Turbo",
  ultra: "Ultra",
};

const LIVE_FEES_TTL_MS = 5_000;
const QUICK_BUY_FEE_TIMEOUT_MS = 800;
const NEEDS_FUNDING = /enough|insufficient|lamports|balance|funds/i;

const configStore = createStore<QuickBuyConfig>(DEFAULT_QUICK_BUY);
const rowStatusStore = createStore<Record<string, RowStatus>>({});
const noticeStore = createStore<{ notice: QuickBuyNotice | null }>({ notice: null });

let hydrated = false;
let noticeSeq = 0;
let cachedLiveFees: CachedLiveFees | null = null;
let inflightLiveFees: Promise<CachedLiveFees | null> | null = null;
const resetTimers = new Map<string, ReturnType<typeof setTimeout>>();

function parseLiveFeesPayload(raw: unknown): CachedLiveFees | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as {
    source?: unknown;
    tiers?: Record<string, { microLamportsPerCu?: unknown } | undefined>;
  };
  const tiers = body.tiers;
  if (!tiers || typeof tiers !== "object") return null;
  const readTier = (key: "fast" | "turbo" | "ultra") => {
    const value = tiers[key]?.microLamportsPerCu;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const fast = readTier("fast");
  const turbo = readTier("turbo");
  const ultra = readTier("ultra");
  if (fast === undefined && turbo === undefined && ultra === undefined) return null;
  return {
    tiers: { fast, turbo, ultra },
    source: body.source === "rpc-fallback" ? "rpc-fallback" : "blood-svm",
    fetchedAt: Date.now(),
  };
}

function fetchLiveFees(): Promise<CachedLiveFees | null> {
  if (cachedLiveFees && Date.now() - cachedLiveFees.fetchedAt < LIVE_FEES_TTL_MS) {
    return Promise.resolve(cachedLiveFees);
  }
  if (!inflightLiveFees) {
    inflightLiveFees = fetch("/api/fees", {
      cache: "no-store",
      signal: AbortSignal.timeout(2_500),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        const parsed = parseLiveFeesPayload(json);
        if (parsed) cachedLiveFees = parsed;
        return parsed;
      })
      .catch(() => null)
      .finally(() => {
        inflightLiveFees = null;
      });
  }
  return inflightLiveFees;
}

/** Reads cached live 0-RPC Blood SVM priority fees, capping cold-cache waits so Quick Buy never stalls. */
async function readLiveFees(maxWaitMs: number): Promise<CachedLiveFees | null> {
  if (cachedLiveFees && Date.now() - cachedLiveFees.fetchedAt < LIVE_FEES_TTL_MS) {
    return cachedLiveFees;
  }
  const pending = fetchLiveFees();
  return new Promise<CachedLiveFees | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(cachedLiveFees);
      }
    }, maxWaitMs);
    pending.then((value) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(value ?? cachedLiveFees);
      }
    });
  });
}

function persistConfig(next: QuickBuyConfig) {
  try {
    localStorage.setItem(QUICK_BUY_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function setQuickBuyConfig(patch: Partial<QuickBuyConfig>) {
  const next = sanitizeQuickBuyConfig({ ...configStore.get(), ...patch });
  configStore.set(next);
  persistConfig(next);
}

/** SSR-safe quick-buy SOL & slippage store backed by localStorage after hydration. */
export function useQuickBuyConfig(): QuickBuyConfig {
  const config = configStore.use();
  useEffect(() => {
    if (hydrated) return;
    hydrated = true;
    try {
      const raw = localStorage.getItem(QUICK_BUY_KEY);
      if (raw) configStore.set(sanitizeQuickBuyConfig(JSON.parse(raw)));
    } catch {
      // Ignore malformed stored values.
    }
  }, []);
  return config;
}

function setRowStatus(mint: string, status: RowStatus, autoResetMs?: number) {
  const prev = resetTimers.get(mint);
  if (prev) {
    clearTimeout(prev);
    resetTimers.delete(mint);
  }
  const current = rowStatusStore.get();
  if (status === "idle") {
    if (!(mint in current)) return;
    const { [mint]: _, ...rest } = current;
    rowStatusStore.set(rest);
    return;
  }
  rowStatusStore.set({ ...current, [mint]: status });
  if (autoResetMs) {
    const timer = setTimeout(() => {
      resetTimers.delete(mint);
      setRowStatus(mint, "idle");
    }, autoResetMs);
    resetTimers.set(mint, timer);
  }
}

function showNotice(
  mint: string,
  symbol: string,
  status: Exclude<RowStatus, "idle">,
  text: string,
  signature?: string,
  action?: QuickBuyNotice["action"],
  meta?: string,
) {
  const id = ++noticeSeq;
  noticeStore.set({ notice: { id, mint, symbol, status, text, meta, signature, action } });
  if (status === "done" || status === "error") {
    setTimeout(() => {
      if (noticeStore.get().notice?.id === id) noticeStore.set({ notice: null });
    }, status === "done" ? 8_000 : action === "fund" ? 9_000 : 6_500);
  }
}

/** Resolves enough token metadata to quote and build a swap instruction immediately. */
async function resolveTargetToken(line: Line): Promise<Token> {
  if (line.decimals !== null && line.newer !== null) {
    return {
      mint: line.mint,
      symbol: line.symbol || line.mint.slice(0, 4),
      name: line.name || line.symbol || line.mint.slice(0, 6),
      image: pictureOf(line.mint),
      decimals: line.decimals,
      newer: line.newer,
      price: line.price,
    };
  }
  const found = await findToken(line.mint).catch(() => null);
  if (found) return found;
  return {
    mint: line.mint,
    symbol: line.symbol || line.mint.slice(0, 4),
    name: line.name || line.symbol || line.mint.slice(0, 6),
    image: pictureOf(line.mint),
    decimals: line.decimals ?? 6,
    newer: line.newer ?? true,
    price: line.price,
  };
}

/** Executes a one-click SOL -> Token quick buy directly from the screener without leaving the page. */
async function executeQuickBuy(line: Line) {
  if (line.mint === SOL_MINT) return;
  const active = rowStatusStore.get()[line.mint];
  if (active === "quoting" || active === "signing" || active === "sending") return;

  const { solAmount, slippageBps, priorityTier } = configStore.get();
  const label = line.symbol || line.mint.slice(0, 5);
  const units = toUnits(String(solAmount), SOL_TOKEN.decimals);
  if (units <= 0n) {
    showNotice(line.mint, label, "error", "Set a valid quick-buy SOL amount first.");
    return;
  }

  const vaultState = getTradeWalletState();
  let user = wallet.get().address;
  if (!user) {
    if (vaultState.storageError) {
      openWalletDialog("instant");
      showNotice(line.mint, label, "error", "Browser storage failed. Check your encrypted vault before trading.");
      return;
    }
    if (vaultState.status === "legacy_unencrypted") {
      openWalletDialog("instant");
      showNotice(line.mint, label, "error", "Encrypt your legacy unencrypted Trade Wallet with a passcode first.");
      return;
    }
    user = await connectWallet(vaultState.status === "locked" ? "instant" : "default");
    if (!user) return;
  }

  const isInstant = wallet.get().instant;

  setRowStatus(line.mint, "quoting");
  showNotice(line.mint, label, "quoting", `Quoting ${formatQuickSol(solAmount)} SOL -> ${label}…`);

  try {
    const [target, pools, liveFees] = await Promise.all([
      resolveTargetToken(line),
      readPools(),
      readLiveFees(QUICK_BUY_FEE_TIMEOUT_MS),
    ]);
    const priorityFeeMicroLamports = resolveQuickBuyFeeMicroLamports(priorityTier, liveFees?.tiers);
    const mev = loadMevShieldConfig();
    const jitoTipLamports = mev.enabled ? solToTipLamports(mev.tipSol) : 0;
    const best = await quote(pools, SOL_TOKEN, target, units, slippageBps, AbortSignal.timeout(12_000));
    const estOut = nice(toNumber(best.out, best.to.decimals));

    let finalStage: Stage | null = null;
    await doSwap(
      user,
      best,
      (stage) => {
        finalStage = stage;
        if (stage.at === "signing") {
          setRowStatus(line.mint, "signing");
          showNotice(
            line.mint,
            label,
            "signing",
            isInstant
              ? `Instant signing ${formatQuickSol(solAmount)} SOL -> ~${estOut} ${label}…`
              : `Approve ${formatQuickSol(solAmount)} SOL -> ~${estOut} ${label}`,
          );
        } else if (stage.at === "sending") {
          setRowStatus(line.mint, "sending");
          const { leaders } = stage.journey;
          showNotice(
            line.mint,
            label,
            "sending",
            mev.enabled
              ? `Sending private Jito bundle (${best.way.join(" -> ")})…`
              : leaders > 0
                ? `Sent to ${leaders} leader${leaders === 1 ? "" : "s"} via QUIC…`
                : `Sending to leader (${best.way.join(" -> ")})…`,
            stage.journey.signature,
            undefined,
            mev.enabled
              ? `${feeWords(best)} · ${formatTipSol(mev.tipSol)} SOL tip`
              : leaders > 0
                ? `${feeWords(best)} · ${best.way.join(" -> ")}`
                : undefined,
          );
        } else if (stage.at === "done") {
          setRowStatus(line.mint, "done", 3_000);
          const { leaders, ms, helped } = stage.journey;
          const secs = ms && ms > 0 ? (ms / 1000).toFixed(1) : null;
          const landing = mev.enabled
            ? `${secs ? `landed in ${secs}s via ` : "landed via "}Jito MEV Shield`
            : secs && leaders > 0
              ? `landed in ${secs}s via ${leaders} leader${leaders === 1 ? "" : "s"}`
              : secs
                ? `landed in ${secs}s`
                : leaders > 0
                  ? `landed via ${leaders} leader${leaders === 1 ? "" : "s"}`
                  : `${formatQuickSol(solAmount)} SOL${helped ? " · RPC assist" : ""}`;
          const landingDetail = `${feeWords(best)} · ${landing}`;
          showNotice(
            line.mint,
            label,
            "done",
            `Bought ~${estOut} ${label}${secs ? ` in ${secs}s` : ""}${mev.enabled ? " · Jito" : leaders > 0 ? ` · ${leaders}L QUIC` : ""}`,
            stage.journey.signature,
            undefined,
            landingDetail,
          );
        } else if (stage.at === "failed") {
          setRowStatus(line.mint, "error", 3_000);
          const action = isInstant && NEEDS_FUNDING.test(stage.why) ? "fund" : undefined;
          showNotice(line.mint, label, "error", stage.why, undefined, action);
        }
      },
      {
        priorityFeeMicroLamports,
        mevShield: mev.enabled,
        jitoTipLamports,
        dryRun: mev.dryRun,
      },
    );

    if ((finalStage as Stage | null)?.at === "done") {
      void readHoldings();
    }
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : "Could not quote this coin right now.";
    setRowStatus(line.mint, "error", 3_000);
    showNotice(line.mint, label, "error", message);
  }
}

/** Compact toolbar control placed beside Filters to set Quick Buy SOL amount and slippage. */
export function QuickBuyControl() {
  const { address, instant, instantAddress } = wallet.use();
  const vault = useSyncExternalStore(
    subscribeTradeWallet,
    getTradeWalletState,
    () => SERVER_TRADE_WALLET_STATE,
  );
  const isInstant = Boolean(address && instant);
  const config = useQuickBuyConfig();
  const mev = useMevShield();
  const [text, setText] = useState(() => formatQuickSol(config.solAmount));
  const [open, setOpen] = useState(false);
  const [liveFees, setLiveFees] = useState<CachedLiveFees | null>(() => cachedLiveFees);
  const box = useRef<HTMLDivElement>(null);
  const focused = useRef(false);

  // Sync displayed text whenever stored config updates externally (hydration or preset click).
  useEffect(() => {
    if (!focused.current) setText(formatQuickSol(config.solAmount));
  }, [config.solAmount]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const refresh = () => {
      void fetchLiveFees().then((next) => {
        if (active && next) setLiveFees(next);
      });
    };
    refresh();
    const timer = setInterval(refresh, LIVE_FEES_TTL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onAway = (event: Event) => {
      if (event instanceof KeyboardEvent) {
        if (event.key === "Escape") setOpen(false);
      } else if (!box.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    addEventListener("pointerdown", onAway);
    addEventListener("keydown", onAway);
    return () => {
      removeEventListener("pointerdown", onAway);
      removeEventListener("keydown", onAway);
    };
  }, [open]);

  const invalid = text.trim() !== "" && parseQuickSol(text) === null;
  const activeFeeMicroLamports = resolveQuickBuyFeeMicroLamports(
    config.priorityTier,
    liveFees?.tiers,
  );

  const handleType = (next: string) => {
    setText(next);
    const parsed = parseQuickSol(next);
    if (parsed !== null) setQuickBuyConfig({ solAmount: parsed });
  };

  const handleBlur = () => {
    focused.current = false;
    const parsed = parseQuickSol(text);
    if (parsed !== null) {
      setQuickBuyConfig({ solAmount: parsed });
      setText(formatQuickSol(parsed));
    } else {
      setText(formatQuickSol(config.solAmount));
    }
  };

  return (
    <div ref={box} className="relative shrink-0">
      <div
        className={`flex h-11 items-center rounded-[11px] border bg-[#131315] pl-2.5 pr-1 transition-colors ${
          invalid
            ? "border-down"
            : open
              ? isInstant
                ? "border-up/55 bg-[#0f1a15]"
                : "border-accent/65 bg-[#1b090c]"
              : "border-white/20 hover:border-white/35"
        }`}
      >
        <Lightning
          size={15}
          weight="fill"
          aria-hidden
          className={`shrink-0 transition-colors ${isInstant ? "text-up" : "text-accent"}`}
        />
        {mev.config.enabled && (
          <span
            title={`MEV Shield (Jito) active · ${formatTipSol(mev.config.tipSol)} SOL tip`}
            className="ml-1 inline-flex shrink-0 items-center text-up"
          >
            <ShieldCheck size={14} weight="fill" aria-hidden />
          </span>
        )}
        <label htmlFor="screener-quick-buy-sol" className="ml-1.5 whitespace-nowrap text-[13px] font-medium text-white/65 max-sm:sr-only">
          Buy
        </label>
        <SolMark size={12} monochrome className="ml-1.5 shrink-0 text-white/70" />
        <input
          id="screener-quick-buy-sol"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          aria-label="Quick buy amount in SOL"
          aria-invalid={invalid || undefined}
          value={text}
          onFocus={() => {
            focused.current = true;
          }}
          onBlur={handleBlur}
          onChange={(event) => handleType(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") (event.target as HTMLInputElement).blur();
          }}
          className="h-7 w-[40px] bg-transparent pl-1 text-left text-[14px] font-semibold tabular-nums text-white outline-none selection:bg-blood/50 sm:w-[46px]"
        />
        <button
          type="button"
          onClick={() => setOpen((now) => !now)}
          aria-expanded={open}
          aria-label="Quick buy presets, slippage, priority fee, and MEV Shield"
          title={
            isInstant
              ? `Quick buy settings · Instant 1-click (${config.slippageBps / 100}% slippage · ${FEE_TIER_LABELS[config.priorityTier]} fee${mev.config.enabled ? ` · MEV Shield ${formatTipSol(mev.config.tipSol)} SOL` : ""})`
              : `Quick buy settings (${config.slippageBps / 100}% slippage · ${FEE_TIER_LABELS[config.priorityTier]} fee${mev.config.enabled ? ` · MEV Shield ${formatTipSol(mev.config.tipSol)} SOL` : ""})`
          }
          className="grid size-8 place-items-center rounded-[8px] text-white/60 transition-colors hover:bg-white/10 hover:text-white"
        >
          <CaretDown
            size={13}
            weight="bold"
            className={`transition-transform duration-150 ${open ? "rotate-180" : ""}`}
          />
        </button>
      </div>

      {open && (
        <div
          role="dialog"
          aria-label="Quick buy settings"
          className="absolute top-[calc(100%+8px)] z-50 max-h-[calc(100dvh-7rem)] w-[288px] max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-[14px] border border-white/18 bg-panel p-3.5 shadow-[0_24px_60px_rgba(0,0,0,0.82)] [scrollbar-width:thin] max-sm:left-0 sm:right-0"
        >
          <div className="flex items-center justify-between text-[12px] text-white/55">
            <span className="font-semibold text-white">Quick buy amount</span>
            <span className="inline-flex items-center gap-1 tabular-nums">
              <SolMark size={11} className="shrink-0" />
              {formatQuickSol(config.solAmount)} SOL
            </span>
          </div>
          <div className="mt-2 grid grid-cols-3 gap-1.5">
            {QUICK_BUY_PRESETS.map((preset) => {
              const active = Math.abs(config.solAmount - preset) < 1e-6;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setQuickBuyConfig({ solAmount: preset });
                    setText(formatQuickSol(preset));
                  }}
                  aria-pressed={active}
                  aria-label={`${formatQuickSol(preset)} SOL`}
                  className={`inline-flex h-8 items-center justify-center gap-1.5 rounded-[8px] border text-[13px] font-semibold tabular-nums transition-colors ${
                    active
                      ? "border-accent bg-blood text-white"
                      : "border-white/12 bg-well text-white/80 hover:border-white/30 hover:text-white"
                  }`}
                >
                  <SolMark size={11} className="shrink-0" />
                  <span>{formatQuickSol(preset)}</span>
                </button>
              );
            })}
          </div>

          <div className="mt-3.5 flex items-center justify-between border-t border-white/10 pt-3 text-[12px] text-white/55">
            <span className="font-semibold text-white">Slippage</span>
            <span className="tabular-nums">{config.slippageBps / 100}%</span>
          </div>
          <div className="mt-2 grid grid-cols-5 gap-1">
            {QUICK_BUY_SLIPPAGES.map((bps) => {
              const active = config.slippageBps === bps;
              return (
                <button
                  key={bps}
                  type="button"
                  onClick={() => setQuickBuyConfig({ slippageBps: bps })}
                  aria-pressed={active}
                  className={`h-7 rounded-[7px] border text-[12px] font-semibold tabular-nums transition-colors ${
                    active
                      ? "border-white/40 bg-white/[0.15] text-white"
                      : "border-white/12 bg-well text-white/65 hover:border-white/30 hover:text-white"
                  }`}
                >
                  {bps / 100}%
                </button>
              );
            })}
          </div>

          <div className="mt-3.5 border-t border-white/10 pt-3">
            <div className="flex items-center justify-between text-[12px] text-white/55">
              <span className="font-semibold text-white">Priority fee</span>
              <span className="tabular-nums text-white/50">
                {liveFees?.source === "rpc-fallback" ? "RPC fallback" : "Blood SVM"}
              </span>
            </div>
            <div className="mt-2 grid grid-cols-4 gap-1">
              {QUICK_BUY_FEE_TIERS.map((tier) => {
                const active = config.priorityTier === tier;
                return (
                  <button
                    key={tier}
                    type="button"
                    onClick={() => setQuickBuyConfig({ priorityTier: tier })}
                    aria-pressed={active}
                    className={`h-7 rounded-[7px] border text-[12px] font-semibold transition-colors ${
                      active
                        ? "border-blood bg-blood/25 text-white"
                        : "border-white/12 bg-well text-white/75 hover:border-accent/55 hover:bg-[#2a0b0f] hover:text-white"
                    }`}
                  >
                    {FEE_TIER_LABELS[tier]}
                  </button>
                );
              })}
            </div>
            <div className="mt-2 flex items-center justify-between gap-2 text-[12px] leading-tight text-white/65">
              <span
                className="truncate tabular-nums"
                title="Live Blood SVM priority fee rate and estimated cost for 200,000 compute units"
              >
                {formatFeeMicroLamports(activeFeeMicroLamports)} µL/CU · ~{formatFeeSol(activeFeeMicroLamports)}
              </span>
              <Way
                href="/rpc"
                onClick={() => setOpen(false)}
                className="inline-flex shrink-0 items-center gap-0.5 font-medium text-white/80 transition-colors hover:text-white"
              >
                Blood RPC <ArrowUpRight size={11} weight="bold" aria-hidden />
              </Way>
            </div>
          </div>

          <div className="mt-3.5 border-t border-white/10 pt-3">
            <div className="flex items-center justify-between text-[12px] text-white/55">
              <span className="font-semibold text-white">MEV Shield (Jito)</span>
              <span className={mev.config.enabled ? "text-up" : "text-white/50"}>
                {mev.config.enabled ? "Private Jito bundle" : "Direct QUIC"}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={mev.config.enabled}
              onClick={() => mev.toggleEnabled()}
              className={`mt-2 flex h-8 w-full items-center justify-between gap-2 rounded-[8px] border px-2.5 text-[12.5px] font-semibold transition-colors ${
                mev.config.enabled
                  ? "border-up/60 bg-[#0f1d16] text-up hover:border-up"
                  : "border-white/12 bg-well text-white/80 hover:border-white/30 hover:text-white"
              }`}
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <ShieldCheck
                  size={14}
                  weight={mev.config.enabled ? "fill" : "bold"}
                  aria-hidden
                  className={`shrink-0 ${mev.config.enabled ? "text-up" : "text-white/50"}`}
                />
                <span className="truncate">MEV Shield</span>
              </span>
              <span
                className={`shrink-0 text-[12px] uppercase tracking-wide ${
                  mev.config.enabled ? "text-up" : "text-white/45"
                }`}
              >
                {mev.config.enabled ? "On" : "Off"}
              </span>
            </button>

            {mev.config.enabled && (
              <div className="mt-2">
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
                        title={`Set Jito tip to ${label} SOL`}
                        className={`inline-flex h-7 min-w-0 items-center justify-center gap-0.5 rounded-[7px] border px-1 text-[12px] font-semibold tabular-nums transition-colors ${
                          active
                            ? "border-up/60 bg-[#0f1d16] text-up"
                            : "border-white/12 bg-well text-white/75 hover:border-white/30 hover:text-white"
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
              className={`mt-2 flex h-8 w-full items-center justify-between gap-2 rounded-[8px] border px-2.5 text-[12px] transition-colors ${
                mev.config.dryRun
                  ? "border-accent/55 bg-[#2a0b0f] text-white hover:border-accent"
                  : "border-white/12 bg-well text-white/75 hover:border-white/30 hover:text-white"
              }`}
            >
              <span className="min-w-0 truncate text-left">
                <span className="font-semibold text-white">Local Dry-Run</span>
                <span className="ml-1.5 text-[12px] text-white/55">Local sBPF check</span>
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

          <div className="mt-3.5 border-t border-white/10 pt-3">
            <div className="flex items-center justify-between text-[12px] text-white/55">
              <span className="font-semibold text-white">Signing</span>
              {isInstant ? (
                <span className="inline-flex items-center gap-1 font-medium text-up">
                  <Lightning size={12} weight="fill" aria-hidden className="shrink-0 text-up" />
                  Instant · 0 popups
                </span>
              ) : vault.storageError ? (
                <span className="font-medium text-down">Storage error</span>
              ) : vault.legacyPublicKey ? (
                <span className="font-medium text-accent">Legacy wallet</span>
              ) : vault.status === "locked" ? (
                <span>Vault locked</span>
              ) : (
                <span>Wallet popup</span>
              )}
            </div>
            {isInstant ? (
              <div className="mt-2 grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    openWalletDialog("fund");
                  }}
                  className="flex h-8 w-full items-center justify-center rounded-[8px] border border-white/15 bg-well text-[12.5px] font-semibold text-white/90 transition-colors hover:border-white/35 hover:text-white"
                >
                  Fund
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    openWalletDialog("instant");
                  }}
                  className="flex h-8 w-full items-center justify-center rounded-[8px] border border-white/15 bg-well text-[12.5px] font-semibold text-white/90 transition-colors hover:border-white/35 hover:text-white"
                >
                  Vault / Lock
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  if (vault.status === "unlocked" && instantAddress) setWalletMode("instant");
                  else openWalletDialog("instant");
                }}
                className="mt-2 flex h-8 w-full items-center justify-center gap-1.5 rounded-[8px] border border-white/15 bg-well text-[12.5px] font-semibold text-white/90 transition-colors hover:border-up/50 hover:bg-[#0f1a15] hover:text-up"
              >
                <Lightning size={12} weight="fill" aria-hidden className="shrink-0 text-up" />
                {vault.legacyPublicKey
                  ? "Encrypt legacy wallet"
                  : vault.status === "locked"
                    ? "Unlock 1-click vault"
                    : "Enable 1-click"}
              </button>
            )}
          </div>

          <p className="mt-3 border-t border-white/10 pt-2.5 text-[12px] leading-snug text-white/60">
            {mev.config.enabled
              ? `0% Blood fee · private Jito bundle (${formatTipSol(mev.config.tipSol)} SOL tip).`
              : "0% Blood fee · routed straight to the leader via Blood Courier."}
          </p>
        </div>
      )}
    </div>
  );
}

/** One-click Quick Buy button rendered inside each screener row. Stops row link navigation cleanly. */
export function QuickBuyButton({ line, compact = false }: { line: Line; compact?: boolean }) {
  const { solAmount } = useQuickBuyConfig();
  const { address, instant } = wallet.use();
  const isInstant = Boolean(address && instant);
  const status = rowStatusStore.use()[line.mint] ?? "idle";

  if (line.mint === SOL_MINT) {
    return <span className="text-[12px] text-white/25">-</span>;
  }

  const busy = status === "quoting" || status === "signing" || status === "sending";
  const amountLabel = formatQuickSol(solAmount);

  const statusLabel =
    status === "quoting"
      ? "Quote…"
      : status === "signing"
        ? "Sign…"
        : status === "sending"
          ? "Send…"
          : status === "done"
            ? "Bought"
            : status === "error"
              ? "Retry"
              : null;

  const look =
    status === "done"
      ? "border-up/60 bg-up/15 text-up"
      : status === "error"
        ? "border-down/60 bg-down/15 text-down hover:bg-down/25"
        : busy
          ? "border-accent/60 bg-[#320910] text-white/85"
          : "border-blood/60 bg-[#24060b] text-white hover:border-accent hover:bg-blood";

  return (
    <button
      type="button"
      disabled={busy}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void executeQuickBuy(line);
      }}
      title={`Quick buy ${line.symbol} with ${amountLabel} SOL (0% Blood fee)`}
      aria-label={`Quick buy ${line.symbol} for ${amountLabel} SOL`}
      className={`relative z-10 inline-flex items-center justify-center gap-1 rounded-[8px] border font-semibold tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white ${
        compact ? "h-8 min-w-[60px] px-2 text-[12.5px]" : "h-8 min-w-[84px] px-2.5 text-[12.5px]"
      } ${look}`}
    >
      {busy ? (
        <>
          <SpinnerGap size={13} weight="bold" className="shrink-0 animate-spin" />
          <span className="truncate">{statusLabel}</span>
        </>
      ) : status === "done" ? (
        <>
          <Check size={13} weight="bold" className="shrink-0" />
          <span className="truncate">{statusLabel}</span>
        </>
      ) : status === "error" ? (
        <>
          <WarningCircle size={13} weight="bold" className="shrink-0" />
          <span className="truncate">{statusLabel}</span>
        </>
      ) : (
        <>
          <Lightning
            size={12}
            weight="fill"
            className={`shrink-0 transition-colors ${isInstant ? "text-up group-hover:text-white" : "text-accent group-hover:text-white"}`}
          />
          <SolMark size={11} monochrome className="shrink-0 text-white/85" />
          <span className="truncate">{amountLabel}</span>
        </>
      )}
    </button>
  );
}

/** Floating bottom-right status notification for Quick Buy execution progress & signature links. */
export function QuickBuyToast() {
  const { notice } = noticeStore.use();
  if (!notice) return null;

  const busy = notice.status === "quoting" || notice.status === "signing" || notice.status === "sending";
  const border =
    notice.status === "done"
      ? "border-up/45"
      : notice.status === "error"
        ? "border-down/50"
        : "border-accent/50";

  return (
    <div
      role="status"
      aria-live="polite"
      className={`fixed bottom-4 right-4 z-50 flex max-w-[min(410px,calc(100vw-2rem))] items-center gap-3 rounded-[12px] border bg-[#111113]/95 px-3.5 py-2.5 text-[13.5px] shadow-[0_18px_48px_rgba(0,0,0,0.75)] backdrop-blur ${border}`}
    >
      <span className="shrink-0">
        {busy ? (
          <SpinnerGap size={17} weight="bold" className="animate-spin text-accent" />
        ) : notice.status === "done" ? (
          <Check size={17} weight="bold" className="text-up" />
        ) : (
          <WarningCircle size={17} weight="fill" className="text-down" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <p
          className={
            notice.status === "error"
              ? "line-clamp-2 font-semibold leading-snug text-white"
              : "truncate font-semibold tabular-nums text-white"
          }
        >
          {notice.text}
        </p>
        {notice.meta && (
          <p className="mt-0.5 truncate text-[12px] tabular-nums text-white/55">
            {notice.meta}
          </p>
        )}
        {notice.signature && (
          <Way
            href={elsewhere("tx", notice.signature)}
            target="_blank"
            rel="noreferrer nofollow"
            className="mt-0.5 inline-flex items-center gap-1 text-[12px] text-white/60 transition-colors hover:text-white"
          >
            Blood Explorer <ArrowUpRight size={12} weight="bold" aria-hidden />
          </Way>
        )}
      </div>
      {notice.action === "fund" && (
        <button
          type="button"
          onClick={() => {
            noticeStore.set({ notice: null });
            openWalletDialog("fund");
          }}
          aria-label="Fund wallet"
          className="inline-flex h-7 shrink-0 items-center rounded-[7px] border border-up/45 bg-up/15 px-2.5 text-[12px] font-semibold text-up transition-colors hover:border-up/70 hover:bg-up/25"
        >
          Fund
        </button>
      )}
      <button
        type="button"
        onClick={() => noticeStore.set({ notice: null })}
        aria-label="Dismiss notification"
        className="grid size-7 shrink-0 place-items-center rounded-[7px] text-white/45 transition-colors hover:bg-white/10 hover:text-white"
      >
        <X size={14} weight="bold" />
      </button>
    </div>
  );
}
