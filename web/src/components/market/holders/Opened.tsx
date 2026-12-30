"use client";

import { ArrowUpRight, Check, Copy, Funnel, Graph } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { elsewhere } from "@/lib/block";
import { type Candle, fromOurs, lasts, type Step as Cut, STEPS } from "@/lib/candles";
import { usePicture } from "@/lib/forensics/use";
import { isGone, part, tell, why } from "@/lib/forensics/words";
import { short } from "@/lib/format";
import { useAbout } from "@/lib/holders";
import { type About, type Burn, profitOf, type Row, SERVES, strangersOf } from "@/lib/holders-read";
import { age, amount, dollars } from "@/lib/money";
import { polled } from "@/lib/polled";
import { type Trade, useTradesOf } from "@/lib/trades";
import { useCopy } from "../parts";
import { type Facts, leastSays, signed } from "./columns";

type Doings = { onPick: (wallet: string) => void; onMap?: (wallet: string) => void; onRow: (wallet: string) => void };
/** How high the lines are that stay at the top of the table. */
export const STUCK = 56;

/** Everything that is known of one holder, under its row. `shown` are the columns that say some of it already. */
export function Opened({ mint, row, facts, made, shown, onPick, onMap, onRow }: Doings & { mint: string; row: Row; facts: Facts; made: number | null; shown: readonly string[] }) {
  const place = useRef<HTMLDivElement>(null);
  const [soon, late] = [useLater(2_000), useLater(9_000)];
  const [listed, told] = [useTradesOf(mint, row.address), useAbout(mint, row.address)];
  const [trades, about] = [listed ?? (late ? NONE : null), told ?? (late ? NOTHING : null)];
  const [hot, setHot] = useState<string | null>(null);
  const { picture } = usePicture(mint);
  const stranger = row.kind === "vault" ? (strangersOf(picture?.places ?? []).find((one) => one.address === row.address)?.kind ?? "program") : null;
  // A coin that is traded a lot has more trades than anybody lists. Those of a wallet that came early are not among them then.
  const older = trades ? Math.max((row.did?.buys ?? 0) + (row.did?.sells ?? 0) - trades.length, 0) : 0;

  // Where not all of it can be seen, the row moves until it stands below the names.
  useEffect(() => {
    const [line, box] = [place.current?.parentElement, place.current?.closest<HTMLElement>("[data-holders]")];
    if (!line || !box) return;
    const [mine, all] = [line.getBoundingClientRect(), box.getBoundingClientRect()];
    if (mine.bottom > all.bottom - 30 || mine.top < all.top + STUCK) box.scrollBy({ top: mine.top - all.top - STUCK, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, []);

  return (
    <div ref={place} className="border-t border-white/[0.06] px-3 pb-3 pt-2 text-[13px]">
      <div className="flex items-start gap-4 max-md:flex-col max-md:gap-2">
        <Numbers {...{ row, facts, shown }} trades={stranger ? null : trades} burn={about?.burn ?? null} />
        <Tools address={row.address} onPick={onPick} onMap={row.tied && onMap ? onMap : undefined} />
      </div>
      <div className="mt-1.5 grid gap-x-6 gap-y-4 @min-[700px]:flex">
        {stranger ? (
          <p className="min-w-0 max-w-[460px] flex-[2_1_0] text-pretty text-[14px] leading-[20px] text-white/75">{SERVES[stranger]}</p>
        ) : (
          <>
            <Course {...{ mint, row, facts, made, older, late, hot }} trades={trades ?? (soon ? NONE : null)} onHot={setHot} />
            {(listed || !late) && <Last {...{ trades, older, facts, hot }} first={row.did?.tx ?? null} onHot={setHot} onAll={() => onPick(row.address)} />}
          </>
        )}
        <Ties {...{ mint, row, about, facts, onRow }} isStranger={stranger !== null} />
      </div>
    </div>
  );
}

const NONE: Trade[] = [];
const NOTHING: About = { way: [], passed: [] };
/** Whether so much time has passed. */
function useLater(ms: number) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(setLate, ms, true);
    return () => clearTimeout(timer);
  }, [ms]);
  return late;
}

