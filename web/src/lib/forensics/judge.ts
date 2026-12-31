import { type Bought, type Books, type Funding, isListed, type Trader } from "./books.ts";
import { whoIs } from "./known.ts";
import { handedOn, ofOneSize } from "./spread.ts";
import { type Stranger, STRANGE } from "./strangers.ts";

// Which wallets belong together, and how sure that is. Wallets that bought in one transaction, or in one bundle, did it
// together: that is a proof. Coins that one sent the other, money that ends up in one place, a purse that paid for both: that
// links them, and so do purchases side by side in the block. An exchange, a bridge or a bot that has started thousands of
// wallets links nobody, and neither does a slot. What spread.ts finds are signs as well.

export type Tie = "tx" | "bundle" | "side" | "coins" | "spread" | "money" | "funder" | "size";
/** The first two are proofs, the others are hints, the strongest one first. */
export const TIES_BY_WEIGHT: readonly Tie[] = ["bundle", "tx", "coins", "spread", "side", "money", "funder", "size"];

/** Somebody who holds the coin, or held it. Shares are percent of the supply. */
export type Bubble = {
  address: string;
  /** Null if nobody knows it. */
  held: number | null;
  /** What it bought together with others. */
  took: number;
  /** The most that it ever had at once, as far as it is known. */
  peak: number;
  /** All that it ever bought, paid and got, as far as it is known. */
  bought: number | null;
  paid: number | null;
  got: number | null;
  /** The sums are the least it can be. */
  part: boolean;
  buys: number | null;
  sells: number | null;
  first: number | null;
  /** How many slots after the coin's first one it came. */
  late: number | null;
  /** Who gave it its first SOL. */
  funder: { address: string; sol: number; at: number | null; signature: string | null } | null;
  group: string | null;
  maker: boolean;
};
/** What is no person: a pool or a curve, a lock, an exchange. */
export type Place = { address: string; kind: "pool" | "lock" | "burn" | "exchange" | "program"; name: string; share: number };
/** What wallets have in common, if it is none of the bubbles: a transaction, a bundle, a purse. `tip` is the one that a whole bundle paid. */
export type Knot = { id: string; group: string; tie: Tie; address: string | null; signature: string | null; tip: { to: string | null; sol: number } | null };
/** `from` and `to` are addresses, or the id of a knot. */
export type Link = { from: string; to: string; tie: Tie; coins: number | null; sol: number | null; at: number | null; signature: string | null };
export type Proof = { signature: string; tie: Tie; at: number | null; wallets: string[]; coins: number; paid: number };
export type Group = {
  id: string;
  name: string;
  colour: string;
  proven: boolean;
  ties: Tie[];
  wallets: string[];
  /** The creator is one of them. */
  maker: boolean;
  /** Bought together, in percent of the supply, by how many of them, and what was paid for that. */
  took: number;
  buyers: number;
  /** All that they ever bought. */
  bought: number | null;
  tookFor: number;
  /** The most that one of them gave the others, or got from them, without a sale, how many others that were, and whether that one is the creator. */
  sent: { share: number; others: number; gave: boolean; maker: boolean };
  /** What some of them handed on to others through the pool: how many did that, to how many, and whether the creator is one who did. */
  spread: { share: number; by: number; others: number; maker: boolean } | null;
  held: number;
  paid: number | null;
  got: number | null;
  part: boolean;
  /** When they bought together for the first time, and whether that was the launch. */
  at: number | null;
  launch: boolean;
  payers: { address: string; name: string | null; sol: number | null; wallets: number; children: number | null }[];
  proofs: Proof[];
};
/** What some wallets have: how many they are, the most that they had together at once, and what is left of it. In percent of the supply. */
export type Stake = { wallets: number; took: number; held: number };
/** What a trader wants to know first. */
export type Verdict = { wallets: number; took: number; paid: number; held: number; passed: number; passedTo: number };
export type Holding = { address: string; coins: number; place: Omit<Place, "address" | "share"> | null };
export type Picture = {
  at: number;
  mint: string;
  pair: string | null;
  sol: number | null;
  price: number | null;
  supply: number;
  maker: string | null;
  /** What the creator has by its accounts, in percent of the supply. Null if nobody has asked them. */
  makerHeld: number | null;
  /** The most that the creator ever had. Null if nobody saw it begin. */
  makerTook: number | null;
  /** Those who bought in the first moments, the creator apart. Null if nobody knows who they are. */
  snipers: Stake | null;
  /** Those who belong together without a proof. Null if nobody looked for them and none is known. */
  linked: Stake | null;
  /** Who gave the creator its first SOL, and who gave that one its: up to three steps back. */
  origin: { address: string; sol: number; at: number | null }[];
  launch: Books["launch"];
  /** How many seconds a slot takes. */
  pace: number;
  /** The engine watched the launch, so it is known who came when. */
  watched: boolean;
  /** Bundles were looked for there, too. So if there is no verdict, nobody bundled it. */
  searched: boolean;
  verdict: Verdict | null;
  groups: Group[];
  bubbles: Bubble[];
  places: Place[];
  knots: Knot[];
  links: Link[];
  /** What the bubble at `who` bought (above zero) or sold, in percent of the supply, and for how much. The oldest first. */
  moves: [who: number, at: number, share: number, money: number | null][];
  /** They are complete from when to when: null at the end is now. */
  movesSince: number | null;
  movesUntil: number | null;
};

