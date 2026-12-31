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
  <section className="card mt-5 p-5 sm:p-8">
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <h2 className="font-display text-[28px] leading-[1.13]">{err ? "What it tried" : "What it did"}</h2>
      {after}
    </div>
    <ol className="mt-4 divide-y divide-white/10 text-[17px]">
      {all.map((one, i) => {
        const said = told(one, kind);
        const name = programLabel(one.program) ?? one.programName;
        const venue = name && resolveVenueMeta(name).id !== "solana";
        return (
          <li key={i} className="flex gap-4 py-4">
            <span className="grid size-10 shrink-0 place-items-center">
              {venue ? <VenueMark venue={name} size={32} /> : /SOL/.test(said) ? <SolMark size={28} /> : /coin/i.test(said) && mint ? <Face mint={mint} className="size-10 rounded-[9px]" /> : <Pixels art={DROP} className="h-9" />}
            </span>
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-0.5 pt-1.5">
                <span className="font-semibold">{said}{stumble(err) === i && <span className="ml-3 text-down">Failed here</span>}</span>
                <span className="text-white/65">
                  <Link href={`/explorer/address/${one.program}`} prefetch={false} title={one.program} className="transition-colors hover:text-accent">{name ?? <span className="font-mono text-[16px]">{short(one.program, 6)}</span>}</Link>
                  {one.type && <span className="ml-2.5 font-mono text-[16px]">{one.type}</span>}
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
    <p className="mt-1.5 flex flex-wrap items-baseline gap-x-5 gap-y-1 font-mono text-[15px] text-white/60">
      {shown.map((account, i) => <Link key={i} href={`/explorer/address/${account}`} prefetch={false} title={account} className="transition-colors hover:text-accent">{short(account, 5)}</Link>)}
      {left > 0 && <button type="button" onClick={open} className="font-sans text-[16px] font-semibold text-accent transition-colors hover:text-white">{left} more</button>}
    </p>
  );
}

/** Who has more or less of what afterwards. */
export const Changes = ({ all }: { all: ExplorerBalanceDelta[] }) => (
  <section className="card mt-5 p-5 sm:p-8">
    <h2 className="font-display text-[28px] leading-[1.13]">What changed</h2>
    <ul className="mt-4 divide-y divide-white/10 text-[17px]">
      {all.map((one, i) => {
        const [who, unit] = [one.owner ?? one.account, one.mint ? (one.symbol ?? short(one.mint, 4)) : "SOL"];
        const say = (n: number) => (one.mint ? amount(Math.abs(n)) : sol(Math.abs(n)));
        return (
          <li key={i} className="flex min-h-[63px] flex-wrap items-center gap-x-6 gap-y-1 py-2">
            <Link href={`/explorer/address/${who}`} prefetch={false} title={who} className="min-w-0 flex-1 truncate font-mono text-[16px] transition-colors hover:text-accent"><span className="sm:hidden">{short(who, 5)}</span><span className="max-sm:hidden">{short(who, 8)}</span></Link>
            <span className="tabular-nums text-white/60 max-sm:hidden">{say(one.before)} to {say(one.after)}</span>
            <span className={`figures min-w-[130px] text-right text-[19px] ${one.delta > 0 ? "text-up" : "text-down"}`}>{one.delta > 0 ? "+" : "-"}{say(one.delta)} {unit}</span>
          </li>
        );
      })}
    </ul>
  </section>
);
