"use client";

import {
  ArrowDownLeft,
  ArrowsClockwise,
  ArrowUpRight,
  Check,
  CheckCircle,
  CircleNotch,
  Eye,
  EyeSlash,
  Key,
  Lightning,
  Lock,
  ShieldWarning,
  Trash,
  Warning,
  WarningCircle,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ask } from "@/lib/ask";
import { elsewhere } from "@/lib/block";
import {
  costOfSending,
  depositSolToInstant,
  LEAST_LEFT,
  type Stage,
  withdrawSolFromInstant,
  withdrawTokenFromInstant,
} from "@/lib/carry";
import { short } from "@/lib/format";
import { readHoldings, useHoldings } from "@/lib/holdings";
import { usePriorityFees } from "@/lib/priority-fee";
import { dollars, fromUnits, type Held, nice, SOL_MINT, toNumber, toUnits } from "@/lib/token";
import { useCommon } from "@/lib/tokens";
import {
  exportEncryptedBackup,
  exportInstantSecretKey,
  getTradeWalletState,
  lockTradeWallet,
  noteBackedUp,
  SERVER_TRADE_WALLET_STATE,
  subscribeTradeWallet,
} from "@/lib/trade-wallet";
import {
  chooseWallet,
  closeWalletDialog,
  deleteInstantWallet,
  setWalletMode,
  wallet,
  type WalletOption,
} from "@/lib/wallet";
import { SolMark } from "../icons/BrandIcons";
import { TokenFace } from "../trade/TokenPicker";
import { TradeWalletVault } from "../trade/TradeWalletVault";
import { Way } from "../Way";
import { CopyOut } from "./CopyOut";

type ActionPanel = "overview" | "deposit" | "withdraw" | "backup";

