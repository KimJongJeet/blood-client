"use client";

import { useEffect, useState } from "react";
import { ask } from "./ask";
import { createStore } from "./store";
import { SOL_MINT, type Token, USDC_MINT } from "./token";

const ICONS = "https://static.datapi.jup.ag/token-icons/";
/** The two tokens a page starts with, before any list has come. */
export const SOL_TOKEN: Token = {
  mint: SOL_MINT,
  symbol: "SOL",
  name: "Solana",
  image: `${ICONS}79a96c7b893fd899512411dd07a8adf6f9e26dd135989f51d46ddb50f0b8bb6c.webp`,
  decimals: 9,
  newer: false,
  price: null,
};
export const USDC_TOKEN: Token = {
  mint: USDC_MINT,
  symbol: "USDC",
  name: "USD Coin",
  image: `${ICONS}6c4e5669d2a438653105399865445682e4a6cb51e19e1e61dc97578cd27bb9b2.webp`,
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

/** What Jupiter finds for a name, a symbol or an address. Asked from the browser, once the visitor stops typing. */
export function useSearch(text: string): { found: Token[]; busy: boolean } {
  const query = text.trim();
  const [answer, setAnswer] = useState<{ query: string; found: Token[] }>({ query: "", found: [] });
  useEffect(() => {
    if (!query) return;
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      let found: Token[] = [];
      if (ADDRESS.test(query)) {
        const token = await findToken(query);
        found = token ? [token] : [];
      } else {
        const listed = await ask<Listed[]>(`https://lite-api.jup.ag/tokens/v2/search?query=${encodeURIComponent(query)}`, { signal: stop.signal }).catch(() => []);
        found = listed.slice(0, 20).map((one) => plain({ mint: one.id, symbol: one.symbol.slice(0, 14), name: one.name.slice(0, 40), image: one.icon?.startsWith("https://") ? one.icon : null, decimals: one.decimals, newer: one.tokenProgram.startsWith("Tokenz"), price: one.usdPrice ?? null }));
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

interface Listed {
  id: string;
  name: string;
  symbol: string;
  icon?: string | null;
  decimals: number;
  tokenProgram: string;
  usdPrice?: number | null;
}
