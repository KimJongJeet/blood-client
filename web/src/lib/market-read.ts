import { plain, short } from "./format.ts";
import type { Holder } from "./holders.ts";
import type { Market, Stats } from "./market.ts";
import type { Trader } from "./traders.ts";
import type { Trade } from "./trades.ts";

// Answers about coins, read with care: the names, links and figures in them were made by strangers. What makes no sense is
// left out. Nothing here needs a browser, so the tests can run it (`web/test/`).

type Raw = Record<string, unknown>;

export const SOL = "So11111111111111111111111111111111111111112";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
/** What is said about a sum that may lack something. */
export const AT_LEAST = "At least this much: not every trade of it is in our books";
/** What was traded, or null if nobody can say: where something may be missing, nothing seen does not mean that there was nothing. */
export const traded = (stats: Stats | null | undefined): Stats | null => (stats && !(stats.part && !(stats.buys + stats.sells)) ? stats : null);
export const isAddress = (v: unknown): v is string => typeof v === "string" && ADDRESS.test(v);

/** More dollars than there are. */
const ALL_MONEY = 1e15;
/** Some coins have a supply of many quadrillions. */
const MANY = 1e24;
/** Solana's first block. */
const BIRTH = Date.UTC(2020, 2, 16);

export const record = (v: unknown): Raw => (typeof v === "object" && v !== null ? (v as Raw) : {});
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const number = (v: unknown, least = 0, most = ALL_MONEY): number | null => (typeof v === "number" && v >= least && v <= most ? v : null);
export const whole = (v: unknown): number | null => {
  const n = number(v);
  return n === null ? null : Math.round(n);
};
/** A share of something. Sums over many holders come out a little above a hundred now and then. */
export const share = (v: unknown): number | null => {
  const n = number(v, 0, 1000);
  return n === null ? null : Math.min(n, 100);
};
const time = (v: unknown): number | null => {
  const at = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return at >= BIRTH && at < Date.now() + 86_400_000 ? at : null;
};

/** Text that stays in its line: without blanks nobody sees, towers of accents and halves of a character at the cut. */
export const text = (v: unknown, most: number): string =>
  typeof v === "string"
    ? plain(v.replace(/[\u00ad\u034f\u115f\u1160\u2060-\u2064\u2800\u3164\ufeff\uffa0]/g, "").replace(/(\p{M}{2})\p{M}+/gu, "$1").replace(/\s+/g, " "), most).replace(/[\ud800-\udbff]$/, "")
    : "";

