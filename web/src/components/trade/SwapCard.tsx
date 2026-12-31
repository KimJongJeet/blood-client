"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CARE, CLICK, LOCKED, ROUND, ROUTE, SHIELD, SLIDES } from "@/lib/art-swap";
import { Unsaid } from "@/lib/ask";
import { doSwap, type Stage } from "@/lib/carry";
import { useCoin } from "@/lib/coin";
import { amountOf, useHoldings } from "@/lib/holdings";
import { formatTipSol, JITO_TIP_PRESETS } from "@/lib/mev-shield";
import { OFF, offMarket, offNow } from "@/lib/off-market";
import { usePools } from "@/lib/pools";
import { afterMiss, type Asked, HEAVY, payFor, priceIn, pumpCoin, quote, type Quote, venuesOf } from "@/lib/quote";
import { brief, dollars, fromUnits, nice, percent, SOL_MINT, type Token, toNumber, toUnits } from "@/lib/token";
import { findToken, SOL_TOKEN, USDC_TOKEN, useCommon } from "@/lib/tokens";
import { getTradeWalletState, SERVER_TRADE_WALLET_STATE, subscribeTradeWallet } from "@/lib/trade-wallet";
import { useMevShield } from "@/lib/use-mev-shield";
import { connectWallet, openWalletDialog, setWalletMode, signsLarge, wallet } from "@/lib/wallet";
import { Pixels } from "../Pixels";
import { Hatch } from "../swap/Hatch";
import { Choices, Key, KEY, LIT, Switch, WORDS } from "../swap/Key";
import { Machine } from "../swap/Machine";
import { Press } from "../swap/Press";
import { Odd, Told } from "../swap/Screen";
import { Tank } from "../swap/Tank";
import { Way } from "../Way";
import { busy } from "./Act";
import { levelOf, LOW, usable } from "./AmountGlass";

/** In hundredths of a percent. */
const SLIPPAGES = [50, 100, 300, 1000];
/** What stays in the wallet when all of the SOL is paid. */
const KEEP = 10_000_000n;
/** A price is asked for again this often while the page is looked at. */
const PACE_MS = 9_000;
/** And this soon after nobody could say one for a new order. */
const SOON_MS = 2_500;

/** What everybody is offered first. The list of the site has its price in a moment. */
const BLOOD: Token = { mint: "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", symbol: "BLOOD", name: "Blood Client", image: "/tokens/logobloodclient.png", decimals: 6, newer: true, price: null };

/** An amount that has to stand beside the name of its token: millions are written short, or their end would be cut off. */
const short = (n: number) => (nice(n).length > 8 ? brief(n) : nice(n));

/** What a coin is paid with: SOL, unless it trades against something else. */
async function payerOf(mint: string): Promise<Token> {
  const coin = await pumpCoin(mint).catch(() => null);
  const other = coin && coin.at !== "away" ? (await payFor(coin)).mint : (await venuesOf(mint, SOL_MINT).catch(() => null))?.against;
  return (other && other !== SOL_MINT && (await findToken(other))) || SOL_TOKEN;
}

/** How far a price is from the market, or null while nobody can tell. The prices of the page may be a minute old, so what
 *  looks wrong by them is looked up again before anybody hears of it. Where a coin of pump.fun trades is its market. */
