"use client";

import { motion } from "motion/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CARE, CLICK, LOCKED, THERE } from "@/lib/art-swap";
import { AWAY, INTO, LEAVE, NEXT } from "@/lib/art-wallet";
import { ask } from "@/lib/ask";
import { elsewhere } from "@/lib/block";
import { short } from "@/lib/format";
import { PURSE } from "@/lib/glyphs";
import { useHoldings } from "@/lib/holdings";
import { dollars, type Held, nice, SOL_MINT, toNumber } from "@/lib/token";
import { useCommon } from "@/lib/tokens";
import {
  getTradeWalletState,
  SERVER_TRADE_WALLET_STATE,
  subscribeTradeWallet,
} from "@/lib/trade-wallet";
import {
  chooseWallet,
  closeWalletDialog,
  disconnectExternalWallet,
  enableInstantWallet,
  findWallets,
  insideApp,
  openWalletDialog,
  restoreWallet,
  setWalletMode,
  useWalletOptions,
  wallet,
  type WalletOption,
} from "@/lib/wallet";
import { Button } from "../Button";
import { SolMark } from "../icons/BrandIcons";
import { Pixels } from "../Pixels";
import { Drops, KEY, LIT, PLAIN, RED, ROW, WORDS } from "../swap/Key";
import { TokenFace } from "../trade/TokenPicker";
import { TradeWalletVault, type VaultActivationKind } from "../trade/TradeWalletVault";
import { Way } from "../Way";
import { PixelWindow } from "../Window";
import { CopyOut } from "./CopyOut";
import { InstantWalletPanel } from "./InstantWalletPanel";
import { SHORT, SIDE, SMALL, TEXT } from "./look";

/** How long a wallet may take before the window says what to do about one that shows nothing. */
const SLOW_MS = 7_000;

type ModalTab = "instant" | "external";