function address(v: unknown): URL | null {
  if (typeof v !== "string" || v.length > 600) return null;
  try {
    const url = new URL(v.trim());
    return /^https?:$/.test(url.protocol) && url.hostname.includes(".") && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}
export const picture = (v: unknown): string | null => {
  const url = address(v);
  return url?.protocol === "https:" ? url.href : null;
};
/** A link that leads where its sign says, or null: nobody gets to hide a page of his own behind the sign of X. */
const link = (v: unknown, hosts?: RegExp): string | null => {
  const url = address(v);
  return url && (!hosts || hosts.test(url.hostname)) ? url.href : null;
};
const X = /^(www\.|mobile\.)?(x|twitter)\.com$/;
const TELEGRAM = /^(www\.)?(t|telegram)\.(me|dog)$/;
const DISCORD = /^(www\.)?(discord\.(gg|com))$/;

/** A stretch without a trade: it is left out of the answer. */
const QUIET: Stats = { change: null, buys: 0, sells: 0, bought: 0, sold: 0, traders: 0, holders: null, liquidity: null };

function stats(v: unknown): Stats {
  if (typeof v !== "object" || v === null) return QUIET;
  const s = v as Raw;
  return {
    // Nothing loses more than all of it.
    change: number(s.priceChange, -100, 1e12),
    buys: whole(s.numBuys) ?? 0,
    sells: whole(s.numSells) ?? 0,
    bought: number(s.buyVolume) ?? 0,
    sold: number(s.sellVolume) ?? 0,
    traders: whole(s.numTraders) ?? 0,
    holders: number(s.holderChange, -100, 1e12),
    liquidity: number(s.liquidityChange, -100, 1e12),
  };
}

/** Its server leaves out what is zero or false. `full` is an answer that would have the rest. */
function readFrom(raw: Record<string, any>, full: boolean): Market {
  const [audit, first] = [record(raw.audit), record(raw.firstPool)];
  const mint = isAddress(raw.id) ? raw.id : "";
  const symbol = text(raw.symbol, 20);
  const name = mint === SOL ? "Solana" : text(raw.name, 60);
  const times = [time(raw.createdAt), time(first.createdAt)].filter((at) => at !== null);
  const bonded = time(raw.graduatedAt);
  const curve = number(raw.bondingCurve);
  const maker = isAddress(raw.dev) ? raw.dev : null;
  const makerCoins = whole(audit.devMints);
  const top = share(audit.topHoldersPercentage);
  const [site, x] = [link(raw.website), link(raw.twitter, X)];
  /** Whoever's holders are counted, and nothing is said about this kind of them, has none. */
  const among = (v: unknown) => share(v) ?? (full && top !== null ? 0 : null);
  return {
    mint,
    name: name || symbol || short(mint, 4),
    symbol: symbol || name.slice(0, 20) || short(mint, 4),
    decimals: Number.isInteger(raw.decimals) ? (number(raw.decimals, 0, 255) ?? 6) : 6,
    price: number(raw.usdPrice) || null,
    cap: number(raw.mcap) || null,
    fdv: number(raw.fdv) || null,
    liquidity: number(raw.liquidity),
    holders: whole(raw.holderCount),
    top,
    // Whoever's holders are counted and whose creator is not among them has a creator who sold.
    dev: share(audit.devBalancePercentage) ?? (top !== null && maker ? 0 : null),
    curve: bonded ? 100 : curve === null ? null : Math.min(curve, 100),
    launchpad: text(raw.launchpad, 30) || null,
    bonded,
    pool: isAddress(raw.graduatedPool) ? raw.graduatedPool : null,
    made: times.length ? Math.min(...times) : null,
    supply: number(raw.totalSupply, 0, MANY) || null,
    maker,
    makerCoins,
    makerBonded: whole(audit.devMigrations) ?? (makerCoins === null ? null : 0),
    mintable: raw.audit ? audit.mintAuthorityDisabled !== true : null,
    freezable: raw.audit ? audit.freezeAuthorityDisabled !== true : null,
    // Many a coin has another page of its maker's in the place for X.
    links: { site: site ?? (x ? null : link(raw.twitter)), x, telegram: link(raw.telegram, TELEGRAM), discord: link(raw.discord, DISCORD) },
    stats: { "5m": stats(raw.stats5m), "1h": stats(raw.stats1h), "6h": stats(raw.stats6h), "24h": stats(raw.stats24h) },
    minute: full || raw.stats1m ? stats(raw.stats1m) : undefined,
    circulating: number(raw.circSupply, 0, MANY) || null,
    newer: typeof raw.tokenProgram === "string" ? raw.tokenProgram === TOKEN_2022 : undefined,
    fees: number(raw.fees),
    organic: number(raw.organicScore, 0, 100),
    verified: raw.isVerified === true,
    snipers: among(audit.sniperPct),
    insiders: among(audit.insiderPct),
    bots: among(audit.botHoldersPercentage),
    paid: time(raw.dexPaidAt),
    mayhem: raw.isMayhem === true,
    copies: isAddress(audit.impersonationAssetId) ? audit.impersonationAssetId : null,
  };
}

/** One coin out of an answer of Jupiter's. */
export const read = (raw: Record<string, any>): Market => readFrom(raw, false);
/** The coins of an answer. One without an address or without decimals is none. */
export const readAll = (answer: unknown, full = false): Market[] =>
  list(answer)
    .map(record)
    .filter((raw) => isAddress(raw.id) && Number.isInteger(raw.decimals))
    .map((raw) => readFrom(raw, full));
/** When Jupiter wrote these figures down. */
export const writtenAt = (raw: unknown): number | null => time(record(raw).updatedAt);

const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const [one, other] = [a as Raw, b as Raw];
  const keys = new Set([...Object.keys(one), ...Object.keys(other)]);
  return [...keys].every((key) => same(one[key], other[key]));
};

/** What changes with every trade. If nobody knows it any more, the figure of a moment ago is not the one of now. */
const MOVING = new Set(["price", "cap", "fdv", "liquidity", "holders", "top", "dev", "snipers", "minute", "elsewhere"]);

/** The newer figures, and what only an earlier answer knew of the rest. The very same object if nothing changed, so that nothing is drawn anew. */
export function merge(had: Market | undefined, next: Market): Market {
  // That nobody can tell right now takes no price back.
  if (!had || (next.elsewhere === null && had.price !== null)) return had ?? next;
  const all: Raw = { ...next, links: { ...next.links } };
  for (const [key, value] of Object.entries(had)) if (!MOVING.has(key)) all[key] ??= value;
  for (const [key, value] of Object.entries(had.links)) (all.links as Raw)[key] ??= value;
  return same(had, all) ? had : (all as Market);
}

/** What Jupiter says about a wallet, as words of one kind: `sniper`, `insider`, `influencer`, `topPnl`. */
const marks = (raw: Raw): string[] => [...new Set([...list(raw.holderTags), ...list(raw.walletCategories)])].filter((mark): mark is string => typeof mark === "string" && /^[a-z]{2,20}$/i.test(mark));

