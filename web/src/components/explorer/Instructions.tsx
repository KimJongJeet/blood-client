import Link from "next/link";
import type { ReactNode } from "react";
import { SolMark, VenueMark } from "@/components/icons/BrandIcons";
import { Face } from "@/components/Picture";
import { Pixels } from "@/components/Pixels";
import { DROP } from "@/lib/art";
import { type ExplorerBalanceDelta, type ExplorerInstructionSummary, type ExplorerTxSummary, programLabel } from "@/lib/explorer-read";
import { sol, stumble, told } from "@/lib/explorer-words";
import { short } from "@/lib/format";
import { amount } from "@/lib/money";
import { resolveVenueMeta } from "@/lib/venue-meta";
import { useFirst } from "./Rows";

/** Everything that a transaction did, one instruction after the other: in plain words, by its program, and with its accounts. */
export const Instructions = ({ all, kind, mint, err, after }: { all: ExplorerInstructionSummary[]; kind: ExplorerTxSummary["kind"]; mint: string | null; err: string | null; after?: ReactNode }) => (
  <section className="card mt-4 px-5 pb-1.5 pt-4">
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <h2 className="font-display text-[20px] leading-[1.13]">{err ? "What it tried" : "What it did"}</h2>
      {after}
    </div>
    <ol className="mt-2 divide-y divide-white/[0.08] text-[15px]">
      {all.map((one, i) => {
        const said = told(one, kind);
        const name = programLabel(one.program) ?? one.programName;
        const venue = name && resolveVenueMeta(name).id !== "solana";
        return (
          <li key={i} className="flex gap-3 py-2">
            <span className="grid size-7 shrink-0 place-items-center">
              {venue ? <VenueMark venue={name} size={24} /> : /SOL/.test(said) ? <SolMark size={20} /> : /coin/i.test(said) && mint ? <Face mint={mint} className="size-7 rounded-[7px]" /> : <Pixels art={DROP} className="h-6" />}
            </span>
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-0.5 pt-[3px]">
                <span className="font-semibold">{said}{stumble(err) === i && <span className="ml-3 text-down">Failed here</span>}</span>
                <span className="text-white/60">
                  <Link href={`/explorer/address/${one.program}`} prefetch={false} title={one.program} className="transition-colors hover:text-accent">{name ?? <span className="font-mono text-[14px]">{short(one.program, 6)}</span>}</Link>
                  {one.type && <span className="ml-2.5 font-mono text-[14px]">{one.type}</span>}
                </span>
              </p>
              <With accounts={one.accounts} />
            </div>
          </li>
        );
      })}
    </ol>
  </section>
);

/** The accounts that an instruction works with. */
function With({ accounts }: { accounts: string[] }) {
  const { shown, left, open } = useFirst(accounts);
  return (
    <p className="mt-0.5 flex flex-wrap items-baseline gap-x-4 gap-y-0.5 font-mono text-[14px] text-white/55">
      {shown.map((account, i) => <Link key={i} href={`/explorer/address/${account}`} prefetch={false} title={account} className="transition-colors hover:text-accent">{short(account, 5)}</Link>)}
      {left > 0 && <button type="button" onClick={open} className="font-sans text-[14px] font-semibold text-accent transition-colors hover:text-white">{left} more</button>}
    </p>
  );
}

/** Who has more or less of what afterwards. */
export const Changes = ({ all, names }: { all: ExplorerBalanceDelta[]; names: Record<string, string> }) => (
  <section className="card mt-4 px-5 pb-1.5 pt-4">
    <h2 className="font-display text-[20px] leading-[1.13]">What changed</h2>
    <ul className="mt-2 divide-y divide-white/[0.08] text-[15px]">
      {all.map((one, i) => {
        const [who, unit] = [one.owner ?? one.account, one.mint ? (one.symbol ?? names[one.mint] ?? short(one.mint, 4)) : "SOL"];
        const say = (n: number) => (unit === "SOL" || unit === "WSOL" ? sol(Math.abs(n)) : amount(Math.abs(n)));
        const whole = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 4 });
        return (
          <li key={i} className="flex min-h-[44px] flex-wrap items-center gap-x-6 gap-y-1 py-1.5">
            <Link href={`/explorer/address/${who}`} prefetch={false} title={who} className="min-w-0 flex-1 truncate font-mono text-[14px] transition-colors hover:text-accent"><span className="sm:hidden">{short(who, 5)}</span><span className="max-sm:hidden">{short(who, 8)}</span></Link>
            <span className="tabular-nums text-white/60 max-sm:hidden">{whole(one.before)} to {whole(one.after)}</span>
            <span className={`min-w-[130px] text-right font-semibold tabular-nums ${one.delta > 0 ? "text-up" : "text-down"}`}>{one.delta > 0 ? "+" : "-"}{say(one.delta)} {unit}</span>
          </li>
        );
      })}
    </ul>
  </section>
);
