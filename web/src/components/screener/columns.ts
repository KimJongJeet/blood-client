import type { Sort } from "./view";

// The columns of the table. The ones that come from one source stand side by side.

export type Column = { /** What a click on its name sorts by. The trend is only looked at. */ id: Sort | "trend"; name: string; hint: string; /** The windows it has no room in, as classes. */ hides?: string; left?: boolean };

const [LG, XL, FULL] = ["max-lg:hidden", "max-xl:hidden", "max-[90rem]:hidden"];

/** Read from blocks by our node. */
export const OURS: Column[] = [
  { id: "age", name: "Age", hint: "Since the block it was made in" },
  { id: "beats", name: "Last 2 min", hint: "Transactions in blocks that name the coin, three seconds to a bar", left: true },
  { id: "named", name: "In blocks", hint: "Transactions in blocks that name the coin, since it was made", hides: XL },
];
/** The age of a coin that our node did not see being made. */
export const THEIR_AGE: Column = { id: "age", name: "Age", hint: "Since it was made" };
/** From Jupiter. On a tablet there is one change of the price, the one in the chosen time. The coins our node saw being made
 *  are hardly ever older than six hours: theirs is there once there is room for a figure that says the same as its neighbour. */
export const THEIRS: Column[] = [
  { id: "price", name: "Price", hint: "In dollars" },
  { id: "txs", name: "Txns", hint: "Buys and sells in the chosen time, and the share of both", hides: LG },
  { id: "volume", name: "Volume", hint: "Dollars bought and sold in the chosen time" },
  { id: "traders", name: "Traders", hint: "Wallets that traded it in the chosen time", hides: FULL },
  { id: "5m", name: "5m", hint: "Change of the price in 5 minutes", hides: "max-lg:group-not-data-[frame=5m]/table:hidden" },
  { id: "1h", name: "1h", hint: "Change of the price in an hour", hides: "max-lg:group-not-data-[frame=1h]/table:hidden" },
  { id: "6h", name: "6h", hint: "Change of the price in 6 hours", hides: "max-lg:group-not-data-[frame=6h]/table:hidden lg:max-[90rem]:hidden lg:max-[100rem]:group-data-ours/table:hidden" },
  { id: "24h", name: "24h", hint: "Change of the price in 24 hours", hides: "max-lg:group-not-data-[frame=24h]/table:hidden" },
  { id: "trend", name: "Last 24h", hint: "The way its price took in the last 24 hours, as far as the changes tell it", hides: "group-not-data-trend/table:hidden" },
  { id: "liquidity", name: "Liquidity", hint: "Dollars in its pools", hides: LG },
  { id: "cap", name: "Mcap", hint: "Market cap" },
  { id: "holders", name: "Holders", hint: "Wallets that hold it", hides: XL },
  { id: "top", name: "Top 10", hint: "Share of the ten largest holders", hides: XL },
  { id: "dev", name: "Creator", hint: "Share the creator holds", hides: FULL },
  { id: "curve", name: "Curve", hint: "How far it is on its launchpad's curve", hides: XL },
];
/** The same classes for the cells below. */
export const HIDES = Object.fromEntries([...OURS, ...THEIRS].map(({ id, hides = "" }) => [id, hides]));

/** The widths, for the element around the table. It says as data whose columns there are, whether the trend is one of them, and
 *  which time is chosen. A bar for scrolling takes 15 pixels away: at the start of each step they are left over. */
export const WIDTHS = [
  "group/table",
  "[--head:30px_minmax(150px,4fr)] lg:[--head:30px_minmax(160px,4fr)] min-[90rem]:[--head:30px_minmax(184px,4fr)]",
  "[--ours:minmax(44px,.6fr)_94px] xl:[--ours:minmax(44px,.6fr)_94px_minmax(60px,.8fr)]",
  "data-trend:[--trend:minmax(66px,1fr)]",
  // Price, volume, change, trend, market cap.
  "[--theirs:minmax(88px,1.3fr)_minmax(62px,1fr)_minmax(64px,1fr)_var(--trend,)_minmax(62px,1fr)]",
  // And transactions, two more changes, liquidity.
  "lg:[--theirs:minmax(88px,1.3fr)_minmax(54px,1fr)_minmax(62px,1fr)_repeat(3,minmax(64px,1fr))_var(--trend,)_repeat(2,minmax(62px,1fr))]",
  // And holders, top ten, curve.
  "xl:[--theirs:minmax(88px,1.3fr)_minmax(52px,1fr)_minmax(62px,1fr)_repeat(3,minmax(64px,1fr))_var(--trend,)_repeat(2,minmax(62px,1fr))_minmax(56px,1fr)_minmax(50px,1fr)_minmax(72px,1fr)]",
  // And traders, creator, the change in six hours.
  "min-[90rem]:[--theirs:minmax(88px,1.3fr)_minmax(56px,1fr)_minmax(64px,1fr)_minmax(56px,1fr)_repeat(4,minmax(64px,1fr))_var(--trend,)_repeat(2,minmax(64px,1fr))_minmax(58px,1fr)_repeat(2,minmax(56px,1fr))_minmax(72px,1fr)]",
  "min-[90rem]:max-[100rem]:data-ours:[--theirs:minmax(88px,1.3fr)_minmax(56px,1fr)_minmax(64px,1fr)_minmax(56px,1fr)_repeat(3,minmax(64px,1fr))_var(--trend,)_repeat(2,minmax(64px,1fr))_minmax(58px,1fr)_repeat(2,minmax(56px,1fr))_minmax(72px,1fr)]",
].join(" ");
/** A line of the table, with our node's columns and without them. */
export const GRID = "grid [grid-template-columns:var(--head)_var(--ours)_var(--theirs)]";
export const THEIR_GRID = "grid [grid-template-columns:var(--head)_minmax(44px,.6fr)_var(--theirs)]";
export const OUR_SPAN = "col-span-2 xl:col-span-3";
/** From the price to the last column. */
export const THEIR_SPAN = "col-start-5 -col-end-1 xl:col-start-6";
/** With the age among them. */
export const ALL_SPAN = "col-start-3 -col-end-1";
