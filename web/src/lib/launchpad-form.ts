import { TEXTS } from "./pad/terms.ts";
import { SOL_MINT, USDC_MINT } from "./token.ts";

// What somebody says to launch a coin, and whether it can be sent as it is. Nothing here needs a browser.

/** What pump.fun takes: bytes of UTF-8 for the two names, and bytes for the picture. */
export const MOST = { name: TEXTS.name, symbol: TEXTS.symbol, picture: 15 * 1024 * 1024 };
export const PICTURES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

export type Coin = { mint: string; symbol: string; name: string };
/** A coin that another one trades against. `fee` is what every trade pays to whoever made that one, 0.01 is one percent, and
 *  the other two are its market cap in dollars when it starts and when it bonds, or null if nobody knows. */
export type Pair = Coin & { fee: number; start: number | null; bond: number | null };
export const BLOOD: Pair = { mint: "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", symbol: "BLOOD", name: "Blood Client", fee: 0.01, start: null, bond: null };
const SOL: Pair = { mint: SOL_MINT, symbol: "SOL", name: "Solana", fee: 0.003, start: null, bond: null };
const USDC: Pair = { mint: USDC_MINT, symbol: "USDC", name: "USD Coin", fee: 0.003, start: null, bond: null };
/** What everybody can choose from, before the whole list has come. */
export const PAIRS = [BLOOD, SOL, USDC];
const isMoney = ({ mint }: Coin) => mint === SOL_MINT || mint === USDC_MINT;
/** A ticker without the dollar that some write before it. */
export const ticker = (symbol: string): string => symbol.trim().replace(/^\$\s*/, "");
/** Money is called by its name, a coin by its ticker. */
export const called = (coin: Coin): string => (isMoney(coin) ? coin.symbol : `$${ticker(coin.symbol)}`);
/** What the new coin is called, as soon as it has a ticker. */
export const calledOwn = (symbol: string, otherwise: string): string => (ticker(symbol) ? `$${ticker(symbol)}` : otherwise);

/** Who gets the fees that are not ours: whoever launches, everybody who holds the coin, or nobody, because they burn a coin. */
export type Fees = "creator" | "holders" | "burn";
/** Stands for the coin that is being launched, which has no address yet. */
export const SELF = "self";

type Texts = { name: string; symbol: string; description: string; website: string; x: string; telegram: string };
/** The form while somebody fills it in. */
export type Draft = Texts & { picture: File | null; sol: string; pair: Pair; fees: Fees; burn: Coin | typeof SELF };
/** All of it checked and trimmed: whole links or nothing, no first buy if `sol` is 0, addresses for the pair and for the
 *  coin to burn, and null for that if none is burned. */
export type LaunchForm = Texts & { picture: File; sol: number; pair: string; fees: Fees; burn: string | null };
export const EMPTY: Draft = { picture: null, name: "", symbol: "", sol: "", description: "", website: "", x: "", telegram: "", pair: BLOOD, fees: "creator", burn: SELF };

/** What is wrong, in a sentence, and which field it is about. */
export type Wrong = { why: string; at?: keyof Draft };

/** As much of a text as fits into so many bytes, and never half a character. */
export function fitting(text: string, most: number): string {
  const bytes = new TextEncoder();
  let left = most;
  let fits = "";
  for (const one of text) {
    left -= bytes.encode(one).length;
    if (left < 0) break;
    fits += one;
  }
  return fits;
}

/** A whole link, or null if this is none. */
export function linkOf(text: string): string | null {
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(text) ? text : `https://${text}`);
    return /^https?:$/.test(url.protocol) && /^[^.\s]+(\.[^.\s]+)+$/.test(url.hostname) && !url.username ? url.href : null;
  } catch {
    return null;
  }
}