function useOff(key: string, best: Quote | null, payPrice: number | null, getPrice: number | null): number | null {
  const [sure, setSure] = useState<{ key: string; off: number | null }>({ key: "", off: null });
  const off = best && !best.pump && !best.through ? offMarket(best, payPrice, getPrice) : null;
  const odd = off !== null && Math.abs(off) >= OFF;
  useEffect(() => {
    if (!best || !odd) return;
    const stop = new AbortController();
    void offNow(best, off, stop.signal).then((off) => stop.signal.aborted || setSure({ key, off }));
    return () => stop.abort();
  }, [best, odd]);
  return odd && sure.key === key && sure.off !== null && Math.abs(sure.off) >= OFF ? sure.off : null;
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
  const [[from, to], setPair] = useState<[Token, Token | null]>([SOL_TOKEN, BLOOD]);
  const [text, setText] = useState("");
  const [slippage, setSlippage] = useState(SLIPPAGES[0]);
  const [hatch, setHatch] = useState<"mev" | "slippage" | "route" | null>(null);
  const [turned, setTurned] = useState(false);
  const [stage, setStage] = useState<Stage | null>(null);
  const [asked, setAsked] = useState<Asked>({ key: "", quote: null, why: null, at: 0 });
  const [round, setRound] = useState(0);
  const [got, setGot] = useState("");
  const [turns, setTurns] = useState(0);
  const near = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const [title, tools, upper, lower, screen] = [useRef<HTMLHeadingElement>(null), useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const touched = useRef(false);
  const known = useRef(pools);
  known.current = pools;

  // A link may name the pair: /?from=…&to=…. Without one it is SOL for the coin.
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
        const best = await quote(known.current, from, to, units, slippage, stop.signal, signsLarge());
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
  // Our own pools say what a token costs that has no price in dollars, but not before it is known that it has none.
  const rate = best ? receive / paid : payPrice && getPrice ? payPrice / getPrice : to && payPrice ? priceIn(pools ?? [], from, to) : null;
  const off = useOff(key, best, payPrice, getPrice);
  // One thing at a time: the first that is true.
  const say =
    answer?.why ??
    (best && paid < pay * 0.99
      ? `Only ${nice(paid)} ${from.symbol} worth is left on the curve, and that is all you pay.`
      : off !== null
        ? `This price is ${percent(Math.abs(off))} ${off > 0 ? "worse" : "better"} than the market.`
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
    if (!to) return setStage({ at: "failed", why: "Choose what you want to get." });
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
    ? { art: CARE, word: vault.unsaved ? "Not saved" : "Check it" }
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

  const turnHatch = (one: NonNullable<typeof hatch>) => () => setHatch(hatch === one ? null : one);
  const close = () => setHatch(null);
  const told = stage && stage.at !== "signing" ? stage : null;

  return (
    <section aria-label="Swap" className="relative isolate self-start p-[15px] shadow-[0_18px_50px_rgba(0,0,0,0.6)] sm:p-[21px]">
      <Machine
        parts={{ title, tools, upper, lower, screen }}
        now={{ upper: high, lower: low, through: best !== null || busy(stage) || stage?.at === "unknown", runs: stage?.at === "sending", full: stage?.at === "done", alarm: say !== null || stage?.at === "failed" || stage?.at === "unknown", turns, near }}
      />
      <div className="flex h-[42px] items-center justify-between pl-3 sm:pl-1.5">
        <h2 ref={title} className={`${WORDS} text-[38px] sm:text-[44px]`}>Swap</h2>
        <div ref={tools} className="flex items-center gap-2 pr-0.5 sm:gap-3">
          <Key art={SHIELD} on={mev.config.enabled} open={hatch === "mev"} label={mev.config.enabled ? `MEV Shield is on, with a tip of ${formatTipSol(mev.config.tipSol)} SOL` : "MEV Shield"} onClick={turnHatch("mev")}>MEV</Key>
          <Key art={SLIDES} open={hatch === "slippage"} label={`Slippage: ${percent(slippage / 10_000)}`} onClick={turnHatch("slippage")} className="tabular-nums">{percent(slippage / 10_000)}</Key>
        </div>
      </div>

      <div className="relative mt-[15px]">
        <div inert={hatch !== null}>
          <Tank name="You pay" ref={upper} token={from} onPick={choose(0)} text={text} onType={type} field={field} held={held} onAll={() => type(all > 0n ? fromUnits(all, from.decimals) : "")} dollars={pay && payPrice ? dollars(pay * payPrice) : ""} />
          <button type="button" onClick={flip} onPointerEnter={() => (near.current = true)} onPointerLeave={() => (near.current = false)} aria-label="Turn the pair around" className="relative z-10 mx-auto -my-[15px] block size-[66px] rounded-full" />
          <Tank name="You get" ref={lower} token={to} onPick={choose(1)} text={best ? short(receive) : units && to && !answer ? "…" : "0"} dollars={best && getPrice ? dollars(receive * getPrice) : ""} />
        </div>
        <Hatch name="MEV Shield" open={hatch === "mev"} onClose={close}>
          <Switch name="Private" on={mev.config.enabled} onClick={() => void mev.toggleEnabled()}>Your swap goes to Jito, unseen by bots.</Switch>
          {mev.config.enabled && <Choices name="Tip in SOL" value={mev.config.tipSol} choices={JITO_TIP_PRESETS} say={formatTipSol} onChange={mev.setTipSol} />}
          <Switch name="Dry run" on={mev.config.dryRun} onClick={() => void mev.setDryRun(!mev.config.dryRun)}>A swap that would fail is never sent.</Switch>
        </Hatch>
        <Hatch name="Slippage" open={hatch === "slippage"} onClose={close}>
          <p className="text-[16px] leading-snug text-white/80">If the price gets worse by more than this, nothing is swapped.</p>
          <Choices name="Slippage" bare value={slippage} choices={SLIPPAGES} say={(one) => percent(one / 10_000)} onChange={setSlippage} other={9_900} />
        </Hatch>
        <Hatch name="Route and fees" open={hatch === "route"} onClose={close}>
          <dl className="grid gap-2 text-[16px] leading-snug">
            <Line name="Route">{best ? best.way.join(", then ") : "Our pools, pump.fun, Raydium, Meteora or Orca"}</Line>
            <Line name="You get at least">{best ? `${nice(toNumber(best.least, best.to.decimals))} ${best.to.symbol}` : `${percent(1 - slippage / 10_000)} of the price shown`}</Line>
            <Line name="Moves the price by">{best ? percent(best.impact) : "…"}</Line>
            <Line name="Swap fee">{best ? percent(best.fee) : "…"}</Line>
            <Line name="Network fee">0.00005 SOL</Line>
            {mev.config.enabled && <Line name="Jito tip">{formatTipSol(mev.config.tipSol)} SOL</Line>}
            <Line name={<>New accounts<span className="max-sm:hidden">, once</span></>}>Up to 0.0015 SOL</Line>
          </dl>
          <Way href="/docs/amm-fees" className="w-fit text-[16px] font-semibold text-accent transition-colors hover:text-white">How fees work</Way>
        </Hatch>
      </div>

      <div ref={screen} className="mt-3 flex min-h-[105px] flex-col justify-center gap-1 px-[15px] py-[9px]">
        {!told && (
          <div className="flex h-10 items-center justify-between gap-3">
            <button type="button" onClick={() => setTurned(!turned)} aria-label="Show the price the other way round" className={`${WORDS} flex h-full min-w-0 items-center gap-2.5 text-left text-[22px] tabular-nums text-white/95 hover:text-white sm:text-[24px]`}>
              {!to ? "Choose what you get" : rate ? <Rate one={turned ? to : from} other={turned ? from : to} rate={turned ? 1 / rate : rate} /> : "…"}
            </button>
            <Key art={ROUTE} open={hatch === "route"} label="Route and fees" onClick={turnHatch("route")}><span className="max-sm:hidden">Fees</span></Key>
          </div>
        )}
        <div aria-live="polite">{told ? <Told stage={told} tell={setStage} done={got} /> : say && <Odd>{say}</Odd>}</div>
        {!told && !say && (
          <p className={`${WORDS} -mt-1 flex h-[42px] items-center gap-5 truncate pb-2 text-[22px] tabular-nums text-white/65`}>
            {best ? `${best.way.join(", ")}, ${percent(best.fee)} fee` : [{ ...from, price: payPrice }, to && { ...to, price: getPrice }].map((one) => (one?.price ? <span key={one.mint}>{one.symbol} {inDollars(one.price)}</span> : null))}
          </p>
        )}
      </div>

      <div className="mt-3.5 flex items-stretch gap-3.5 px-0.5">
        <button type="button" onClick={goOneClick} title="Trade with one click" className={`${KEY} min-w-[74px] flex-col gap-1.5 px-2 text-[21px] ${isInstant && !instantLocked ? LIT : "text-white/90 hover:text-white"}`}>
          <Pixels art={oneClick.art} className="size-[22px]" /> {oneClick.word}
        </button>
        <Press stage={stage} ready={stage?.at !== "unknown" && (instantLowSol || instantLocked || units > 0n || stage?.at === "done")} onClick={() => void act()}>
          {instantLocked ? "Unlock your wallet" : instantLowSol ? "Deposit SOL to trade" : stage?.at === "done" ? "Swap again" : stage?.at === "unknown" ? "Try again" : units ? "Swap" : "Enter an amount"}
        </Press>
      </div>
    </section>
  );
}

const inDollars = (price: number) => (price >= 0.01 ? dollars(price) : `$${nice(price)}`);

function Rate({ one, other, rate }: { one: Token; other: Token; rate: number }) {
  return (
    <>
      <span className="truncate">1 {one.symbol} = {nice(rate)} {other.symbol}</span>
      <Pixels art={ROUND} className="h-[12px] w-[18px] shrink-0" />
    </>
  );
}

function Line({ name, children }: { name: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 sm:gap-6">
      <dt className="shrink-0 text-white/70">{name}</dt>
      <dd className="text-right font-semibold tabular-nums [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}
