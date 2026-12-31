"use client";

import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Panorama } from "@/components/Panorama";
import type { ExplorerBlockDetailData } from "@/lib/explorer-read";
import { since } from "@/lib/explorer-words";
import { useFeed } from "@/lib/feed";
import type { Past } from "@/lib/feed-types";
import { clientName } from "@/lib/clients";
import { count, short } from "@/lib/format";
import { Wagon, type Load } from "@/lib/wagon";
import { ExplorerSearch } from "./ExplorerSearch";
import { Facts, Hash, List, Strip, TIME, TxRow, useRead } from "./Rows";

const ROWS = 8;
const LABEL = "figures absolute inset-x-0 bottom-[14px] text-center text-[17px] sm:bottom-[26px] sm:text-[20px]";

/** How many transactions the block beside this one has: from the feed if it just passed, else our own route says it. */
function useLoad(slot: number, past: Past[], due: boolean): Load {
  // What the feed said of it stays, also after it has left the feed.
  const kept = useRef<Past>(undefined);
  const seen = (kept.current ??= past.find((row) => row[0] === slot));
  const [load, setLoad] = useState<Load>(undefined);
  const known = seen !== undefined;
  useEffect(() => {
    if (!due || known || slot < 1) return;
    const stop = new AbortController();
    fetch(`/api/explorer/block/${slot}`, { signal: stop.signal })
      .then(async (answer) => {
        const body = await answer.json();
        setLoad(answer.ok ? ((body as ExplorerBlockDetailData).block.txCount ?? undefined) : body?.skipped ? null : undefined);
      })
      .catch(() => {});
    return () => stop.abort();
  }, [slot, due, known]);
  return seen ? seen[4] : load;
}

/** One block: its wagon as full as it was, between the one before it and the one that came after. */
export function ExplorerBlockView({ slot }: { slot: number }) {
  const { data, gone, skipped } = useRead<ExplorerBlockDetailData>(`/api/explorer/block/${slot}`);
  const { past } = useFeed();
  const [wagon] = useState(() => new Wagon());
  const [spots, setSpots] = useState<React.CSSProperties[]>([]);
  const [many, setMany] = useState(ROWS);
  const done = data !== null || gone !== null;
  const [later, earlier] = [useLoad(slot + 1, past, done), useLoad(slot - 1, past, done)];
  const { block, txs } = data ?? { block: null, txs: [] };
  const seen = past.find((row) => row[0] === slot);
  const here = skipped ? null : (block?.txCount ?? undefined);

  useEffect(() => wagon.load([later, here, earlier]), [wagon, later, here, earlier]);
  useEffect(() => {
    wagon.built = () => {
      const { width, height } = wagon;
      // Only as much of a wagon as can be seen, so that its number stands in the middle of that.
      setSpots(wagon.boxes.map(({ left, top, wide }) => ({ left: `${(Math.max(left, 0) / width) * 100}%`, top: `${(top / height) * 100}%`, right: `${(Math.max(width - left - wide, 0) / width) * 100}%`, bottom: 0 })));
    };
    wagon.stale = true;
  }, [wagon]);

  const lead = skipped ? "Its leader made no block here." : gone ? gone : block ? `Made${block.leader ? ` by ${block.leaderName || short(block.leader, 4)},` : ""} ${since(block.at)}.` : "One block of Solana.";
  // Only an engine that has run a block knows its trades and new coins. Of an older one the chain tells no more than what was in it.
  const known: [number | null, string][] = block ? (block.ran === null ? [[block.txCount, "Transactions"], [block.signatures, "Signatures"]] : [[block.txCount, "Transactions"], [block.swaps, "Trades"], [block.births, "New coins"], [block.lateMs, "Reached us in ms"]]) : [];
  const figures: [string, string][] = block
    ? known.filter((one): one is [number, string] => one[0] !== null).map(([n, label]) => [count(n), label])
    : ["Transactions", "Trades", "New coins", "Reached us in ms"].map((label) => ["…", label]);

  return (
    <main className="wrap pt-6 sm:pt-7">
      <div className="relative">
        <Panorama title={count(slot)} lead={lead} show={wagon} high="lg:min-h-[640px]" pace={30}>
          <ExplorerSearch />
        </Panorama>
        <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[22px]">
        {spots.map((style, i) => {
          const at = slot + 1 - i;
          const Way = i ? CaretRight : CaretLeft;
          return i === 1 ? <p key={i} className="absolute" style={style}><span className={LABEL}>{count(at)}</span></p> : <Link key={i} aria-label={`Block ${count(at)}`} href={`/explorer/block/${at}`} prefetch={false} className="pointer-events-auto absolute text-white/65 transition-colors hover:text-white" style={style}><Way size={26} weight="bold" className="absolute bottom-3 left-1/2 -translate-x-1/2 sm:hidden" /><span className={`max-sm:hidden ${LABEL}`}>{count(at)}</span></Link>;
        })}
        </div>
      </div>

      {!gone && (
        <>
          <Strip items={figures} />
          <Facts
            two
            items={[
              ["Blockhash", block?.hash && <Hash value={block.hash} />, "long"],
              ["Block id", seen && <Hash value={seen[1]} />, "long"],
              ["Leader", block?.leader && <Hash brief value={block.leader} href={`/explorer/address/${block.leader}`} note={block.leaderName} />],
              ["Its client", seen && clientName(seen[2][2])],
              ["Block before it", block?.parent && <Link href={`/explorer/block/${block.parent}`} prefetch={false} className="transition-colors hover:text-accent">{count(block.parent)}</Link>],
              ["Time", block?.at && new Date(block.at).toLocaleString("en-US", TIME)],
              ["Shreds", (seen?.[3] ?? block?.shreds) && count(seen?.[3] ?? block!.shreds!)],
              ["Signatures", block?.ran !== null && (seen?.[5] ?? block?.signatures) && count(seen?.[5] ?? block!.signatures!)],
              ["Run by", block?.ran ? `Our own SVM: ${count(block.ran)} transactions${block.passed !== null ? `, ${count(block.passed)} passed` : ""}${block.execUs ? `, in ${(block.execUs / 1000).toFixed(1)} ms` : ""}` : null, true],
            ]}
          />
          <div className="mt-4">
            <List title="In this block" rows={Math.min(data ? txs.length : ROWS, ROWS)} empty={data && !txs.length && "No trades and no payments."} more={{ left: Math.max(txs.length - many, 0), open: () => setMany(txs.length) }}>
              {txs.slice(0, many).map((tx, i) => <TxRow key={tx.sig} tx={tx} at={i} />)}
            </List>
          </div>
        </>
      )}
    </main>
  );
}