/** One trade, or null if it is not a whole one. */
export function readTrade(v: unknown): Trade | null {
  const raw = record(v);
  const [at, amount] = [time(raw.timestamp), number(raw.amount, 0, MANY)];
  if ((raw.type !== "buy" && raw.type !== "sell") || at === null || !amount || !isAddress(raw.traderAddress)) return null;
  if (typeof raw.txHash !== "string" || !SIGNATURE.test(raw.txHash)) return null;
  const usd = number(raw.usdVolume) ?? 0;
  const price = number(raw.usdPrice) || usd / amount;
  const id = typeof raw.actionId === "string" && /^\d{1,30}$/.test(raw.actionId) ? raw.actionId : `${raw.txHash}${raw.type}${amount}`;
  return { id, tx: raw.txHash, at, buy: raw.type === "buy", usd, sol: number(raw.nativeVolume), amount, price, trader: raw.traderAddress, marks: marks(raw) };
}

/** A page of trades. `next` leads to older ones: Jupiter wants it back together with the time of the last trade. */
export function readTrades(answer: unknown): { trades: Trade[]; next: string | null } {
  const page = record(answer);
  const last = record(list(page.txs).at(-1)).timestamp;
  const more = typeof page.next === "string" && /^\d{1,30}$/.test(page.next) && time(last) !== null;
  return { trades: list(page.txs).map(readTrade).filter((trade) => trade !== null), next: more ? `offset=${page.next}&offsetTs=${encodeURIComponent(last as string)}` : null };
}

/** Jupiter writes the exchanges in capitals, and one of them wrong. */
const EXCHANGES: Record<string, string> = { "crypto.com": "Crypto.com", bitthumb: "Bithumb", coinspot: "CoinSpot", kucoin: "KuCoin", okx: "OKX", mexc: "MEXC", htx: "HTX", "gate.io": "Gate", bingx: "BingX", lbank: "LBank", bitmart: "BitMart", whitebit: "WhiteBIT" };
const KINDS: Record<string, Holder["kind"]> = { pool: "pool", "bonding curve": "curve", cex: "exchange", lock: "lock", mm: "maker" };

function known(raw: Raw): { name: string | null; kind: Holder["kind"] } {
  const tag = record(list(raw.tags)[0]);
  const [id, name] = [text(tag.id, 40).toLowerCase(), text(tag.name, 60)];
  if (!name) return { name: null, kind: "wallet" };
  const kind = KINDS[id] ?? "wallet";
  if (kind === "exchange") return { name: EXCHANGES[name.toLowerCase()] ?? (name === name.toUpperCase() ? name[0] + name.slice(1).toLowerCase() : name), kind };
  return { name: name.replace(/pump\.?fun amm/i, "PumpSwap").replace(/pump\.?fun/i, "pump.fun").replace(/liquidity pool/i, "pool").replace(/bonding curve/i, "curve"), kind };
}

/** The name somebody goes by elsewhere. */
const nick = (raw: Raw): string | null => {
  const names = record(raw.usernames);
  return [names.twitter, names.pump, names.padre].map((one) => text(record(one).username, 30)).find(Boolean) ?? null;
};

/** What a wallet made with the coin: what it sold and what it still holds, against what it paid. */
const gains = (raw: Raw) => ({ gained: number(raw.totalPnl, -ALL_MONEY), gain: number(raw.totalPnlPercentage, -100, 1e12) });

/** The holders of an answer, the largest first. `share` waits for the supply. */
export function readHolders(answer: unknown): Holder[] {
  const made = record(record(answer).holderPnl);
  return list(record(answer).holders)
    .map(record)
    .flatMap((raw): Holder[] => {
      const amount = number(raw.amount, 0, MANY);
      if (!isAddress(raw.address) || !amount) return [];
      return [{ address: raw.address, amount, share: null, ...known(raw), who: nick(raw), sol: number(raw.solBalanceDisplay), marks: marks(raw), ...gains(record(made[raw.address])) }];
    })
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 100);
}

/** Those who made the most with a coin, the best one first. */
export function readTraders(answer: unknown): Trader[] {
  const page = record(answer);
  const wallets = new Map(list(page.holders).map(record).map((raw) => [raw.address, raw]));
  return Object.entries(record(page.holderPnl))
    .flatMap(([address, value]): Trader[] => {
      const [raw, one] = [record(value), record(wallets.get(address))];
      const { gained, gain } = gains(raw);
      if (!isAddress(address) || gained === null) return [];
      return [{
        address,
        gained,
        gain,
        bought: number(raw.boughtValue) ?? 0,
        sold: number(raw.soldValue) ?? 0,
        boughtCoins: number(raw.boughtAmount, 0, MANY) ?? 0,
        soldCoins: number(raw.soldAmount, 0, MANY) ?? 0,
        buys: whole(raw.totalBuys) ?? 0,
        sells: whole(raw.totalSells) ?? 0,
        holds: number(one.amount, 0, MANY) ?? 0,
        name: known(one).name,
        who: nick(one),
        marks: marks(one),
      }];
    })
    .sort((a, b) => (b.gained ?? 0) - (a.gained ?? 0))
    .slice(0, 100);
}
