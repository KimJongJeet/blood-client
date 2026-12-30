"use client";

import { useEffect, useState } from "react";
import { ask } from "./ask";
import { createStore } from "./store";
import { SOL_MINT, type Token, USDC_MINT } from "./token";

/** The two tokens a page starts with, before any list has come. */
export const SOL_TOKEN: Token = {
  mint: SOL_MINT,
  symbol: "SOL",
  name: "Solana",
  image: `/api/coin-image/${SOL_MINT}`,
  decimals: 9,
  newer: false,
  price: null,
};
export const USDC_TOKEN: Token = {
  mint: USDC_MINT,
  symbol: "USDC",
  name: "USD Coin",
  image: `/api/coin-image/${USDC_MINT}`,
  decimals: 6,
  newer: false,
  price: null,
};

const common = createStore<{ tokens: Token[] }>({ tokens: [SOL_TOKEN, USDC_TOKEN] });
let asked = 0;

/** Nobody calls it "Wrapped SOL" here: it is wrapped and unwrapped on the way. */
const plain = (token: Token): Token => (token.mint === SOL_MINT ? { ...token, name: "Solana" } : token);

async function read() {
  if (Date.now() - asked < 20_000 || document.hidden) return;
  asked = Date.now();
  try {
    const { tokens } = await ask<{ tokens: Token[] }>("/api/tokens");
    if (tokens.length) common.set({ tokens: tokens.map(plain) });
  } catch {
    asked = 0;
  }
}

/** The tokens everybody finds without searching, with prices that stay fresh. */
export function useCommon(): Token[] {
  useEffect(() => {
    void read();
    const timer = setInterval(read, 30_000);
    return () => clearInterval(timer);
  }, []);
  return common.use().tokens;
}

/** One token by its address, or null if there is none. */
export const findToken = async (mint: string): Promise<Token | null> => {
  const here = common.get().tokens.find((one) => one.mint === mint);
  return here ?? (await ask<{ token: Token }>(`/api/tokens/${mint}`).then(({ token }) => token, () => null));
};

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Searches Blood SVM and Blood State NVMe via `/api/tokens/search`, once the visitor stops typing. */
export function useSearch(text: string): { found: Token[]; busy: boolean } {
  const query = text.trim();
  const [answer, setAnswer] = useState<{ query: string; found: Token[] }>({ query: "", found: [] });
  useEffect(() => {
    if (!query) return;
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      const local = ADDRESS.test(query) ? common.get().tokens.find((one) => one.mint === query) : undefined;
      let found: Token[] = [];
      if (local) {
        found = [plain(local)];
      } else {
        const res = await ask<{ tokens?: Token[] }>(`/api/tokens/search?q=${encodeURIComponent(query)}`, { signal: stop.signal }).catch(() => null);
        found = Array.isArray(res?.tokens) ? res.tokens.slice(0, 20).map(plain) : [];
      }
      if (!stop.signal.aborted) setAnswer({ query, found });
    }, 280);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [query]);
  return query && answer.query === query ? { found: answer.found, busy: false } : { found: [], busy: query !== "" };
}
