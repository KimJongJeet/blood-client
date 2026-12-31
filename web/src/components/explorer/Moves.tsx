"use client";

import { useMemo, useState } from "react";
import { SolMark } from "@/components/icons/BrandIcons";
import { Face } from "@/components/Picture";
import { Pixels } from "@/components/Pixels";
import { DROP } from "@/lib/art";
import { type Move, type Moves as Page, movesBefore, say } from "@/lib/explorer-moves";
import type { ExplorerAddressData } from "@/lib/explorer-read";
import { coinName, sol } from "@/lib/explorer-words";
import { count, short } from "@/lib/format";
import { age, amount } from "@/lib/money";
import { type Column, More, Table, TIME, useRead } from "./Rows";

const [FIRST, STEP] = [15, 25];
const NONE: Page = { moves: [], failed: true, next: null, since: null, names: {} };

const ago = (at: number | null, now: number) => (at ? (now - at < 2_000 ? "now" : age((now - at) / 1000)) : "");
const signed = (n: number, written: string) => <span className={n > 0 ? "text-up" : "text-white/85"}>{n > 0 ? "+" : ""}{written}</span>;
const verb = ({ did, status }: Move) => (status === "failed" || did === "sold" ? "text-down" : did === "bought" || did === "got" ? "text-up" : did === "launched" ? "text-[#ffd0a8]" : "text-white/75");

/** Everything that an address was part of, the newest first: what it did, with whom, and what it had more or less afterwards. */
export const Moves = (props: Props) => <List key={String(props.failed)} {...props} />;

type Props = { address: string; data: ExplorerAddressData | null; /** With those that failed. A wallet's are always there. */ failed: boolean };

function List({ address, data, failed }: Props) {
  const path = `/api/explorer/address/${address}/transactions?${failed ? "failed=1&" : ""}`;
  const { data: first, gone } = useRead<Page>(path);
  const [behind, setBehind] = useState<Page[]>([]);
  const [many, setMany] = useState(FIRST);
  const [busy, setBusy] = useState(false);
  const last = behind.at(-1) ?? first ?? NONE;
  const { all, names } = useMemo(() => {
    const pages = first ? [first, ...behind] : [];
    const seen = new Map(pages.flatMap(({ moves }) => moves).map((one) => [one.sig, one]));
    // Our engine has watched for longer than our blocks go back.
    const before = data && !last.next ? movesBefore(data, last.since) : [];
    const known = Object.fromEntries([...(data?.trades ?? []), ...(data?.nvmeTokens ?? [])].flatMap(({ mint, symbol }) => (symbol ? [[mint, symbol]] : [])));
    return { all: [...seen.values(), ...before], names: Object.assign(known, ...pages.map((page) => page.names)) as Record<string, string> };
  }, [first, behind, last, data]);

  const more = async () => {
    setMany(many + STEP);
    if (!last.next || all.length >= many + STEP) return;
    setBusy(true);
    const page = await fetch(`${path}before=${last.next}`).then((answer) => (answer.ok ? (answer.json() as Promise<Page>) : null), () => null);
    if (page) setBehind((had) => [...had, page]);
    setBusy(false);
  };

  if (!first) return <p className="flex min-h-[320px] items-center justify-center text-[15px] text-white/55">{gone ?? ""}</p>;
  const shown = all.slice(0, many);
  return (
    <>
      {shown.length > 0 && <Table columns={columnsOf(names, Date.now(), shown.every(({ by }) => by))} rows={shown} id={(one, i) => one.sig || `${one.at} ${i}`} to={(one) => (one.sig ? `/explorer/tx/${one.sig}` : `/explorer/address/${one.other}`)} />}
      <div className="flex min-h-[60px] flex-wrap items-center gap-x-5 gap-y-2 py-2.5 text-[15px] text-white/55">
        {(all.length > many || last.next) && <More open={() => void more()} busy={busy} />}
        {!last.next && last.since && all.length <= many && <span>{shown.length ? "" : "No transactions yet. "}Our blocks begin on {new Date(last.since).toLocaleString("en-US", TIME)}.</span>}
      </div>
    </>
  );
}

function columnsOf(names: Record<string, string>, now: number, others: boolean): Column<Move>[] {
  const what = (one: Move) => {
    const [did, name, more] = say(one, names);
    const rest = more || (one.by && !others ? `by ${names[one.by] ?? short(one.by, 4)}` : "");
    return (
      <span className="flex items-center gap-2.5">
        {one.mint ? <Face mint={one.mint} className="size-7 rounded-[7px]" /> : <span className="grid size-7 shrink-0 place-items-center">{name === "SOL" ? <SolMark size={20} /> : <Pixels art={DROP} className="h-6 w-6" />}</span>}
        <span className="min-w-0">
          <span className="block truncate"><span className={verb(one)}>{did}</span> {name && <span className="font-semibold">{name}</span>} <span className="text-white/60">{rest}</span></span>
          <span className="block text-[14px] leading-tight text-white/55 sm:hidden">{ago(one.at, now)}{one.sig && <span className="font-mono"> {short(one.sig, 4)}</span>}</span>
        </span>
      </span>
    );
  };
  const coins = ({ coins: [first, second] }: Move, both = true) => (
    <>
      {first && signed(first.amount, `${amount(first.amount)} ${coinName({ mint: first.mint, symbol: names[first.mint] ?? null }) ?? ""}`)}
      {both && second && <span className="block text-[14px] leading-tight">{signed(second.amount, `${amount(second.amount)} ${coinName({ mint: second.mint, symbol: names[second.mint] ?? null }) ?? ""}`)}</span>}
    </>
  );
  const all: (Column<Move> | false)[] = [
    ["What happened", "min-w-0 flex-1", what],
    others && ["Wallet", "w-[96px] font-mono text-[14px] text-white/60 max-md:hidden", ({ by }) => (by ? (names[by] ?? short(by, 4)) : "")],
    ["Coins", "w-[176px] truncate text-right leading-tight max-sm:hidden", (one) => coins(one)],
    ["SOL", "w-[92px] text-right font-semibold leading-tight max-sm:w-auto", (one) => <>{one.sol !== 0 && signed(one.sol, sol(one.sol))}{one.sol !== 0 && <span className="font-normal text-white/60 sm:hidden"> SOL</span>}{one.coins.length > 0 && <span className="block text-[14px] font-normal sm:hidden">{coins(one, false)}</span>}</>],
    !others && ["Fee", "w-[84px] text-right text-[14px] text-white/55 max-xl:hidden", ({ fee }) => (fee ? sol(fee) : "")],
    ["Program", "w-[126px] truncate text-[14px] text-white/60 max-lg:hidden", ({ program }) => (program ? (names[program] ?? short(program, 4)) : "")],
    ["Block", "w-[92px] text-[14px] text-white/60 max-xl:hidden", ({ slot }) => (slot ? count(slot) : "")],
    ["Signature", "w-[112px] font-mono text-[14px] text-white/60 max-md:hidden", ({ sig }) => (sig ? short(sig, 5) : "")],
    ["Age", "w-9 text-right text-white/60 max-sm:hidden", ({ at }) => ago(at, now)],
  ];
  return all.filter((one) => one !== false);
}
