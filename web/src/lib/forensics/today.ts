import { isAddress, list, number, record, whole } from "../market-read.ts";
import type { Books, Bought, Move, Trader } from "./books.ts";

// Until the engine has its page about bundles: the same books out of its older pages. They know the signature of every trade,
// so whoever bought in one transaction is found. A bundle of several transactions is not, and nobody knows whom else a funder paid.

type Trade = { signature: string; at: number; buy: boolean; usd: number; money: number; coins: number; wallet: string };

function readTrade(row: unknown): Trade[] {
  const [, signature, at, buy, usd, money, coins, , wallet] = list(row);
  return typeof signature === "string" && isAddress(wallet) ? [{ signature, at: whole(at) ?? 0, buy: buy === 1, usd: number(usd) ?? 0, money: number(money) ?? 0, coins: number(coins, 0, 1e24) ?? 0, wallet }] : [];
}

/** `trades` are the coin's first ones, the oldest first, and empty if nobody kept them. `all`: these are all there are. */
export function booksOfToday(mint: string, forensics: unknown, trades: readonly unknown[], price: number | null, all: boolean): Books | null {
  const page = record(forensics);
  const supply = number(page.supply, 0, 1e24);
  if (!supply || !Array.isArray(page.wallets)) return null;
  const born = whole(page.birthSlot) || null;
  const rows = trades.flatMap(readTrade);
  const launched = rows[0]?.at ?? null;
  const maker = isAddress(page.maker) ? page.maker : null;

  const bySignature = new Map<string, Trade[]>();
  for (const one of rows) if (one.buy) bySignature.set(one.signature, [...(bySignature.get(one.signature) ?? []), one]);
  const groups = [...bySignature].flatMap(([signature, buys]): Bought[] => {
    const wallets = new Set(buys.map(({ wallet }) => wallet));
    if (wallets.size < 2) return [];
    const [{ at }] = buys;
    // The page gives seconds, and four slots go by in most of them.
    const slot = born === null || launched === null ? 0 : born + Math.round((at - launched) * 2.5);
    return [{
      id: signature, kind: "tx", slot, at, txs: 1, signatures: [signature], payers: [], tip: null, tips: 0, maker: maker !== null && wallets.has(maker), of: wallets.size,
      coins: buys.reduce((sum, { coins }) => sum + coins, 0), paid: buys.reduce((sum, { money }) => sum + money, 0),
      buys: buys.map(({ wallet, coins, money }) => ({ wallet, coins, paid: money, by: 0 })),
    }];
  });

  const traders = new Map<string, Trader>();
  const known = born !== null && rows.length > 0;
  for (const row of page.wallets) {
    const [wallet, held, firstSlot, buys, sells, received] = list(row);
    if (!isAddress(wallet)) continue;
    traders.set(wallet, { wallet, held: number(held, 0, 1e24), buys: whole(buys), sells: whole(sells), bought: null, sold: null, paid: null, got: null, paidUsd: null, gotUsd: null, part: true, first: null, firstSlot: whole(firstSlot) || null, firstSignature: null, received: number(received, 0, 1e24), gave: null, maker: wallet === maker });
  }
  for (const { wallet, at, buy, usd, money, coins, signature } of rows) {
    const one = traders.get(wallet) ?? { wallet, held: null, buys: null, sells: null, bought: null, sold: null, paid: null, got: null, paidUsd: null, gotUsd: null, part: true, first: null, firstSlot: null, firstSignature: null, received: null, gave: null, maker: wallet === maker };
    traders.set(wallet, {
      ...one,
      bought: (one.bought ?? 0) + (buy ? coins : 0), sold: (one.sold ?? 0) + (buy ? 0 : coins),
      paid: (one.paid ?? 0) + (buy ? money : 0), got: (one.got ?? 0) + (buy ? 0 : money),
      paidUsd: (one.paidUsd ?? 0) + (buy ? usd : 0), gotUsd: (one.gotUsd ?? 0) + (buy ? 0 : usd),
      part: !all, first: one.first ?? at, firstSignature: one.firstSignature ?? signature,
    });
  }
  const order = [...traders.keys()];
  const place = new Map(order.map((wallet, i) => [wallet, i]));
  return {
    at: whole(page.at) ?? 0,
    sol: number(page.sol) || null,
    mint,
    pair: null,
    maker,
    supply,
    price,
    launch: known ? { slot: born, at: launched ?? 0, signature: rows[0].signature } : null,
    seen: { tx: known, bundle: false },
    groups,
    traders: [...traders.values()],
    funders: list(page.funders).flatMap((row) => {
      const [wallet, funder, sol, at] = list(row);
      return isAddress(wallet) && isAddress(funder) ? [{ wallet, funder, sol: number(sol) ?? 0, at: whole(at), signature: null, children: null, hub: false }] : [];
    }),
    passed: list(page.transfers).flatMap((row) => {
      const [from, to, coins] = list(row);
      return isAddress(from) && isAddress(to) && from !== to ? [{ from, to, coins: number(coins, 0, 1e24) ?? 0, times: 1, at: null, signature: null }] : [];
    }),
    collected: [],
    moves: rows.map(({ wallet, at, buy, coins, money }): Move => ({ who: place.get(wallet)!, at, coins: buy ? coins : -coins, money })),
    movesSince: known ? launched : null,
    movesUntil: all ? null : (rows[rows.length - 1]?.at ?? null),
  };
}
