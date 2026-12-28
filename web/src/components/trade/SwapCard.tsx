"use client";

import { ArrowsDownUp, ArrowsLeftRight, CaretDown, CaretRight, Lightning, SlidersHorizontal } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { doSwap, type Stage } from "@/lib/carry";
import { useCoin } from "@/lib/coin";
import { amountOf, useHoldings } from "@/lib/holdings";
import { usePools } from "@/lib/pools";
import { priceIn, pumpCoin, type Quote, quote, venuesOf } from "@/lib/quote";
import { brief, dollars, fromUnits, nice, percent, SOL_MINT, type Token, toNumber, toUnits } from "@/lib/token";
import { findToken, SOL_TOKEN, USDC_TOKEN, useCommon } from "@/lib/tokens";
import { connectWallet, openWalletDialog, setWalletMode, wallet } from "@/lib/wallet";
import { Glass } from "../Glass";
import { Way } from "../Way";
import { Act, busy } from "./Act";
import { AmountText } from "./Amount";
import { AmountGlass, levelOf, LOW, usable } from "./AmountGlass";
import { Rates } from "./Rates";
import { TokenButton } from "./TokenPicker";

/** In hundredths of a percent. */
const SLIPPAGES = [50, 100, 300, 1000];
/** What stays in the wallet when all of the SOL is paid. */
const KEEP = 10_000_000n;
/** From here on the card says that a swap moves the price: most of what is lost then is lost by its size. */
const HEAVY = 0.1;
/** A price is asked for again this often while the page is looked at. */
const PACE_MS = 9_000;

interface Asked {
  key: string;
  quote: Quote | null;
  why: string | null;
}

/** An amount that has to stand beside the name of its token: millions are written short, or their end would be cut off. */
const short = (n: number) => (nice(n).length > 8 ? brief(n) : nice(n));

/** What a coin is paid with: SOL, unless it trades against something else. */
async function payerOf(mint: string): Promise<Token> {
  const coin = await pumpCoin(mint).catch(() => null);
  const other = coin && coin.at !== "away" ? coin.quote.mint : (await venuesOf(mint, SOL_MINT).catch(() => null))?.against;
  return (other && other !== SOL_MINT && (await findToken(other))) || SOL_TOKEN;
}

