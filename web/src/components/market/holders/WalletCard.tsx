"use client";

import { ArrowsDownUp, ArrowUpRight, Bell, BellRinging, Check, Compass, Copy, Funnel, Graph, Scan, ShieldCheck } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { elsewhere } from "@/lib/block";
import type { Group } from "@/lib/forensics/judge";
import { MAYHEM_AGENT, MAYHEM_NAME } from "@/lib/forensics/known";
import { usePicture } from "@/lib/forensics/use";
import { isGone, line, part, tell } from "@/lib/forensics/words";
import type { ForensicsCluster, ForensicsNode } from "@/lib/forensics-read";
import { short } from "@/lib/format";
import { useHolder } from "@/lib/holders";
import { dayOf, priceOf, type Row, SERVES, soldAll, strangersOf } from "@/lib/holders-read";
import type { Market } from "@/lib/market";
import { age, amount, dollars, percent } from "@/lib/money";
import { summarizeWalletTerminals, type WalletTerminalSummary } from "@/lib/trade-origin";
import { type Trade, useTradesOf } from "@/lib/trades";
import { useWalletTracker } from "@/lib/use-wallet-tracker";
import { figuresOf, resolveWalletRoles, type Sum, type WalletRoleBadge, type WalletRoleId } from "@/lib/wallet-roles";
import { openWalletXRay } from "@/lib/wallet-tracker";
import { MayhemMark, SolMark } from "../../icons/BrandIcons";
import { SpoofedTerminalMark, SpoofMaskMark, TerminalGlyph, TerminalOriginMark } from "../../icons/TerminalIcons";
import { WalletRoleGlyph, WalletRoleIcons } from "../../icons/WalletRoleIcons";
import { Tag } from "../forensics/Says";
import { useCopy, useNow } from "../parts";
import type { Shown } from "../WalletHoverCard";
import { leastSays, madeSays, times, unpriced } from "./columns";

type Props = {
  shown: Shown;
  mint: string;
  market: Market | null;
  /** What a SOL is worth in dollars. */
  sol: number | null;
  trades: Trade[] | null;
  myWallet: string | null;
  node: ForensicsNode | null;
  cluster: ForensicsCluster | null;
  inDollars: boolean;
  onMoney: () => void;
  onPick: (wallet: string) => void;
  onMap: (wallet: string) => void;
  onClose: () => void;
};

/** So many of its last trades. */
const LAST = 4;