/** In the header: "Connect wallet", or the active wallet (Instant 0-popup SOL readout or connected extension). */
export function WalletButton({ brief }: { brief: boolean }) {
  const { address, walletId, instant, instantAddress, externalAddress, externalWalletId, open, dialogView, removed } = wallet.use();
  const options = useWalletOptions();
  const { sol } = useHoldings();

  const hasWallet = Boolean(address || instantAddress || externalAddress);
  const showTabbedModal = hasWallet || dialogView === "instant" || dialogView === "fund";

  const [tab, setTab] = useState<ModalTab>(() =>
    dialogView === "instant" || dialogView === "fund" || instant ? "instant" : "external",
  );
  const [returnToFund, setReturnToFund] = useState(false);
  const wasOpen = useRef(false);
  const prevExternal = useRef<string | null>(externalAddress);
  const linkingExternal = useRef(false);

  useEffect(() => {
    findWallets();
    void restoreWallet();
  }, []);

  // Preload wallet logos before the modal opens so rows render immediately.
  useEffect(() => {
    for (const { logo } of options) if (logo) new Image().src = logo;
  }, [options]);

  // Sync default active tab when opening the modal or when dialogView changes explicitly.
  useEffect(() => {
    if (open && !wasOpen.current) {
      setTab(dialogView === "instant" || dialogView === "fund" || instant ? "instant" : "external");
      setReturnToFund(false);
      linkingExternal.current = false;
    } else if (open && (dialogView === "instant" || dialogView === "fund") && !linkingExternal.current) {
      setTab("instant");
    }
    wasOpen.current = open;
  }, [open, dialogView, instant]);

  // If the user switched to External Wallet to link Phantom for deposits, return to Deposit once linked.
  useEffect(() => {
    const justLinked = !prevExternal.current && Boolean(externalAddress);
    prevExternal.current = externalAddress;
    if (justLinked && open && returnToFund) {
      linkingExternal.current = false;
      setTab("instant");
    }
  }, [externalAddress, open, returnToFund]);

  const activeExternalOption = options.find(({ id }) => id === (externalWalletId ?? walletId));

  return (
    <>
      {address ? (
        <button
          type="button"
          onClick={() => openWalletDialog()}
          aria-haspopup="dialog"
          aria-expanded={open}
          className={`pixel-box flex h-10 shrink-0 items-center gap-2.5 px-3 font-pixel text-[23px] leading-none tabular-nums transition-colors max-sm:px-2.5 ${instant ? LIT : ""}`}
        >
          {instant ? (
            <>
              <Pixels art={CLICK} className="size-[20px] shrink-0" />
              {sol !== null ? (
                <span className="inline-flex items-center gap-1.5">
                  <SolMark size={15} className="shrink-0" />
                  <span>{nice(toNumber(sol, 9))}</span>
                </span>
              ) : (
                <span className="max-[430px]:hidden">{short(address, 4)}</span>
              )}
            </>
          ) : (
            <>
              <Logo option={options.find(({ id }) => id === walletId)} className="size-7" />
              <span className="max-[430px]:hidden">{short(address, 4)}</span>
            </>
          )}
        </button>
      ) : (
        <Button onClick={() => openWalletDialog()} label="Connect wallet" className="pixel-box !h-10 !rounded-none font-pixel !text-[23px] !font-normal [--edge:#ff6f68] [--fill:#bf1c2b] max-[479px]:px-3.5">
          <Pixels art={PURSE} className={`h-[18px] w-[22px] shrink-0 ${brief ? "" : "max-[479px]:hidden"}`} />
          <span className={brief ? "max-[479px]:hidden" : ""}>
            Connect{!brief && <span className="max-[479px]:hidden"> wallet</span>}
          </span>
        </Button>
      )}

      <PixelWindow open={open} onClose={closeWalletDialog} title={showTabbedModal ? "Your wallet" : "Connect your wallet"}>
        {removed && (
          <p role="status" className={`${TEXT} mt-3 flex min-w-0 items-start gap-2.5`}>
            <Pixels art={THERE} className="mt-0.5 size-[18px] shrink-0" />
            <span className="min-w-0 flex-1 break-words">
              {short(removed.address, 4)} is gone from this browser.
              {removed.backedUp && " Its backup and your passcode bring it back."}
            </span>
          </p>
        )}
        {showTabbedModal ? (
          <>
            <div role="tablist" aria-label="Wallet mode" className="mt-[15px] grid grid-cols-2 gap-2.5 px-0.5">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "instant"}
                onClick={() => {
                  linkingExternal.current = false;
                  setTab("instant");
                  setReturnToFund(false);
                }}
                className={`${TAB} ${tab === "instant" ? `${LIT} ${PLAIN}` : "text-white/75 hover:text-white"}`}
              >
                <Pixels art={CLICK} className="size-[20px]" />
                Instant 1-Click
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "external"}
                onClick={() => setTab("external")}
                className={`${TAB} ${tab === "external" ? LIT : "text-white/75 hover:text-white"}`}
              >
                <Pixels art={PURSE} className="h-[18px] w-[22px]" />
                External Wallet
              </button>
            </div>

            {tab === "instant" ? (
              <InstantWalletPanel
                initialAction={dialogView === "fund" || returnToFund ? "deposit" : "overview"}
                options={options}
                onLinkExternal={() => {
                  // Keep dialogView as "fund" so chooseWallet preserves the open modal while linking an external wallet.
                  linkingExternal.current = true;
                  openWalletDialog("fund");
                  setReturnToFund(true);
                  setTab("external");
                }}
              />
            ) : externalAddress ? (
              <ExternalAccount
                address={externalAddress}
                option={activeExternalOption}
                isActiveSigner={!instant}
              />
            ) : (
              <div className="mt-4 flex min-h-0 flex-1 flex-col">
                <p className={`${TEXT} px-1`}>
                  Link a browser wallet to fund your Instant Wallet in 1 click or sign trades directly.
                </p>
                <Wallets options={options} includeInstant={false} />
              </div>
            )}
          </>
        ) : (
          <Wallets
            options={options}
            includeInstant
            onInstantActivated={(kind) => {
              setTab("instant");
              openWalletDialog(kind === "created" ? "fund" : "instant");
            }}
          />
        )}
      </PixelWindow>
    </>
  );
}