/** The link to an account: from its name, with or without the @, or from a link to one of `hosts`. */
function account(text: string, hosts: string[], name: RegExp): string | null {
  const plain = text.replace(/^@/, "");
  if (name.test(plain)) return `https://${hosts[0]}/${plain}`;
  const link = linkOf(text);
  return link && hosts.includes(new URL(link).hostname.replace(/^www\./, "")) ? link : null;
}

export function pictureWrong({ type, size }: Pick<File, "type" | "size">): Wrong | null {
  if (!PICTURES.includes(type)) return { why: "That file is not a picture.", at: "picture" };
  return size > MOST.picture ? { why: "The picture is larger than 15 MB.", at: "picture" } : null;
}

/** The form as it can be sent, or the first thing that is wrong with it. */
export function check(draft: Draft): LaunchForm | Wrong {
  const { picture } = draft;
  const [name, symbol, description, website, x, telegram] = [draft.name, ticker(draft.symbol), draft.description, draft.website, draft.x, draft.telegram].map((text) => text.trim());
  if (!picture) return { why: "Your coin needs a picture.", at: "picture" };
  if (!name) return { why: "Your coin needs a name.", at: "name" };
  if (!symbol) return { why: "Your coin needs a ticker.", at: "symbol" };
  const links = {
    website: website && linkOf(website),
    x: x && account(x, ["x.com", "twitter.com"], /^\w{1,15}$/),
    telegram: telegram && account(telegram, ["t.me", "telegram.me"], /^\w{4,32}$/),
  };
  if (links.website === null) return { why: "That website is not a link.", at: "website" };
  if (links.x === null) return { why: "That is not an account on X.", at: "x" };
  if (links.telegram === null) return { why: "That is not a name on Telegram.", at: "telegram" };
  const { pair, fees, burn } = draft;
  return { picture, name: fitting(name, MOST.name), symbol: fitting(symbol, MOST.symbol), description, website: links.website, x: links.x, telegram: links.telegram, sol: Number(draft.sol) || 0, pair: pair.mint, fees, burn: fees !== "burn" ? null : burn === SELF ? SELF : burn.mint };
}

/** So much of the fees is not ours. */
const THEIRS = 0.8;
/** Against SOL and dollars pump.fun changes the fee when the coin bonds, and then it goes by the market cap. */
const before = (pair: Pair) => (isMoney(pair) ? " before the bond" : "");

/** What each of the three choices means, in one sentence that fits into a line. */
export function meaning(fees: Fees, pair: Pair): string {
  const part = `${Number((pair.fee * THEIRS * 100).toFixed(2))}% of every trade${before(pair)}`;
  if (isMoney(pair)) return { creator: `You earn ${part}.`, holders: `Holders share ${part}.`, burn: `${part} burns a coin.` }[fees];
  return { creator: `You earn ${part}.`, holders: `Everyone who holds the coin shares ${part}.`, burn: `${part} buys a coin and burns it forever.` }[fees];
}

/** What a trade pays to whom, told with a hundred dollars. */
export function example({ pair, fees, burn, symbol }: Pick<Draft, "pair" | "fees" | "burn" | "symbol">): string {
  const [theirs, ours] = [THEIRS, 1 - THEIRS].map((part) => `$${(pair.fee * part * 100).toFixed(2)}`);
  const burned = burn === SELF ? calledOwn(symbol, "your coin") : called(burn);
  const goes = {
    creator: `${theirs} goes to you and ${ours} to Blood Client`,
    holders: `${theirs} is shared among the holders and ${ours} goes to Blood Client`,
    burn: `${theirs} buys and burns ${burned} and ${ours} goes to Blood Client`,
  }[fees];
  return `Of every $100 traded${before(pair)}, ${goes}.`;
}

/** A curve sells this much of all its coins, and then the tank is full. */
const FOR_SALE = 0.7931;
/** How high the blood stands for a part of all coins. The fins hide the lowest of it, and a small first buy is to be seen too. */
export const fuelOf = (part: number): number => (part > 0 ? 0.32 + 0.68 * Math.sqrt(Math.min(part / FOR_SALE, 1)) : 0);
