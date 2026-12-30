"use client";

import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CARE, CLICK, LOCKED, ROUND, ROUTE, SHIELD, SLIDES } from "@/lib/art-swap";
import { Unsaid } from "@/lib/ask";
import { doSwap, type Stage } from "@/lib/carry";
import { useCoin } from "@/lib/coin";
import { amountOf, useHoldings } from "@/lib/holdings";
import { formatTipSol, JITO_TIP_PRESETS } from "@/lib/mev-shield";
import { usePools } from "@/lib/pools";
import { afterMiss, type Asked, priceIn, pumpCoin, quote, venuesOf } from "@/lib/quote";
import { brief, dollars, fromUnits, nice, percent, SOL_MINT, type Token, toNumber, toUnits } from "@/lib/token";
import { findToken, SOL_TOKEN, USDC_TOKEN, useCommon } from "@/lib/tokens";
import { getTradeWalletState, SERVER_TRADE_WALLET_STATE, subscribeTradeWallet } from "@/lib/trade-wallet";
import { useMevShield } from "@/lib/use-mev-shield";
import { connectWallet, openWalletDialog, setWalletMode, wallet } from "@/lib/wallet";
import { Pixels } from "../Pixels";
import { Choices, Key, Switch, WORDS } from "../swap/Key";
import { Machine } from "../swap/Machine";
import { Press, Word } from "../swap/Press";
import { Tank } from "../swap/Tank";
import { Way } from "../Way";
import { busy } from "./Act";
import { levelOf, LOW, usable } from "./AmountGlass";

/** In hundredths of a percent. */
const SLIPPAGES = [50, 100, 300, 1000];
/** What stays in the wallet when all of the SOL is paid. */
const KEEP = 10_000_000n;
/** From here on the card says that a swap moves the price: most of what is lost then is lost by its size. */
const HEAVY = 0.1;
/** A price is asked for again this often while the page is looked at. */
const PACE_MS = 9_000;
/** And this soon after nobody could say one for a new order. */
const SOON_MS = 2_500;

/** An amount that has to stand beside the name of its token: millions are written short, or their end would be cut off. */
const short = (n: number) => (nice(n).length > 8 ? brief(n) : nice(n));

/** What a coin is paid with: SOL, unless it trades against something else. */
async function payerOf(mint: string): Promise<Token> {
  const coin = await pumpCoin(mint).catch(() => null);
  const other = coin && coin.at !== "away" ? coin.quote.mint : (await venuesOf(mint, SOL_MINT).catch(() => null))?.against;
  return (other && other !== SOL_MINT && (await findToken(other))) || SOL_TOKEN;
}