const SOL_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DEPOSIT_PRESETS = ["0.25", "0.5", "1", "2"] as const;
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
  const vault = useSyncExternalStore(
    subscribeTradeWallet,
    getTradeWalletState,
    () => SERVER_TRADE_WALLET_STATE,
  );
  const held = useHoldings();
  const common = useCommon();
  const sendingCost = costOfSending(usePriorityFees().microLamports);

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

  // Deposit state.
  const [depositInput, setDepositInput] = useState("");
  const [depositStage, setDepositStage] = useState<Stage | null>(null);

  // Withdraw state.
  const [withdrawTo, setWithdrawTo] = useState(externalAddress ?? "");
  const destinationEdited = useRef(false);
  const [withdrawTyped, setWithdrawTyped] = useState("");
  const [withdrawAll, setWithdrawAll] = useState(false);
  const [withdrawStage, setWithdrawStage] = useState<Stage | null>(null);
  const [tokenStages, setTokenStages] = useState<Record<string, Stage>>({});

  // Key / Backup state. A key on the screen and a question belong to one wallet, and go when another one is shown.
  const [revealed, setRevealed] = useState<{ address: string; key: string } | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [removal, setRemoval] = useState<{ address: string; hadBackup: boolean } | null>(null);
  const [removalError, setRemovalError] = useState<string | null>(null);
  const [backedUpNow, setBackedUpNow] = useState<string | null>(null);
  const revealedKey = revealed && revealed.address === instantAddress ? revealed.key : null;
  const removing = removal && removal.address === instantAddress ? removal : null;
  const removalBox = useRef<HTMLDivElement>(null);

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

  // Auto-hide revealed private key after 30 seconds.
  useEffect(() => {
    if (!revealedKey) return;
    const timer = setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          setRevealed(null);
          return 0;
        }
        return prev - 1;
      });
    }, 1_000);
    return () => clearInterval(timer);
  }, [revealedKey]);

  // Forget the key on the screen and any question whenever the sub-panel or the wallet changes, or the wallet is locked.
  useEffect(() => {
    setRevealed(null);
    setRemoval(null);
    setRemovalError(null);
    setBackedUpNow(null);
  }, [action, instantAddress]);

  // The question is longer than the button it takes the place of, at the lower end of the window.
  useEffect(() => {
    if (removal) removalBox.current?.scrollIntoView({ block: "nearest" });
  }, [removal]);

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

  // --- Locked / Empty / Legacy v1 State: always render the full encrypted TradeWalletVault ---
  if (!instantAddress) {
    return (
      <div className="mt-4 flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden pr-0.5 [scrollbar-width:thin]">
        <div className="min-w-0 rounded-[15px] border border-white/12 bg-well/75 p-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-[12px] border border-up/30 bg-[#101c16] text-up">
              <Lightning size={20} weight="fill" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[16px] font-semibold leading-tight text-white">Instant Trade Wallet</p>
              <p className="mt-0.5 whitespace-normal break-words text-[13px] text-white/60">
                Trades without a popup
              </p>
            </div>
          </div>
          <p className="mt-2.5 whitespace-normal break-words text-[13.5px] leading-relaxed text-white/75">
            A wallet of your own, kept encrypted in this browser. Nobody else has its key or its passcode.
          </p>
        </div>

        <TradeWalletVault
          open
          embedded
          onOpenChange={() => {}}
          onActivated={(_, kind) => {
            if (kind === "created") {
              userPickedAction.current = true;
              setAction("deposit");
            } else setAction((current) => (current === "backup" ? "overview" : current));
            void readHoldings();
          }}
        />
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
    externalSol !== null && !depositExceedsExternal && depositLamports > 0n && externalSol - depositLamports < sendingCost;
  const depositTooSmall = instantSol === 0n && depositLamports > 0n && depositLamports < LEAST_LEFT;
  const depositProblem = depositExceedsExternal
    ? `${externalName} does not hold that much.`
    : depositLeavesNoFee
      ? `Leave at least ${fromUnits(sendingCost, 9)} SOL in ${externalName} for the network fee.`
      : depositTooSmall
        ? `A new wallet needs at least ${fromUnits(LEAST_LEFT, 9)} SOL.`
        : null;
  const canDeposit = Boolean(externalAddress) && depositLamports > 0n && depositProblem === null && !depositBusy;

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
        ? "This is not a Solana address."
        : trimmedDest === instantAddress
          ? "This is the address of this wallet itself."
          : null;

  const maxWithdrawLamports = instantSol !== null && instantSol > sendingCost ? instantSol - sendingCost : 0n;
  const withdrawAmount = withdrawAll ? fromUnits(maxWithdrawLamports, 9) : withdrawTyped;
  const withdrawLamports = withdrawAll ? maxWithdrawLamports : toUnits(withdrawTyped, 9);
  const withdrawBusy = stageBusy(withdrawStage);
  const anyTokenWithdrawing = Object.values(tokenStages).some((s) => stageBusy(s));
  const withdrawLeaves = maxWithdrawLamports - withdrawLamports;
  const withdrawProblem =
    instantSol === null || withdrawLamports <= 0n
      ? null
      : withdrawLamports > instantSol
        ? "This wallet does not hold that much."
        : withdrawLeaves < 0n
          ? `Leave ${fromUnits(sendingCost, 9)} SOL for the network fee, or press Max.`
          : withdrawLeaves > 0n && withdrawLeaves < LEAST_LEFT
            ? `Leave at least ${fromUnits(LEAST_LEFT + sendingCost, 9)} SOL, or press Max to take out everything.`
            : null;
  const canWithdrawSol =
    validDestination &&
    withdrawLamports > 0n &&
    withdrawLamports <= maxWithdrawLamports &&
    withdrawProblem === null &&
    !withdrawBusy &&
    !anyTokenWithdrawing;

  const setWithdrawShare = (percent: bigint) => {
    setWithdrawAll(percent === 100n);
    setWithdrawTyped(fromUnits((maxWithdrawLamports * percent) / 100n, 9));
    setWithdrawStage(null);
  };

  const handleWithdrawSol = async () => {
    if (!canWithdrawSol || instantSol === null) return;
    setWithdrawStage(null);
    // Everything goes by the balance, not by the amount on the screen: the fee may have moved since Max was pressed.
    const amount = withdrawLeaves === 0n ? { all: instantSol } : withdrawLamports;
    await withdrawSolFromInstant(instantAddress, trimmedDest, amount, (stage) => {
      setWithdrawStage(stage);
      if (stage.at === "done") {
        setWithdrawTyped("");
        setWithdrawAll(false);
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
    setRevealed({ address: instantAddress, key });
    setSecondsLeft(KEY_AUTO_HIDE_SECONDS);
  };

  const handleRemove = () => {
    try {
      deleteInstantWallet(instantAddress);
      void readHoldings();
    } catch (error) {
      setRemovalError(error instanceof Error ? error.message : "That did not work. Try again.");
    }
  };

  const copyBackup = (className: string) => (
    <CopyOut
      read={exportEncryptedBackup}
      label="Copy backup"
      className={className}
      onCopied={() => {
        setBackedUpNow(instantAddress);
        noteBackedUp(vault.unsaved ? [instantAddress] : vault.wallets.map(({ publicKey }) => publicKey));
      }}
    />
  );
  // Whatever may still be in the wallet is lost without a backup, so that comes first.
  const needsBackup = hasProtectedFunds && !vault.backedUp;

  const installedExternals = options.filter(({ installed }) => installed);
  const otherSavedCount = Math.max(0, vault.wallets.length - 1);

  return (
    <div className="mt-4 flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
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
          <div className="flex min-w-0 flex-wrap items-center">
            <CopyOut
              read={() => instantAddress}
              label={short(instantAddress, 6)}
              title="Copy the address"
              iconLast
              className="inline-flex min-h-7 items-center gap-1.5 font-mono text-[13px] text-white/75 transition-colors hover:text-white"
            />
          </div>

          <div className="flex items-center gap-2">
            {vault.wallets.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  userPickedAction.current = true;
                  setAction("backup");
                }}
                className="inline-flex h-7 items-center text-[12.5px] font-semibold text-white/70 transition-colors hover:text-white"
              >
                {vault.wallets.length} wallets
              </button>
            )}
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
              onClick={() => lockTradeWallet()}
              aria-label="Lock instant wallet"
              title="Lock instant wallet"
              className="grid size-7 place-items-center rounded-[7px] text-white/55 transition-colors hover:bg-white/10 hover:text-white"
            >
              <Lock size={14} weight="bold" />
            </button>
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
      <div className="mt-3 min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden pr-0.5 [scrollbar-width:thin]">
        {/* Always surface storage alerts or unmigrated legacy v1 wallets even outside the Backup tab */}
        {action !== "backup" && (vault.storageError !== null || vault.legacyPublicKey !== null) && (
          <div className="mb-3">
            <TradeWalletVault
              open
              embedded
              onOpenChange={() => {}}
              onActivated={() => void refreshBalances()}
            />
          </div>
        )}
        {action !== "backup" && !vault.unsaved && (!vault.backedUp || backedUpNow === instantAddress) && (
          <div className="mb-3 min-w-0 rounded-[11px] border border-accent/60 bg-[#2a0b0f]/90 p-3">
            <div className="flex min-w-0 items-start gap-2">
              {vault.backedUp ? (
                <CheckCircle size={18} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-up" />
              ) : (
                <ShieldWarning size={18} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-accent" />
              )}
              <div className="min-w-0 flex-1">
                <p className="whitespace-normal break-words text-[13.5px] font-semibold text-white">
                  {vault.backedUp ? "Now keep the backup somewhere safe" : "Save a backup before you deposit"}
                </p>
                <p className="mt-1 whitespace-normal break-words text-[12.5px] leading-snug text-white/80">
                  This wallet is only in this browser. If its data is cleared, the backup and your passcode bring it back.
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {copyBackup(
                    "inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-white/25 bg-ink px-2.5 text-[12.5px] font-semibold text-white transition-colors hover:border-white/50",
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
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

                {depositProblem && <p className="mt-2 text-[12.5px] text-down">{depositProblem}</p>}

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
                  <p className="mt-2.5 flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[13px] text-down">
                    <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                    <span className="min-w-0 flex-1 break-words">{depositStage.why}</span>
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

                <div className="mt-2.5 flex flex-wrap items-center gap-2.5 rounded-[10px] border border-white/12 bg-ink px-3 py-2.5">
                  <span className="min-w-0 flex-1 break-all font-mono text-[12px] leading-relaxed text-white/90 select-all">
                    {instantAddress}
                  </span>
                  <CopyOut
                    read={() => instantAddress}
                    label="Copy"
                    size={13}
                    className="inline-flex h-8 shrink-0 items-center gap-1 rounded-[7px] border border-white/15 bg-well px-2.5 text-[12.5px] font-semibold text-white transition-colors hover:border-white/35"
                  />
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
                    setWithdrawTyped(sanitizeDecimalInput(event.target.value));
                    setWithdrawAll(false);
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
                  onClick={() => setWithdrawShare(25n)}
                  className="h-8 rounded-[8px] border border-white/12 bg-ink text-[12.5px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
                >
                  25%
                </button>
                <button
                  type="button"
                  disabled={withdrawBusy || maxWithdrawLamports <= 0n}
                  onClick={() => setWithdrawShare(50n)}
                  className="h-8 rounded-[8px] border border-white/12 bg-ink text-[12.5px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
                >
                  50%
                </button>
                <button
                  type="button"
                  disabled={withdrawBusy || maxWithdrawLamports <= 0n}
                  onClick={() => setWithdrawShare(100n)}
                  className="h-8 rounded-[8px] border border-white/12 bg-ink text-[12.5px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
                >
                  Max
                </button>
              </div>

              {withdrawProblem && <p className="mt-2 text-[12.5px] text-down">{withdrawProblem}</p>}
              {withdrawAll && nonSolTokens.length > 0 && (
                <p className="mt-2 text-[12.5px] text-white/65">Send the tokens first: that costs a little SOL.</p>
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
                <p className="mt-2.5 flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[13px] text-down">
                  <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{withdrawStage.why}</span>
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
                          <p className="mt-1.5 whitespace-normal break-words text-[12px] text-down">{st.why}</p>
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
          <div className="grid min-w-0 gap-3 overflow-x-hidden">
            {/* Full AES-256-GCM Vault Manager (Lock, Encrypted Backup, Switch, Create, Import, Legacy v1 Migration) */}
            <TradeWalletVault
              open
              embedded
              onOpenChange={() => {}}
              onActivated={() => {
                void refreshBalances();
              }}
            />

            {/* Raw Private Key Export */}
            <div className="min-w-0 overflow-hidden rounded-[14px] border border-white/12 bg-well/55 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[13.5px] font-semibold text-white">Private key</p>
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
                    <CopyOut
                      read={() => revealedKey}
                      label="Copy key"
                      size={15}
                      className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink text-[13.5px] font-semibold text-white transition-colors hover:border-white/35"
                      onCopied={() => noteBackedUp([instantAddress])}
                    />
                    <button
                      type="button"
                      onClick={() => setRevealed(null)}
                      className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-white/15 bg-ink text-[13.5px] font-semibold text-white/80 transition-colors hover:border-white/35 hover:text-white"
                    >
                      <EyeSlash size={15} />
                      Hide
                    </button>
                  </div>
                  <p className="mt-2 whitespace-normal break-words text-[12px] leading-snug text-white/60">
                    Show it to nobody. Whoever has this key can take everything out of the wallet.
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

            {/* Remove Active Wallet (explicit 2-step confirmation; preserves any other saved wallets) */}
            {!removing ? (
              <button
                type="button"
                onClick={() => {
                  setRemovalError(null);
                  setRemoval({ address: instantAddress, hadBackup: vault.backedUp });
                }}
                className="flex h-10 w-full items-center justify-center gap-2 rounded-[11px] border border-down/30 bg-down/[0.06] text-[14px] font-semibold text-down/90 transition-colors hover:border-down/70 hover:bg-down/15 hover:text-down"
              >
                <Trash size={16} weight="bold" />
                Remove this wallet
              </button>
            ) : (
              <div ref={removalBox} className="rounded-[12px] border border-down/50 bg-down/10 p-3.5">
                {hasProtectedFunds && (
                  <p className="mb-1.5 flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[13px] font-semibold text-down">
                    <Warning size={16} weight="fill" className="mt-0.5 shrink-0" />
                    <span className="min-w-0 flex-1 break-words">
                      {protectedSummary ? `This wallet still holds ${protectedSummary}.` : "Its balance is not known right now."}
                    </span>
                  </p>
                )}
                <p className="whitespace-normal break-words text-[13px] leading-snug text-white/85">
                  {needsBackup
                    ? "Copy its backup first. Without it nobody can get this wallet back."
                    : vault.backedUp
                      ? `${short(instantAddress, 4)} goes from this browser. Its backup and your passcode bring it back.`
                      : `${short(instantAddress, 4)} is empty and has no backup. It cannot be brought back.`}
                  {otherSavedCount > 0 && " Your other wallets stay."}
                </p>
                {removalError && (
                  <p role="alert" className="mt-2 whitespace-normal break-words text-[12.5px] text-down">
                    {removalError}
                  </p>
                )}
                <div className="mt-3 grid grid-cols-2 gap-2">
                  {!removing.hadBackup &&
                    copyBackup(
                      "col-span-full flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-white/25 bg-ink text-[13.5px] font-semibold text-white transition-colors hover:border-white/50",
                    )}
                  <button
                    type="button"
                    onClick={() => setRemoval(null)}
                    className="h-9 rounded-[9px] border border-white/15 bg-ink text-[13.5px] font-semibold text-white/85 transition-colors hover:text-white"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={needsBackup}
                    onClick={handleRemove}
                    className="flex h-9 items-center justify-center gap-1.5 rounded-[9px] bg-down text-[13.5px] font-semibold text-white transition-colors hover:bg-[#ff5660] disabled:opacity-45"
                  >
                    <Trash size={14} weight="bold" />
                    Remove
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
