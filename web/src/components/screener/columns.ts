import type { Sort } from "./view";

// The columns of the table. The ones that come from one source stand side by side.

export type Column = { id: Sort; name: string; hint: string; /** Hidden in windows narrower than that. */ from?: "xl" | "full"; left?: boolean };

/** Read from blocks by our node. */
export const OURS: Column[] = [
  { id: "age", name: "Age", hint: "Since the block it was made in" },
  { id: "beats", name: "Last 2 min", hint: "Transactions in blocks that name the coin, three seconds to a bar", left: true },
  { id: "named", name: "In blocks", hint: "Transactions in blocks that name the coin, since it was made", from: "xl" },
];
/** The age of a coin that our node did not see being made. */
export const THEIR_AGE: Column = { id: "age", name: "Age", hint: "Since it was made" };
/** From Jupiter. */
export const THEIRS: Column[] = [
  { id: "price", name: "Price", hint: "In dollars" },
  { id: "txs", name: "Txns", hint: "Buys and sells in the chosen time, and the share of both" },
  { id: "volume", name: "Volume", hint: "Dollars bought and sold in the chosen time" },
  { id: "traders", name: "Traders", hint: "Wallets that traded it in the chosen time", from: "full" },
  { id: "5m", name: "5m", hint: "Change of the price in 5 minutes" },
  { id: "1h", name: "1h", hint: "Change of the price in an hour" },
  { id: "6h", name: "6h", hint: "Change of the price in 6 hours", from: "full" },
  { id: "24h", name: "24h", hint: "Change of the price in 24 hours" },
  { id: "liquidity", name: "Liquidity", hint: "Dollars in its pools" },
  { id: "cap", name: "Mcap", hint: "Market cap" },
  { id: "holders", name: "Holders", hint: "Wallets that hold it", from: "xl" },
  { id: "top", name: "Top 10", hint: "Share of the ten largest holders", from: "xl" },
  { id: "dev", name: "Creator", hint: "Share the creator holds", from: "full" },
  { id: "curve", name: "Curve", hint: "How far it is on its launchpad's curve", from: "xl" },
];

export const HIDES = { xl: "max-xl:hidden", full: "max-[90rem]:hidden" };

/** The widths, for the element around the table. */
export const WIDTHS = [
  "[--head:30px_minmax(184px,4fr)]",
  "[--ours:minmax(44px,.6fr)_94px] xl:[--ours:minmax(44px,.6fr)_94px_minmax(60px,.8fr)]",
  "[--theirs:minmax(88px,1.3fr)_minmax(58px,1fr)_repeat(6,minmax(64px,1fr))]",
  "xl:[--theirs:minmax(88px,1.3fr)_minmax(58px,1fr)_repeat(6,minmax(64px,1fr))_minmax(58px,1fr)_minmax(56px,1fr)_minmax(72px,1fr)]",
  "min-[90rem]:[--theirs:minmax(88px,1.3fr)_minmax(58px,1fr)_minmax(64px,1fr)_minmax(56px,1fr)_repeat(6,minmax(64px,1fr))_minmax(58px,1fr)_repeat(2,minmax(56px,1fr))_minmax(72px,1fr)]",
].join(" ");
/** A line of the table, with our node's columns and without them. */
export const GRID = "grid [grid-template-columns:var(--head)_var(--ours)_var(--theirs)]";
export const THEIR_GRID = "grid [grid-template-columns:var(--head)_minmax(44px,.6fr)_var(--theirs)]";
export const OUR_SPAN = "col-span-2 xl:col-span-3";
export const THEIR_SPAN = "col-span-8 xl:col-span-11 min-[90rem]:col-span-14";
/** With the age among them. */
export const ALL_SPAN = "col-span-9 xl:col-span-12 min-[90rem]:col-span-15";
