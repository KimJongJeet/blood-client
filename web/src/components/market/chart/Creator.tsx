import { useEffect, useRef, useState } from "react";
import { type Own, ownTrades } from "@/lib/candles";
import { useTrades } from "@/lib/trades";
import type { Drawing } from "./draw";

/** Milliseconds between two questions for the creator's trades. What happens in between is on the list of all trades. */
const EVERY = 30_000;

/** Puts what the creator bought and sold on the chart. It shows nothing itself. */
export function Creator({ drawing, mint, maker }: { drawing: Drawing; mint: string; maker: string }) {
  const { trades } = useTrades(mint);
  const [known, setKnown] = useState<Own[]>([]);

  useEffect(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    let had: Own[] = [];
    const round = async () => {
      if (!document.hidden) had = await ownTrades(mint, maker, had).catch(() => had);
      if (gone) return;
      setKnown(had);
      timer = setTimeout(round, EVERY);
    };
    void round();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [mint, maker]);

  const all = new Map(known.map((one) => [one.id, one]));
  for (const { id, at, buy, usd, trader } of trades ?? []) if (trader === maker) all.set(id, { id, at, buy, usd });
  // The list is a new one every time. Its length says whether something came.
  const own = useRef<Own[]>([]);
  own.current = [...all.values()];
  useEffect(() => drawing.made(own.current), [drawing, all.size]);
  return null;
}
