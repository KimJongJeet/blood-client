"use client";

import Link from "next/link";
import { type CSSProperties, useEffect, useMemo, useState } from "react";
import { ButtonLink } from "@/components/Button";
import { Figures } from "@/components/Figures";
import { SpoofMaskMark, TerminalGlyph } from "@/components/icons/TerminalIcons";
import { Panorama } from "@/components/Panorama";
import { Face } from "@/components/Picture";
import type { ExplorerTxDetailData } from "@/lib/explorer-read";
import { coinName, did, type End, ends, everyone, purpose, since, sol } from "@/lib/explorer-words";
import { Flight } from "@/lib/flight";
import { count } from "@/lib/format";
import { amount, dollars, price } from "@/lib/money";
import { describeTradeOrigin } from "@/lib/trade-origin";
import { ExplorerSearch } from "./ExplorerSearch";
import { Changes, Instructions } from "./Instructions";
import { Facts, Hash, TIME, useRead } from "./Rows";

/** One transaction: a drop as large as it was worth, on its way from the one to the other. */
export function ExplorerTxView({ sig }: { sig: string }) {
  const { data, gone } = useRead<ExplorerTxDetailData>(`/api/explorer/tx/${sig}`);
  const program = data && purpose(data);
  // Something is always sent along when a program is used. That is not what it was for.
  const tx = useMemo(() => (data?.kind === "transfer" && purpose(data) ? { ...data, kind: "other" as const } : data), [data]);
  const [flight] = useState(() => new Flight());
  const [spots, setSpots] = useState<{ frame: CSSProperties; stone: CSSProperties }[]>([]);
  const pair = tx ? ends(tx) : [null, null];
  const [from, to] = pair;

  useEffect(() => {
    flight.built = () => {
      const { width, height, frames, stones } = flight;
      const lay = ({ left, top, wide, high }: (typeof frames)[number]): CSSProperties => ({ left: `${(left / width) * 100}%`, top: `${(top / height) * 100}%`, width: `${(wide / width) * 100}%`, height: `${(high / height) * 100}%` });
      setSpots(frames.map((frame, i) => ({ frame: lay(frame), stone: lay(stones[i]) })));
    };
    flight.stale = true;
  }, [flight]);
  useEffect(() => {
    if (tx) flight.send(tx.usd, tx.status === "failed", from?.kind ?? null, to?.kind ?? null);
    // The two ends only change with the transaction.
  }, [flight, tx]);

  const coin = tx && coinName(tx);
  const when = tx?.at ? since(tx.at) : "";
  const title = !tx ? "Transaction" : `${did(tx)} ${coin ?? (tx.kind === "other" ? (to?.name ?? "a program") : "SOL")}`;
  const lead = gone ?? (!tx ? "One transaction on Solana." : tx.status === "failed" ? `It failed${when && ` ${when}`}, and nothing moved.` : tx.usd ? `Worth ${dollars(tx.usd)}, ${when || "on Solana"}.` : `It went through${when && ` ${when}`}.`);
  const mask = tx && describeTradeOrigin(tx.origin, tx.masked, tx.maskKind);

  return (
    <main className="wrap pt-6 sm:pt-7">
      <div className="relative">
        <Panorama title={title} lead={lead} show={flight} high="lg:min-h-[640px]" pace={30}>
          <ExplorerSearch />
        </Panorama>
        {spots.map((spot, i) => pair[i] && <Tower key={i} end={pair[i]} word={i ? "To" : "From"} {...spot} />)}
      </div>

      {!gone && <Figures items={tx ? figures(tx, coin) : ["worth", "SOL", "coins", "a coin"].map((label) => ["…", label])} />}
      {mask?.isMasked && mask.masked && (
        <section className="card mt-5 flex items-center gap-5 p-5 text-[18px] leading-[1.45] sm:gap-7 sm:p-8 sm:text-[21px]">
          <SpoofMaskMark size={56} className="shrink-0" />
          <p>
            It pretends to come from <Glyph code={mask.masked.code} /> <b>{mask.masked.name}</b>, but {mask.real.id === "custom-bot" ? <b>a private bot</b> : <><Glyph code={mask.real.code} /> <b>{mask.real.name}</b></>} made it.
          </p>
        </section>
      )}
      <Facts
        items={[
          ["Signature", <Hash key="s" value={sig} />],
          ["Block", tx?.slot && <Link href={`/explorer/block/${tx.slot}`} prefetch={false} className="transition-colors hover:text-accent">{count(tx.slot)}</Link>],
          ["Time", tx?.at && new Date(tx.at).toLocaleString("en-US", TIME)],
          ["Signed by", tx?.signer && <Hash value={tx.signer} href={`/explorer/address/${tx.signer}`} />],
          ["Funded by", tx?.funder && tx.funder !== tx.signer && <Hash value={tx.funder} href={`/explorer/address/${tx.funder}`} note={tx.funderLabel} />],
          ["Made with", mask && !mask.isMasked && <span className="inline-flex items-center gap-2"><Glyph code={mask.real.code} /> {mask.real.name}</span>],
          ["Program", program && <Hash value={program} href={`/explorer/address/${program}`} />],
          ["Fee", tx?.fee && `${sol(tx.fee / 1e9)} SOL`],
          ["Compute units", tx?.units && count(tx.units)],
          ["Checked by", tx?.execVerified && "Our own SVM, which ran it"],
          ["Error", tx?.err && <span className="break-all font-mono text-[16px] text-down">{tx.err}</span>],
        ]}
      />
      {tx && tx.instructions.length > 0 && <Instructions all={tx.instructions} kind={tx.kind} mint={tx.mint} after={<ButtonLink look="quiet" href={`/trace/${sig}`}>Run it again</ButtonLink>} />}
      {tx && tx.solChanges.length + tx.tokenChanges.length > 0 && <Changes all={[...tx.solChanges, ...tx.tokenChanges]} />}
      {tx && tx.instructions.length > 0 && (
        <section className="card mt-5 p-5 sm:p-8">
          <h2 className="font-display text-[28px] leading-[1.13]">Accounts</h2>
          <ul className="mt-4 grid gap-x-12 text-[16px] lg:grid-cols-2">
            {everyone(tx).map(({ address, signs, program: name }) => (
              <li key={address} className="flex min-h-[60px] flex-col justify-center border-b border-white/10 py-1.5">
                <Hash value={address} href={`/explorer/address/${address}`} />
                {(signs || name) && <span className="-mt-1 text-white/60">{signs ? "Signer" : name}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {tx && tx.logs.length > 0 && (
        <section className="card mt-5 p-5 sm:p-8">
          <h2 className="font-display text-[28px] leading-[1.13]">Logs</h2>
          <pre className="mt-4 max-h-[560px] overflow-auto whitespace-pre-wrap break-all font-mono text-[15px] leading-[1.65] text-white/80">{tx.logs.join("\n")}</pre>
        </section>
      )}
    </main>
  );
}

/** What is known of its size, up to four numbers. */
function figures(tx: ExplorerTxDetailData, coin: string | null): [string, string][] {
  const trade = tx.kind === "buy" || tx.kind === "sell";
  const all: [string | null, string][] = [
    [tx.usd ? dollars(tx.usd) : null, "worth"],
    [tx.sol && (trade || (!coin && tx.kind !== "other")) ? sol(tx.sol) : null, tx.kind === "buy" ? "SOL paid" : tx.kind === "sell" ? "SOL received" : "SOL sent"],
    [coin && tx.tokens ? amount(tx.tokens) : null, coin ?? ""],
    [trade && tx.priceUsd ? price(tx.priceUsd) : null, "a coin"],
    [tx.fee ? sol(tx.fee / 1e9) : null, "SOL fee"],
  ];
  return all.filter((one): one is [string, string] => one[0] !== null).slice(0, 4);
}

const Glyph = ({ code }: { code: number }) => <TerminalGlyph code={code} size={22} className="inline-block align-[-4px]" />;

/** Who stands behind a tower: its picture in the frame, its name on the stone. */
const Tower = ({ end, word, frame, stone }: { end: End; word: string; frame: CSSProperties; stone: CSSProperties }) => (
  <Link href={end.href} prefetch={false} aria-label={`${word} ${end.name}`} className="group">
    <span className="absolute" style={frame}>{end.mint && <Face mint={end.mint} className="size-full" />}</span>
    <span className="absolute flex flex-col items-center justify-center text-[15px] leading-[1.25] sm:text-[17px]" style={stone}>
      <span className="text-white/65">{word}</span>
      <span className="max-w-full truncate px-1 font-semibold transition-colors group-hover:text-accent sm:text-[19px]">{end.name}</span>
    </span>
  </Link>
);