/** Who a wallet is and what it has made of the coin: the same figures as in the list, and the same group as on the map. */
export function WalletCard({ shown, mint, market, sol, trades, myWallet, node, cluster, inDollars, onMoney, onPick, onMap, onClose }: Props) {
  const { address, feedMarks, tradeOrigin, tradeMasked, tradeMaskKind } = shown;
  const now = useNow();
  const one = useHolder(mint, address);
  const row = one?.row ?? null;
  const { picture } = usePicture(mint);
  const listed = useTradesOf(mint, address);
  const its = useMemo(() => tradesOf(address, listed, trades), [address, listed, trades]);
  const group = picture?.groups.find(({ wallets }) => wallets.includes(address)) ?? null;
  const roles = useMemo(
    () => resolveWalletRoles({ address, myWallet, maker: market?.maker, node, cluster, clusterNumber: node?.clusterId, feedMarks: [...(feedMarks ?? []), ...(row?.marks ?? []), ...its.flatMap(({ marks }) => marks ?? [])] }),
    [address, myWallet, market?.maker, node, cluster, feedMarks, row, its],
  );
  const through = useMemo(() => {
    const all = summarizeWalletTerminals(its);
    if (!tradeOrigin && !tradeMasked) return all;
    // The trade that the pointer is on may not be among them yet.
    const caught = !tradeMasked || all.maskEvents.some(({ decoy, real }) => decoy.code === tradeMasked && real.code === (tradeOrigin ?? real.code));
    return all.terminals.length && caught ? all : summarizeWalletTerminals([{ origin: tradeOrigin ?? undefined, masked: tradeMasked ?? undefined, maskKind: tradeMaskKind ?? undefined }, ...(all.terminals.length ? its : [])]);
  }, [its, tradeOrigin, tradeMasked, tradeMaskKind]);
  const reason = (group && picture && tell({ id: address }, picture, picture.pair ? short(picture.pair, 4) : "SOL")?.reasons[0]?.says) || null;
  const supply = one?.supply ?? market?.supply ?? null;
  const act = (what: (wallet: string) => void) => () => {
    what(address);
    onClose();
  };

  const isAgent = address === MAYHEM_AGENT;
  const isDrawn = picture?.bubbles.some((one) => one.address === address) ?? false;
  const place = strangersOf(picture?.places ?? []).find((one) => one.address === address);
  // What goes through it are the trades of others.
  const stranger = isAgent ? null : (place?.kind ?? (row?.kind === "vault" ? "program" : null));
  const name = isAgent ? MAYHEM_NAME : (place?.name ?? row?.name ?? null);
  return (
    <>
      <Top {...{ address, name, inDollars, onMoney }} roles={stranger ? roles.filter(({ id }) => id === "you" || id === "dev") : roles} trades={row?.did && !stranger ? (row.did.buys ?? 0) + (row.did.sells ?? 0) : null} />
      {isAgent ? (
        <p className="flex items-center gap-2 border-b border-white/10 px-3 py-2 text-pretty text-white/70"><MayhemMark size={18} className="shrink-0" />pump.fun's own agent, which trades along in every coin that was made in Mayhem Mode.</p>
      ) : stranger ? (
        <p className="border-b border-white/10 px-3 py-2 text-pretty text-white/70">{SERVES[stranger]}</p>
      ) : (
        <Ties {...{ group, reason, roles, through, now }} from={fromOf(row, node)} isKnown={isDrawn} onMap={act(onMap)} />
      )}
      <Numbers {...{ row, sol, now, inDollars, supply }} price={priceOf(market)} trades={its} waits={one === undefined} since={one && !one.whole ? one.since : null} servesOthers={stranger !== null} />
      {!stranger && <Last {...{ sol, now, inDollars, supply }} trades={its} waits={listed === null} />}
      <Doings address={address} name={name} sol={row?.sol ?? null} onXRay={act(openWalletXRay)} onPick={act(onPick)} onMap={isDrawn ? act(onMap) : null} />
    </>
  );
}

/** The trades of a wallet, the newest first. The list on the page has them sooner, and knows through which terminal they came. */
function tradesOf(wallet: string, listed: readonly Trade[] | null, page: readonly Trade[] | null): Trade[] {
  const seen = (page ?? []).filter(({ trader }) => trader === wallet);
  const twins = new Map(seen.map((one) => [one.tx, one]));
  const all = new Map<string, Trade>();
  for (const one of listed ?? []) {
    const twin = one.origin || one.masked ? undefined : twins.get(one.tx);
    all.set(one.id, twin ? { ...one, origin: twin.origin, masked: twin.masked, maskKind: twin.maskKind } : one);
  }
  for (const one of seen) if (!all.has(one.id)) all.set(one.id, one);
  return [...all.values()].sort((a, b) => b.at - a.at);
}

type From = { name: string; sol: number | null; at: number | null; role: WalletRoleId | null };
/** Who sent it its first SOL. */
function fromOf(row: Row | null, node: ForensicsNode | null): From | null {
  const kind = row?.from?.kind ?? node?.funderKind;
  const role = kind === "mixer" || kind === "bridge" ? kind : null;
  if (row?.from) return { name: row.from.label ?? short(row.from.by, 4), sol: row.from.sol, at: row.from.at, role };
  return node?.funder ? { name: node.funderLabel?.trim() || short(node.funder, 4), sol: node.fundedSol || null, at: null, role } : null;
}

const SQUARE = "grid size-[26px] shrink-0 place-items-center rounded-[6px] transition-colors hover:bg-white/10 hover:text-white";

