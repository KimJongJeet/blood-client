"use client";

import {
  ArrowDownLeft,
  ArrowsClockwise,
  ArrowUpRight,
  CaretDown,
  Check,
  CheckCircle,
  CircleNotch,
  Copy,
  Eye,
  EyeSlash,
  Key,
  Lightning,
  Trash,
  Warning,
  WarningCircle,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ask } from "@/lib/ask";
import { elsewhere } from "@/lib/block";
import { depositSolToInstant, type Stage, withdrawSolFromInstant, withdrawTokenFromInstant } from "@/lib/carry";
import { toClipboard } from "@/lib/clipboard";
import { short } from "@/lib/format";
import { readHoldings, useHoldings } from "@/lib/holdings";
import { dollars, fromUnits, type Held, nice, SOL_MINT, toNumber, toUnits } from "@/lib/token";
import { useCommon } from "@/lib/tokens";
import { exportInstantSecretKey } from "@/lib/trade-wallet";
import {
  chooseWallet,
  closeWalletDialog,
  deleteInstantWallet,
  enableInstantWallet,
  importAndEnableInstantWallet,
  setWalletMode,
  wallet,
  type WalletOption,
} from "@/lib/wallet";
import { SolMark } from "../icons/BrandIcons";
import { TokenFace } from "../trade/TokenPicker";
import { Way } from "../Way";

type ActionPanel = "overview" | "deposit" | "withdraw" | "backup";

const SOL_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DEPOSIT_PRESETS = ["0.25", "0.5", "1", "2"] as const;
const FEE_RESERVE_LAMPORTS = 5_000n;
const SAFETY_SOL_THRESHOLD = 1_000_000n; // 0.001 SOL
const KEY_AUTO_HIDE_SECONDS = 30;

interface WalletSnapshot {
  address: string | null;
  sol: bigint | null;
  tokens: Held[];
}

const EMPTY_SNAPSHOT: WalletSnapshot = { address: null, sol: null, tokens: [] };

const stageBusy = (stage: Stage | null | undefined) => stage?.at === "signing" || stage?.at === "sending";

function sanitizeDecimalInput(value: string): string {
  const cleaned = value.replace(/[^0-9.]/g, "");
  const dot = cleaned.indexOf(".");
  if (dot < 0) return cleaned;
  return `${cleaned.slice(0, dot + 1)}${cleaned.slice(dot + 1).replace(/\./g, "")}`;
}

function summarizeProtectedFunds(sol: bigint | null, tokenCount: number): string {
  const parts: string[] = [];
  if (sol !== null && sol > SAFETY_SOL_THRESHOLD) parts.push(`${nice(toNumber(sol, 9))} SOL`);
  if (tokenCount > 0) parts.push(`${tokenCount} ${tokenCount === 1 ? "token" : "tokens"}`);
  return parts.join(" and ");
}

export interface InstantWalletPanelProps {
  initialAction?: ActionPanel;
  options: WalletOption[];
  onLinkExternal?: () => void;
}