/** The machine on the front page: what is paid stands in its upper tank, what comes out of it in the lower one. */
export function SwapCard() {
  const { address, instant, instantAddress, externalAddress } = wallet.use();
  const vault = useSyncExternalStore(
    subscribeTradeWallet,
    getTradeWalletState,
    () => SERVER_TRADE_WALLET_STATE,
  );
  const mev = useMevShield();
  const coin = useCoin();
  const common = useCommon();
  const holdings = useHoldings();
  const pools = usePools();
  const [[from, to], setPair] = useState<[Token, Token | null]>([SOL_TOKEN, null]);
  const [text, setText] = useState("");
  const [slippage, setSlippage] = useState(SLIPPAGES[0]);
  const [openPanel, setOpenPanel] = useState<"slippage" | "mev" | null>(null);
  const [route, setRoute] = useState(false);
  const [turned, setTurned] = useState(false);
  const [stage, setStage] = useState<Stage | null>(null);
  const [asked, setAsked] = useState<Asked>({ key: "", quote: null, why: null, at: 0 });
  const [round, setRound] = useState(0);
  const [got, setGot] = useState("");
  const [turns, setTurns] = useState(0);
  const near = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const [title, tools, upper, lower] = [useRef<HTMLHeadingElement>(null), useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const touched = useRef(false);
  const known = useRef(pools);
  known.current = pools;

  // A link may name the pair: /?from=…&to=…. Without one the coin is offered as soon as it is launched.
  useEffect(() => {
    const wanted = new URLSearchParams(location.search);
    const [first, second] = [wanted.get("from"), wanted.get("to")];
    if (!first && !second) return;
    touched.current = true;
    void Promise.all([first ? findToken(first) : null, second ? findToken(second) : null]).then(async ([a, b]) => {
      const pay = a ?? (b?.mint === SOL_MINT ? USDC_TOKEN : b ? await payerOf(b.mint) : SOL_TOKEN);
      const receive = b ?? (pay.mint === SOL_MINT ? null : SOL_TOKEN);
      if (pay.mint !== receive?.mint) setPair([pay, receive]);
    });
  }, []);
  const ours = coin?.mint;
  useEffect(() => {
    if (!ours || touched.current) return;
    void findToken(ours).then((token) => token && !touched.current && setPair([SOL_TOKEN, token]));
  }, [ours]);

  const units = toUnits(text, from.decimals);
  const key = `${from.mint} ${to?.mint} ${units} ${slippage}`;
  useEffect(() => {
    if (!units || !to) return;
    const stop = new AbortController();
    let timer = setTimeout(async () => {
      try {
        const best = await quote(known.current, from, to, units, slippage, stop.signal);
        if (!stop.signal.aborted) setAsked({ key, quote: best, why: null, at: Date.now() });
      } catch (error) {
        if (stop.signal.aborted) return;
        setAsked((before) => afterMiss(before, key, error));
        // Whoever did not answer the first time may have the answer in a moment.
        if (error instanceof Unsaid && asked.key !== key) timer = setTimeout(() => setRound((n) => n + 1), SOON_MS);
      }
    }, 260);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
    // The pair, the amount and the slippage are all in the key.
  }, [key, round]);
  useEffect(() => {
    const timer = setInterval(() => void (document.hidden || setRound((n) => n + 1)), PACE_MS);
    return () => clearInterval(timer);
  }, []);

  const answer = units && asked.key === key ? asked : null;
  const best = answer?.quote ?? null;
  const priceOf = (token: Token) => common.find(({ mint }) => mint === token.mint)?.price ?? token.price;
  const [payPrice, getPrice] = [priceOf(from), to && priceOf(to)];
  const pay = toNumber(units, from.decimals);
  const paid = best ? toNumber(best.pays, from.decimals) : 0;
  const receive = best ? toNumber(best.out, best.to.decimals) : 0;
  const balance = address ? amountOf(holdings, from) : null;
  const rate = best ? receive / paid : payPrice && getPrice ? payPrice / getPrice : to && priceIn(pools ?? [], from, to);
  const say =
    answer?.why ??
    (best && paid < pay * 0.99
      ? `Only ${nice(paid)} ${from.symbol} worth is left on the curve, and that is all you pay.`
      : best && best.impact >= HEAVY
        ? `This swap moves the price by ${percent(best.impact)}. A smaller one gets you more for each ${from.symbol}.`
        : null);

  // How full the tanks are: by the part of the wallet that is paid, and once it is signed by how far the swap is.
  const level = levelOf(units, balance, pay * (payPrice ?? 1));
  const [high, low] =
    stage?.at === "done"
      ? [0, 1]
      : stage?.at === "sending" || stage?.at === "unknown"
        ? stage.journey.slot === undefined ? [level / 2, 0.4] : [0, 0.85]
        : stage?.at === "signing"
          ? [Math.max(level, 0.5), 0]
          : [level, best ? level : units ? 0 : LOW];

  const settle = () => !busy(stage) && setStage(null);
  const type = (next: string) => {
    settle();
    setText(next);
  };
  const choose = (side: 0 | 1) => (token: Token) => {
    settle();
    touched.current = true;
    setPair(([pays, gets]) => {
      // Choosing what stands on the other side turns the pair around.
      if (token.mint === (side ? pays : gets)?.mint) return gets ? [gets, pays] : [pays, gets];
      return side ? [pays, token] : [token, gets];
    });
    if (!side) setText("");
  };
  const flip = () => {
    if (!to) return;
    settle();
    setTurns((n) => n + 1);
    touched.current = true;
    setPair([to, from]);
    setText(best ? fromUnits(best.out, to.decimals) : "");
  };

  const isInstant = Boolean(address && instant);
  const instantLocked = isInstant && vault.status === "locked";
  const instantLowSol = isInstant && vault.status === "unlocked" && from.mint === SOL_MINT && balance !== null && balance < 5_000_000n;
  const tipReserve = mev.config.enabled && mev.tipLamports > 0 ? BigInt(mev.tipLamports) : 0n;
  const keepSol = KEEP + tipReserve;
  const choosing = openPanel === "slippage";
  const mevOpen = openPanel === "mev";

  const act = async () => {
    // Nobody knows how the last one ended: whoever wants another one says so first.
    if (stage?.at === "unknown") return setStage(null);
    if (vault.storageError && (isInstant || !address)) {
      openWalletDialog("instant");
      return setStage({
        at: "failed",
        why: "Browser storage failed. Do not deposit funds until storage works or your encrypted backup is saved.",
      });
    }
    if (vault.status === "legacy_unencrypted" && (isInstant || !address)) {
      openWalletDialog("instant");
      return setStage({
        at: "failed",
        why: "Encrypt your legacy unencrypted Trade Wallet with a passcode before trading.",
      });
    }
    if (instantLocked) {
      openWalletDialog("instant");
      return setStage({
        at: "failed",
        why: "Trade Wallet is locked. Unlock it with your passcode to sign.",
      });
    }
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
    if (!to) return setStage({ at: "failed", why: "Choose what you want to receive." });
    if (balance !== null && balance < units) return setStage({ at: "failed", why: `You have ${nice(toNumber(balance, from.decimals))} ${from.symbol} in this wallet.` });
    if (from.mint === SOL_MINT && balance !== null && tipReserve > 0n && balance < units + tipReserve) {
      return setStage({ at: "failed", why: `Leave at least ${formatTipSol(mev.config.tipSol)} SOL for the Jito tip.` });
    }
    if (!best) return setStage(answer?.why ? { at: "failed", why: answer.why } : null);
    setGot(`You got about ${nice(receive)} ${to.symbol}`);
    await doSwap(user, best, setStage, {
      mevShield: mev.config.enabled,
      jitoTipLamports: mev.config.enabled ? mev.tipLamports : 0,
      dryRun: mev.config.dryRun,
    });
    setRound((n) => n + 1);
  };

  // One click for every swap: a wallet of this site signs it. Everything about that wallet is in its own window.
  const oneClick = vault.storageError
    ? { art: CARE, word: "Not saved" }
    : vault.status === "legacy_unencrypted"
      ? { art: CARE, word: "Encrypt" }
      : vault.status === "locked"
        ? { art: LOCKED, word: "Unlock" }
        : { art: CLICK, word: "1-click" };
  const goOneClick = () => {
    settle();
    if (!isInstant && vault.status === "unlocked" && instantAddress && !vault.storageError) setWalletMode("instant");
    else openWalletDialog("instant");
  };
  const held = balance === null ? null : nice(toNumber(balance, from.decimals));
  const all = usable(from, balance ?? 0n, keepSol);

  return (
    <section aria-label="Swap" className="relative isolate self-start p-[15px] shadow-[0_18px_50px_rgba(0,0,0,0.6)] sm:p-[21px]">
      <Machine upper={upper} lower={lower} title={title} tools={tools} now={{ upper: high, lower: low, through: best !== null || busy(stage) || stage?.at === "unknown", runs: stage?.at === "sending", full: stage?.at === "done", turns, near }} />
      <div className="flex h-[42px] items-center justify-between gap-3 pl-1.5">
        <h2 ref={title} className={`${WORDS} text-[44px]`}>Swap</h2>
        <div ref={tools} className="flex items-center gap-3 pr-1">
          <Key art={SHIELD} on={mev.config.enabled} open={mevOpen} label={mev.config.enabled ? `MEV Shield is on, with a tip of ${formatTipSol(mev.config.tipSol)} SOL` : "MEV Shield"} onClick={() => setOpenPanel(mevOpen ? null : "mev")}>MEV</Key>
          <Key art={SLIDES} open={choosing} label={`Slippage: ${percent(slippage / 10_000)}`} onClick={() => setOpenPanel(choosing ? null : "slippage")} className="tabular-nums">{percent(slippage / 10_000)}</Key>
        </div>
      </div>
      <Drawer open={mevOpen}>
        <Switch name="MEV Shield" on={mev.config.enabled} onClick={() => void mev.toggleEnabled()}>Goes to Jito in private.</Switch>
        {mev.config.enabled && <Choices name="Tip in SOL" value={mev.config.tipSol} choices={JITO_TIP_PRESETS} say={formatTipSol} onChange={mev.setTipSol} />}
        <Switch name="Dry run" on={mev.config.dryRun} onClick={() => void mev.setDryRun(!mev.config.dryRun)}>Runs it here first, so that one that would fail costs nothing.</Switch>
      </Drawer>
      <Drawer open={choosing}>
        <Choices name="Slippage" value={slippage} choices={SLIPPAGES} say={(one) => percent(one / 10_000)} onChange={setSlippage} other={9_900} />
      </Drawer>

      <div className="mt-[15px]">
        <Tank name="You pay" ref={upper} token={from} onPick={choose(0)} text={text} onType={type} field={field} held={held} onAll={() => type(all > 0n ? fromUnits(all, from.decimals) : "")} dollars={pay && payPrice ? dollars(pay * payPrice) : ""} />
        <button type="button" onClick={flip} onPointerEnter={() => (near.current = true)} onPointerLeave={() => (near.current = false)} aria-label="Turn the pair around" className="relative z-10 mx-auto -my-[15px] block size-[66px] rounded-full" />
        <Tank name="You receive" ref={lower} token={to} onPick={choose(1)} text={best ? short(receive) : units && to && !answer ? "…" : "0"} dollars={best && getPrice ? dollars(receive * getPrice) : ""} />
      </div>

      <button type="button" onClick={() => setTurned(!turned)} aria-label="Show the price the other way round" className={`${WORDS} mt-[9px] flex min-h-9 w-full items-center gap-2.5 px-1.5 text-left text-[23px] tabular-nums text-white/90 hover:text-white`}>
        {!to ? "Choose what you receive" : rate ? <Rate one={turned ? to : from} other={turned ? from : to} rate={turned ? 1 / rate : rate} price={turned ? getPrice : payPrice} /> : "…"}
        {to && <Pixels art={ROUND} className="h-[12px] w-[18px] shrink-0" />}
      </button>
      {say && (
        <p className="flex items-center gap-3.5 px-1.5 pb-1.5 pt-1 text-[16px] leading-snug">
          <Pixels art={CARE} className="size-[27px] shrink-0" /> {say}
        </p>
      )}
      <div className="mt-1.5 grid grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] gap-3 px-0.5">
        <Key art={ROUTE} open={route} onClick={() => setRoute(!route)} className="h-11">Route and fees</Key>
        <Key art={oneClick.art} on={isInstant && !instantLocked} onClick={goOneClick} className="h-11">{oneClick.word}</Key>
      </div>
      <Drawer open={route}>
        <dl className="grid gap-2 px-1.5 text-[16px]">
          <Line name="Route">{best ? best.way.join(", then ") : "Our pools, pump.fun, Raydium or Meteora"}</Line>
          <Line name="You get at least">{best ? `${nice(toNumber(best.least, best.to.decimals))} ${best.to.symbol}` : `${percent(1 - slippage / 10_000)} of the price shown`}</Line>
          <Line name="Moves the price by">{best ? percent(best.impact) : "…"}</Line>
          <Line name="Swap fee">{best ? percent(best.fee) : "…"}</Line>
          <Line name="Network fee">0.00005 SOL</Line>
          {mev.config.enabled && <Line name="MEV Shield">Jito bundle, {formatTipSol(mev.config.tipSol)} SOL tip</Line>}
          <Line name="New accounts, once">Up to 0.0015 SOL</Line>
        </dl>
        <Way href="/docs/amm-fees" className="w-fit px-1.5 text-[16px] font-semibold text-accent transition-colors hover:text-white">How fees work</Way>
      </Drawer>

      <div className="mt-[15px] px-0.5">
        <Press stage={stage} ready={stage?.at !== "unknown" && (instantLowSol || instantLocked || units > 0n || stage?.at === "done")} onClick={() => void act()}>
          {instantLocked ? "Unlock your wallet" : instantLowSol ? "Deposit SOL to trade" : stage?.at === "done" ? "Swap again" : stage?.at === "unknown" ? "Try again" : units ? "Swap" : "Enter an amount"}
        </Press>
        <Word stage={stage} tell={setStage} done={got} />
      </div>
    </section>
  );
}

/** A part of the card that opens, with everything in it below each other. */
function Drawer({ open, children }: { open: boolean; children: React.ReactNode }) {
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
          <div className="grid gap-3.5 px-0.5 pb-0.5 pt-4">{children}</div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function Rate({ one, other, rate, price }: { one: Token; other: Token; rate: number; price: number | null }) {
  return (
    <span>
      1 {one.symbol} = {nice(rate)} {other.symbol} {price ? <span className="text-white/60">({price >= 0.01 ? dollars(price) : `$${nice(price)}`})</span> : null}
    </span>
  );
}

function Line({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-6">
      <dt className="shrink-0 text-white/70">{name}</dt>
      <dd className="text-right font-semibold tabular-nums [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}