/** Nothing but the size of their stakes gives them away. That is the weakest sign of all, so they do not count as linked. */
export const isAlike = ({ ties }: Pick<Group, "ties">): boolean => ties[0] === "size";

/** Who has started more wallets than this is no private purse any more. */
const FEW = 100;
/** Less than so many percent of the supply is no split of anything. */
const CRUMB = 0.05;
/** For so many seconds after its first trade it is still the launch. */
const AT_LAUNCH = 4;
/** Whoever bought within so many slots of the coin's own one was there before anybody could have seen it. The engine counts them the same way. */
export const AT_ONCE = 4;
/** Those who did, the creator apart. */
export const firstIn = ({ traders, launch, maker }: Books): string[] =>
  launch ? traders.flatMap(({ wallet, buys, firstSlot }) => (buys && firstSlot !== null && firstSlot - launch.slot <= AT_ONCE && wallet !== maker ? [wallet] : [])) : [];
/** Nobody can look at more bubbles than these. */
export const MOST = 300;

/** Warm for those who bought together, cool for those who are linked. Whoever comes after the first ones is told apart by its number. */
const PROVEN = ["#ec3f4d", "#ff9a2e", "#f6e27a", "#ff9fd0"];
const LINKED = ["#3a8ff0", "#27c2a4", "#a18bff", "#8fd6f2"];
const REST = "#a9a9b2";

/** Finds out who belongs together: `join` two, then ask for the `root` of each. */
class Circles {
  private up = new Map<string, string>();
  root(one: string): string {
    let at = one;
    while (this.up.get(at) !== undefined && this.up.get(at) !== at) at = this.up.get(at)!;
    if (at !== one) this.up.set(one, at);
    return at;
  }
  join(a: string, b: string) {
    const [x, y] = [this.root(a), this.root(b)];
    // The smaller one leads, so that the order of the answer changes nothing.
    if (x !== y) this.up.set(x < y ? y : x, x < y ? x : y);
  }
}

const sum = <T,>(list: readonly T[], of: (one: T) => number | null | undefined) => list.reduce((all, one) => all + (of(one) ?? 0), 0);
/** A sum of which one part is not known is not known. */
const sure = <T,>(list: readonly T[], of: (one: T) => number | null | undefined) => (list.some((one) => of(one) == null) ? null : sum(list, of));

/** A purse that may link wallets: a person's, with few children, as far as anybody knows. */
const isPurse = (one: { hub: boolean; children: number | null }, address: string) => !one.hub && one.children !== null && one.children <= FEW && !whoIs(address);

/** Coins that one person gave the other without a sale, and more than a crumb. */
const gifts = ({ passed, supply }: Books, isPerson: (address: string) => boolean) => passed.filter(({ from, to, coins }) => (coins / supply) * 100 >= CRUMB && isPerson(from) && isPerson(to));

/** With how many others each of them exchanged coins. */
export function partnersIn(books: Books, isPerson: (address: string) => boolean): Map<string, number> {
  const partners = new Map<string, Set<string>>();
  for (const { from, to } of gifts(books, isPerson)) for (const [one, other] of [[from, to], [to, from]]) partners.set(one, (partners.get(one) ?? new Set()).add(other));
  return new Map([...partners].map(([one, others]) => [one, others.size]));
}

