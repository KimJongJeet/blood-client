"use client";

import { type ReactNode, useMemo, useState } from "react";
import { SolMark } from "@/components/icons/BrandIcons";
import { TerminalOriginMark } from "@/components/icons/TerminalIcons";
import { Face } from "@/components/Picture";
import type { ExplorerAddressData, ExplorerAddressPosition, ExplorerAddressTrade, ExplorerFundingEdge, ExplorerNvmeToken } from "@/lib/explorer-read";
import { coinName, sol, worth } from "@/lib/explorer-words";
import { count, short } from "@/lib/format";
import { age, amount, dollars, percent, price } from "@/lib/money";
import { Moves } from "./Moves";
import { type Column, More, Table } from "./Rows";

const ROWS = 15;
const NAME = "min-w-0 flex-1";
const CODE = "font-mono text-[14px] text-white/60";

type Tab = { id: string; name: string; many: number; list: (many: number) => ReactNode };

/** What an address did and what it has, one list at a time. Its transactions come first, and they are there from the start. */
export function AddressLists({ address, data }: { address: string; data: ExplorerAddressData | null }) {
  const [chosen, choose] = useState("all");
  const [many, setMany] = useState(ROWS);
  const [failed, setFailed] = useState(false);
  const tabs = useMemo(() => (data ? tabsOf(data, Date.now()) : []), [data]);
  const tab = tabs.find(({ id }) => id === chosen);

  return (
    <section className="card mt-4 overflow-hidden">
      <div role="tablist" aria-label="What to show" className="flex gap-x-6 overflow-x-auto border-b border-white/10 px-5 [scrollbar-width:none]">
        {[{ id: "all", name: "Transactions", many: 0 }, ...tabs].map(({ id, name, many }) => (
          <button key={id} type="button" role="tab" aria-selected={chosen === id} onClick={() => { choose(id); setMany(ROWS); }} className={`relative flex h-[50px] shrink-0 items-center gap-1.5 whitespace-nowrap text-[16px] font-semibold transition-colors ${chosen === id ? "text-white" : "text-white/60 hover:text-white"}`}>
            {name}
            {many > 0 && <span className="text-[14px] font-normal tabular-nums text-white/50">{count(many)}</span>}
            {chosen === id && <span className="absolute inset-x-0 bottom-0 h-[3px] rounded-t-full bg-blood" />}
          </button>
        ))}
        {!tab && data && data.kind !== "wallet" && (
          <button type="button" role="switch" aria-checked={failed} onClick={() => setFailed(!failed)} className="group ml-auto flex h-[50px] shrink-0 items-center gap-2.5 whitespace-nowrap text-[14px] text-white/60 transition-colors hover:text-white">
            Failed ones
            <span aria-hidden className={`relative h-[18px] w-8 rounded-full transition-colors ${failed ? "bg-blood" : "bg-white/20 group-hover:bg-white/30"}`}><span className={`absolute left-[3px] top-[3px] size-3 rounded-full bg-white transition-transform ${failed ? "translate-x-3.5" : ""}`} /></span>
          </button>
        )}
      </div>
      <div hidden={!!tab} className="px-5"><Moves address={address} data={data} failed={failed} /></div>
      {tab && (
        <div key={tab.id} className="px-5 pb-1">
          {tab.list(many)}
          {tab.many > many && <More left={tab.many - many} open={() => setMany(tab.many)} className="my-2.5" />}
        </div>
      )}
    </section>
  );
}

const ago = (at: number | null, now: number) => (at ? (now - at < 2_000 ? "now" : age((now - at) / 1000)) : "");
const at = (address: string) => `/explorer/address/${address}`;

function Named({ mint, symbol, children }: { mint: string; symbol: string | null; children?: ReactNode }) {
  return <span className="flex items-center gap-2.5"><Face mint={mint} className="size-7 rounded-[7px]" /><span className="min-w-0 truncate">{children}<span className="font-semibold">{coinName({ mint, symbol }) ?? "SOL"}</span></span></span>;
}

function tabsOf(data: ExplorerAddressData, now: number): Tab[] {
  const { address, trades, positions, fundingChain, fundedChildren } = data;
  const coins = [...(data.nvmeTokens ?? [])].sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
  const money = [...fundingChain.slice(0, 1), ...fundedChildren].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const results = positions.filter(({ buys, sells }) => buys + sells > 0);
  const all = worth(data);
  return [
    { id: "coins", name: "Coins", many: coins.length, list: (many: number) => <Table columns={coinsOf(all)} rows={coins.slice(0, many)} id={({ pubkey }) => pubkey} to={({ mint }) => at(mint)} /> },
    { id: "trades", name: "Trades", many: trades.length, list: (many: number) => <Table columns={tradesOf(now)} rows={trades.slice(0, many)} id={({ sig }, i) => `${sig} ${i}`} to={({ sig }) => `/explorer/tx/${sig}`} /> },
    { id: "results", name: "Wins and losses", many: results.length, list: (many: number) => <Table columns={RESULTS} rows={results.slice(0, many)} id={({ mint }) => mint} to={({ mint }) => at(mint)} /> },
    { id: "money", name: "SOL sent", many: money.length, list: (many: number) => <Table columns={moneyOf(address, now)} rows={money.slice(0, many)} id={(one, i) => `${one.wallet} ${i}`} to={({ wallet, funder }) => at(wallet === address ? funder : wallet)} /> },
  ].filter(({ many }) => many > 0);
}