function Top({ address, name, roles, trades, inDollars, onMoney }: { address: string; name: string | null; roles: WalletRoleBadge[]; trades: number | null; inDollars: boolean; onMoney: () => void }) {
  const [copied, copy] = useCopy(address);
  return (
    <div className="flex h-[40px] items-center gap-1 border-b border-white/10 bg-[#161618] pl-3 pr-2">
      <span className={`truncate text-[14px] font-semibold ${name ? "" : "font-mono tracking-tight"}`}>{name ?? short(address, 4)}</span>
      <button type="button" onClick={copy} title={copied ? "Copied" : "Copy the address"} aria-label="Copy the address" className={`${SQUARE} ${copied ? "text-accent" : "text-white/55"}`}>
        {copied ? <Check size={14} weight="bold" /> : <Copy size={14} weight="bold" />}
      </button>
      <WalletRoleIcons roles={roles} max={4} size={15} />
      {trades !== null && (
        <span title={`${trades} ${trades === 1 ? "trade" : "trades"} of this coin`} className="ml-auto inline-flex items-center gap-1 px-1.5 tabular-nums text-white/60">
          <ArrowsDownUp size={13} weight="bold" aria-hidden />
          {amount(trades)}
        </span>
      )}
      <button type="button" onClick={onMoney} title={inDollars ? "Show it in SOL" : "Show it in dollars"} className={`${trades === null ? "ml-auto" : ""} inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-[6px] border border-white/12 px-2 font-semibold text-white/85 transition-colors hover:border-white/30 hover:text-white`}>
        {inDollars ? "$ USD" : <><SolMark size={11} />SOL</>}
      </button>
    </div>
  );
}

/** What the line of the group says already, and what the line about the money does. */
const [TIED, PAID]: WalletRoleId[][] = [["block0", "delayed", "sync", "hop2", "cluster"], ["mixer", "bridge"]];