/** A wallet's own logo, on a tile when the logo is a mark without one. */
function Logo({ option, className }: { option: WalletOption | undefined; className: string }) {
  return (
    <span className={`grid shrink-0 place-items-center overflow-hidden rounded-[24%] ${option?.logo && !option.bare ? "" : "bg-[#20070d]"} ${className}`}>
      {option?.logo ? (
        <img src={option.logo} alt="" className={option.bare ? "size-[74%] object-contain" : "size-full"} />
      ) : (
        <Pixels art={PURSE} className="w-[62%]" />
      )}
    </span>
  );
}

const TAB = `${KEY} h-10 min-w-0 px-1 text-[22px] sm:text-[23px]`;
/** The wallets are listed in the lines of the token window, a little higher. */
const LINE = `${ROW} min-h-[64px] py-2`;

/** Wallet picker rows: optional Blood Instant Wallet (with full encrypted vault form) at the top, followed by browser extensions. */
function Wallets({
  options,
  includeInstant,
  onInstantActivated,
}: {
  options: WalletOption[];
  includeInstant: boolean;
  onInstantActivated?: (kind: VaultActivationKind) => void;
}) {
  const { connecting, refused } = wallet.use();
  const vault = useSyncExternalStore(
    subscribeTradeWallet,
    getTradeWalletState,
    () => SERVER_TRADE_WALLET_STATE,
  );
  const [slow, setSlow] = useState<string | null>(null);
  const [activatingInstant, setActivatingInstant] = useState(false);
  const [instantVaultOpen, setInstantVaultOpen] = useState(false);
  const [instantError, setInstantError] = useState<string | null>(null);

  useEffect(() => {
    setSlow(null);
    if (!connecting) return;
    const timer = setTimeout(() => setSlow(connecting), SLOW_MS);
    return () => clearTimeout(timer);
  }, [connecting]);

  const list = [...options].sort((a, b) => Number(b.installed) - Number(a.installed));

  const showInlineVault =
    includeInstant &&
    (instantVaultOpen || vault.legacyPublicKey !== null || vault.storageError !== null);

  const handleInstantClick = async () => {
    if (activatingInstant) return;
    setInstantError(null);
    if (vault.status === "unlocked" && vault.legacyPublicKey === null && vault.storageError === null) {
      setActivatingInstant(true);
      try {
        await enableInstantWallet();
        onInstantActivated?.("unlocked");
      } catch (error) {
        setInstantError(error instanceof Error ? error.message : "Could not activate Blood Instant Wallet.");
        setInstantVaultOpen(true);
      } finally {
        setActivatingInstant(false);
      }
      return;
    }
    setInstantVaultOpen((prev) => !prev);
  };

  const instantSubtitle = instantError
    ? instantError
    : vault.storageError
      ? vault.unsaved
        ? "No longer saved in this browser"
        : vault.status === "unreadable"
          ? "The stored wallet cannot be read"
          : "This browser does not save it"
      : vault.legacyPublicKey
        ? "Not encrypted yet · set a passcode"
        : vault.status === "locked"
          ? `Locked${vault.publicKey ? ` · ${short(vault.publicKey, 4)}` : ""}`
          : "Trades without a popup";

  return (
    <motion.ul
      initial="out"
      animate="in"
      variants={{ in: { transition: { staggerChildren: 0.045 } } }}
      className="mt-[15px] grid min-w-0 content-start gap-2 overflow-y-auto overflow-x-hidden overscroll-contain p-0.5 [scrollbar-color:#6e1021_transparent] [scrollbar-width:thin]"
    >
      {includeInstant && (
        <motion.li
          variants={{ out: { opacity: 0, y: 10 }, in: { opacity: 1, y: 0 } }}
          transition={{ duration: 0.24, ease: "easeOut" }}
          className="min-w-0"
        >
          <button
            type="button"
            disabled={activatingInstant}
            aria-expanded={showInlineVault}
            onClick={() => void handleInstantClick()}
            className={`group pixel-box flex min-h-[78px] w-full min-w-0 items-center gap-3.5 px-3 py-2.5 text-left transition-colors ${RED} ${connecting ? "opacity-55" : ""}`}
          >
            <span className="pixel-box pointer-events-none grid size-[50px] shrink-0 place-items-center [--edge:#4d0d1a] [--fill:#12050a]">
              <Pixels art={instantError || vault.storageError ? CARE : vault.status === "locked" ? LOCKED : CLICK} className="size-[33px]" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-pixel text-[31px] leading-none">Blood Instant Wallet</span>
              <span className="mt-1 block whitespace-normal break-words text-[16px] font-semibold leading-snug [text-shadow:none]">{instantSubtitle}</span>
            </span>
            {activatingInstant ? (
              <Drops className="h-[22px]" />
            ) : (
              <Pixels art={NEXT} className={`size-[18px] shrink-0 transition-transform [&>path]:fill-white ${showInlineVault ? "rotate-90" : "group-hover:translate-x-1"}`} />
            )}
          </button>

          {showInlineVault && (
            <div className="-mx-0.5 mt-1.5 min-w-0 overflow-x-hidden p-0.5">
              <TradeWalletVault
                open={showInlineVault}
                embedded
                onOpenChange={setInstantVaultOpen}
                onActivated={(_, kind) => {
                  setInstantVaultOpen(false);
                  setInstantError(null);
                  onInstantActivated?.(kind);
                }}
              />
            </div>
          )}
        </motion.li>
      )}

      {list.map((option) => {
        const asked = option.id === connecting;
        const note =
          asked && slow === option.id
            ? "Nothing there? Choose it again or reload the page."
            : refused === option.id
              ? "It said no. Choose it again to try once more."
              : null;
        const inside = (
          <>
            <Logo option={option} className="size-10" />
            <span className="min-w-0 flex-1">
              <span className={`${WORDS} block text-[27px]`}>{asked ? `Confirm in ${option.name}` : option.name}</span>
              {note && <span className="mt-1 block text-[15px] leading-snug text-white/75">{note}</span>}
            </span>
          </>
        );
        const look = `${LINE} ${asked ? "[--edge:#ff8470] [--fill:#6e1021]" : ""} ${connecting && !asked ? "opacity-55" : ""}`;
        return (
          <motion.li key={option.id} variants={{ out: { opacity: 0, y: 10 }, in: { opacity: 1, y: 0 } }} transition={{ duration: 0.24, ease: "easeOut" }}>
            {option.installed ? (
              <button type="button" onClick={() => void chooseWallet(option.id)} className={look}>
                {inside}
                {asked ? (
                  <span className="text-accent"><Drops className="h-[22px]" /></span>
                ) : (
                  <Pixels art={NEXT} className="size-[18px] shrink-0 transition-transform group-hover:translate-x-1" />
                )}
              </button>
            ) : (
              // On a phone a wallet is an app, and only the pages opened inside it can use it.
              <a
                href={option.url}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => {
                  const app = matchMedia("(pointer: coarse)").matches ? insideApp(option.id) : null;
                  if (!app) return;
                  event.preventDefault();
                  location.href = app;
                }}
                className={look}
              >
                {inside}
                <span className="flex items-center gap-2.5 font-pixel text-[24px] leading-none text-white/75 group-hover:text-white pointer-coarse:hidden">
                  Get <Pixels art={INTO} className="h-[18px]" />
                </span>
                <span className="hidden items-center gap-2.5 font-pixel text-[24px] leading-none text-white/75 pointer-coarse:flex">
                  Open <Pixels art={AWAY} className="size-[16px]" />
                </span>
              </a>
            )}
          </motion.li>
        );
      })}
    </motion.ul>
  );
}