/** `receive` is the coin it starts with on that coin's own page, with the price it has there. */
export function SwapCard({ receive: goal }: { receive?: Token }) {
  const { address, instant, instantAddress, externalAddress } = wallet.use();
  const coin = useCoin();
  const common = useCommon();
  const holdings = useHoldings();
  const pools = usePools() ?? [];
  const [[from, to], setPair] = useState<[Token, Token | null]>(goal ? [goal.mint === SOL_MINT ? USDC_TOKEN : SOL_TOKEN, goal] : [SOL_TOKEN, null]);
  const [text, setText] = useState("");
  const [slippage, setSlippage] = useState(SLIPPAGES[0]);
  const [choosing, setChoosing] = useState(false);
  const [turned, setTurned] = useState(false);
  const [stage, setStage] = useState<Stage | null>(null);
  const [asked, setAsked] = useState<Asked>({ key: "", quote: null, why: null });
  const [round, setRound] = useState(0);
  const [got, setGot] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const touched = useRef(goal !== undefined);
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
  const start = goal?.mint;
  useEffect(() => {
    if (!start || start === SOL_MINT) return;
    // Whoever has chosen another pair in the meantime keeps it.
    void payerOf(start).then((payer) => setPair((pair) => (pair[0].mint === SOL_MINT && pair[1]?.mint === start ? [payer, pair[1]] : pair)));
  }, [start]);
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
    const timer = setTimeout(async () => {
      try {
        const best = await quote(known.current, from, to, units, slippage, stop.signal);
        if (!stop.signal.aborted) setAsked({ key, quote: best, why: null });
      } catch (error) {
        if (!stop.signal.aborted) setAsked({ key, quote: null, why: error instanceof Error ? error.message : null });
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
  const priceOf = (token: Token) => (token.mint === goal?.mint ? goal.price : null) ?? common.find(({ mint }) => mint === token.mint)?.price ?? token.price;
  const [payPrice, getPrice] = [priceOf(from), to && priceOf(to)];
  const pay = toNumber(units, from.decimals);
  const paid = best ? toNumber(best.pays, from.decimals) : 0;
  const receive = best ? toNumber(best.out, best.to.decimals) : 0;
  const balance = address ? amountOf(holdings, from) : null;
  const rate = best ? receive / paid : payPrice && getPrice ? payPrice / getPrice : to && priceIn(pools, from, to);
  const say =
    answer?.why ??
    (best && paid < pay * 0.99
      ? `Only ${nice(paid)} ${from.symbol} worth is left on the curve, and that is all you pay.`
      : best && best.impact >= HEAVY
        ? `This swap moves the price by ${percent(best.impact)}. A smaller one gets you more for each ${from.symbol}.`
        : null);


  const level = levelOf(units, balance, pay * (payPrice ?? 1));
  const flowing = stage?.at === "sending" || stage?.at === "done";
  const [upper, lower] = flowing ? [0, 1] : stage?.at === "signing" ? [Math.max(level, 0.5), 0] : [level, best ? level : units ? 0 : LOW];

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
    touched.current = true;
    setPair([to, from]);
    setText(best ? fromUnits(best.out, to.decimals) : "");
  };

  const isInstant = Boolean(address && instant);
  const instantLowSol = isInstant && from.mint === SOL_MINT && balance !== null && balance < 5_000_000n;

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
    if (!to) return setStage({ at: "failed", why: "Choose what you want to receive." });
    if (balance !== null && balance < units) return setStage({ at: "failed", why: `You have ${nice(toNumber(balance, from.decimals))} ${from.symbol} in this wallet.` });
    if (!best) return setStage(answer?.why ? { at: "failed", why: answer.why } : null);
    setGot(`You got about ${nice(receive)} ${to.symbol}`);
    await doSwap(user, best, setStage);
    setRound((n) => n + 1);
  };

  return (
    <div className="relative self-start rounded-[22px] bg-panel p-3.5 pt-4 shadow-[0_18px_50px_rgba(0,0,0,0.55)] sm:p-[22px]">
      <div className="flex items-center justify-between gap-4 px-1">
        <h2 className="font-display text-[29px] leading-[1.13]">Swap</h2>
        <button type="button" onClick={() => setChoosing(!choosing)} aria-expanded={choosing} className="flex h-9 items-center gap-2 whitespace-nowrap rounded-full border border-white/15 px-3 text-[14px] font-semibold text-white/80 transition-colors hover:border-accent/60 hover:text-white">
          <SlidersHorizontal size={16} weight="bold" /> {percent(slippage / 10_000)} slippage
        </button>
      </div>
      <AnimatePresence initial={false}>
        {choosing && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
            <div className="pt-3"><Rates name="Slippage" value={slippage} onChange={setSlippage} choices={SLIPPAGES} most={9_900} /></div>
          </motion.div>
        )}
      </AnimatePresence>

      <AmountGlass name="You pay" field={field} token={from} text={text} onType={type} onPick={choose(0)} balance={balance} most={usable(from, balance ?? 0n, KEEP)} price={payPrice} level={upper} seconds={flowing ? 2.4 : 0.7} className="mt-4">
        <button type="button" onClick={flip} aria-label="Turn the pair around" className="group absolute left-1/2 top-full z-10 mt-1 grid size-[46px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[14px] border-4 border-panel bg-[#3d0910] text-accent transition-colors hover:bg-blood hover:text-white">
          <ArrowsDownUp size={21} weight="bold" className="transition-transform duration-300 group-hover:rotate-180" />
        </button>
      </AmountGlass>

      <Glass share={lower} seconds={flowing ? 2.4 : 0.7} className="mt-2">
        <p className="min-h-6 text-[15px] font-[550] leading-6 text-white/80">You receive</p>
        <div className="mt-1 flex items-center gap-3">
          <AmountText faint={!best}>{best ? short(receive) : units && !answer ? "…" : "0"}</AmountText>
          <TokenButton token={to} onPick={choose(1)} label="You receive" />
        </div>
        <p className="mt-0.5 min-h-6 text-[15px] tabular-nums text-white/80">{best && getPrice ? dollars(receive * getPrice) : ""}</p>
      </Glass>

      <button type="button" onClick={() => setTurned(!turned)} aria-label="Show the price the other way round" className="mt-3.5 flex min-h-7 w-full items-center gap-2 px-1 text-left text-[15px] font-semibold tabular-nums text-white/90 transition-colors hover:text-white">
        <span>
          {say ?? (!to ? "Choose what you receive" : rate ? <Rate one={turned ? to : from} other={turned ? from : to} rate={turned ? 1 / rate : rate} price={turned ? getPrice : payPrice} /> : "…")}
        </span>
        {!say && to && <ArrowsLeftRight size={16} weight="bold" className="shrink-0" />}
      </button>
      <details className="group px-1">
        <summary className="flex h-10 list-none items-center justify-between text-[15px] font-semibold text-white/75 transition-colors hover:text-white [&::-webkit-details-marker]:hidden">
          Route and fees <CaretDown size={16} weight="bold" className="transition-transform duration-200 group-open:rotate-180" />
        </summary>
        <dl className="grid gap-2 pb-3 pt-1 text-[15px]">
          <Line name="Route">{best ? best.way.join(", then ") : "Our pools, pump.fun, Raydium or Meteora"}</Line>
          <Line name="You get at least">{best ? `${nice(toNumber(best.least, best.to.decimals))} ${best.to.symbol}` : `${percent(1 - slippage / 10_000)} of the price shown`}</Line>
          <Line name="Moves the price by">{best ? percent(best.impact) : "…"}</Line>
          <Line name="Swap fee">{best ? percent(best.fee) : "…"}</Line>
          <Line name="Network fee">0.00005 SOL</Line>
          <Line name="New accounts, once">Up to 0.0015 SOL</Line>
        </dl>
      </details>

      {address && (
        <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-white/10 px-1 pt-2 text-[13.5px]">
          {isInstant ? (
            <>
              <button
                type="button"
                onClick={() => openWalletDialog("instant")}
                title="Manage Blood Instant Wallet"
                className="group/inst inline-flex h-7 items-center gap-1.5 text-left transition-colors"
              >
                <Lightning size={14} weight="fill" aria-hidden className="shrink-0 text-up" />
                <span>
                  <span className="font-semibold text-up">Instant</span>
                  <span className="mx-1 text-white/35">·</span>
                  <span className="text-white/65 transition-colors group-hover/inst:text-white">0 popups</span>
                </span>
                <CaretRight size={12} weight="bold" aria-hidden className="shrink-0 text-white/35 transition-transform group-hover/inst:translate-x-0.5 group-hover/inst:text-white/75" />
              </button>
              <span className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => openWalletDialog("fund")}
                  className="inline-flex h-7 items-center px-1.5 font-semibold text-up transition-colors hover:text-white"
                >
                  + Fund
                </button>
                {externalAddress && (
                  <>
                    <span aria-hidden className="text-white/20">·</span>
                    <button
                      type="button"
                      disabled={busy(stage)}
                      onClick={() => {
                        settle();
                        setWalletMode("external");
                      }}
                      className="inline-flex h-7 items-center px-1.5 font-medium text-white/55 transition-colors hover:text-white disabled:pointer-events-none disabled:opacity-40"
                    >
                      Extension
                    </button>
                  </>
                )}
              </span>
            </>
          ) : (
            <>
              <span className="text-white/55">Wallet popup mode</span>
              <button
                type="button"
                disabled={busy(stage)}
                onClick={() => {
                  settle();
                  if (instantAddress) setWalletMode("instant");
                  else openWalletDialog("instant");
                }}
                className="group inline-flex h-7 items-center gap-1 px-1.5 font-semibold text-up transition-colors hover:text-white disabled:pointer-events-none disabled:opacity-40"
              >
                <Lightning size={13} weight="fill" aria-hidden className="shrink-0 text-up" />
                <span>Enable 1-click</span>
                <CaretRight size={12} weight="bold" aria-hidden className="shrink-0 transition-transform group-hover:translate-x-0.5" />
              </button>
            </>
          )}
        </div>
      )}

      <Act
        stage={stage}
        onClick={() => void act()}
        done={got}
        tone={instantLowSol ? "blood" : !units && stage?.at !== "done" ? "idle" : "blood"}
      >
        {instantLowSol ? (
          "Deposit SOL to trade"
        ) : stage?.at === "done" ? (
          "Swap again"
        ) : units ? (
          isInstant ? (
            <span className="inline-flex items-center gap-1.5">
              <Lightning size={16} weight="fill" aria-hidden className="shrink-0" />
              <span>Swap</span>
            </span>
          ) : (
            "Swap"
          )
        ) : (
          "Enter an amount"
        )}
      </Act>
      <p className="mt-4 flex flex-wrap justify-center gap-x-3 text-[14px] text-white/60">
        <Way href="/docs/amm-fees" className="font-semibold text-white transition-colors hover:text-accent">How fees work</Way>
      </p>
    </div>
  );
}

function Rate({ one, other, rate, price }: { one: Token; other: Token; rate: number; price: number | null }) {
  return (
    <>
      1 {one.symbol} = {nice(rate)} {other.symbol} {price ? <span className="text-white/55">({price >= 0.01 ? dollars(price) : `$${nice(price)}`})</span> : null}
    </>
  );
}

function Line({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-6">
      <dt className="shrink-0 text-white/65">{name}</dt>
      <dd className="text-right tabular-nums [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}
