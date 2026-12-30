"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CARE, CLICK, LOCKED, SHIELD, THERE } from "@/lib/art-swap";
import { AGAIN, AWAY, BIN, EYE, INTO, OUT, SECRET, SHUT } from "@/lib/art-wallet";
import { ask } from "@/lib/ask";
import { elsewhere } from "@/lib/block";
import {
  costOfSending,
  depositSolToInstant,
  type Stage,
  withdrawSolFromInstant,
  withdrawTokenFromInstant,
} from "@/lib/carry";
import { short } from "@/lib/format";
import { readHoldings, useHoldings } from "@/lib/holdings";
import { afterAnswer, otherTokens, stillInside, UNREAD, type WalletAnswer, type WalletSnapshot } from "@/lib/instant-balance";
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
import { Pixels } from "../Pixels";
import { Drops, KEY, LIT, PLAIN, WORDS } from "../swap/Key";
import { TokenFace } from "../trade/TokenPicker";
import { TradeWalletVault } from "../trade/TradeWalletVault";
import { Unsure } from "../trade/Unsure";
import { Way } from "../Way";
import { CopyOut } from "./CopyOut";
import { HowItWent, onItsWay } from "./HowItWent";
import { ALARM, BOX, HEAD, LETTERS, LINE, MAIN, ONE, SCROLL, SHORT, SIDE, SIGN, SMALL, TEXT, WRONG } from "./look";

type ActionPanel = "overview" | "deposit" | "withdraw" | "backup";

const SOL_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DEPOSIT_PRESETS = ["0.25", "0.5", "1", "2"] as const;
const KEY_AUTO_HIDE_SECONDS = 30;

const stageBusy = (stage: Stage | null | undefined) => stage?.at === "signing" || stage?.at === "sending";

function sanitizeDecimalInput(value: string): string {
  const cleaned = value.replace(/[^0-9.]/g, "");
  const dot = cleaned.indexOf(".");
  if (dot < 0) return cleaned;
  return `${cleaned.slice(0, dot + 1)}${cleaned.slice(dot + 1).replace(/\./g, "")}`;
}

/** Words that lead somewhere, and one of the three keys below the balance. */
const LINK = "inline-flex min-h-8 shrink-0 items-center gap-1.5 font-pixel text-[21px] leading-none text-white/75 transition-colors hover:text-white sm:gap-2";
const DOOR = (open: boolean) => `${KEY} h-11 min-w-0 px-1 text-[21px] max-sm:gap-1.5 sm:text-[23px] ${open ? `${LIT} ${PLAIN}` : "text-white/85 hover:text-white"}`;