/** Its coins, what each costs and is worth, and the account that it lies in. */
const coinsOf = (all: number): Column<ExplorerNvmeToken>[] => [
  ["Coin", NAME, (one) => <Named {...one} />],
  ["Price", "w-[96px] text-right text-white/75 max-md:hidden", ({ priceUsd }) => (priceUsd === null ? "" : price(priceUsd))],
  ["Amount", "w-[170px] truncate text-right text-white/85 max-sm:w-[96px]", ({ uiAmount }) => <><span className="max-sm:hidden">{uiAmount.toLocaleString("en-US", { maximumFractionDigits: 4 })}</span><span className="sm:hidden">{amount(uiAmount)}</span></>],
  ["Worth", "w-[84px] text-right font-semibold", ({ valueUsd }) => (valueUsd === null ? "" : dollars(valueUsd))],
  ["Share", "w-[60px] text-right text-white/60 max-md:hidden", ({ valueUsd }) => (valueUsd && all ? percent((valueUsd / all) * 100, false) : "")],
  ["Account", `${CODE} w-[136px] text-right max-lg:hidden`, ({ pubkey }) => short(pubkey, 6)],
];

const tradesOf = (now: number): Column<ExplorerAddressTrade>[] => [
  ["Trade", NAME, ({ buy, mint, symbol }) => <Named mint={mint} symbol={symbol}><span className={buy ? "text-up" : "text-down"}>{buy ? "Bought" : "Sold"}</span> </Named>],
  ["Amount", "w-[96px] text-right text-white/85 max-sm:hidden", ({ tokens }) => amount(tokens)],
  ["Price", "w-[96px] text-right text-white/75 max-lg:hidden", ({ priceUsd }) => price(priceUsd)],
  ["SOL", "w-[80px] text-right text-white/85 max-md:hidden", (one) => sol(one.sol)],
  ["Worth", "w-[84px] text-right font-semibold", ({ usd }) => dollars(usd)],
  ["Made with", "flex w-[76px] justify-end max-md:hidden", ({ origin, masked, maskKind }) => <TerminalOriginMark origin={origin} masked={masked} maskKind={maskKind} size={18} disableTooltip />],
  ["Signature", `${CODE} w-[112px] max-lg:hidden`, ({ sig }) => short(sig, 5)],
  ["Age", "w-9 text-right text-white/60", (one) => ago(one.at, now)],
];

/** What it paid for a coin, what it got for it, and what is left of that. */
const RESULTS: Column<ExplorerAddressPosition>[] = [
  ["Coin", NAME, (one) => <Named {...one} />],
  ["Bought", "w-[132px] text-right text-white/85 max-sm:hidden", ({ buys, boughtUsd }) => <>{dollars(boughtUsd)} <span className="text-white/50">in {count(buys)}</span></>],
  ["Sold", "w-[132px] text-right text-white/85 max-sm:hidden", ({ sells, soldUsd }) => <>{dollars(soldUsd)} <span className="text-white/50">in {count(sells)}</span></>],
  ["Still has", "w-[84px] text-right text-white/75 max-md:hidden", ({ worthUsd }) => (worthUsd ? dollars(worthUsd) : "")],
  ["Result", "w-[112px] text-right font-semibold", ({ received, buys, pnlUsd }) => (received > 0 || !buys ? <span className="font-normal text-white/60">Was sent to it</span> : pnlUsd === null ? "" : <span className={pnlUsd < 0 ? "text-down" : "text-up"}>{pnlUsd < 0 ? "-" : "+"}{dollars(Math.abs(pnlUsd))}</span>)],
];

/** SOL that came from another wallet or went to one. */
const moneyOf = (me: string, now: number): Column<ExplorerFundingEdge>[] => [
  ["Who", NAME, ({ wallet, funder }) => {
    const came = wallet === me;
    const other = came ? funder : wallet;
    return <span className="flex items-center gap-2.5"><span className="grid size-7 shrink-0 place-items-center"><SolMark size={20} /></span><span className="min-w-0 truncate"><span className={came ? "text-up" : "text-white/75"}>{came ? "Got from" : "Sent to"}</span> <span className="font-mono text-[14px] max-md:hidden">{other}</span><span className="font-mono text-[14px] md:hidden">{short(other, 4)}</span></span></span>;
  }],
  ["Block", "w-[100px] text-[14px] text-white/60 max-lg:hidden", ({ slot }) => (slot ? count(slot) : "")],
  ["SOL", "w-[84px] text-right font-semibold", (one) => sol(one.sol)],
  ["Age", "w-9 text-right text-white/60 max-sm:hidden", (one) => ago(one.at, now)],
];