/** Who it belongs to, where its money came from, and what else it stands out with. `isKnown`: somebody has looked for its links. */
function Ties({ group, reason, roles, from, through, isKnown, now, onMap }: { group: Group | null; reason: string | null; roles: WalletRoleBadge[]; from: From | null; through: WalletTerminalSummary; isKnown: boolean; now: number; onMap: () => void }) {
  const words = roles.filter(({ id }) => !(group && TIED.includes(id)) && !(from && PAID.includes(id)));
  const { terminals, maskEvents } = through;
  // How much it got in all is said below.
  const says = words.some(({ id }) => id === "hidden") && reason?.endsWith("without buying.") ? null : reason;
  const alone = isKnown && !group && !from && !words.length;
  if (!group && !from && !words.length && !terminals.length && !alone) return null;
  return (
    <div className="grid gap-1.5 border-b border-white/10 px-3 py-2">
      {maskEvents.slice(0, 2).map(({ real, decoy, maskKind, count, proof }) => (
        <div key={`${real.code}-${decoy.code}-${maskKind}`} className="-mx-1 border border-[#fbbf24]/45 bg-[#fbbf24]/[0.08] px-2 py-1.5">
          <p className="flex items-center gap-1.5 font-semibold text-[#fbbf24]">
            <SpoofMaskMark size={17} animate />
            Masking caught
            {count > 1 && <span className="ml-auto tabular-nums">×{count}</span>}
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <span className="text-white/55">Real</span>
            <TerminalGlyph code={real.code} masked size={15} />
            <span className="font-semibold">{real.name}</span>
            <span className="ml-1.5 text-white/55">Faking</span>
            <SpoofedTerminalMark decoyCode={decoy.code} size={15} />
            <span className="font-semibold text-[#fbbf24]">{decoy.shortName}</span>
          </p>
          <p className="mt-1 text-pretty text-white/75">{proof}</p>
        </div>
      ))}
      {group && (
        <button type="button" onClick={onMap} title="Show it in the bubble map" className="group -mx-1.5 rounded-[6px] px-1.5 py-1 text-left transition-colors hover:bg-white/[0.06]">
          <span className="flex items-center gap-2">
            <Tag group={group} />
            <span className="min-w-0 flex-1 truncate font-medium text-white">{line(group)}</span>
            <span className="shrink-0 tabular-nums text-white/60">{isGone(group.held) ? "sold all" : `holds ${part(group.held)}`}</span>
            <ArrowUpRight size={12} weight="bold" aria-hidden className="shrink-0 text-white/40 transition-colors group-hover:text-white" />
          </span>
          {says && <span className="mt-1 line-clamp-2 text-pretty text-white/60">{says}</span>}
        </button>
      )}
      {from && !reason?.startsWith("Got its first") && (
        <p className="flex items-center gap-1.5">
          {from.role && <WalletRoleGlyph role={from.role} size={14} />}
          <span className="shrink-0 text-white/55">First SOL from</span>
          <span className="truncate font-semibold">{from.name}</span>
          <span className="ml-auto shrink-0 tabular-nums text-white/55">{[from.sol === null ? null : `${sols(from.sol)} SOL`, from.at === null ? null : `${age((now - from.at) / 1000)} ago`].filter(Boolean).join(", ")}</span>
        </p>
      )}
      {words.length > 0 && (
        <p className="flex flex-wrap gap-x-3 gap-y-1">
          {words.map(({ id, label, shortDetail, color }) => (
            <span key={id} className="inline-flex items-center gap-1.5 font-medium" style={{ color }}>
              <WalletRoleGlyph role={id} size={14} />
              {label}
              {shortDetail && <span className="font-normal text-white/55">{shortDetail}</span>}
            </span>
          ))}
        </p>
      )}
      {alone && (
        <p className="flex items-center gap-1.5 text-white/60">
          <ShieldCheck size={14} weight="bold" aria-hidden className="text-up" />
          No links to other wallets found.
        </p>
      )}
      {terminals.length > 0 && !maskEvents.length && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-white/55">Trades through</span>
          {terminals.slice(0, 3).map(({ terminal: { code, name, color }, count }) => (
            <span key={code} className="inline-flex items-center gap-1.5 font-semibold" style={{ color }}>
              <TerminalGlyph code={code} size={15} />
              {name}
              {terminals.length > 1 && <span className="font-normal tabular-nums text-white/50">×{count}</span>}
            </span>
          ))}
        </p>
      )}
    </div>
  );
}

/** SOL with the digits that count: 0.046, 1.42, 123. */
const sols = (n: number) => (Math.abs(n) >= 1 || Math.abs(n) < 0.01 ? amount(n) : `${Number(n.toFixed(3))}`);

function Money({ of, inDollars, more = "", signed = false }: { of: Sum | null; inDollars: boolean; more?: string; signed?: boolean }) {
  const n = inDollars ? of?.usd : of?.sol;
  if (n == null) return <span className="text-white/35">-</span>;
  const sign = signed && n > 0 ? "+" : "";
  return inDollars ? <>{sign}{dollars(n)}{more}</> : <span className="inline-flex items-center gap-1"><SolMark size={11} monochrome className="opacity-60" />{sign}{sols(n)}{more}</span>;
}

