"use client";

import { Check, X } from "@phosphor-icons/react";
import Link from "next/link";
import { type ReactNode, useMemo, useState } from "react";
import { SolMark } from "@/components/icons/BrandIcons";
import { Face } from "@/components/Picture";
import type { ExplorerAddressData, ExplorerAddressPosition, ExplorerAddressTrade, ExplorerFundingEdge, ExplorerNvmeSignature, ExplorerNvmeToken } from "@/lib/explorer-read";
import { coinName, sol } from "@/lib/explorer-words";
import { count, short } from "@/lib/format";
import { age, amount, dollars } from "@/lib/money";
import { Row, TxRow } from "./Rows";

const ROWS = 10;
const LINE = "flex h-[63px] items-center gap-4 text-[17px] transition-colors hover:text-accent";
const CODE = "font-mono text-[15px] text-white/60";

type Tab = { id: string; name: string; many: number; row: (i: number) => ReactNode };

/** What an address did and what it has, one list at a time. It keeps its room while it is on its way. */
export function AddressLists({ data }: { data: ExplorerAddressData | null }) {
  const [chosen, choose] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const tabs = useMemo(() => (data ? tabsOf(data, Date.now()) : []), [data]);
  const tab = tabs.find(({ id }) => id === chosen) ?? tabs[0];
  const shown = tab ? Math.min(tab.many, open ? tab.many : ROWS) : 0;
  if (data && !tab) return null;

  return (
    <section className="card mt-5 overflow-hidden">
      <div role="tablist" aria-label="What to show" className="flex min-h-[64px] gap-x-6 overflow-x-auto border-b border-white/10 px-5 [scrollbar-width:none] sm:gap-x-8 sm:px-8">
        {tabs.map(({ id, name }) => (
          <button key={id} type="button" role="tab" aria-selected={tab?.id === id} onClick={() => { choose(id); setOpen(false); }} className={`relative flex h-[64px] shrink-0 items-center whitespace-nowrap text-[18px] font-semibold transition-colors ${tab?.id === id ? "text-white" : "text-white/60 hover:text-white"}`}>
            {name}
            {tab?.id === id && <span className="absolute inset-x-0 bottom-0 h-[3px] rounded-t-full bg-blood" />}
          </button>
        ))}
      </div>
      <ul key={tab?.id} className="divide-y divide-white/10 px-5 py-2 sm:px-8" style={{ minHeight: (tab ? Math.min(shown, ROWS) : ROWS) * 64 + 16 }}>
        {tab && Array.from({ length: shown }, (_, i) => tab.row(i))}
      </ul>
      {tab && tab.many > shown && (
        <div className="border-t border-white/10 px-5 py-5 sm:px-8">
          <button type="button" onClick={() => setOpen(true)} className="h-[46px] rounded-[11px] border border-white/25 px-[18px] text-[17px] font-semibold transition-colors hover:border-accent">Show {count(tab.many - shown)} more</button>
        </div>
      )}
    </section>
  );
}

function tabsOf(data: ExplorerAddressData, now: number): Tab[] {
  const { address, trades, positions, fundingChain, fundedChildren, nvmeSignatures: signatures = [] } = data;
  const coins = [...(data.nvmeTokens ?? [])].sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
  const money = [...fundingChain.slice(0, 1), ...fundedChildren].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const results = positions.filter(({ buys, sells }) => buys + sells > 0);
  const all: Tab[] = [
    { id: "trades", name: "Trades", many: trades.length, row: (i: number) => <TxRow key={i} tx={asTx(trades[i], address)} at={i} now={now} who={false} /> },
    { id: "coins", name: "Coins", many: coins.length, row: (i: number) => <Coin key={coins[i].pubkey} coin={coins[i]} at={i} /> },
    { id: "results", name: "Wins and losses", many: results.length, row: (i: number) => <Result key={results[i].mint} one={results[i]} at={i} /> },
    { id: "money", name: "SOL sent", many: money.length, row: (i: number) => <Money key={i} edge={money[i]} me={address} at={i} now={now} /> },
    { id: "all", name: "Transactions", many: signatures.length, row: (i: number) => <Signature key={signatures[i].signature} one={signatures[i]} at={i} now={now} /> },
  ];
  // What a coin or a program holds is an accident. What happens to it is what counts.
  if (data.kind === "mint" || data.kind === "program") all.unshift(all.pop()!);
  return all.filter(({ many }) => many > 0);
}

const asTx = ({ sig, mint, symbol, at, buy, sol: paid, usd, origin, masked, maskKind }: ExplorerAddressTrade, signer: string) => ({ sig, slot: null, at, ok: true, status: "ok" as const, kind: buy ? ("buy" as const) : ("sell" as const), signer, mint, symbol, sol: paid, usd, origin, masked, maskKind, units: null, fee: null });
const ago = (at: number | null, now: number) => (at ? (now - at < 2_000 ? "now" : age((now - at) / 1000)) : "");

