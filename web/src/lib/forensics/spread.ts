import type { Books } from "./books.ts";
import type { Holding, Knot, Link } from "./judge.ts";

// Two signs that a coin lies in fewer hands than it looks. Somebody sells, and in the same second somebody who never had the coin buys just as
// much, again and again: that is one hand that gives to the other through the pool, so that no transfer shows it. And many wallets with
// stakes of one size did not get them by chance. Neither is a proof, so both are said as what they are.

/** So far apart the two sizes may be: other trades, the fee and the pool's own price lie between them. */
const CLOSE = 0.04;
/** Percent of the supply. Smaller ones meet by chance in every busy second. */
const LEAST = 0.1;
/** To so many that never had it. Once or twice is chance. */
const OFTEN = 4;

/** What was sold and bought side by side like that. `handOf` says whose hand a wallet is, for those that are tied to others already. */
export function handedOn({ moves, traders, supply }: Pick<Books, "moves" | "traders" | "supply">, isPerson: (address: string) => boolean, handOf: (address: string) => string): Link[] {
  const been = new Set<number>();
  const hands = new Map<string, Link[]>();
  moves.forEach((sale, i) => {
    been.add(sale.who);
    const buy = moves[i + 1];
    if (!buy || sale.coins >= 0 || buy.coins <= 0 || buy.at !== sale.at || been.has(buy.who)) return;
    const share = (buy.coins / supply) * 100;
    if (share < LEAST || Math.abs(-sale.coins / buy.coins - 1) > CLOSE) return;
    const [from, to] = [traders[sale.who], traders[buy.who]];
    // The moves may begin later than the coin, and then the books still know when somebody came.
    if ((to.first ?? buy.at) < buy.at || !isPerson(from.wallet) || !isPerson(to.wallet)) return;
    const hand = handOf(from.wallet);
    hands.set(hand, [...(hands.get(hand) ?? []), { from: from.wallet, to: to.wallet, tie: "spread", coins: share, sol: buy.money, at: buy.at, signature: to.first === buy.at ? to.firstSignature : null }]);
  });
  return [...hands.values()].filter((some) => some.length >= OFTEN).flat();
}

/** Percent of the supply that each of them has at least. */
const STAKE = 0.5;
/** The smallest of them has so much of what the largest has. */
const ALIKE = 0.9;
/** So many of them with so many percent together. */
const [MANY, MUCH] = [15, 15];

/** Wallets with stakes of one size, out of those that nothing else ties. The knot is what they have in common. */
export function ofOneSize(holdings: readonly Pick<Holding, "address" | "coins">[], supply: number, isFree: (address: string) => boolean): { knot: Omit<Knot, "group">; links: Link[] }[] {
  const sets: ReturnType<typeof ofOneSize> = [];
  let left = holdings.map(({ address, coins }) => ({ address, share: (coins / supply) * 100 })).filter(({ address, share }) => share >= STAKE && isFree(address)).sort((a, b) => b.share - a.share || (a.address < b.address ? -1 : 1));
  while (left.length >= MANY) {
    const like = left.map(({ share }) => left.filter((one) => one.share <= share && one.share >= share * ALIKE));
    const most = like.reduce((a, b) => (b.length > a.length ? b : a));
    if (most.length < MANY || most.reduce((sum, { share }) => sum + share, 0) < MUCH) break;
    const id = `size:${most.map(({ address }) => address).sort()[0]}`;
    sets.push({
      knot: { id, tie: "size", address: null, signature: null, tip: null },
      links: most.map(({ address, share }) => ({ from: address, to: id, tie: "size", coins: share, sol: null, at: null, signature: null })),
    });
    left = left.filter((one) => !most.includes(one));
  }
  return sets;
}