/** What it bought, sold and made of it, and what is left. Of an address that serves others only what lies there. */
function Numbers({ row, trades, price, sol, supply, since, waits, now, inDollars, servesOthers }: { row: Row | null; trades: Trade[]; price: number | null; sol: number | null; supply: number | null; since: number | null; waits: boolean; now: number; inDollars: boolean; servesOthers: boolean }) {
  const all = useMemo(() => (row && supply ? figuresOf({ row, trades, price, solUsd: sol, supply }) : null), [row, trades, price, sol, supply]);
  const did = row?.did ?? null;
  const more = did?.part ? "+" : "";
  const lacks = did?.part ? leastSays(true, since) : all?.today && !inDollars ? "In SOL at today's price" : undefined;
  const dark = since === null ? undefined : `Our books begin on ${dayOf(since)}`;
  const { profit = null } = all ?? {};
  const [bought, sold] = did ? [unpriced(did.paid, did.bought), unpriced(did.got, did.sold)] : [];
  const out = did?.sold && did.got && supply ? (did.got / did.sold) * supply : null;
  const its: Cell[] = [
    { name: "Holds", value: all && part(all.share) },
    { name: "Worth", value: all && <Money of={all.worth} inDollars={inDollars} /> },
    { name: "Coins", value: row && amount(row.coins) },
  ];
  const cells: Cell[] = servesOthers ? its : [
    did?.received && !did.buys
      ? { name: "Received", value: amount(did.received), below: did.buys === 0 ? "without buying" : undefined }
      : { name: "Bought", value: did?.buys || (did && !did.part) ? (bought && bought + more) || <Money of={all?.bought ?? null} inDollars={inDollars} more={more} /> : null, below: did?.buys ? times(did.buys, "buy", did.part) : undefined, says: lacks ?? dark },
    { name: "Sold", value: did?.sells || (did && !did.part) ? (sold && sold + more) || <Money of={all?.sold ?? null} inDollars={inDollars} more={more} /> : null, below: did?.sells ? times(did.sells, "sell", did.part) : undefined, says: lacks ?? dark },
    { name: "Profit", value: profit && <Money of={profit} inDollars={inDollars} signed />, below: profit?.percent == null ? undefined : percent(profit.percent), tone: !profit || !profit.usd ? undefined : profit.usd > 0 ? "text-up" : "text-down", says: profit ? madeSays(did, since) : dark },
    { name: "Holds", value: all && row && (row.coins ? part(all.share) : soldAll(row) ? "Sold all" : "None left"), below: row?.coins ? <Money of={all?.worth ?? null} inDollars={inDollars} /> : undefined, bar: all?.left ?? null, says: all?.left == null ? undefined : `${Math.round(all.left * 100)}% of all that it had is left` },
    { name: "Entry", value: did?.entry ? dollars(did.entry) : null, below: out && did?.entry ? `out ${dollars(out)}` : "mcap", says: did?.entry ? "The market cap at which it bought on average" : dark },
    { name: "Held", value: did?.first && !did.part ? age((now - did.first) / 1000) : null, below: did?.first && !did.part ? `since ${now - did.first < 86_400_000 ? new Date(did.first).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : dayOf(did.first)}` : undefined, says: dark },
  ];
  return (
    <dl className="grid grid-cols-3 gap-px bg-white/10">
      {cells.map(({ name, value, below, says, tone = "text-white", bar }) => (
        <div key={name} title={says} className="min-w-0 bg-[#101012] px-3 py-[7px]">
          <dt className="truncate text-white/50">{name}</dt>
          <dd className={`truncate text-[15px] font-semibold leading-[20px] tabular-nums ${value ? tone : "text-white/35"}`}>{waits ? <span className="mt-[4px] block h-[12px] w-3/4 animate-pulse bg-white/[0.08] motion-reduce:animate-none" /> : (value ?? "-")}</dd>
          {!servesOthers && <dd className="truncate tabular-nums text-white/55">{(!waits && value && below) || "\u00a0"}</dd>}
          {bar != null && !waits && <dd aria-hidden className="mt-1 h-[3px] bg-white/10"><span className="block h-full bg-blood" style={{ width: `${bar * 100}%` }} /></dd>}
        </div>
      ))}
    </dl>
  );
}
type Cell = { name: string; value: React.ReactNode; below?: React.ReactNode; says?: string; tone?: string; bar?: number | null };

const TRADE = "grid grid-cols-[minmax(0,1fr)_64px_70px_36px] items-center gap-x-1 px-3 tabular-nums";