/** One of its coins, and the account that it lies in. */
const Coin = ({ coin, at }: { coin: ExplorerNvmeToken; at: number }) => (
  <Row at={at}>
    <Link href={`/explorer/address/${coin.mint}`} prefetch={false} className={LINE}>
      <Face mint={coin.mint} className="size-10 rounded-[9px]" />
      <span className="min-w-0 flex-1 truncate font-semibold">{coinName(coin) ?? "SOL"}</span>
      <span className={`${CODE} w-[178px] max-md:hidden`}>{short(coin.pubkey, 8)}</span>
      <span className="w-[130px] text-right tabular-nums text-white/75">{amount(coin.uiAmount)}</span>
      <span className="figures w-[96px] text-right text-[19px]">{coin.valueUsd === null ? "" : dollars(coin.valueUsd)}</span>
    </Link>
  </Row>
);

/** What it paid for a coin, what it got for it, and what is left of that. */
const Result = ({ one, at }: { one: ExplorerAddressPosition; at: number }) => {
  const given = one.received > 0 || !one.buys;
  return (
    <Row at={at}>
      <Link href={`/explorer/address/${one.mint}`} prefetch={false} className={LINE}>
        <Face mint={one.mint} className="size-10 rounded-[9px]" />
        <span className="min-w-0 flex-1 truncate font-semibold">{coinName(one) ?? "SOL"}</span>
        <span className="w-[170px] tabular-nums text-white/60 max-lg:hidden">{count(one.buys)} bought, {count(one.sells)} sold</span>
        <span className="w-[120px] text-right tabular-nums text-white/75 max-md:hidden">{dollars(one.boughtUsd)} in</span>
        <span className="w-[120px] text-right tabular-nums text-white/75 max-md:hidden">{dollars(one.soldUsd)} out</span>
        {given || one.pnlUsd === null
          ? <span className="w-[120px] text-right text-white/60">{given ? "was sent to it" : ""}</span>
          : <span className={`figures w-[120px] text-right text-[19px] ${one.pnlUsd < 0 ? "text-down" : "text-up"}`}>{one.pnlUsd < 0 ? "-" : "+"}{dollars(Math.abs(one.pnlUsd))}</span>}
      </Link>
    </Row>
  );
};

/** SOL that came from another wallet or went to one. */
const Money = ({ edge, me, at, now }: { edge: ExplorerFundingEdge; me: string; at: number; now: number }) => {
  const came = edge.wallet === me;
  const other = came ? edge.funder : edge.wallet;
  return (
    <Row at={at}>
      <Link href={`/explorer/address/${other}`} prefetch={false} className={LINE}>
        <span className="grid size-10 shrink-0 place-items-center"><SolMark size={28} /></span>
        <span className="min-w-0 flex-1 truncate"><span className={came ? "text-up" : "text-white/75"}>{came ? "Got from" : "Sent to"}</span> <span className="font-mono text-[16px] max-md:hidden">{other}</span><span className="font-mono text-[16px] md:hidden">{short(other, 4)}</span></span>
        {edge.slot && <span className={`${CODE} max-lg:hidden`}>{count(edge.slot)}</span>}
        <span className="figures min-w-[86px] text-right text-[19px]">{sol(edge.sol)}</span>
        <span className="w-11 text-right tabular-nums text-white/60 max-sm:hidden">{ago(edge.at, now)}</span>
      </Link>
    </Row>
  );
};

/** One transaction by its signature, its block, and how it ended as far as our own SVM ran it. */
const Signature = ({ one, at, now }: { one: ExplorerNvmeSignature; at: number; now: number }) => (
  <Row at={at}>
    <Link href={`/explorer/tx/${one.signature}`} prefetch={false} className={LINE}>
      <span className="min-w-0 flex-1 truncate font-mono text-[15px] sm:text-[16px]"><span className="max-lg:hidden">{short(one.signature, 22)}</span><span className="lg:hidden">{short(one.signature, 8)}</span></span>
      <span className="w-[130px] tabular-nums text-white/60 max-sm:hidden">{count(one.slot)}</span>
      <span className="flex w-[86px] items-center justify-end gap-1.5">{one.status === "failed" ? <><X size={18} weight="bold" className="text-down" /> Failed</> : one.status === "ok" ? <><Check size={18} weight="bold" className="text-up" /> Passed</> : ""}</span>
      <span className="w-11 text-right tabular-nums text-white/60">{ago(one.blockTime && one.blockTime * 1000, now)}</span>
    </Link>
  </Row>
);