/** Self-custodial in-browser 1-click trade wallet setup, funding, withdrawal, and backup panel. */
export function InstantWalletPanel({ initialAction = "overview", options, onLinkExternal }: InstantWalletPanelProps) {
  const { instant, instantAddress, externalAddress, externalWalletId } = wallet.use();
  const held = useHoldings();
  const common = useCommon();

  // Empty-state setup & import controls.
  const [creating, setCreating] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [showEmptyImport, setShowEmptyImport] = useState(false);
  const [emptyImportValue, setEmptyImportValue] = useState("");
  const [showEmptySecret, setShowEmptySecret] = useState(false);
  const [importingEmpty, setImportingEmpty] = useState(false);
  const [emptyImportError, setEmptyImportError] = useState<string | null>(null);

  // Live balances for Instant and External wallets.
  const [instantSnap, setInstantSnap] = useState<WalletSnapshot>(EMPTY_SNAPSHOT);
  const [externalSnap, setExternalSnap] = useState<WalletSnapshot>(EMPTY_SNAPSHOT);
  const [balanceError, setBalanceError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const instantReqId = useRef(0);
  const externalReqId = useRef(0);

  // Collapsible sub-panel state.
  const [action, setAction] = useState<ActionPanel>(initialAction);
  const userPickedAction = useRef(false);

  // Address copy state.
  const [copiedAddr, setCopiedAddr] = useState(false);

  // Deposit state.
  const [depositInput, setDepositInput] = useState("");
  const [depositStage, setDepositStage] = useState<Stage | null>(null);

  // Withdraw state.
  const [withdrawTo, setWithdrawTo] = useState(externalAddress ?? "");
  const destinationEdited = useRef(false);
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [withdrawStage, setWithdrawStage] = useState<Stage | null>(null);
  const [tokenStages, setTokenStages] = useState<Record<string, Stage>>({});

  // Key / Backup state.
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [copiedKey, setCopiedKey] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [replaceInput, setReplaceInput] = useState("");
  const [showReplaceSecret, setShowReplaceSecret] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [replaceError, setReplaceError] = useState<string | null>(null);
  const [confirmWipe, setConfirmWipe] = useState(false);

  const externalOption = options.find(({ id }) => id === externalWalletId);
  const externalName = externalOption?.name ?? "External wallet";

  // Sync external address into withdraw destination unless user manually edited it.
  useEffect(() => {
    if (externalAddress && !destinationEdited.current) {
      setWithdrawTo(externalAddress);
    }
  }, [externalAddress]);

  // Honor parent request to open directly on Deposit (e.g. Fund CTA).
  useEffect(() => {
    if (initialAction === "deposit") {
      setAction("deposit");
    }
  }, [initialAction]);

  // Reset address copy indicator.
  useEffect(() => {
    if (!copiedAddr) return;
    const timer = setTimeout(() => setCopiedAddr(false), 1_600);
    return () => clearTimeout(timer);
  }, [copiedAddr]);

  // Reset private key copy indicator.
  useEffect(() => {
    if (!copiedKey) return;
    const timer = setTimeout(() => setCopiedKey(false), 1_800);
    return () => clearTimeout(timer);
  }, [copiedKey]);

  // Auto-hide revealed private key after 30 seconds.
  useEffect(() => {
    if (!revealedKey) return;
    const timer = setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          setRevealedKey(null);
          return 0;
        }
        return prev - 1;
      });
    }, 1_000);
    return () => clearInterval(timer);
  }, [revealedKey]);

  // Clear sensitive key material whenever leaving the Backup sub-panel or switching wallet.
  useEffect(() => {
    if (action !== "backup") {
      setRevealedKey(null);
      setSecondsLeft(0);
      setCopiedKey(false);
      setConfirmWipe(false);
      setShowReplace(false);
      setConfirmReplace(false);
      setReplaceInput("");
      setReplaceError(null);
    }
  }, [action, instantAddress]);

  const fetchInstantBalance = useCallback(async (target: string) => {
    const req = ++instantReqId.current;
    setBalanceError(false);
    try {
      const data = await ask<{ sol: string; tokens: Held[] }>(`/api/wallet/${target}`);
      if (instantReqId.current === req) {
        setInstantSnap({ address: target, sol: BigInt(data.sol), tokens: data.tokens });
        setBalanceError(false);
      }
    } catch {
      if (instantReqId.current === req) {
        setBalanceError(true);
      }
    }
  }, []);

  const fetchExternalBalance = useCallback(async (target: string) => {
    const req = ++externalReqId.current;
    try {
      const data = await ask<{ sol: string; tokens: Held[] }>(`/api/wallet/${target}`);
      if (externalReqId.current === req) {
        setExternalSnap({ address: target, sol: BigInt(data.sol), tokens: data.tokens });
      }
    } catch {
      // Keep last known snapshot on transient RPC errors.
    }
  }, []);

  const refreshBalances = useCallback(async () => {
    setRefreshing(true);
    try {
      const jobs: Promise<unknown>[] = [readHoldings()];
      if (instantAddress) jobs.push(fetchInstantBalance(instantAddress));
      if (externalAddress) jobs.push(fetchExternalBalance(externalAddress));
      await Promise.allSettled(jobs);
    } finally {
      setRefreshing(false);
    }
  }, [instantAddress, externalAddress, fetchInstantBalance, fetchExternalBalance]);

  // Fetch instant holdings on mount and whenever instantAddress changes.
  useEffect(() => {
    if (!instantAddress) {
      setInstantSnap(EMPTY_SNAPSHOT);
      return;
    }
    userPickedAction.current = false;
    setDepositStage(null);
    setWithdrawStage(null);
    setTokenStages({});
    void fetchInstantBalance(instantAddress);
  }, [instantAddress, fetchInstantBalance]);

  // Fetch external holdings whenever linked.
  useEffect(() => {
    if (!externalAddress) {
      setExternalSnap(EMPTY_SNAPSHOT);
      return;
    }
    void fetchExternalBalance(externalAddress);
  }, [externalAddress, fetchExternalBalance]);

  // Keep instant snapshot synced with global useHoldings() updates when instant is active.
  useEffect(() => {
    if (instantAddress && held.owner === instantAddress && held.sol !== null) {
      setInstantSnap({ address: instantAddress, sol: held.sol, tokens: held.tokens });
    }
  }, [instantAddress, held.owner, held.sol, held.tokens]);

  // Keep external snapshot synced with global useHoldings() updates when external is active.
  useEffect(() => {
    if (externalAddress && held.owner === externalAddress && held.sol !== null) {
      setExternalSnap({ address: externalAddress, sol: held.sol, tokens: held.tokens });
    }
  }, [externalAddress, held.owner, held.sol, held.tokens]);

  const instantSol =
    instantAddress && instantSnap.address === instantAddress
      ? instantSnap.sol
      : instantAddress && held.owner === instantAddress
        ? held.sol
        : null;

  const instantTokens =
    instantAddress && instantSnap.address === instantAddress
      ? instantSnap.tokens
      : instantAddress && held.owner === instantAddress
        ? held.tokens
        : [];

  const externalSol =
    externalAddress && externalSnap.address === externalAddress
      ? externalSnap.sol
      : externalAddress && held.owner === externalAddress
        ? held.sol
        : null;

  // Auto-open Deposit when Instant Wallet has 0 SOL and user has not manually chosen another panel.
  useEffect(() => {
    if (instantAddress && instantSol === 0n && !userPickedAction.current && action === "overview") {
      setAction("deposit");
    }
  }, [instantAddress, instantSol, action]);

  const solToken = common.find(({ mint }) => mint === SOL_MINT);
  const nonSolTokens = instantTokens.filter(({ mint, amount }) => mint !== SOL_MINT && BigInt(amount) > 0n);
  const overviewRows: Held[] =
    instantSol === null || !solToken ? [] : [{ ...solToken, amount: String(instantSol) }, ...nonSolTokens];
  const totalUsd = overviewRows.reduce((sum, { price, amount, decimals }) => sum + (price ?? 0) * toNumber(amount, decimals), 0);

  const hasProtectedFunds = instantSol === null || instantSol > SAFETY_SOL_THRESHOLD || nonSolTokens.length > 0;
  const protectedSummary = summarizeProtectedFunds(instantSol, nonSolTokens.length);

  // --- Empty State (no Instant Trade Wallet created yet) ---
  if (!instantAddress) {
    const handleCreate = async () => {
      if (creating) return;
      setCreating(true);
      setSetupError(null);
      try {
        await enableInstantWallet();
        setAction("deposit");
        void readHoldings();
      } catch (error) {
        setSetupError(error instanceof Error ? error.message : "Could not create Instant Trade Wallet.");
      } finally {
        setCreating(false);
      }
    };

    const handleEmptyImport = async (event: React.FormEvent) => {
      event.preventDefault();
      if (importingEmpty) return;
      const trimmed = emptyImportValue.trim();
      if (!trimmed) {
        setEmptyImportError("Paste a Base58 private key or 64-byte JSON array.");
        return;
      }
      setImportingEmpty(true);
      setEmptyImportError(null);
      try {
        await importAndEnableInstantWallet(trimmed);
        setEmptyImportValue("");
        setShowEmptyImport(false);
        void readHoldings();
      } catch (error) {
        setEmptyImportError(error instanceof Error ? error.message : "Invalid Solana private key.");
      } finally {
        setImportingEmpty(false);
      }
    };

    return (
      <div className="mt-4 flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-width:thin]">
        <div className="rounded-[15px] border border-white/12 bg-well/75 p-4">
          <div className="flex items-center gap-3">
            <span className="grid size-11 shrink-0 place-items-center rounded-[12px] border border-up/30 bg-[#101c16] text-up">
              <Lightning size={22} weight="fill" />
            </span>
            <div className="min-w-0">
              <p className="text-[17px] font-semibold leading-tight text-white">Instant Trade Wallet</p>
              <p className="mt-0.5 text-[13.5px] text-white/55">0-popup execution · stored locally</p>
            </div>
          </div>

          <p className="mt-3.5 text-[14.5px] leading-relaxed text-white/75">
            Self-custodial trading wallet kept only in this browser. Deposit SOL once from Phantom, then every buy and sell executes in 1 click with zero popups.
          </p>

          <button
            type="button"
            disabled={creating}
            onClick={() => void handleCreate()}
            className="mt-4 flex h-[48px] w-full items-center justify-center gap-2 rounded-[12px] bg-blood px-4 text-[16px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-60"
          >
            {creating ? (
              <>
                <CircleNotch size={18} weight="bold" className="animate-spin" />
                Creating wallet…
              </>
            ) : (
              <>
                <Lightning size={18} weight="fill" />
                Create Instant Trade Wallet
              </>
            )}
          </button>

          {setupError && (
            <p className="mt-2.5 flex items-start gap-2 text-[13.5px] text-down">
              <WarningCircle size={16} weight="fill" className="mt-0.5 shrink-0" />
              <span>{setupError}</span>
            </p>
          )}
        </div>

        <div className="mt-3">
          <button
            type="button"
            onClick={() => {
              setShowEmptyImport((prev) => !prev);
              setEmptyImportError(null);
            }}
            aria-expanded={showEmptyImport}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-[12px] border border-white/12 bg-well/45 text-[14.5px] font-semibold text-white/80 transition-colors hover:border-white/25 hover:text-white"
          >
            <Key size={16} weight="bold" />
            Import private key
          </button>

          {showEmptyImport && (
            <form onSubmit={(event) => void handleEmptyImport(event)} className="mt-2.5 rounded-[13px] border border-white/12 bg-well/65 p-3.5">
              <label htmlFor="instant-empty-import-key" className="block text-[13px] font-medium text-white/70">
                Base58 secret or 64-byte JSON array
              </label>
              <div className="relative mt-2">
                <input
                  id="instant-empty-import-key"
                  type={showEmptySecret ? "text" : "password"}
                  value={emptyImportValue}
                  onChange={(event) => {
                    setEmptyImportValue(event.target.value);
                    if (emptyImportError) setEmptyImportError(null);
                  }}
                  placeholder="Paste private key…"
                  autoComplete="off"
                  spellCheck={false}
                  className="h-11 w-full rounded-[10px] border border-white/15 bg-ink pl-3 pr-10 font-mono text-[13px] text-bone outline-none placeholder:font-sans placeholder:text-white/40 focus:border-accent"
                />
                <button
                  type="button"
                  onClick={() => setShowEmptySecret((prev) => !prev)}
                  aria-label={showEmptySecret ? "Hide private key input" : "Show private key input"}
                  className="absolute right-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-[7px] text-white/55 transition-colors hover:text-white"
                >
                  {showEmptySecret ? <EyeSlash size={16} /> : <Eye size={16} />}
                </button>
              </div>
              {emptyImportError && (
                <p className="mt-2 flex items-start gap-1.5 text-[13px] text-down">
                  <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                  <span>{emptyImportError}</span>
                </p>
              )}
              <button
                type="submit"
                disabled={importingEmpty}
                className="mt-3 flex h-10 w-full items-center justify-center gap-2 rounded-[10px] border border-accent/50 bg-[#2b070c] text-[14.5px] font-semibold text-white transition-colors hover:border-accent hover:bg-blood disabled:opacity-55"
              >
                {importingEmpty ? (
                  <>
                    <CircleNotch size={16} weight="bold" className="animate-spin" />
                    Importing…
                  </>
                ) : (
                  "Import & enable"
                )}
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  // --- Active / Created State ---
  const pickAction = (next: Exclude<ActionPanel, "overview">) => {
    userPickedAction.current = true;
    setAction((current) => (current === next ? "overview" : next));
  };

  // Deposit calculations & handler.
  const depositLamports = toUnits(depositInput, 9);
  const depositBusy = stageBusy(depositStage);
  const depositExceedsExternal = externalSol !== null && depositLamports > externalSol;
  const depositLeavesNoFee =
    externalSol !== null && !depositExceedsExternal && depositLamports > 0n && externalSol - depositLamports < FEE_RESERVE_LAMPORTS;
  const canDeposit = Boolean(externalAddress) && depositLamports > 0n && !depositExceedsExternal && !depositLeavesNoFee && !depositBusy;

  const handleDeposit = async () => {
    if (!externalAddress || !canDeposit) return;
    setDepositStage(null);
    await depositSolToInstant(externalAddress, instantAddress, depositLamports, (stage) => {
      setDepositStage(stage);
      if (stage.at === "done") {
        setDepositInput("");
        void refreshBalances();
      }
    });
  };

  // Withdraw calculations & handlers.
  const trimmedDest = withdrawTo.trim();
  const validDestination = SOL_ADDRESS.test(trimmedDest) && trimmedDest !== instantAddress;
  const destinationError =
    trimmedDest === ""
      ? null
      : !SOL_ADDRESS.test(trimmedDest)
        ? "Enter a valid Solana Base58 address."
        : trimmedDest === instantAddress
          ? "Destination cannot be this Instant Wallet."
          : null;

  const maxWithdrawLamports =
    instantSol !== null && instantSol > FEE_RESERVE_LAMPORTS ? instantSol - FEE_RESERVE_LAMPORTS : 0n;
  const withdrawLamports = toUnits(withdrawAmount, 9);
  const withdrawBusy = stageBusy(withdrawStage);
  const anyTokenWithdrawing = Object.values(tokenStages).some((s) => stageBusy(s));
  const withdrawExceedsBalance = instantSol !== null && withdrawLamports > instantSol;
  const withdrawNeedsFeeReserve =
    instantSol !== null && !withdrawExceedsBalance && withdrawLamports > maxWithdrawLamports && withdrawLamports > 0n;
  const canWithdrawSol =
    validDestination &&
    withdrawLamports > 0n &&
    withdrawLamports <= maxWithdrawLamports &&
    !withdrawBusy &&
    !anyTokenWithdrawing;

  const setWithdrawFraction = (num: bigint, den: bigint) => {
    if (maxWithdrawLamports <= 0n) {
      setWithdrawAmount("0");
      return;
    }
    const share = (maxWithdrawLamports * num) / den;
    setWithdrawAmount(fromUnits(share, 9));
    setWithdrawStage(null);
  };

  const handleWithdrawSol = async () => {
    if (!canWithdrawSol) return;
    setWithdrawStage(null);
    await withdrawSolFromInstant(instantAddress, trimmedDest, withdrawLamports, (stage) => {
      setWithdrawStage(stage);
      if (stage.at === "done") {
        setWithdrawAmount("");
        void refreshBalances();
      }
    });
  };

  const handleWithdrawToken = async (token: Held) => {
    if (!validDestination || withdrawBusy || anyTokenWithdrawing) return;
    const units = BigInt(token.amount);
    if (units <= 0n) return;
    await withdrawTokenFromInstant(instantAddress, trimmedDest, { mint: token.mint, newer: token.newer }, units, (stage) => {
      setTokenStages((prev) => ({ ...prev, [token.mint]: stage }));
      if (stage.at === "done") {
        void refreshBalances();
      }
    });
  };

  // Key / Backup handlers.
  const handleRevealKey = () => {
    const key = exportInstantSecretKey();
    if (!key) return;
    setRevealedKey(key);
    setSecondsLeft(KEY_AUTO_HIDE_SECONDS);
    setCopiedKey(false);
  };

  const handleHideKey = () => {
    setRevealedKey(null);
    setSecondsLeft(0);
    setCopiedKey(false);
  };

  const handleReplaceSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (replacing) return;
    const trimmed = replaceInput.trim();
    if (!trimmed) {
      setReplaceError("Paste a Base58 private key or 64-byte JSON array.");
      return;
    }
    if (hasProtectedFunds && !confirmReplace) {
      setConfirmReplace(true);
      setReplaceError(null);
      return;
    }
    setReplacing(true);
    setReplaceError(null);
    try {
      await importAndEnableInstantWallet(trimmed);
      setReplaceInput("");
      setConfirmReplace(false);
      setShowReplace(false);
      handleHideKey();
      void refreshBalances();
    } catch (error) {
      setReplaceError(error instanceof Error ? error.message : "Invalid Solana private key.");
    } finally {
      setReplacing(false);
    }
  };

  const handleConfirmWipe = () => {
    handleHideKey();
    setConfirmWipe(false);
    deleteInstantWallet();
    void readHoldings();
  };

  const installedExternals = options.filter(({ installed }) => installed);

  return (
    <div className="mt-4 flex min-h-0 flex-1 flex-col">
      {/* Top balance & address bar */}
      <div className="rounded-[14px] border border-white/12 bg-well/75 p-3.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-baseline gap-2">
              <SolMark size={17} className="shrink-0 self-center" />
              {instantSol === null ? (
                balanceError ? (
                  <p className="figures text-[26px] leading-none text-white/45">--</p>
                ) : (
                  <span
                    aria-label="Loading SOL balance"
                    className="inline-block h-[26px] w-[76px] self-center animate-pulse rounded-[6px] bg-white/10"
                  />
                )
              ) : (
                <p className="figures text-[26px] leading-none text-white">
                  {nice(toNumber(instantSol, 9))}
                </p>
              )}
              <span className="text-[13.5px] font-semibold text-white/55">SOL</span>
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-[13px] tabular-nums text-white/60">
              {instantSol !== null ? (
                <span>{dollars(totalUsd)} total</span>
              ) : balanceError ? (
                <>
                  <span>Balance unavailable</span>
                  <button
                    type="button"
                    onClick={() => void refreshBalances()}
                    className="font-semibold text-accent transition-colors hover:text-white"
                  >
                    Retry
                  </button>
                </>
              ) : (
                <span>Checking balance…</span>
              )}
            </div>
          </div>

          {instant ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 pt-0.5 text-[13px] font-semibold text-up">
              <Lightning size={14} weight="fill" />
              Active · 0 popups
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setWalletMode("instant")}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[9px] border border-up/45 bg-[#102018] px-2.5 text-[13px] font-semibold text-up transition-colors hover:border-up hover:bg-[#163022]"
            >
              <Lightning size={13} weight="fill" />
              Switch to Instant
            </button>
          )}
        </div>

        <div className="mt-3 flex items-center justify-between gap-2 border-t border-white/10 pt-2.5">
          <button
            type="button"
            onClick={() => void toClipboard(instantAddress).then((ok) => ok && setCopiedAddr(true))}
            className="inline-flex min-h-7 items-center gap-1.5 font-mono text-[13px] text-white/75 transition-colors hover:text-white"
          >
            <span>{short(instantAddress, 6)}</span>
            {copiedAddr ? <Check size={14} weight="bold" className="text-up" /> : <Copy size={14} />}
            <span className="sr-only" aria-live="polite">
              {copiedAddr ? "Copied instant wallet address" : "Copy instant wallet address"}
            </span>
          </button>

          <div className="flex items-center gap-3">
            <a
              href={elsewhere("address", instantAddress)}
              target="_blank"
              rel="noreferrer"
              title="Open in Blood Explorer"
              aria-label="Open instant wallet in Blood Explorer"
              className="inline-flex items-center gap-1 text-[13px] font-medium text-white/65 transition-colors hover:text-white"
            >
              Explorer <ArrowUpRight size={14} weight="bold" />
            </a>
            <button
              type="button"
              onClick={() => void refreshBalances()}
              aria-label="Refresh balances"
              title="Refresh balances"
              className="grid size-7 place-items-center rounded-[7px] text-white/55 transition-colors hover:bg-white/10 hover:text-white"
            >
              <ArrowsClockwise size={14} weight="bold" className={refreshing ? "animate-spin text-accent" : ""} />
            </button>
          </div>
        </div>
      </div>

      {/* Interactive 3-action strip */}
      <div className="mt-2.5 grid grid-cols-3 gap-1.5">
        <button
          type="button"
          onClick={() => pickAction("deposit")}
          aria-expanded={action === "deposit"}
          className={`flex h-10 items-center justify-center gap-1.5 rounded-[10px] border text-[13.5px] font-semibold transition-colors ${
            action === "deposit"
              ? "border-accent/60 bg-[#2a0b0f] text-white"
              : "border-white/12 bg-well/60 text-white/75 hover:border-white/25 hover:text-white"
          }`}
        >
          <ArrowDownLeft size={15} weight="bold" />
          Deposit
        </button>
        <button
          type="button"
          onClick={() => pickAction("withdraw")}
          aria-expanded={action === "withdraw"}
          className={`flex h-10 items-center justify-center gap-1.5 rounded-[10px] border text-[13.5px] font-semibold transition-colors ${
            action === "withdraw"
              ? "border-accent/60 bg-[#2a0b0f] text-white"
              : "border-white/12 bg-well/60 text-white/75 hover:border-white/25 hover:text-white"
          }`}
        >
          <ArrowUpRight size={15} weight="bold" />
          Withdraw
        </button>
        <button
          type="button"
          onClick={() => pickAction("backup")}
          aria-expanded={action === "backup"}
          className={`flex h-10 items-center justify-center gap-1.5 rounded-[10px] border text-[13.5px] font-semibold transition-colors ${
            action === "backup"
              ? "border-accent/60 bg-[#2a0b0f] text-white"
              : "border-white/12 bg-well/60 text-white/75 hover:border-white/25 hover:text-white"
          }`}
        >
          <Key size={15} weight="bold" />
          Key / Backup
        </button>
      </div>

      {/* Scrollable sub-panel body */}
      <div className="mt-3 min-h-0 flex-1 overflow-y-auto pr-0.5 [scrollbar-width:thin]">
        {/* OVERVIEW: Live Instant Wallet holdings */}
        {action === "overview" && (
          <ul className="-mx-1 border-t border-white/10 py-1.5">
            {overviewRows.map((token) => {
              const amountNum = toNumber(token.amount, token.decimals);
              return (
                <li key={token.mint} className="flex min-h-[54px] items-center gap-3 px-1">
                  <TokenFace token={token} className="size-8 text-[15px]" />
                  <span className="min-w-0 flex-1 truncate text-[15.5px] font-semibold">
                    {token.pool ? (
                      <Way href={`/pools/${token.pool}`} onClick={closeWalletDialog} className="transition-colors hover:text-accent">
                        {token.symbol} <span className="font-normal text-white/60">pool</span>
                      </Way>
                    ) : (
                      token.symbol
                    )}
                  </span>
                  <span className="text-right tabular-nums">
                    <span className="block text-[15.5px] font-semibold leading-tight">{nice(amountNum)}</span>
                    {token.price !== null && <span className="block text-[13px] text-white/55">{dollars(amountNum * token.price)}</span>}
                  </span>
                </li>
              );
            })}
            {instantSol === null && (
              <li className="flex h-20 items-center justify-center gap-2 text-[14px] text-white/55">
                <CircleNotch size={16} weight="bold" className="animate-spin text-accent" />
                Loading holdings…
              </li>
            )}
          </ul>
        )}

        {/* DEPOSIT SUB-PANEL */}
        {action === "deposit" && (
          <div className="rounded-[14px] border border-white/12 bg-well/55 p-3.5">
            {externalAddress ? (
              <>
                <div className="flex items-center justify-between gap-2 text-[13px]">
                  <span className="font-semibold text-white">From {externalName}</span>
                  <span className="inline-flex items-center gap-1 tabular-nums text-white/65">
                    <SolMark size={11} />
                    {externalSol === null ? "…" : `${nice(toNumber(externalSol, 9))} SOL`}
                  </span>
                </div>

                <div className="mt-2.5 grid grid-cols-4 gap-1.5">
                  {DEPOSIT_PRESETS.map((preset) => {
                    const active = depositInput.trim() === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        disabled={depositBusy}
                        onClick={() => {
                          setDepositInput(preset);
                          setDepositStage(null);
                        }}
                        className={`inline-flex h-9 items-center justify-center gap-1 rounded-[9px] border text-[13.5px] font-semibold tabular-nums transition-colors ${
                          active
                            ? "border-accent bg-blood text-white"
                            : "border-white/12 bg-ink text-white/80 hover:border-white/30 hover:text-white"
                        }`}
                      >
                        <SolMark size={11} />
                        {preset}
                      </button>
                    );
                  })}
                </div>

                <div className="relative mt-2.5">
                  <SolMark size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label="Deposit amount in SOL"
                    placeholder="0.5"
                    disabled={depositBusy}
                    value={depositInput}
                    onChange={(event) => {
                      setDepositInput(sanitizeDecimalInput(event.target.value));
                      setDepositStage(null);
                    }}
                    className="h-11 w-full rounded-[10px] border border-white/15 bg-ink pl-9 pr-12 text-[15px] font-semibold tabular-nums text-white outline-none placeholder:text-white/35 focus:border-accent"
                  />
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] font-semibold text-white/50">
                    SOL
                  </span>
                </div>

                {(depositExceedsExternal || depositLeavesNoFee) && (
                  <p className="mt-2 text-[12.5px] text-down">
                    {depositExceedsExternal
                      ? `Exceeds your ${externalName} balance.`
                      : `Leave at least 0.000005 SOL in ${externalName} for network fee.`}
                  </p>
                )}

                <button
                  type="button"
                  disabled={!canDeposit}
                  onClick={() => void handleDeposit()}
                  className="mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-[11px] bg-blood px-4 text-[15px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-45"
                >
                  {depositStage?.at === "signing" ? (
                    <>
                      <CircleNotch size={17} weight="bold" className="animate-spin" />
                      Confirm in {externalName}…
                    </>
                  ) : depositStage?.at === "sending" ? (
                    <>
                      <CircleNotch size={17} weight="bold" className="animate-spin" />
                      Sending…
                    </>
                  ) : (
                    <>Deposit from {externalName}</>
                  )}
                </button>

                {depositStage?.at === "done" && (
                  <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[10px] border border-up/35 bg-[#0f1f17] px-3 py-2 text-[13.5px] text-up">
                    <span className="inline-flex items-center gap-1.5 font-semibold">
                      <CheckCircle size={16} weight="fill" />
                      Deposited!
                    </span>
                    <a
                      href={elsewhere("tx", depositStage.journey.signature)}
                      target="_blank"
                      rel="noreferrer"
                      title="Open transaction in Blood Explorer"
                      className="inline-flex items-center gap-1 text-white/80 transition-colors hover:text-white"
                    >
                      See tx <ArrowUpRight size={14} weight="bold" />
                    </a>
                  </div>
                )}

                {depositStage?.at === "failed" && (
                  <p className="mt-2.5 flex items-start gap-1.5 text-[13px] text-down">
                    <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                    <span>{depositStage.why}</span>
                  </p>
                )}

                <p className="mt-2.5 text-[12.5px] leading-snug text-white/60">
                  Or transfer SOL directly to your Instant Wallet address from any wallet or exchange.
                </p>
              </>
            ) : (
              <>
                <p className="text-[13.5px] leading-snug text-white/75">
                  Send SOL to your Instant Wallet address below, or link a browser wallet for 1-click deposits.
                </p>

                <div className="mt-2.5 flex items-center gap-2.5 rounded-[10px] border border-white/12 bg-ink px-3 py-2.5">
                  <span className="min-w-0 flex-1 break-all font-mono text-[12px] leading-relaxed text-white/90 select-all">
                    {instantAddress}
                  </span>
                  <button
                    type="button"
                    onClick={() => void toClipboard(instantAddress).then((ok) => ok && setCopiedAddr(true))}
                    className="inline-flex h-8 shrink-0 items-center gap-1 rounded-[7px] border border-white/15 bg-well px-2.5 text-[12.5px] font-semibold text-white transition-colors hover:border-white/35"
                  >
                    {copiedAddr ? (
                      <>
                        <Check size={13} weight="bold" className="text-up" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy size={13} /> Copy
                      </>
                    )}
                  </button>
                </div>

                {onLinkExternal ? (
                  <button
                    type="button"
                    onClick={onLinkExternal}
                    className="mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-[11px] bg-blood px-4 text-[15px] font-semibold text-white transition-colors hover:bg-[#e12733]"
                  >
                    Link browser wallet to deposit
                  </button>
                ) : (
                  installedExternals.length > 0 && (
                    <div className="mt-3 grid gap-1.5">
                      {installedExternals.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => void chooseWallet(opt.id)}
                          className="flex h-10 w-full items-center justify-center gap-2 rounded-[10px] border border-white/15 bg-ink text-[14px] font-semibold text-white transition-colors hover:border-accent/60 hover:bg-[#2a0b0f]"
                        >
                          Link {opt.name} to deposit
                        </button>
                      ))}
                    </div>
                  )
                )}
              </>
            )}
          </div>
        )}

        {/* WITHDRAW SUB-PANEL */}
        {action === "withdraw" && (
          <div className="grid gap-3">
            <div className="rounded-[14px] border border-white/12 bg-well/55 p-3.5">
              <div className="flex items-center justify-between gap-2 text-[13px]">
                <label htmlFor="instant-withdraw-dest" className="font-semibold text-white">
                  Destination address
                </label>
                {externalAddress && trimmedDest !== externalAddress && (
                  <button
                    type="button"
                    onClick={() => {
                      destinationEdited.current = false;
                      setWithdrawTo(externalAddress);
                    }}
                    className="text-[12.5px] font-semibold text-accent transition-colors hover:text-white"
                  >
                    Use {externalName}
                  </button>
                )}
              </div>

              <input
                id="instant-withdraw-dest"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="Solana wallet address"
                disabled={withdrawBusy || anyTokenWithdrawing}
                value={withdrawTo}
                onChange={(event) => {
                  destinationEdited.current = true;
                  setWithdrawTo(event.target.value);
                  setWithdrawStage(null);
                }}
                className="mt-2 h-10 w-full rounded-[10px] border border-white/15 bg-ink px-3 font-mono text-[12.5px] text-bone outline-none placeholder:font-sans placeholder:text-white/35 focus:border-accent"
              />
              {destinationError && <p className="mt-1.5 text-[12.5px] text-down">{destinationError}</p>}

              <div className="mt-3 flex items-center justify-between text-[13px]">
                <span className="font-semibold text-white">Amount</span>
                <span className="tabular-nums text-white/60">
                  Available: {instantSol === null ? "…" : `${nice(toNumber(instantSol, 9))} SOL`}
                </span>
              </div>

              <div className="relative mt-1.5">
                <SolMark size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Withdraw SOL amount"
                  placeholder="0.00"
                  disabled={withdrawBusy}
                  value={withdrawAmount}
                  onChange={(event) => {
                    setWithdrawAmount(sanitizeDecimalInput(event.target.value));
                    setWithdrawStage(null);
                  }}
                  className="h-11 w-full rounded-[10px] border border-white/15 bg-ink pl-9 pr-12 text-[15px] font-semibold tabular-nums text-white outline-none placeholder:text-white/35 focus:border-accent"
                />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] font-semibold text-white/50">
                  SOL
                </span>
              </div>

              <div className="mt-2 grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  disabled={withdrawBusy || maxWithdrawLamports <= 0n}
                  onClick={() => setWithdrawFraction(25n, 100n)}
                  className="h-8 rounded-[8px] border border-white/12 bg-ink text-[12.5px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
                >
                  25%
                </button>
                <button
                  type="button"
                  disabled={withdrawBusy || maxWithdrawLamports <= 0n}
                  onClick={() => setWithdrawFraction(50n, 100n)}
                  className="h-8 rounded-[8px] border border-white/12 bg-ink text-[12.5px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
                >
                  50%
                </button>
                <button
                  type="button"
                  disabled={withdrawBusy || maxWithdrawLamports <= 0n}
                  onClick={() => setWithdrawFraction(1n, 1n)}
                  className="h-8 rounded-[8px] border border-white/12 bg-ink text-[12.5px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
                >
                  Max
                </button>
              </div>

              {(withdrawExceedsBalance || withdrawNeedsFeeReserve) && (
                <p className="mt-2 text-[12.5px] text-down">
                  {withdrawExceedsBalance
                    ? "Exceeds Instant Wallet SOL balance."
                    : "Reserve 0.000005 SOL for the network transaction fee."}
                </p>
              )}

              <button
                type="button"
                disabled={!canWithdrawSol}
                onClick={() => void handleWithdrawSol()}
                className="mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-[11px] bg-blood px-4 text-[15px] font-semibold text-white transition-colors hover:bg-[#e12733] disabled:opacity-45"
              >
                {withdrawStage?.at === "signing" ? (
                  <>
                    <CircleNotch size={17} weight="bold" className="animate-spin" />
                    Signing…
                  </>
                ) : withdrawStage?.at === "sending" ? (
                  <>
                    <CircleNotch size={17} weight="bold" className="animate-spin" />
                    Sending…
                  </>
                ) : (
                  "Withdraw SOL (0 popups)"
                )}
              </button>

              {withdrawStage?.at === "done" && (
                <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[10px] border border-up/35 bg-[#0f1f17] px-3 py-2 text-[13.5px] text-up">
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <CheckCircle size={16} weight="fill" />
                    Withdrawn!
                  </span>
                  <a
                    href={elsewhere("tx", withdrawStage.journey.signature)}
                    target="_blank"
                    rel="noreferrer"
                    title="Open transaction in Blood Explorer"
                    className="inline-flex items-center gap-1 text-white/80 transition-colors hover:text-white"
                  >
                    See tx <ArrowUpRight size={14} weight="bold" />
                  </a>
                </div>
              )}

              {withdrawStage?.at === "failed" && (
                <p className="mt-2.5 flex items-start gap-1.5 text-[13px] text-down">
                  <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                  <span>{withdrawStage.why}</span>
                </p>
              )}
            </div>

            {nonSolTokens.length > 0 && (
              <div className="rounded-[14px] border border-white/12 bg-well/55 p-3.5">
                <p className="text-[13px] font-semibold text-white">Held tokens</p>
                <ul className="mt-2 grid gap-2">
                  {nonSolTokens.map((token) => {
                    const st = tokenStages[token.mint];
                    const busy = stageBusy(st);
                    const amountNum = toNumber(token.amount, token.decimals);
                    return (
                      <li key={token.mint} className="rounded-[10px] border border-white/10 bg-ink/80 px-2.5 py-2">
                        <div className="flex items-center gap-2.5">
                          <TokenFace token={token} className="size-8 text-[14px]" />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[14px] font-semibold text-white">{token.symbol}</p>
                            <p className="text-[12.5px] tabular-nums text-white/55">
                              {nice(amountNum)}
                              {token.price !== null ? ` · ${dollars(amountNum * token.price)}` : ""}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={!validDestination || busy || withdrawBusy || anyTokenWithdrawing}
                            onClick={() => void handleWithdrawToken(token)}
                            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-[8px] border border-white/15 bg-well px-2.5 text-[12.5px] font-semibold text-white transition-colors hover:border-accent/60 hover:bg-[#2a0b0f] disabled:opacity-45"
                          >
                            {busy ? (
                              <>
                                <CircleNotch size={13} weight="bold" className="animate-spin" />
                                {st?.at === "signing" ? "Signing…" : "Sending…"}
                              </>
                            ) : st?.at === "done" ? (
                              <>
                                <Check size={13} weight="bold" className="text-up" />
                                Sent
                              </>
                            ) : (
                              "Send max"
                            )}
                          </button>
                        </div>
                        {st?.at === "failed" && (
                          <p className="mt-1.5 text-[12px] text-down">{st.why}</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        )}

        {/* KEY / BACKUP SUB-PANEL */}
        {action === "backup" && (
          <div className="grid min-w-0 gap-3">
            {/* Unified Backup & Replace Container */}
            <div className="min-w-0 divide-y divide-white/10 overflow-hidden rounded-[14px] border border-white/12 bg-well/55">
              {/* Private Key Export */}
              <div className="p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[13.5px] font-semibold text-white">Private key backup</p>
                  {revealedKey && (
                    <span className="text-[12px] tabular-nums text-white/60">
                      Auto-hides in {secondsLeft}s
                    </span>
                  )}
                </div>

                {revealedKey ? (
                  <>
                    <div className="mt-2.5 rounded-[10px] border border-blood/50 bg-ink p-2.5 font-mono text-[12px] leading-relaxed break-all select-all text-bone">
                      {revealedKey}
                    </div>
                    <div className="mt-2.5 grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => void toClipboard(revealedKey).then((ok) => ok && setCopiedKey(true))}
                        className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink text-[13.5px] font-semibold text-white transition-colors hover:border-white/35"
                      >
                        {copiedKey ? (
                          <>
                            <Check size={15} weight="bold" className="text-up" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy size={15} />
                            Copy key
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={handleHideKey}
                        className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink text-[13.5px] font-semibold text-white/80 transition-colors hover:border-white/35 hover:text-white"
                      >
                        <EyeSlash size={15} />
                        Hide
                      </button>
                    </div>
                    <p className="mt-2 text-[12px] leading-snug text-white/60">
                      Never share this key. Anyone with it can move funds out of this Instant Wallet.
                    </p>
                  </>
                ) : (
                  <>
                    <div
                      aria-hidden
                      className="mt-2.5 w-full select-none overflow-hidden text-ellipsis whitespace-nowrap rounded-[10px] border border-white/10 bg-ink px-3 py-2.5 font-mono text-[12.5px] tracking-[0.18em] text-white/35"
                    >
                      ••••••••••••••••••••••••••••••••••
                    </div>
                    <button
                      type="button"
                      onClick={handleRevealKey}
                      className="mt-2.5 flex h-10 w-full items-center justify-center gap-2 rounded-[10px] border border-white/15 bg-ink text-[14px] font-semibold text-white transition-colors hover:border-accent/60 hover:bg-[#2a0b0f]"
                    >
                      <Eye size={16} weight="bold" />
                      Reveal private key
                    </button>
                  </>
                )}
              </div>

              {/* Import Different Key */}
              <div className="p-3.5">
                <button
                  type="button"
                  onClick={() => {
                    setShowReplace((prev) => !prev);
                    setConfirmReplace(false);
                    setReplaceError(null);
                  }}
                  aria-expanded={showReplace}
                  className="flex min-h-7 w-full items-center justify-between text-left text-[13.5px] font-semibold text-white/85 transition-colors hover:text-white"
                >
                  <span>Import different key</span>
                  <span className="inline-flex items-center gap-1 text-[12.5px] font-medium text-white/55">
                    {showReplace ? "Close" : "Replace"}
                    <CaretDown
                      size={13}
                      weight="bold"
                      className={`transition-transform duration-150 ${showReplace ? "rotate-180" : ""}`}
                    />
                  </span>
                </button>

              {showReplace && (
                <form onSubmit={(event) => void handleReplaceSubmit(event)} className="mt-2.5">
                  <div className="relative">
                    <input
                      type={showReplaceSecret ? "text" : "password"}
                      value={replaceInput}
                      onChange={(event) => {
                        setReplaceInput(event.target.value);
                        setConfirmReplace(false);
                        if (replaceError) setReplaceError(null);
                      }}
                      placeholder="Base58 secret or 64-byte JSON array"
                      autoComplete="off"
                      spellCheck={false}
                      className="h-10 w-full rounded-[10px] border border-white/15 bg-ink pl-3 pr-10 font-mono text-[12.5px] text-bone outline-none placeholder:font-sans placeholder:text-white/40 focus:border-accent"
                    />
                    <button
                      type="button"
                      onClick={() => setShowReplaceSecret((prev) => !prev)}
                      aria-label={showReplaceSecret ? "Hide key input" : "Show key input"}
                      className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-[6px] text-white/55 transition-colors hover:text-white"
                    >
                      {showReplaceSecret ? <EyeSlash size={15} /> : <Eye size={15} />}
                    </button>
                  </div>

                  {confirmReplace && (
                    <div className="mt-2.5 rounded-[10px] border border-down/45 bg-down/10 p-2.5 text-[12.5px] leading-snug text-white/85">
                      <p className="flex items-start gap-1.5 font-semibold text-down">
                        <Warning size={15} weight="fill" className="mt-0.5 shrink-0" />
                        <span>
                          {protectedSummary
                            ? `This wallet holds ${protectedSummary}.`
                            : "Balance is still loading."}
                        </span>
                      </p>
                      <p className="mt-1 text-white/75">
                        Importing a different key overwrites the local wallet stored in this browser. Back up your current key first.
                      </p>
                    </div>
                  )}

                  {replaceError && (
                    <p className="mt-2 flex items-start gap-1.5 text-[12.5px] text-down">
                      <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                      <span>{replaceError}</span>
                    </p>
                  )}

                  <div className="mt-2.5 flex gap-2">
                    {confirmReplace && (
                      <button
                        type="button"
                        onClick={() => setConfirmReplace(false)}
                        className="h-9 flex-1 rounded-[9px] border border-white/15 bg-ink text-[13.5px] font-semibold text-white/80 transition-colors hover:text-white"
                      >
                        Cancel
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={replacing}
                      className={`flex h-9 flex-1 items-center justify-center gap-1.5 rounded-[9px] text-[13.5px] font-semibold text-white transition-colors disabled:opacity-55 ${
                        confirmReplace
                          ? "bg-down hover:bg-[#ff5660]"
                          : "border border-white/15 bg-ink hover:border-accent/60 hover:bg-[#2a0b0f]"
                      }`}
                    >
                      {replacing ? (
                        <>
                          <CircleNotch size={15} weight="bold" className="animate-spin" />
                          Importing…
                        </>
                      ) : confirmReplace ? (
                        "Confirm replace"
                      ) : (
                        "Import & switch"
                      )}
                    </button>
                  </div>
                </form>
              )}
              </div>
            </div>

            {/* Wipe Local Wallet (standalone destructive ghost action with explicit 2-step confirmation) */}
            {!confirmWipe ? (
              <button
                type="button"
                onClick={() => setConfirmWipe(true)}
                className="flex h-10 w-full items-center justify-center gap-2 rounded-[11px] border border-down/30 bg-down/[0.06] text-[14px] font-semibold text-down/90 transition-colors hover:border-down/70 hover:bg-down/15 hover:text-down"
              >
                <Trash size={16} weight="bold" />
                Wipe local wallet
              </button>
            ) : (
              <div className="rounded-[12px] border border-down/50 bg-down/10 p-3.5">
                  {hasProtectedFunds && (
                    <p className="mb-1.5 flex items-start gap-1.5 text-[13px] font-semibold text-down">
                      <Warning size={16} weight="fill" className="mt-0.5 shrink-0" />
                      <span>
                        {protectedSummary
                          ? `This wallet still holds ${protectedSummary}.`
                          : "Balance could not be verified yet."}
                      </span>
                    </p>
                  )}
                  <p className="text-[13px] leading-snug text-white/85">
                    Make sure you withdrew funds or backed up your key. Confirm wipe to permanently remove this wallet from this browser.
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setConfirmWipe(false)}
                      className="h-9 rounded-[9px] border border-white/15 bg-ink text-[13.5px] font-semibold text-white/85 transition-colors hover:text-white"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleConfirmWipe}
                      className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] bg-down text-[13.5px] font-semibold text-white transition-colors hover:bg-[#ff5660]"
                    >
                      <Trash size={14} weight="bold" />
                      Confirm wipe
                    </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