function Last({ trades, waits, sol, supply, now, inDollars }: { trades: Trade[]; waits: boolean; sol: number | null; supply: number | null; now: number; inDollars: boolean }) {
  if (!trades.length && !waits) return null;
  return (
    <div className="border-t border-white/10">
      <div className={`${TRADE} h-[24px] bg-[#161618] font-medium text-white/55`}>
        <span>Last trades</span>
        <span className="text-right">Coins</span>
        <span className="text-right">Mcap</span>
        <span className="text-right">Age</span>
      </div>
      <ul>
        {trades.slice(0, LAST).map((one) => (
          <li key={one.id} className={`${TRADE} h-[25px] border-l-2 border-t border-t-white/[0.05] pl-[10px] ${one.buy ? "border-l-up" : "border-l-down"} ${one.masked ? "bg-[#fbbf24]/[0.06]" : ""}`}>
            <span className={`inline-flex min-w-0 items-center gap-1.5 truncate font-semibold ${one.buy ? "text-up" : "text-down"}`}>
              <span className="sr-only">{one.buy ? "Bought for" : "Sold for"}</span>
              {Boolean(one.origin || one.masked) && <TerminalOriginMark origin={one.origin} masked={one.masked} maskKind={one.maskKind} size={14} showSpoofGlyph={Boolean(one.masked)} disableTooltip />}
              <Money of={one.usd ? { usd: one.usd, sol: one.sol ?? (sol ? one.usd / sol : null) } : null} inDollars={inDollars} />
            </span>
            <span className="truncate text-right text-white/60">{amount(one.amount)}</span>
            <span className="truncate text-right">{supply && one.price ? dollars(one.price * supply) : "-"}</span>
            <span className="text-right text-white/60">{age((now - one.at) / 1000)}</span>
          </li>
        ))}
        {!trades.length && <li className="px-3 py-2"><span className="block h-[12px] w-2/3 animate-pulse bg-white/[0.08] motion-reduce:animate-none" /></li>}
      </ul>
    </div>
  );
}

const TOOL = "inline-flex h-[30px] min-w-[32px] items-center justify-center gap-1.5 rounded-[6px] border border-white/12 font-semibold text-white/75 transition-colors hover:border-white/30 hover:bg-white/[0.05] hover:text-white";

function Doings({ address, name, sol, onXRay, onPick, onMap }: { address: string; name: string | null; sol: number | null; onXRay: () => void; onPick: () => void; onMap: (() => void) | null }) {
  const { isTracked, track, untrack } = useWalletTracker();
  const [refused, setRefused] = useState<string | null>(null);
  const tracked = isTracked(address);
  const follow = () => {
    if (tracked) untrack(address);
    setRefused(tracked ? null : (track(address, name ?? undefined).reason ?? null));
  };
  return (
    <div className="border-t border-white/10 bg-[#161618]">
      {refused && <p role="status" className="px-3 pt-1.5 text-accent">{refused}</p>}
      <div className="flex items-center gap-1 px-2 py-1.5">
        <button type="button" onClick={onXRay} title="All that this wallet holds and does" className={`${TOOL} px-2.5`}><Scan size={14} weight="bold" aria-hidden />X-Ray</button>
        <button type="button" onClick={follow} aria-pressed={tracked} title={tracked ? "Do not follow it any more" : "Follow what it does"} aria-label={tracked ? "Do not follow it any more" : "Follow what it does"} className={`${TOOL} ${tracked ? "border-accent/60 text-accent" : ""}`}>{tracked ? <BellRinging size={15} weight="fill" /> : <Bell size={15} weight="bold" />}</button>
        <button type="button" onClick={onPick} title="Only its trades in the list" aria-label="Only its trades in the list" className={TOOL}><Funnel size={15} weight="bold" /></button>
        {onMap && <button type="button" onClick={onMap} title="Show it in the bubble map" aria-label="Show it in the bubble map" className={TOOL}><Graph size={15} weight="bold" /></button>}
        <a href={elsewhere("address", address)} target="_blank" rel="noreferrer nofollow" title="Open it in the explorer" aria-label="Open it in the explorer" className={TOOL}><Compass size={15} weight="bold" /></a>
        {sol !== null && <span title="SOL in the wallet" className="ml-auto inline-flex items-center gap-1 truncate pr-1 tabular-nums text-white/65"><SolMark size={11} />{sols(sol)}</span>}
      </div>
    </div>
  );
}
