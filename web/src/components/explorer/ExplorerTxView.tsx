"use client";

import Link from "next/link";
import { type CSSProperties, useEffect, useState } from "react";
import { ButtonLink } from "@/components/Button";
import { Figures } from "@/components/Figures";
import { Fold } from "@/components/Fold";
import { SolMark, VenueMark } from "@/components/icons/BrandIcons";
import { SpoofMaskMark, TerminalGlyph } from "@/components/icons/TerminalIcons";
import { Panorama } from "@/components/Panorama";
import { Face } from "@/components/Picture";
import { Pixels } from "@/components/Pixels";
import { DROP } from "@/lib/art";
import { type ExplorerTxDetailData, programLabel } from "@/lib/explorer-read";
import { coinName, did, type End, ends, purpose, since, sol, type Step, steps } from "@/lib/explorer-words";
import { Flight } from "@/lib/flight";
import { count, short } from "@/lib/format";
import { amount, dollars, price } from "@/lib/money";
import { describeTradeOrigin } from "@/lib/trade-origin";
import { resolveVenueMeta } from "@/lib/venue-meta";
import { ExplorerSearch } from "./ExplorerSearch";
import { Details, List, Name, Row, useRead } from "./Rows";

const TIME: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false };

/** One transaction: a drop as large as it was worth, on its way from the one to the other. */
export function ExplorerTxView({ sig }: { sig: string }) {
  const { data: tx, gone } = useRead<ExplorerTxDetailData>(`/api/explorer/tx/${sig}`);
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
  const done = tx ? steps(tx) : [];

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
      {(!tx || done.length > 0) && !gone && (
        <div className="mt-5">
          <List title="What it did" rows={tx ? done.length : 5} after={tx && <ButtonLink look="quiet" href={`/trace/${sig}`}>Run it again</ButtonLink>}>
            {done.map((step, i) => <StepRow key={i} step={step} at={i} mint={tx?.mint ?? null} />)}
          </List>
        </div>
      )}
      {tx && (
        <Fold name="Details">
          <Details
            items={[
              ["Signature", <Name key="s" value={sig} />],
              ["Block", tx.slot && <Link href={`/explorer/block/${tx.slot}`} prefetch={false} className="hover:text-accent">{count(tx.slot)}</Link>],
              ["Time", tx.at && new Date(tx.at).toLocaleString("en-US", TIME)],
              ["Signed by", tx.signer && <Name value={tx.signer} href={`/explorer/address/${tx.signer}`} />],
              ["Made with", mask && !mask.isMasked && <span className="inline-flex items-center gap-2"><Glyph code={mask.real.code} /> {mask.real.name}</span>],
              ["Program", purpose(tx) && <Name value={purpose(tx)!} href={`/explorer/address/${purpose(tx)}`} />],
              ["Its wallet was funded by", tx.funder && tx.funder !== tx.signer && <Name value={tx.funder} href={`/explorer/address/${tx.funder}`} />],
              ["Accounts", tx.accountCount && count(tx.accountCount)],
              ["Compute units", tx.units && count(tx.units)],
              ["Error", tx.err && <span className="break-all text-down">{tx.err}</span>],
            ]}
          />
          {tx.logs.length > 0 && <pre className="mt-8 max-h-[420px] overflow-auto whitespace-pre-wrap break-all rounded-[11px] bg-black/50 p-5 font-mono text-[15px] leading-[1.6] text-white/75">{tx.logs.join("\n")}</pre>}
        </Fold>
      )}
    </main>
  );
}

/** What is known of its size, up to four numbers. */
function figures(tx: ExplorerTxDetailData, coin: string | null): [string, string][] {
  const trade = tx.kind === "buy" || tx.kind === "sell";
  const paid = tx.sol && (trade || !coin) ? sol(tx.sol) : null;
  const all: [string | null, string][] = [
    [tx.usd ? dollars(tx.usd) : null, "worth"],
    [paid, tx.kind === "buy" ? "SOL paid" : tx.kind === "sell" ? "SOL received" : "SOL sent"],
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

/** One thing that it did, with the picture of what it did it with. */
function StepRow({ step: { said, to, name }, at, mint }: { step: Step; at: number; mint: string | null }) {
  const venue = name && resolveVenueMeta(name).id !== "solana";
  const icon = venue ? <VenueMark venue={name} size={32} /> : /SOL/.test(said) ? <SolMark size={28} /> : /oins/.test(said) && mint ? <Face mint={mint} className="size-10 rounded-[9px]" /> : <Pixels art={DROP} className="h-9" />;
  return (
    <Row at={at}>
      <div className="flex h-[63px] items-center gap-4 text-[17px]">
        <span className="grid w-10 shrink-0 place-items-center">{icon}</span>
        <span className="min-w-0 flex-1 truncate">{said}</span>
        {to && <Link href={`/explorer/address/${to}`} prefetch={false} className="shrink-0 text-white/65 transition-colors hover:text-accent">{name && "to "}{programLabel(to) ?? short(to, 4)}</Link>}
      </div>
    </Row>
  );
}