/** The picture out of the engine's books and the holders' accounts. `exact`: whoever is not among these has nothing. The `strangers` tie nobody:
 *  what went through the till of a program or the purse of an exchange came from somebody else. The creator of the coin is never one of them,
 *  no matter how many wallets it has paid, unless a program made it. */
export function judge(books: Books, holdings: readonly Holding[], exact = false, others: ReadonlyMap<string, Stranger> = new Map()): Picture {
  const { supply } = books;
  const strangers = new Map([...others].filter(([address, what]) => address !== books.maker || what === "program"));
  const percent = (coins: number) => (coins / supply) * 100;
  const places = new Map(holdings.flatMap((one) => {
    const stranger = strangers.get(one.address);
    const place = one.place ?? (stranger ? STRANGE[stranger] : null);
    return place ? [[one.address, { ...one, place }] as const] : [];
  }));
  const isPerson = (address: string) => !places.has(address) && !strangers.has(address) && !whoIs(address) && address !== books.mint;
  const traders = new Map(books.traders.map((one) => [one.wallet, one]));
  const holds = new Map(holdings.map(({ address, coins }) => [address, coins]));

  const circles = new Circles();
  const links: Link[] = [];
  const knots = new Map<string, Omit<Knot, "group">>();
  const members = new Set<string>();
  const tie = (link: Link) => {
    links.push(link);
    circles.join(link.from, link.to);
  };

  // Bought together: every transaction is a knot with its buyers around it, and a bundle holds its transactions.
  const people = (buys: Bought["buys"]) => new Set(buys.map(({ wallet }) => wallet).filter(isPerson)).size;
  const together: Bought[] = books.groups.filter(({ kind, buys }) => (kind === "tx" || kind === "bundle") && people(buys) > 1);
  const done = new Set<string>();
  for (const group of together.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "bundle" ? -1 : 1))) {
    const buyers = new Map<number, typeof group.buys>();
    for (const buy of group.buys) if (isPerson(buy.wallet)) buyers.set(buy.by, [...(buyers.get(buy.by) ?? []), buy]);
    const bundle = group.kind === "bundle" ? `bundle:${group.id}` : null;
    if (bundle) {
      const tip = group.tip && group.tips === 1 ? { to: group.tip.to, sol: group.tip.lamports / 1e9 } : null;
      knots.set(bundle, { id: bundle, tie: "bundle", address: null, signature: group.tip?.signature ?? group.signatures[0] ?? null, tip });
    }
    for (const [by, buys] of buyers) {
      const signature = group.signatures[by] ?? null;
      const key = signature ?? `${group.id}:${by}`;
      const knot = `tx:${key}`;
      if (done.has(key)) continue;
      done.add(key);
      for (const { wallet } of buys) members.add(wallet);
      if (buys.length > 1) {
        knots.set(knot, { id: knot, tie: "tx", address: null, signature, tip: null });
        for (const buy of buys) tie({ from: buy.wallet, to: knot, tie: "tx", coins: percent(buy.coins), sol: buy.paid, at: group.at, signature });
        if (bundle) tie({ from: knot, to: bundle, tie: "bundle", coins: null, sol: null, at: group.at, signature });
      } else if (bundle) {
        tie({ from: buys[0].wallet, to: bundle, tie: "bundle", coins: percent(buys[0].coins), sol: buys[0].paid, at: group.at, signature });
      }
    }
  }

  // Side by side in the block, but nobody saw what holds them together. Users of the same bot can look like that, too.
  for (const { id, kind, at, buys, signatures } of books.groups) {
    const them = kind === "side" ? buys.filter(({ wallet }) => isPerson(wallet)) : [];
    if (new Set(them.map(({ wallet }) => wallet)).size < 2) continue;
    const knot = `side:${id}`;
    knots.set(knot, { id: knot, tie: "side", address: null, signature: signatures[0] ?? null, tip: null });
    for (const { wallet, coins, paid, by } of them) {
      members.add(wallet);
      tie({ from: wallet, to: knot, tie: "side", coins: percent(coins), sol: paid, at, signature: signatures[by] ?? null });
    }
  }

  // Coins that went from one to the other without a sale.
  for (const one of gifts(books, isPerson)) {
    members.add(one.from).add(one.to);
    tie({ from: one.from, to: one.to, tie: "coins", coins: percent(one.coins), sol: null, at: one.at, signature: one.signature });
  }

  // Coins that went from one hand to others through the pool. Whoever is tied to others by now is one hand with them.
  for (const link of handedOn(books, isPerson, (one) => circles.root(one))) {
    members.add(link.from).add(link.to);
    tie(link);
  }

  // Money of several that ends up in one place after they have sold.
  for (const one of books.collected) {
    const from = one.from.filter(({ wallet }) => isPerson(wallet));
    if (from.length < 2 || !isPurse(one, one.to) || !isPerson(one.to)) continue;
    knots.set(one.to, { id: one.to, tie: "money", address: one.to, signature: null, tip: null });
    for (const { wallet, sol, at, signature } of from) {
      members.add(wallet);
      tie({ from: wallet, to: one.to, tie: "money", coins: null, sol, at, signature });
    }
  }

  // A purse that gave several of them their first SOL, itself or over one that it paid before.
  const payer = new Map<string, Funding>(books.funders.map((one) => [one.wallet, one]));
  const paidFor = new Map<string, Set<string>>();
  for (const wallet of new Set([...holds.keys(), ...members, ...traders.keys()])) {
    if (!isPerson(wallet)) continue;
    let at = payer.get(wallet);
    for (let step = 0; at && step < 3 && (isPurse(at, at.funder) || (at.funder === books.maker && !at.hub)) && isPerson(at.funder); step++) {
      paidFor.set(at.funder, (paidFor.get(at.funder) ?? new Set()).add(wallet));
      at = payer.get(at.funder);
    }
  }
  const drawn = new Set<string>();
  for (const [purse, wallets] of [...paidFor].sort(([, a], [, b]) => a.size - b.size)) {
    if (wallets.size < 2) continue;
    if (!holds.has(purse) && !members.has(purse)) knots.set(purse, knots.get(purse) ?? { id: purse, tie: "funder", address: purse, signature: null, tip: null });
    for (const wallet of wallets) {
      members.add(wallet);
      for (let at = payer.get(wallet), step = 0; at && step < 3; at = payer.get(at.funder), step++) {
        const key = `${at.funder}>${at.wallet}`;
        if (!drawn.has(key)) {
          drawn.add(key);
          if (!holds.has(at.wallet) && !members.has(at.wallet)) knots.set(at.wallet, knots.get(at.wallet) ?? { id: at.wallet, tie: "funder", address: at.wallet, signature: null, tip: null });
          tie({ from: at.funder, to: at.wallet, tie: "funder", coins: null, sol: at.sol, at: at.at, signature: at.signature });
        }
        if (at.funder === purse) break;
      }
    }
  }

  // Stakes of one size, of those that nothing else ties. Of a coin that is older than our books nobody here knows how its coins were
  // given out: its own team may hold them like that.
  for (const { knot, links: stakes } of books.launch ? ofOneSize(holdings, supply, (one) => isPerson(one) && !members.has(one)) : []) {
    knots.set(knot.id, knot);
    for (const link of stakes) {
      members.add(link.from);
      tie(link);
    }
  }

  // Everybody on the picture: the largest holders, and whoever is in a group, even if it has sold everything.
  const seats = holdings.filter(({ coins, address }) => !places.has(address) && coins > 0).slice(0, MOST).map(({ address }) => address);
  const present = new Set([...seats, ...[...members].filter((one) => !knots.has(one))]);
  const rooms = new Map<string, string[]>();
  for (const one of present) {
    if (!members.has(one) && ![...links].some((link) => link.from === one || link.to === one)) continue;
    const root = circles.root(one);
    rooms.set(root, [...(rooms.get(root) ?? []), one]);
  }

  const took = new Map<string, number>();
  for (const { from, tie: kind, coins } of links) if ((kind === "tx" || kind === "bundle") && coins !== null) took.set(from, (took.get(from) ?? 0) + coins);

  const born = books.launch?.slot ?? null;
  const [given, taken] = [new Map<string, number>(), new Map<string, number>()];
  for (const { from, to, coins } of books.passed) {
    given.set(from, (given.get(from) ?? 0) + coins);
    taken.set(to, (taken.get(to) ?? 0) + coins);
  }
  /** Whether what came in and what went out leave so many coins. Then nothing is missing in what is known of a wallet. */
  const leaves = (address: string, coins: number) => {
    const one = traders.get(address);
    const came = (one?.bought ?? 0) + (one?.received ?? taken.get(address) ?? 0);
    return came > 0 && Math.abs(came - (one?.sold ?? 0) - (one?.gave ?? given.get(address) ?? 0) - coins) < came * 0.01;
  };
  /** What its accounts say, null if nobody has asked. The books only know what was traded while the engine was there to see it, so
   *  they never outvote an account. */
  const counted = (address: string): number | null => holds.get(address) ?? (exact ? 0 : null);
  const heldBy = (address: string): number | null => {
    const coins = counted(address) ?? traders.get(address)?.held ?? (leaves(address, 0) ? 0 : null);
    return coins === null ? null : percent(coins);
  };
  const isWhole = (address: string) => {
    const coins = counted(address);
    return coins === null ? traders.get(address)?.part === false : leaves(address, coins);
  };
  /** All of these wallets as one. What one of them sells to another is no new purchase, so this never runs over. */
  const stakeOf = (them: readonly string[], least = 0): Stake => {
    const held = sum(them, heldBy);
    return { wallets: them.length, took: Math.max(percent(mostOf(books, new Set(them))), held, least), held };
  };
  const peaks = peaksOf(books);
  const peakOf = (address: string) => Math.max(heldBy(address) ?? 0, took.get(address) ?? 0, percent(peaks.get(address) ?? 0));
  const groups = [...rooms.values()].filter((wallets) => wallets.length > 1).map((wallets): Group => {
    const inside = new Set(wallets);
    const root = circles.root(wallets[0]);
    const mine = links.filter((link) => circles.root(link.from) === root);
    const buys = together.filter(({ buys }) => buys.some(({ wallet }) => inside.has(wallet)));
    const them = wallets.map((one): Trader | undefined => traders.get(one));
    const proofs = new Map<string, Proof>();
    for (const link of mine) {
      if (!link.signature) continue;
      const proof = proofs.get(link.signature) ?? { signature: link.signature, tie: link.tie, at: link.at, wallets: [], coins: 0, paid: 0 };
      for (const one of [link.from, link.to]) if (inside.has(one) && !proof.wallets.includes(one)) proof.wallets.push(one);
      proof.coins += link.coins ?? 0;
      proof.paid += link.sol ?? 0;
      proofs.set(link.signature, proof);
    }
    const payers = new Map<string, Group["payers"][number]>();
    for (const wallet of wallets) {
      const one = payer.get(wallet);
      if (!one) continue;
      const had = payers.get(one.funder) ?? { address: one.funder, name: whoIs(one.funder)?.label ?? null, sol: 0, wallets: 0, children: one.children };
      payers.set(one.funder, { ...had, sol: (had.sol ?? 0) + one.sol, wallets: had.wallets + 1 });
    }
    const first = buys.length ? Math.min(...buys.map(({ at }) => at)) : null;
    return {
      id: [...wallets].sort()[0],
      name: "",
      colour: "",
      proven: buys.length > 0,
      ties: TIES_BY_WEIGHT.filter((kind) => mine.some((link) => link.tie === kind)),
      wallets: wallets.sort((a, b) => (took.get(b) ?? 0) - (took.get(a) ?? 0) || (heldBy(b) ?? 0) - (heldBy(a) ?? 0) || peakOf(b) - peakOf(a) || (a < b ? -1 : 1)),
      maker: books.maker !== null && inside.has(books.maker),
      took: sum(wallets, (one) => took.get(one)),
      buyers: wallets.filter((one) => took.has(one)).length,
      bought: sure(them, (one) => (one?.bought == null ? null : percent(one.bought))),
      tookFor: sum(mine, ({ tie: kind, sol }) => (kind === "tx" || kind === "bundle" ? sol : 0)),
      sent: mostSent(mine.filter(({ tie: kind }) => kind === "coins"), books.maker),
      spread: spreadOf(mine.filter(({ tie: kind }) => kind === "spread"), books.maker),
      held: sum(wallets, heldBy),
      paid: sure(them, (one) => one?.paid),
      got: sure(them, (one) => one?.got),
      part: wallets.some((one) => !isWhole(one)),
      at: first,
      launch: books.launch !== null && first !== null && first - books.launch.at <= AT_LAUNCH,
      payers: [...payers.values()].sort((a, b) => b.wallets - a.wallets || (b.sol ?? 0) - (a.sol ?? 0)),
      proofs: [...proofs.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)),
    };
  });
  // What two wallets with a crumb each do to one another is nobody's business, not even if a bot lands its small trades in one bundle.
  const weight = (group: Group) => Math.max(group.took, group.held, ...group.wallets.map(peakOf));
  const worth = groups.filter((group) => (group.proven ? group.launch || Math.max(weight(group), group.sent.share) >= CRUMB : group.held >= CRUMB * 2 || weight(group) >= 1));
  groups.length = 0;
  groups.push(...worth.sort((a, b) => weight(b) - weight(a) || (a.id < b.id ? -1 : 1)));
  const inks = { true: [...PROVEN], false: [...LINKED] };
  groups.forEach((group, i) => {
    group.name = `Group ${i + 1}`;
    group.colour = inks[`${group.proven}`].shift() ?? REST;
  });

  const groupOf = new Map(groups.flatMap(({ id, wallets }) => wallets.map((wallet) => [wallet, id] as const)));
  const bubbles = [...present].filter((one) => groupOf.has(one) || (heldBy(one) ?? 0) > 0).map((address): Bubble => {
    const one = traders.get(address);
    const fund = payer.get(address);
    return {
      address,
      held: heldBy(address),
      took: took.get(address) ?? 0,
      peak: peakOf(address),
      bought: one?.bought == null ? null : percent(one.bought),
      paid: one?.paid ?? null,
      got: one?.got ?? null,
      part: !isWhole(address),
      buys: one?.buys ?? null,
      sells: one?.sells ?? null,
      first: one?.first ?? null,
      late: one?.firstSlot && born !== null ? Math.max(one.firstSlot - born, 0) : null,
      funder: fund ? { address: fund.funder, sol: fund.sol, at: fund.at, signature: fund.signature } : null,
      group: groupOf.get(address) ?? null,
      maker: address === books.maker,
    };
  }).sort((a, b) => (b.held ?? 0) - (a.held ?? 0) || b.took - a.took || (a.address < b.address ? -1 : 1));
  const seat = new Map(bubbles.map(({ address }, i) => [address, i]));

  const origin: Picture["origin"] = [];
  for (let one = payer.get(books.maker ?? ""); one && origin.length < 3; one = payer.get(one.funder)) origin.push({ address: one.funder, sol: one.sol, at: one.at });

  const makerCoins = books.maker === null ? null : counted(books.maker);
  const makes = traders.get(books.maker ?? "");
  const watched = books.launch !== null && books.seen.tx;
  // Whoever bought at the launch was seen to begin there, even if later something is missing.
  const begins = makes ? !makes.part || (books.launch !== null && makes.first !== null && makes.first - books.launch.at <= AT_LAUNCH) : watched;
  const early = firstIn(books).filter(isPerson);
  const hints = groups.filter((group) => !group.proven && !isAlike(group));
  const rootOf = new Map(groups.map(({ id, wallets }) => [circles.root(wallets[0]), id]));
  const kept = links.filter(({ from }) => rootOf.has(circles.root(from)));
  return {
    at: books.at,
    mint: books.mint,
    pair: books.pair,
    sol: books.sol,
    price: books.price,
    supply,
    maker: books.maker,
    makerHeld: makerCoins === null ? null : percent(makerCoins),
    makerTook: books.maker !== null && begins ? stakeOf([books.maker]).took : null,
    snipers: early.length || watched ? stakeOf(early) : null,
    linked: hints.length || (watched && books.seen.bundle) ? stakeOf(hints.flatMap(({ wallets }) => wallets), Math.max(0, ...hints.map(({ sent }) => sent.share))) : null,
    origin,
    launch: books.launch,
    pace: books.pace,
    watched,
    searched: watched && books.seen.bundle,
    verdict: verdictOf(groups, bubbles),
    groups,
    bubbles,
    places: [...places.values()].map(({ address, coins, place }) => ({ address, ...place, share: percent(coins) })).sort((a, b) => b.share - a.share),
    knots: [...knots.values()].flatMap((knot) => {
      const group = rootOf.get(circles.root(knot.id));
      return group && !seat.has(knot.id) ? [{ ...knot, group }] : [];
    }),
    links: kept,
    moves: books.moves.flatMap(({ who, at, coins, money }): Picture["moves"] => {
      const place = seat.get(books.traders[who]?.wallet);
      return place === undefined ? [] : [[place, at, percent(coins), money]];
    }),
    movesSince: books.movesSince,
    movesUntil: books.movesUntil,
  };
}