const Title = ({ children }: { children: React.ReactNode }) => <h4 className="mb-1 truncate text-[13px] font-medium text-white/50">{children}</h4>;
const toneOf = (n: number) => (n > 0 ? "text-up" : n < 0 ? "text-down" : "text-white/80");

/** From this percent of the supply on it is worth a word that somebody burned coins. Bots burn a few crumbs to close an account. */
const BURNED = 0.01;

/** The figures that have no room in the row. What nobody knows is left out. */
function Numbers({ row, facts: { price, supply, now, since }, trades, burn, shown }: { row: Row; facts: Facts; trades: Trade[] | null; burn: Burn | null; shown: readonly string[] }) {
  const { did, sol } = row;
  const made = profitOf(row, price, supply);
  const last = trades?.[0]?.at ?? did?.last ?? null;
  const plus = did?.part ? "+" : "";
  const all: [name: string, value: React.ReactNode, tone?: string, says?: string][] = [];
  if (made?.realized != null && did?.sold) all.push(["Realized", signed(made.realized), toneOf(made.realized)]);
  if (made?.open != null && did?.sold && row.coins) all.push(["Open", signed(made.open), toneOf(made.open)]);
  if (made?.all != null && !shown.includes("profit")) all.push(["Profit", signed(made.all), toneOf(made.all)]);
  if (did?.entry && !shown.includes("entry")) all.push(["Entry", `${dollars(did.entry)} mcap`]);
  if (did?.bought) all.push(["Coins bought", `${amount(did.bought)}${plus}`, undefined, leastSays(did.part, since)]);
  if (did?.sold) all.push(["Coins sold", `${amount(did.sold)}${plus}`, undefined, leastSays(did.part, since)]);
  if (did?.received) all.push(["Received", amount(did.received)]);
  const burned = ((did?.burned ?? 0) / supply) * 100;
  if (burned >= BURNED) {
    const says = `${amount(did!.burned!)}, ${part(burned)}`;
    all.push(["Burned", burn?.tx ? <a href={elsewhere("tx", burn.tx)} target="_blank" rel="noreferrer nofollow" className="inline-flex items-center gap-1 underline-offset-2 hover:underline">{says}<ArrowUpRight size={12} weight="bold" aria-hidden /></a> : says]);
  }
  if (did?.first && !did.part && !shown.includes("held")) all.push(["Holds since", age((now - did.first) / 1000)]);
  if (last) all.push(["Last trade", `${age((now - last) / 1000)} ago`]);
  if (sol !== null && !shown.includes("sol")) all.push(["In the wallet", `${amount(sol)} SOL`]);
  return (
    <dl className="flex min-h-[26px] min-w-0 flex-1 flex-wrap items-center gap-x-5 gap-y-1">
      {all.map(([name, value, tone = "text-white", says]) => (
        <div key={name} title={says} className="flex items-baseline gap-1.5 whitespace-nowrap">
          <dt className="text-white/50">{name}</dt>
          <dd className={`font-semibold tabular-nums ${tone}`}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const TOOL = "inline-flex h-[26px] min-w-[28px] items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] border border-white/12 font-medium text-white/75 transition-colors hover:border-white/30 hover:bg-white/[0.05] hover:text-white";

function Tools({ address, onPick, onMap }: { address: string } & Pick<Doings, "onPick" | "onMap">) {
  const [copied, copy] = useCopy(address);
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {onMap && <button type="button" onClick={() => onMap(address)} className={`${TOOL} px-2.5`}><Graph size={14} weight="bold" aria-hidden />Show in the map</button>}
      <button type="button" onClick={() => onPick(address)} title="Only its trades in the list" aria-label="Only its trades in the list" className={TOOL}><Funnel size={14} weight="bold" aria-hidden /></button>
      <button type="button" onClick={copy} title={copied ? "Copied" : "Copy the address"} aria-label="Copy the address" className={`${TOOL} ${copied ? "text-accent" : ""}`}>{copied ? <Check size={14} weight="bold" aria-hidden /> : <Copy size={14} weight="bold" aria-hidden />}</button>
      <a href={elsewhere("address", address)} target="_blank" rel="noreferrer nofollow" title="Open it in the explorer" aria-label="Open it in the explorer" className={TOOL}><ArrowUpRight size={14} weight="bold" aria-hidden /></a>
    </div>
  );
}

// ---- The market cap while the wallet was there

const lines = polled<Candle[] | null>(20_000, null, async (key) => {
  const [mint, step, count] = key.split(" ");
  const came = await fromOurs({ mint, step: step as Cut, what: "cap", unit: "usd" }, Number(count), null, new AbortController().signal);
  return () => came?.candles ?? [];
});
/** So many points are enough for a line of this size. */
const POINTS = 240;
const DAY = 86_400_000;

function Course({ mint, row, facts, made, trades, older, late, hot, onHot }: { mint: string; row: Row; facts: Facts; made: number | null; trades: Trade[] | null; older: number; late: boolean; hot: string | null; onHot: (id: string | null) => void }) {
  const { supply, price, now } = facts;
  // It begins a little before the first trade, and where nobody knows when that was, with the coin or a day ago.
  const [end] = useState(now);
  const began = trades === null ? null : (row.did?.first ?? ((older ? null : trades.at(-1)?.at) || Math.max(made ?? 0, end - DAY)));
  const from = began === null ? null : Math.max(began - Math.max((end - began) * 0.06, 20_000), made ?? 0);
  const step = STEPS.find((one) => from !== null && (end - from) / 1000 / lasts(one) <= POINTS) ?? "1d";
  const candles = lines.use(from === null ? "" : `${mint} ${step} ${Math.min(Math.ceil((end - from) / 1000 / lasts(step)) + 2, 1000)}`);
  const entry = row.did?.entry ?? null;
  const drawn = useMemo(() => {
    if (!candles?.length || from === null) return null;
    const to = Math.max(now, end);
    const seen = candles.filter(({ time }) => (time + lasts(step)) * 1000 >= from);
    const points: [number, number][] = [...seen.map(({ time, close }): [number, number] => [Math.max(time * 1000, from), close]), ...(price === null ? [] : [[to, price * supply] as [number, number]])];
    if (points.length < 2) return null;
    const caps = points.map(([, cap]) => cap).filter((cap) => cap > 0);
    const own = [...(trades ?? []).map((one) => one.price * supply), ...(entry ? [entry] : []), caps[caps.length - 1]].filter((cap) => cap > 0);
    // What the coin was worth long before the wallet came would press everything else together.
    const [low, high] = [Math.max(Math.min(...caps, ...own), Math.min(...own) / 4), Math.max(...caps, ...own)];
    const scale = high / low > 6 ? Math.log : (n: number) => n;
    const [bottom, top] = [scale(low), scale(high)];
    const x = (at: number) => Math.min(Math.max(((at - from) / (to - from)) * 100, 0), 100);
    const y = (cap: number) => 7 + (1 - (scale(Math.max(cap, low)) - bottom) / (top - bottom || 1)) * 86;
    return { x, y, line: points.map(([at, cap], i) => `${i ? "L" : "M"}${x(at).toFixed(2)} ${y(cap).toFixed(2)}`).join("") };
  }, [candles, from, end, now, price, supply, trades, entry, step]);
  if (!drawn && (candles || late)) return null;
  return (
    <section className="min-w-0 flex-[1.3_1_0]">
      <Title>{trades?.length ? "Its trades on the market cap" : "Market cap"}</Title>
      <div className={`relative h-[112px] ${drawn ? "border border-white/10 bg-ink" : "animate-pulse bg-white/[0.04]"}`}>
        {drawn && (
          <>
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden className="absolute inset-0 size-full">
              <path d={`${drawn.line}L100 100L0 100Z`} fill="rgb(247 244 243 / 0.05)" />
              {entry && <path d={`M0 ${drawn.y(entry)}H100`} stroke="#ff6f68" strokeWidth={1} strokeDasharray="3 4" vectorEffect="non-scaling-stroke" opacity={0.8} />}
              <path d={drawn.line} fill="none" stroke="rgb(247 244 243 / 0.75)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
            </svg>
            {entry && <span className={`pointer-events-none absolute left-1 bg-ink/80 px-1 text-[13px] leading-[17px] text-accent ${drawn.y(entry) < 30 ? "mt-[2px]" : "-mt-[19px]"}`} style={{ top: `${drawn.y(entry)}%` }}>Entry {dollars(entry)}</span>}
            {[...(trades ?? [])].reverse().map((one) => (
              <button
                key={one.id}
                type="button"
                tabIndex={-1}
                aria-hidden
                title={`${one.buy ? "Bought" : "Sold"} for ${dollars(one.usd)} at ${dollars(one.price * supply)} mcap`}
                onPointerEnter={() => onHot(one.id)}
                onPointerLeave={() => onHot(null)}
                className={`absolute -ml-[5px] -mt-[5px] size-[10px] rounded-full border-2 border-ink transition-transform ${one.buy ? "bg-up" : "bg-down"} ${hot === one.id ? "z-10 scale-150" : ""}`}
                style={{ left: `${drawn.x(one.at)}%`, top: `${drawn.y(one.price * supply)}%` }}
              />
            ))}
          </>
        )}
      </div>
      <p className="mt-0.5 flex justify-between tabular-nums text-white/50">
        <span>{drawn && from !== null ? `${age((end - from) / 1000)} ago` : ""}</span>
        <span>{drawn ? `now${price === null ? "" : ` ${dollars(price * supply)}`}` : ""}</span>
      </p>
    </section>
  );
}

const LISTED = 5;

function Last({ trades, older, first, facts: { supply, now }, hot, onHot, onAll }: { trades: Trade[] | null; older: number; first: string | null; facts: Facts; hot: string | null; onHot: (id: string | null) => void; onAll: () => void }) {
  return (
    <section className="min-w-0 flex-[1_1_0]">
      <Title>Last trades</Title>
      {trades === null ? (
        <Waiting />
      ) : trades.length || older ? (
        <ol className="-mx-1.5">
          {trades.slice(0, LISTED).map((one) => (
            <li key={one.id}>
              <a
                href={elsewhere("tx", one.tx)}
                target="_blank"
                rel="noreferrer nofollow"
                onPointerEnter={() => onHot(one.id)}
                onPointerLeave={() => onHot(null)}
                className={`grid h-[23px] grid-cols-[30px_minmax(0,1fr)_minmax(0,1.15fr)_30px_12px] items-center gap-x-2 rounded-[4px] px-1.5 tabular-nums transition-colors hover:bg-white/[0.07] ${hot === one.id ? "bg-white/[0.07]" : ""}`}
              >
                <span className={`font-medium ${one.buy ? "text-up" : "text-down"}`}>{one.buy ? "Buy" : "Sell"}</span>
                <span className="truncate text-right font-semibold">{one.usd ? dollars(one.usd) : amount(one.amount)}</span>
                <span className="truncate text-right text-white/60">{one.price ? `at ${dollars(one.price * supply)}` : ""}</span>
                <span className="text-right text-white/50">{age((now - one.at) / 1000)}</span>
                <ArrowUpRight size={12} weight="bold" aria-hidden className="text-white/40" />
              </a>
            </li>
          ))}
          <li className="flex min-h-[23px] items-center gap-3 px-1.5 text-white/50">
            {trades.length > LISTED && <button type="button" onClick={onAll} className="font-medium text-white/75 transition-colors hover:text-white">All {trades.length} trades</button>}
            {older > 0 && <span>{trades.length ? `${older} older` : `None lately, ${older} before that.`}</span>}
            {first && <a href={elsewhere("tx", first)} target="_blank" rel="noreferrer nofollow" className="ml-auto inline-flex items-center gap-1 font-medium text-white/75 transition-colors hover:text-white">First one<ArrowUpRight size={12} weight="bold" aria-hidden /></a>}
          </li>
        </ol>
      ) : (
        <p className="text-white/50">None that our engine has seen.</p>
      )}
    </section>
  );
}

const FEW = 4;

/** How its first SOL came, and who belongs to it: the same groups as on the map, for the same reasons. Nobody asks that of a
 *  program or an exchange, so it is only said there if it is known. */
function Ties({ mint, row, about, facts: { now }, isStranger, onRow }: { mint: string; row: Row; about: About | null; facts: Facts; isStranger: boolean; onRow: (wallet: string) => void }) {
  const { picture } = usePicture(mint);
  const [all, setAll] = useState(false);
  const group = picture?.groups.find(({ wallets }) => wallets.includes(row.address)) ?? null;
  const others = useMemo(() => {
    const held = new Map(picture?.bubbles.map((one) => [one.address, one.held]));
    return (group?.wallets ?? []).filter((address) => address !== row.address).map((address) => ({ address, share: held.get(address) ?? null })).sort((a, b) => (b.share ?? -1) - (a.share ?? -1));
  }, [picture, group, row.address]);
  const reasons = group && picture ? (tell({ id: row.address }, picture, picture.pair ? short(picture.pair, 4) : "SOL")?.reasons ?? []) : [];
  const passed = reasons.length ? [] : (about?.passed ?? []);
  return (
    <section className="grid min-w-0 flex-[1.05_1_0] content-start gap-2.5">
      <div className={!about?.way.length && (isStranger || (about && (group || passed.length))) ? "hidden" : ""}>
        <Title>Where its SOL came from</Title>
        {about === null ? (
          <Waiting />
        ) : about.way.length ? (
          <ol>
            {about.way.map((step, i) => (
              <li key={step.wallet} className="relative flex h-[22px] items-center gap-2 pl-4">
                <span aria-hidden className={`absolute left-[3px] w-px bg-white/25 ${i ? "top-0" : "top-1/2"} ${i === about.way.length - 1 ? "bottom-1/2" : "bottom-0"}`} />
                <span aria-hidden className="absolute left-0 size-[7px] rounded-full border border-white/60 bg-panel" />
                <Address at={step.by} name={step.label} />
                <span className="ml-auto truncate tabular-nums text-white/55">
                  {[step.sol === null ? null : `${amount(step.sol)} SOL`, step.at === null ? null : `${age((now - step.at) / 1000)} ago`].filter(Boolean).join(", ")}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-white/50">Not found.</p>
        )}
      </div>
      {group && (
        <div>
          <Title>
            <span aria-hidden className="mr-1.5 inline-block size-[9px] rounded-full align-[-0.5px]" style={{ background: group.colour }} />
            <span className="text-white/85">{group.name}</span> {why(group)}
          </Title>
          <p className="flex flex-wrap gap-1">
            {others.slice(0, all ? undefined : FEW).map(({ address, share }) => (
              <button key={address} type="button" onClick={() => onRow(address)} className="inline-flex h-[24px] items-center gap-1.5 rounded-[5px] border border-white/12 px-1.5 transition-colors hover:border-white/35 hover:bg-white/[0.05]">
                <span className="font-mono tracking-tight">{short(address, 4)}</span>
                {share !== null && <span className="tabular-nums text-white/55">{part(isGone(share) ? 0 : share)}</span>}
              </button>
            ))}
            {!all && others.length > FEW && <button type="button" onClick={() => setAll(true)} className="h-[24px] px-1.5 font-medium text-white/70 transition-colors hover:text-white">{others.length - FEW} more</button>}
          </p>
          <ul className="mt-1.5 grid gap-0.5">
            {reasons.slice(0, 3).map(({ says, signature }) => (
              <li key={`${says}${signature}`} className="text-pretty leading-[18px] text-white/65">
                {says}
                {signature && <a href={elsewhere("tx", signature)} target="_blank" rel="noreferrer nofollow" aria-label="The transaction" className="ml-1 inline-block align-[-1px] text-white/45 transition-colors hover:text-white"><ArrowUpRight size={12} weight="bold" aria-hidden /></a>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {passed.length > 0 && (
        <div>
          <Title>Coins without a trade</Title>
          <ol>
            {passed.slice(0, 4).map(({ from, to, coins, at }) => (
              <li key={`${from}${to}`} className="flex h-[22px] items-center gap-2">
                <span className="w-[30px] text-white/50">{to === row.address ? "from" : "to"}</span>
                <Address at={to === row.address ? from : to} name={null} />
                <span className="ml-auto tabular-nums text-white/80">{amount(coins)}</span>
                {at !== null && <span className="tabular-nums text-white/50">{age((now - at) / 1000)}</span>}
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}

const Address = ({ at, name }: { at: string; name: string | null }) => (
  <a href={elsewhere("address", at)} target="_blank" rel="noreferrer nofollow" className={`truncate underline-offset-2 hover:underline ${name ? "font-semibold" : "font-mono tracking-tight"}`}>
    {name ?? short(at, 4)}
  </a>
);
const Waiting = () => <span className="mt-1 block h-[16px] w-2/3 animate-pulse bg-white/[0.06]" />;
