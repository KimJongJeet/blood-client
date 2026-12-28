"use client";

import { ArrowUpRight, CaretRight, Check, CircleNotch, Copy, DownloadSimple, SignOut, Wallet } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { useEffect, useState } from "react";
import { elsewhere } from "@/lib/block";
import { short } from "@/lib/format";
import { useHoldings } from "@/lib/holdings";
import { dollars, type Held, nice, SOL_MINT, toNumber } from "@/lib/token";
import { useCommon } from "@/lib/tokens";
import { chooseWallet, closeWalletDialog, disconnectWallet, findWallets, insideApp, openWalletDialog, restoreWallet, useWalletOptions, wallet, type WalletOption } from "@/lib/wallet";
import { Button } from "../Button";
import { TokenFace } from "../trade/TokenPicker";
import { Way } from "../Way";
import { Window } from "../Window";

/** How long a wallet may take before the window says what to do about one that shows nothing. */
const SLOW_MS = 7_000;

/** In the header: "Connect wallet", or the wallet that is connected. Both open the wallet window. `brief`: the coin needs the room too. */
export function WalletButton({ brief }: { brief: boolean }) {
  const { address, walletId, open } = wallet.use();
  const options = useWalletOptions();
  useEffect(() => {
    findWallets();
    void restoreWallet();
  }, []);
  // The logos are there before the window opens, so that none of its rows comes in without one.
  useEffect(() => {
    for (const { logo } of options) if (logo) new Image().src = logo;
  }, [options]);

  return (
    <>
      {address ? (
        <button
          type="button"
          onClick={openWalletDialog}
          aria-haspopup="dialog"
          aria-expanded={open}
          className="flex h-11 shrink-0 items-center gap-2.5 rounded-[11px] border border-white/15 px-3 text-base font-semibold tabular-nums transition-colors hover:border-accent/60 hover:bg-blood/20 max-sm:px-2.5"
        >
          <Logo option={options.find(({ id }) => id === walletId)} className="size-7" /> <span className="max-[430px]:hidden">{short(address, 4)}</span>
        </button>
      ) : (
        <Button onClick={openWalletDialog} label="Connect wallet" className="!h-11 max-[479px]:px-3.5">
          <Wallet size={19} weight="bold" className={brief ? "" : "max-[479px]:hidden"} />
          <span className={brief ? "max-[479px]:hidden" : ""}>Connect{!brief && <span className="max-[479px]:hidden"> wallet</span>}</span>
        </Button>
      )}
      <Window open={open} onClose={closeWalletDialog} title={address ? "Your wallet" : "Connect your wallet"}>
        {address ? <Account address={address} option={options.find(({ id }) => id === walletId)} /> : <Wallets options={options} />}
      </Window>
    </>
  );
}

/** A wallet's own logo, on a tile when the logo is a mark without one. */
function Logo({ option, className }: { option: WalletOption | undefined; className: string }) {
  return (
    <span className={`grid shrink-0 place-items-center overflow-hidden rounded-[24%] ${option?.logo && !option.bare ? "" : "bg-[#1f1f22]"} ${className}`}>
      {option?.logo ? <img src={option.logo} alt="" className={option.bare ? "size-[74%] object-contain" : "size-full"} /> : <Wallet weight="fill" className="size-[62%] text-white/75" />}
    </span>
  );
}

const ROW = "group flex min-h-[68px] w-full items-center gap-4 rounded-[15px] border px-3.5 text-left text-[18px] font-semibold transition-[background-color,border-color,opacity] duration-150";

