"use client";

import { useEffect, useState } from "react";
import type { Bank } from "@/lib/bank-types";

const EVERY = 10_000;

/** The bank, asked for every ten seconds while somebody looks at it. Null until the first answer. */
export function useBank(): Bank | null {
  const [bank, setBank] = useState<Bank | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asked = 0;
    let gone = false;
    const read = async () => {
      clearTimeout(timer);
      timer = setTimeout(read, EVERY);
      if (document.hidden && asked) return;
      asked = Date.now();
      try {
        const answer = await fetch("/api/bank");
        if (!answer.ok) return;
        const next = (await answer.json()) as Bank;
        // A server that has just started knows less than this page already does.
        if (!gone) setBank((now) => (now && next.at < now.at ? now : next));
      } catch {
        // The next round asks again.
      }
    };
    const back = () => {
      if (!document.hidden && Date.now() - asked > EVERY) void read();
    };
    void read();
    document.addEventListener("visibilitychange", back);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
    };
  }, []);

  return bank;
}