/** Of all who gave coins away or got some, the one with the most. */
function mostSent(links: readonly Link[], maker: string | null): Group["sent"] {
  let most: Group["sent"] = { share: 0, others: 0, gave: true, maker: false };
  for (const [mine, theirs, gave] of [["from", "to", true], ["to", "from", false]] as const) {
    const each = new Map<string, { share: number; others: Set<string> }>();
    for (const link of links) {
      const one = each.get(link[mine]) ?? { share: 0, others: new Set() };
      each.set(link[mine], { share: one.share + (link.coins ?? 0), others: one.others.add(link[theirs]) });
    }
    for (const [one, { share, others }] of each) if (share > most.share) most = { share, others: others.size, gave, maker: one === maker };
  }
  return most;
}

/** All that was handed on through the pool. */
function spreadOf(links: readonly Link[], maker: string | null): Group["spread"] {
  const [by, others] = [new Set(links.map(({ from }) => from)), new Set(links.map(({ to }) => to))];
  return links.length ? { share: sum(links, ({ coins }) => coins), by: by.size, others: others.size, maker: maker !== null && by.has(maker) } : null;
}

/** The most coins that each of them had at once, out of what it bought, sold, got and gave away. */
function peaksOf(books: Books): Map<string, number> {
  const [now, most] = [new Map<string, number>(), new Map<string, number>()];
  const change = (wallet: string, coins: number) => {
    const has = Math.max((now.get(wallet) ?? 0) + coins, 0);
    now.set(wallet, has);
    if (has > (most.get(wallet) ?? 0)) most.set(wallet, has);
  };
  for (const { who, coins } of books.moves) if (books.traders[who]) change(books.traders[who].wallet, coins);
  for (const { to, coins } of books.passed) most.set(to, Math.max(most.get(to) ?? 0, coins));
  return most;
}