// One wide row for every wallet, coming in one after another: the layout of the Connect Wallet Modal of 21st.dev
// (ravikatiyar162), in the look of this site.
function Wallets({ options }: { options: WalletOption[] }) {
  const { connecting, refused } = wallet.use();
  const [slow, setSlow] = useState<string | null>(null);
  useEffect(() => {
    setSlow(null);
    if (!connecting) return;
    const timer = setTimeout(() => setSlow(connecting), SLOW_MS);
    return () => clearTimeout(timer);
  }, [connecting]);
  const list = [...options].sort((a, b) => Number(b.installed) - Number(a.installed));
  const none = !options.some(({ installed }) => installed);

  return (
    <motion.ul initial="out" animate="in" variants={{ in: { transition: { staggerChildren: 0.045 } } }} className="mt-5 grid gap-2.5 overflow-y-auto">
      {list.map((option) => {
        const asked = option.id === connecting;
        const note = asked && slow === option.id ? "Nothing there? Choose it again or reload the page." : refused === option.id ? "It said no. Choose it again to try once more." : null;
        const inside = (
          <>
            <Logo option={option} className="size-11" />
            <span className="min-w-0 flex-1">
              {asked ? `Confirm in ${option.name}` : option.name}
              {note && <span className="block text-[15px] font-normal leading-snug text-white/65">{note}</span>}
            </span>
          </>
        );
        const look = `${ROW} ${asked ? "border-blood bg-blood/20" : "border-white/12 bg-well hover:border-accent/60 hover:bg-[#2a0b0f]"} ${connecting && !asked ? "opacity-55" : ""}`;
        return (
          <motion.li key={option.id} variants={{ out: { opacity: 0, y: 10 }, in: { opacity: 1, y: 0 } }} transition={{ duration: 0.24, ease: "easeOut" }}>
            {option.installed ? (
              <button type="button" onClick={() => void chooseWallet(option.id)} className={look}>
                {inside}
                {asked ? <CircleNotch size={24} weight="bold" className="animate-spin text-accent" /> : <CaretRight size={20} weight="bold" className="text-accent transition-transform group-hover:translate-x-1" />}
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
                <span className="flex items-center gap-1.5 text-[16px] text-white/70 group-hover:text-white pointer-coarse:hidden">Get <DownloadSimple size={18} weight="bold" /></span>
                <span className="hidden items-center gap-1.5 text-[16px] text-white/70 pointer-coarse:flex">Open <ArrowUpRight size={18} weight="bold" /></span>
              </a>
            )}
          </motion.li>
        );
      })}
      {none && <li className="px-1 pt-1 text-[16px] text-white/65 pointer-coarse:hidden">Get one, then come back to this page.</li>}
    </motion.ul>
  );
}

function Account({ address, option }: { address: string; option: WalletOption | undefined }) {
  const { sol, tokens } = useHoldings();
  const common = useCommon();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_600);
    return () => clearTimeout(timer);
  }, [copied]);
  const solana = common.find(({ mint }) => mint === SOL_MINT)!;
  const rows: Held[] = sol === null ? [] : [{ ...solana, amount: String(sol) }, ...tokens.filter(({ mint }) => mint !== SOL_MINT)];
  const total = rows.reduce((sum, { price, amount, decimals }) => sum + (price ?? 0) * toNumber(amount, decimals), 0);

  return (
    <>
      <div className="mt-5 flex items-center gap-4">
        <Logo option={option} className="size-14" />
        <div className="min-w-0">
          <p className="figures text-[34px]">{sol === null ? "…" : dollars(total)}</p>
          <button type="button" onClick={() => void navigator.clipboard.writeText(address).then(() => setCopied(true))} className="mt-1 flex min-h-8 items-center gap-2 text-[16px] text-white/70 transition-colors hover:text-white">
            {short(address, 6)} {copied ? <Check size={18} weight="bold" className="text-accent" /> : <Copy size={18} />}
            <span className="sr-only" aria-live="polite">{copied ? "Copied" : "Copy the address"}</span>
          </button>
        </div>
      </div>
      <ul className="-mx-1 mt-4 min-h-0 flex-1 overflow-y-auto border-t border-white/10 py-2 [scrollbar-width:thin]">
        {rows.map((token) => {
          const n = toNumber(token.amount, token.decimals);
          return (
            <li key={token.mint} className="flex min-h-[58px] items-center gap-3.5 px-1">
              <TokenFace token={token} className="size-9 text-[17px]" />
              <span className="min-w-0 flex-1 truncate text-[17px] font-semibold">
                {token.pool ? <Way href={`/pools/${token.pool}`} onClick={closeWalletDialog} className="transition-colors hover:text-accent">{token.symbol} <span className="font-normal text-white/60">pool</span></Way> : token.symbol}
              </span>
              <span className="text-right tabular-nums">
                <span className="block text-[17px] font-semibold leading-tight">{nice(n)}</span>
                {token.price !== null && <span className="block text-[15px] text-white/60">{dollars(n * token.price)}</span>}
              </span>
            </li>
          );
        })}
      </ul>
      <div className="mt-3 grid grid-cols-2 gap-3 text-[17px] font-semibold">
        <a href={elsewhere("address", address)} target="_blank" rel="noreferrer" className="flex h-[52px] items-center justify-center gap-2 rounded-[13px] border border-white/15 transition-colors hover:border-white/40">Explorer <ArrowUpRight size={18} weight="bold" /></a>
        <button type="button" onClick={() => void disconnectWallet()} className="flex h-[52px] items-center justify-center gap-2 rounded-[13px] border border-white/15 transition-colors hover:border-blood hover:bg-blood/20"><SignOut size={20} weight="bold" /> Disconnect</button>
      </div>
    </>
  );
}