/** The field for an amount of SOL. */
const Sol = (field: React.ComponentProps<"input">) => (
  <div className="relative mt-2.5">
    <SolMark size={19} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2" />
    <input type="text" inputMode="decimal" autoComplete="off" spellCheck={false} className={`${LINE} pl-11 pr-14 tabular-nums`} {...field} />
    <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 font-pixel text-[23px] leading-none text-white/60">SOL</span>
  </div>
);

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
  const [instantSnap, setInstantSnap] = useState<WalletSnapshot>(UNREAD);
  const [externalSnap, setExternalSnap] = useState<WalletSnapshot>(UNREAD);
  const [balanceError, setBalanceError] = useState(false);
  /** The chain keeps an account that holds nothing at all or at least this much. Whatever would leave less in it fails. */
  const [leastLeft, setLeastLeft] = useState(0n);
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
      const data = await ask<WalletAnswer>(`/api/wallet/${target}`);
      if (instantReqId.current === req) {
        setInstantSnap((before) => afterAnswer(target, data, before));
        if (data.least) setLeastLeft(BigInt(data.least));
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
      const data = await ask<WalletAnswer>(`/api/wallet/${target}`);
      if (externalReqId.current === req) {
        setExternalSnap((before) => afterAnswer(target, data, before));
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
      setInstantSnap(UNREAD);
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
      setExternalSnap(UNREAD);
      return;
    }
    void fetchExternalBalance(externalAddress);
  }, [externalAddress, fetchExternalBalance]);

  // Keep instant snapshot synced with global useHoldings() updates when instant is active.
  useEffect(() => {
    if (instantAddress && held.owner === instantAddress && held.sol !== null) {
      setInstantSnap({ address: instantAddress, sol: held.sol, tokens: held.tokens, whole: held.whole, slot: held.slot });
    }
  }, [instantAddress, held.owner, held.sol, held.tokens, held.whole, held.slot]);

  // Keep external snapshot synced with global useHoldings() updates when external is active.
  useEffect(() => {
    if (externalAddress && held.owner === externalAddress && held.sol !== null) {
      setExternalSnap({ address: externalAddress, sol: held.sol, tokens: held.tokens, whole: held.whole, slot: held.slot });
    }
  }, [externalAddress, held.owner, held.sol, held.tokens, held.whole, held.slot]);

  const known = (address: string | null, snapshot: WalletSnapshot) =>
    !address ? UNREAD : snapshot.address === address ? snapshot : held.owner === address ? held : UNREAD;
  const inside = known(instantAddress, instantSnap);
  const instantSol = inside.sol;
  const externalSol = known(externalAddress, externalSnap).sol;

  // Auto-open Deposit when Instant Wallet has 0 SOL and user has not manually chosen another panel.
  useEffect(() => {
    if (instantAddress && instantSol === 0n && !userPickedAction.current && action === "overview") {
      setAction("deposit");
    }
  }, [instantAddress, instantSol, action]);

  const solToken = common.find(({ mint }) => mint === SOL_MINT);
  const nonSolTokens = otherTokens(inside);
  const tokensUnread = instantSol !== null && !inside.whole && nonSolTokens.length === 0;
  const overviewRows: Held[] =
    instantSol === null || !solToken ? [] : [{ ...solToken, amount: String(instantSol) }, ...nonSolTokens];
  const totalUsd = overviewRows.reduce((sum, { price, amount, decimals }) => sum + (price ?? 0) * toNumber(amount, decimals), 0);

  // --- Locked / Empty / Legacy v1 State: always render the full encrypted TradeWalletVault ---
  if (!instantAddress) {
    return (
      <div className={`${SCROLL} mt-3 grid content-start gap-3`}>
        <div className="flex min-w-0 items-start gap-3.5 px-1">
          <Pixels art={CLICK} className="mt-0.5 size-[42px] shrink-0" />
          <div className="min-w-0 flex-1">
            <p className={`${WORDS} text-[29px]`}>Instant Trade Wallet</p>
            <p className="mt-1 whitespace-normal break-words text-[16px] leading-snug text-white/75">
              Trades without a popup
            </p>
            <p className={`${TEXT} mt-1.5`}>
              A wallet of your own, kept encrypted in this browser. Nobody else has its key or its passcode.
            </p>
          </div>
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
  const depositTooSmall = instantSol === 0n && depositLamports > 0n && depositLamports < leastLeft;
  const depositProblem = depositExceedsExternal
    ? `${externalName} does not hold that much.`
    : depositLeavesNoFee
      ? `Leave at least ${fromUnits(sendingCost, 9)} SOL in ${externalName} for the network fee.`
      : depositTooSmall
        ? `A new wallet needs at least ${fromUnits(leastLeft, 9)} SOL.`
        : null;
  const canDeposit = Boolean(externalAddress) && depositLamports > 0n && depositProblem === null && !depositBusy;

  const tellDeposit = (stage: Stage) => {
    setDepositStage(stage);
    if (stage.at === "done") {
      setDepositInput("");
      void refreshBalances();
    }
  };
  const handleDeposit = async () => {
    if (!externalAddress || !canDeposit) return;
    setDepositStage(null);
    await depositSolToInstant(externalAddress, instantAddress, depositLamports, tellDeposit);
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
          : withdrawLeaves > 0n && withdrawLeaves < leastLeft
            ? `Leave at least ${fromUnits(leastLeft + sendingCost, 9)} SOL, or press Max to take out everything.`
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

  const tellWithdraw = (stage: Stage) => {
    setWithdrawStage(stage);
    if (stage.at === "done") {
      setWithdrawTyped("");
      setWithdrawAll(false);
      void refreshBalances();
    }
  };
  const handleWithdrawSol = async () => {
    if (!canWithdrawSol || instantSol === null) return;
    setWithdrawStage(null);
    // Everything goes by the balance, not by the amount on the screen: the fee may have moved since Max was pressed.
    const amount = withdrawLeaves === 0n ? { all: instantSol } : withdrawLamports;
    await withdrawSolFromInstant(instantAddress, trimmedDest, amount, tellWithdraw);
  };

  const tellToken = (mint: string) => (stage: Stage) => {
    setTokenStages((prev) => ({ ...prev, [mint]: stage }));
    if (stage.at === "done") void refreshBalances();
  };
  const handleWithdrawToken = async (token: Held) => {
    if (!validDestination || withdrawBusy || anyTokenWithdrawing) return;
    const units = BigInt(token.amount);
    if (units <= 0n) return;
    await withdrawTokenFromInstant(instantAddress, trimmedDest, { mint: token.mint, newer: token.newer }, units, tellToken(token.mint));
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
  const lostWithIt = stillInside(inside);

  const installedExternals = options.filter(({ installed }) => installed);
  const otherSavedCount = Math.max(0, vault.wallets.length - 1);

  return (
    <div className="mt-[15px] flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden p-0.5">
      {/* Top balance & address bar */}
      <div className={BOX}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <SolMark size={26} className="shrink-0" />
            {instantSol === null ? (
              balanceError ? (
                <p className={`${WORDS} text-[42px] text-white/45`}>--</p>
              ) : (
                <span aria-label="Loading SOL balance" className="my-[3px] inline-block h-9 w-[100px] animate-pulse bg-[#4d0d1a] motion-reduce:animate-none" />
              )
            ) : (
              <p className={`${WORDS} text-[42px] tabular-nums`}>{nice(toNumber(instantSol, 9))}</p>
            )}
            <span className={`${WORDS} text-[27px] text-white/65`}>SOL</span>
          </div>

          {instant ? (
            <span className="inline-flex shrink-0 items-center gap-2 font-pixel text-[21px] leading-none text-white/85">
              <Pixels art={CLICK} className="size-[20px]" />
              Active · 0 popups
            </span>
          ) : (
            <button type="button" onClick={() => setWalletMode("instant")} className={`${KEY} ${LIT} ${PLAIN} h-9 px-2.5 text-[21px]`}>
              <Pixels art={CLICK} className="size-[20px]" />
              Switch to Instant
            </button>
          )}
        </div>
        <div className="flex h-8 items-center justify-between gap-3 text-[15px] tabular-nums text-white/70">
          {instantSol !== null ? (
            <span>
              {dollars(totalUsd)} {tokensUnread ? "in SOL" : "total"}
            </span>
          ) : balanceError ? (
            <span>
              Balance unavailable{" "}
              <button type="button" onClick={() => void refreshBalances()} className="ml-1 font-semibold text-accent transition-colors hover:text-white">
                Retry
              </button>
            </span>
          ) : (
            <span>Checking balance…</span>
          )}
          {vault.wallets.length > 1 && (
            <button
              type="button"
              onClick={() => {
                userPickedAction.current = true;
                setAction("backup");
              }}
              className={LINK}
            >
              {vault.wallets.length} wallets
            </button>
          )}
        </div>

        <div className="mt-1 flex items-center justify-between gap-2 border-t-2 border-[#4d0d1a] pt-2.5">
          <div className="flex min-w-0 flex-wrap items-center">
            <CopyOut
              read={() => instantAddress}
              label={short(instantAddress, 6)}
              title="Copy the address"
              iconLast
              className={`${SHORT} inline-flex min-h-9 items-center gap-2 text-white/85 transition-colors hover:text-white sm:gap-2.5`}
            />
          </div>

          <div className="flex items-center gap-2 sm:gap-2.5">
            <a
              href={elsewhere("address", instantAddress)}
              target="_blank"
              rel="noreferrer"
              title="Open in Blood Explorer"
              aria-label="Open instant wallet in Blood Explorer"
              className={LINK}
            >
              Explorer <Pixels art={AWAY} className="size-[13px]" />
            </a>
            <button type="button" onClick={() => lockTradeWallet()} aria-label="Lock instant wallet" title="Lock instant wallet" className={SIGN}>
              <Pixels art={LOCKED} className="size-[18px]" />
            </button>
            <button type="button" onClick={() => void refreshBalances()} aria-label="Refresh balances" title="Refresh balances" className={SIGN}>
              <Pixels art={AGAIN} className={`size-[20px] ${refreshing ? "animate-spin [animation-timing-function:steps(4)] motion-reduce:animate-none" : ""}`} />
            </button>
          </div>
        </div>
      </div>

      {/* Interactive 3-action strip */}
      <div className="mt-3 grid grid-cols-[1fr_1.12fr_1.42fr] gap-2.5">
        <button type="button" onClick={() => pickAction("deposit")} aria-expanded={action === "deposit"} className={DOOR(action === "deposit")}>
          <Pixels art={INTO} className="h-[18px]" />
          Deposit
        </button>
        <button type="button" onClick={() => pickAction("withdraw")} aria-expanded={action === "withdraw"} className={DOOR(action === "withdraw")}>
          <Pixels art={OUT} className="h-[18px]" />
          Withdraw
        </button>
        <button type="button" onClick={() => pickAction("backup")} aria-expanded={action === "backup"} className={DOOR(action === "backup")}>
          <Pixels art={SECRET} className="h-[15px]" />
          Key / Backup
        </button>
      </div>

      {/* Scrollable sub-panel body */}
      <div className={`${SCROLL} -mx-0.5 mt-2.5`}>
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
          <div className={`${ALARM} mb-3`}>
            <p className={`${HEAD} flex items-center gap-2.5 whitespace-normal break-words max-sm:text-[22px]`}>
              <Pixels art={vault.backedUp ? THERE : SHIELD} className="size-[22px] shrink-0" />
              {vault.backedUp ? "Now keep the backup somewhere safe" : "Save a backup before you deposit"}
            </p>
            <p className="mt-1.5 whitespace-normal break-words text-[15px] leading-snug text-white/85">
              This wallet is only in this browser. If its data is cleared, the backup and your passcode bring it back.
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2 p-0.5">{copyBackup(SMALL)}</div>
          </div>
        )}
        {/* OVERVIEW: Live Instant Wallet holdings */}
        {action === "overview" && (
          <ul className="px-1">
            {overviewRows.map((token) => {
              const amountNum = toNumber(token.amount, token.decimals);
              return (
                <li key={token.mint} className="flex min-h-[58px] items-center gap-3.5 border-t-2 border-[#340a14] first:border-t-0">
                  <TokenFace token={token} className="size-9 text-[16px]" />
                  <span className={`${WORDS} min-w-0 flex-1 truncate text-[25px]`}>
                    {token.pool ? (
                      <Way href={`/pools/${token.pool}`} onClick={closeWalletDialog} className="transition-colors hover:text-accent">
                        {token.symbol} <span className="text-white/60">pool</span>
                      </Way>
                    ) : (
                      token.symbol
                    )}
                  </span>
                  <span className="text-right tabular-nums">
                    <span className={`${WORDS} block text-[24px]`}>{nice(amountNum)}</span>
                    {token.price !== null && <span className="block text-[15px] leading-5 text-white/65">{dollars(amountNum * token.price)}</span>}
                  </span>
                </li>
              );
            })}
            {instantSol === null && (
              <li className={`${HEAD} flex h-24 items-center justify-center gap-3.5 text-white/75`}>
                <span className="text-accent"><Drops className="h-[20px]" /></span>
                Loading holdings…
              </li>
            )}
            {tokensUnread && <li className={`${TEXT} py-2`}>The tokens cannot be read right now.</li>}
          </ul>
        )}

        {/* DEPOSIT SUB-PANEL */}
        {action === "deposit" && (
          <div className={BOX}>
            {externalAddress ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className={HEAD}>From {externalName}</span>
                  <span className={`${SHORT} inline-flex items-center gap-2 text-white/75`}>
                    <SolMark size={14} />
                    {externalSol === null ? "…" : `${nice(toNumber(externalSol, 9))} SOL`}
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-4 gap-2.5">
                  {DEPOSIT_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={depositBusy}
                      onClick={() => {
                        setDepositInput(preset);
                        setDepositStage(null);
                      }}
                      className={ONE(depositInput.trim() === preset)}
                    >
                      <SolMark size={13} />
                      {preset}
                    </button>
                  ))}
                </div>

                <Sol
                  aria-label="Deposit amount in SOL"
                  placeholder="0.5"
                  disabled={depositBusy}
                  value={depositInput}
                  onChange={(event) => {
                    setDepositInput(sanitizeDecimalInput(event.target.value));
                    setDepositStage(null);
                  }}
                />

                {depositProblem && <p className={`${WRONG} mt-2`}>{depositProblem}</p>}

                <button type="button" aria-busy={depositBusy} disabled={!canDeposit} onClick={() => void handleDeposit()} className={`${MAIN} mt-3 w-full`}>
                  {depositStage?.at === "signing" ? (
                    <>
                      <Drops className="h-[20px]" />
                      Confirm in {externalName}…
                    </>
                  ) : depositStage?.at === "sending" ? (
                    <>
                      <Drops className="h-[20px]" />
                      {onItsWay(depositStage)}
                    </>
                  ) : (
                    <>Deposit from {externalName}</>
                  )}
                </button>

                <HowItWent stage={depositStage} done="Deposited!" tell={tellDeposit} />

                <p className={`${TEXT} mt-3`}>
                  Or transfer SOL directly to your Instant Wallet address from any wallet or exchange.
                </p>
              </>
            ) : (
              <>
                <p className={TEXT}>
                  Send SOL to your Instant Wallet address below, or link a browser wallet for 1-click deposits.
                </p>

                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <span className="min-w-0 flex-1 basis-[230px] select-all break-all font-mono text-[15px] leading-relaxed text-white">{instantAddress}</span>
                  <CopyOut read={() => instantAddress} label="Copy" className={SMALL} />
                </div>

                {onLinkExternal ? (
                  <button type="button" onClick={onLinkExternal} className={`${MAIN} mt-3.5 w-full`}>
                    Link browser wallet to deposit
                  </button>
                ) : (
                  installedExternals.length > 0 && (
                    <div className="mt-3.5 grid gap-2.5">
                      {installedExternals.map((opt) => (
                        <button key={opt.id} type="button" onClick={() => void chooseWallet(opt.id)} className={`${SIDE} w-full`}>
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
            <div className={BOX}>
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="instant-withdraw-dest" className={HEAD}>
                  Destination address
                </label>
                {externalAddress && trimmedDest !== externalAddress && (
                  <button
                    type="button"
                    onClick={() => {
                      destinationEdited.current = false;
                      setWithdrawTo(externalAddress);
                    }}
                    className={`${LINK} text-accent`}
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
                className={`${LETTERS} mt-2.5 sm:px-2 sm:text-[14px]`}
              />
              {destinationError && <p className={`${WRONG} mt-2`}>{destinationError}</p>}

              <div className="mt-4 flex items-center justify-between gap-2">
                <span className={HEAD}>Amount</span>
                <span className={`${SHORT} text-white/75`}>
                  Available: {instantSol === null ? "…" : `${nice(toNumber(instantSol, 9))} SOL`}
                </span>
              </div>

              <Sol
                aria-label="Withdraw SOL amount"
                placeholder="0.00"
                disabled={withdrawBusy}
                value={withdrawAmount}
                onChange={(event) => {
                  setWithdrawTyped(sanitizeDecimalInput(event.target.value));
                  setWithdrawAll(false);
                  setWithdrawStage(null);
                }}
              />

              <div className="mt-2.5 grid grid-cols-3 gap-2.5">
                {([[25n, "25%"], [50n, "50%"], [100n, "Max"]] as const).map(([share, name]) => (
                  <button key={name} type="button" disabled={withdrawBusy || maxWithdrawLamports <= 0n} onClick={() => setWithdrawShare(share)} className={ONE(share === 100n && withdrawAll)}>
                    {name}
                  </button>
                ))}
              </div>

              {withdrawProblem && <p className={`${WRONG} mt-2`}>{withdrawProblem}</p>}
              {withdrawAll && nonSolTokens.length > 0 && <p className={`${TEXT} mt-2`}>Send the tokens first: that costs a little SOL.</p>}

              <button type="button" aria-busy={withdrawBusy} disabled={!canWithdrawSol} onClick={() => void handleWithdrawSol()} className={`${MAIN} mt-3 w-full`}>
                {withdrawStage?.at === "signing" ? (
                  <>
                    <Drops className="h-[20px]" />
                    Signing…
                  </>
                ) : withdrawStage?.at === "sending" ? (
                  <>
                    <Drops className="h-[20px]" />
                    {onItsWay(withdrawStage)}
                  </>
                ) : (
                  "Withdraw SOL (0 popups)"
                )}
              </button>

              <HowItWent stage={withdrawStage} done="Withdrawn!" tell={tellWithdraw} />
            </div>

            {tokensUnread && <p className={`${TEXT} px-1`}>The tokens cannot be read right now.</p>}
            {nonSolTokens.length > 0 && (
              <div className={BOX}>
                <p className={HEAD}>Held tokens</p>
                <ul className="mt-1">
                  {nonSolTokens.map((token) => {
                    const st = tokenStages[token.mint];
                    const busy = stageBusy(st);
                    const amountNum = toNumber(token.amount, token.decimals);
                    return (
                      <li key={token.mint} className="border-t-2 border-[#340a14] py-2.5 first:border-t-0">
                        <div className="flex items-center gap-3">
                          <TokenFace token={token} className="size-9 text-[16px]" />
                          <div className="min-w-0 flex-1">
                            <p className={`${WORDS} truncate text-[24px]`}>{token.symbol}</p>
                            <p className="text-[15px] leading-5 tabular-nums text-white/65">
                              {nice(amountNum)}
                              {token.price !== null ? ` · ${dollars(amountNum * token.price)}` : ""}
                            </p>
                          </div>
                          <button type="button" disabled={!validDestination || busy || withdrawBusy || anyTokenWithdrawing} onClick={() => void handleWithdrawToken(token)} className={SMALL}>
                            {busy ? (
                              <>
                                <Drops className="h-[16px]" />
                                {st?.at === "signing" ? "Signing…" : "Sending…"}
                              </>
                            ) : st?.at === "done" ? (
                              <>
                                <Pixels art={THERE} className="size-[16px]" />
                                Sent
                              </>
                            ) : (
                              "Send max"
                            )}
                          </button>
                        </div>
                        {st?.at === "unknown" && (
                          <div className="mt-2 flex text-[15px] leading-snug text-white/85">
                            <Unsure stage={st} tell={tellToken(token.mint)} />
                          </div>
                        )}
                        {st?.at === "failed" && <p className={`${WRONG} mt-2`}>{st.why}</p>}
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
          <div className="-m-0.5 grid min-w-0 gap-3 overflow-x-hidden p-0.5">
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
            <div className={BOX}>
              <div className="flex items-center justify-between gap-2">
                <p className={HEAD}>Private key</p>
                {revealedKey && <span className={`${SHORT} text-white/75`}>Auto-hides in {secondsLeft}s</span>}
              </div>

              {revealedKey ? (
                <>
                  <div className="pixel-box mt-3 select-all break-all p-3 font-mono text-[15px] leading-relaxed text-white [--edge:#ff8470] [--fill:#060304]">{revealedKey}</div>
                  <div className="mt-3 grid grid-cols-2 gap-2.5">
                    <CopyOut read={() => revealedKey} label="Copy key" className={SIDE} onCopied={() => noteBackedUp([instantAddress])} />
                    <button type="button" onClick={() => setRevealed(null)} className={SIDE}>
                      <Pixels art={SHUT} className="h-[18px]" />
                      Hide
                    </button>
                  </div>
                  <p className={`${TEXT} mt-3`}>
                    Show it to nobody. Whoever has this key can take everything out of the wallet.
                  </p>
                </>
              ) : (
                <>
                  <div aria-hidden className="mt-2.5 w-full select-none overflow-hidden text-ellipsis whitespace-nowrap px-0.5 font-mono text-[17px] tracking-[0.18em] text-white/40">
                    ••••••••••••••••••••••••••••••••••
                  </div>
                  <button type="button" onClick={handleRevealKey} className={`${SIDE} mt-2.5 w-full`}>
                    <Pixels art={EYE} className="h-[16px]" />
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
                className={`${SIDE} w-full`}
              >
                <Pixels art={BIN} className="h-[18px]" />
                Remove this wallet
              </button>
            ) : (
              <div ref={removalBox} className={ALARM}>
                {lostWithIt && (
                  <p className="mb-2 flex min-w-0 items-start gap-2.5 whitespace-normal break-words text-[16px] font-semibold leading-snug text-white">
                    <Pixels art={CARE} className="mt-0.5 size-[20px] shrink-0" />
                    <span className="min-w-0 flex-1 break-words">{lostWithIt}</span>
                  </p>
                )}
                <p className="whitespace-normal break-words text-[15px] leading-snug text-white/90">
                  {vault.backedUp
                    ? `${short(instantAddress, 4)} goes from this browser. Its backup and your passcode bring it back.`
                    : "Copy its backup first. Without it nobody can get this wallet back."}
                  {otherSavedCount > 0 && " Your other wallets stay."}
                </p>
                {removalError && (
                  <p role="alert" className={`${WRONG} mt-2`}>
                    {removalError}
                  </p>
                )}
                <div className="mt-3 grid grid-cols-2 gap-2.5">
                  {!removing.hadBackup && copyBackup(`${SIDE} col-span-full`)}
                  <button type="button" onClick={() => setRemoval(null)} className={SIDE}>
                    Cancel
                  </button>
                  <button type="button" disabled={!vault.backedUp} onClick={handleRemove} className={MAIN}>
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
