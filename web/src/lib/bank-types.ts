// What the heart tells the site (`GET /bank` of the heart, `/api/bank` of the site). Amounts are whole units:
// of the pair's coin (SOL, as a rule) or of our coin. Times are milliseconds.

export type BankCoin = {
  mint: string;
  name: string;
  symbol: string;
  image: string | null;
  /** The symbol of the coin it is paired with, "SOL" as a rule. */
  quote: string;
  /** US dollars for one coin, and for all of them. */
  price: number;
  cap: number;
  stage: "curve" | "pool";
  /** How full the bonding curve is, 0 to 1. */
  progress: number;
};

export type Bank = {
  /** Null until the coin is launched; every number below is 0 and every list empty then. */
  coin: BankCoin | null;
  /** US dollars for one unit of the pair's coin. */
  usd: number;
  /** All creator fees so far, those that still wait on pump.fun included. */
  earned: number;
  /** Fees that wait on pump.fun. */
  waiting: number;
  /** Spent on buying the coin back, and how many coins that brought. */
  spent: number;
  bought: number;
  /** Coins the wallet holds. */
  held: number;
  /** Coins of the bank that lie in a lock, which part of all coins that is, and the page that shows it. The site's server adds it. */
  locked?: { coins: number; share: number; page: string };
  /** Paid for the node. */
  node: number;
  /** The next buy: it happens as soon as `has` reaches `needs`. */
  next: { has: number; needs: number };
  /** One row a day (UTC, days since 1970), oldest first, no gaps. */
  days: [day: number, earned: number, spent: number, bought: number][];
  /** The last 100, newest first. */
  buys: [signature: string, at: number, spent: number, bought: number][];
  claims: [signature: string, at: number, received: number][];
  /** From when these numbers are: the time of the block that the heart has read them at, a minute or two ago. 0 before its first look. */
  at: number;
  /** The bank's wallet. The site's server adds it once the coin is launched: before that nobody should see who launches. */
  wallet?: string;
};