/** The most coins that these wallets had together at once, by what they traded. Where the list of trades begins later than the coin this is the
 *  least that it can have been: who is known as a whole had by then what it had bought and not sold, and everybody once had one purchase of its own. */
function mostOf(books: Books, them: ReadonlySet<string>): number {
  const { moves, traders } = books;
  const mine = moves.filter(({ who }) => them.has(traders[who]?.wallet));
  const now = new Map<number, number>();
  let [all, most] = [0, 0];
  if (!isListed(books)) {
    const later = new Map<number, number>();
    for (const { who, coins } of mine) later.set(who, (later.get(who) ?? 0) + coins);
    for (const [who, { wallet, buys, bought, sold, part }] of traders.entries()) {
      if (!them.has(wallet)) continue;
      const had = part ? 0 : Math.max((bought ?? 0) - (sold ?? 0) - (later.get(who) ?? 0), 0);
      now.set(who, had);
      all += had;
      most = Math.max(most, buys ? (bought ?? 0) / buys : 0);
    }
    most = Math.max(most, all);
  }
  for (const { who, coins } of mine) {
    const had = now.get(who) ?? 0;
    const has = Math.max(had + coins, 0);
    now.set(who, has);
    all += has - had;
    most = Math.max(most, all);
  }
  return most;
}

/** How much was bought in bundles at the launch, by how many, and where that is now. Null if nobody did. */
function verdictOf(groups: readonly Group[], bubbles: readonly Bubble[]): Verdict | null {
  const launched = groups.filter(({ launch }) => launch);
  if (!launched.length) return null;
  const them = new Set(launched.map(({ id }) => id));
  const inside = bubbles.filter(({ group }) => group !== null && them.has(group));
  const [buyers, others] = [inside.filter(({ took }) => took > 0), inside.filter(({ took, held }) => took === 0 && (held ?? 0) > 0)];
  return {
    wallets: buyers.length,
    took: sum(buyers, ({ took }) => took),
    paid: sum(launched, ({ tookFor }) => tookFor),
    held: sum(buyers, ({ held }) => held),
    passed: sum(others, ({ held }) => held),
    passedTo: others.length,
  };
}
