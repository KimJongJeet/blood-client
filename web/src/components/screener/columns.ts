import type { Frame } from "@/lib/market";
import type { Sort } from "./view";

// Decluttered, high-signal compound columns for the Blood Screener terminal table.
// Replaces 18 cramped single-figure columns with 10 breathable two-line compound columns + Quick Buy.

export type Column = {
  /** What a click on its heading sorts by, or `"buy"` for the pinned quick-action column. */
  id: Sort | "buy";
  name: string;
  hint: string;
  /** Responsive visibility classes applied to both header and row cells. */
  hides?: string;
  left?: boolean;
};

const [LG, XL, FULL] = ["max-lg:hidden", "max-xl:hidden", "max-[84rem]:hidden"];

/** Read directly from blocks by our Blood node (`Age` also displays `in blocks` count below). */
export const OURS: Column[] = [
  { id: "age", name: "Age", hint: "Age since creation block and total block tx mentions" },
  { id: "beats", name: "Pulse 2m", hint: "Block transactions naming this coin over the last two minutes", left: true },
];

/** Age column for tabs that include tokens outside the Blood node's live launch window. */
export const THEIR_AGE: Column = { id: "age", name: "Age", hint: "Time since token creation" };

/** Market, flow, risk, curve, and instant Quick Buy columns. Single active-frame change removes 4x duplicate columns. */
export function marketColumns(frame: Frame, drawn: boolean): Column[] {
  return [
    { id: "cap", name: "Mcap / Liq", hint: "Market cap (primary) and pool liquidity below" },
    { id: frame, name: drawn ? `${frame} %` : `${frame} % / Price`, hint: drawn ? `Price change and 24h trend over ${frame}` : `Price change over ${frame} and current token price below` },
    { id: "volume", name: "Vol / Net", hint: `Total ${frame} volume and signed net buy/sell flow below` },
    { id: "txs", name: "Txns", hint: `${frame} buys vs sells count and ratio bar`, hides: LG },
    { id: "holders", name: "Holders", hint: `Total holders and active ${frame} traders below`, hides: XL },
    { id: "top", name: "Audit", hint: "Top 10 share, Dev share, Snipers, Insiders, and active mint/freeze risk", hides: FULL },
    { id: "curve", name: "Curve", hint: "Bonding curve progress or graduated status", hides: LG },
    { id: "buy", name: "Quick buy", hint: "Instant 0% Blood fee swap sent straight to the leader" },
  ];
}

/** Visibility classes by logical cell key so Row and Screener stay strictly locked in sync. */
export const HIDES = {
  txs: LG,
  holders: XL,
  audit: FULL,
  curve: LG,
} as const;

/**
 * Responsive grid tracks for the outer table container.
 * Columns (ours):    # | Coin | Age | Pulse 2m | Mcap/Liq | Frame% | Vol/Net | [Txns] | [Holders] | [Audit] | [Curve] | Quick buy
 * Columns (theirs):  # | Coin | Age |            Mcap/Liq | Frame% | Vol/Net | [Txns] | [Holders] | [Audit] | [Curve] | Quick buy
 */
export const WIDTHS = [
  "group/table",
  "[--head:32px_minmax(176px,2.7fr)] xl:[--head:32px_minmax(216px,2.9fr)]",
  "[--ours:minmax(62px,0.72fr)_88px] xl:[--ours:minmax(68px,0.75fr)_94px]",
  // md (768-1023px): Mcap/Liq | Frame% | Vol/Net | Quick buy
  "[--theirs:minmax(94px,1.05fr)_minmax(76px,0.85fr)_minmax(90px,1fr)_96px]",
  // lg (1024-1279px): + Txns + Curve
  "lg:[--theirs:minmax(96px,1.05fr)_minmax(78px,0.85fr)_minmax(94px,1fr)_minmax(80px,0.85fr)_minmax(78px,0.82fr)_102px]",
  // xl (1280-1343px): + Holders
  "xl:[--theirs:minmax(100px,1.08fr)_minmax(80px,0.86fr)_minmax(96px,1fr)_minmax(84px,0.88fr)_minmax(76px,0.8fr)_minmax(80px,0.84fr)_104px]",
  // 84rem+ (1344px+, includes 1440px desktop!): + Audit (fixed 2x2 icon-first Top 10 / Dev / Snipers / Insiders)
  "min-[84rem]:[--theirs:minmax(98px,1.02fr)_minmax(86px,0.88fr)_minmax(94px,0.98fr)_minmax(82px,0.84fr)_minmax(74px,0.76fr)_minmax(138px,1.18fr)_minmax(78px,0.8fr)_106px]",
].join(" ");

export const GRID = "grid [grid-template-columns:var(--head)_var(--ours)_var(--theirs)]";
export const THEIR_GRID = "grid [grid-template-columns:var(--head)_minmax(62px,0.72fr)_var(--theirs)]";
export const OUR_SPAN = "col-span-2";
/** Market columns after `#`, `Coin`, `Age`, `Pulse 2m`. */
export const THEIR_SPAN = "col-start-5 -col-end-1";
/** All columns after `#`, `Coin`. */
export const ALL_SPAN = "col-start-3 -col-end-1";