/** Connected external wallet holdings, signer switch, explorer link, and disconnect controls. */
function ExternalAccount({
  address,
  option,
  isActiveSigner,
}: {
  address: string;
  option: WalletOption | undefined;
  isActiveSigner: boolean;
}) {
  const held = useHoldings();
  const common = useCommon();
  const [fetched, setFetched] = useState<{ address: string | null; sol: bigint | null; tokens: Held[]; whole: boolean }>({
    address: null,
    sol: null,
    tokens: [],
    whole: false,
  });

  // Fetch external wallet holdings directly when it is not the active global signer (e.g. while Instant mode is active).
  useEffect(() => {
    if (held.owner === address && held.sol !== null) return;
    let active = true;
    void ask<{ sol: string; tokens: Held[]; complete: boolean }>(`/api/wallet/${address}`)
      .then((data) => {
        if (active) setFetched({ address, sol: BigInt(data.sol), tokens: data.tokens, whole: data.complete });
      })
      .catch(() => {
        // Leave last known values if RPC fetch fails.
      });
    return () => {
      active = false;
    };
  }, [address, held.owner, held.sol]);

  const sol = held.owner === address ? held.sol : fetched.address === address ? fetched.sol : null;
  const { tokens, whole } = held.owner === address ? held : fetched;
  const solana = common.find(({ mint }) => mint === SOL_MINT);
  const rows: Held[] = sol === null || !solana ? [] : [{ ...solana, amount: String(sol) }, ...tokens.filter(({ mint }) => mint !== SOL_MINT)];
  const total = rows.reduce((sum, { price, amount, decimals }) => sum + (price ?? 0) * toNumber(amount, decimals), 0);

  return (
    <>
      <div className="mt-4 flex items-center justify-between gap-3 px-1">
        <div className="flex min-w-0 items-center gap-3.5">
          <Logo option={option} className="size-13" />
          <div className="min-w-0">
            <p className={`${WORDS} text-[40px] tabular-nums`}>{sol === null ? "…" : dollars(total)}</p>
            <CopyOut
              read={() => address}
              label={short(address, 6)}
              title="Copy the address"
              iconLast
              className={`${SHORT} flex min-h-8 items-center gap-2.5 text-white/75 transition-colors hover:text-white`}
            />
          </div>
        </div>

        {isActiveSigner ? (
          <span className="shrink-0 font-pixel text-[21px] leading-none text-white/75">Active signer</span>
        ) : (
          <button
            type="button"
            onClick={() => setWalletMode("external")}
            className={SMALL}
          >
            Use for signing
          </button>
        )}
      </div>

      <ul className="mt-4 min-h-0 flex-1 overflow-y-auto border-t-2 border-[#4d0d1a] py-2 [scrollbar-color:#6e1021_transparent] [scrollbar-width:thin]">
        {rows.map((token) => {
          const n = toNumber(token.amount, token.decimals);
          return (
            <li key={token.mint} className="flex min-h-[56px] items-center gap-3.5 px-1">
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
                <span className={`${WORDS} block text-[24px]`}>{nice(n)}</span>
                {token.price !== null && <span className="block text-[15px] leading-5 text-white/60">{dollars(n * token.price)}</span>}
              </span>
            </li>
          );
        })}
        {rows.length === 1 && !whole && <li className="flex min-h-[56px] items-center px-1 text-[15px] text-white/60">The tokens cannot be read right now.</li>}
      </ul>

      <div className="mt-3 grid grid-cols-2 gap-2.5 p-0.5">
        <a
          href={elsewhere("address", address)}
          target="_blank"
          rel="noreferrer"
          title="Open in Blood Explorer"
          aria-label="Open wallet in Blood Explorer"
          className={SIDE}
        >
          Explorer <Pixels art={AWAY} className="size-[16px]" />
        </a>
        <button
          type="button"
          onClick={() => void disconnectExternalWallet()}
          className={SIDE}
        >
          <Pixels art={LEAVE} className="h-[18px]" /> Disconnect
        </button>
      </div>
    </>
  );
}
