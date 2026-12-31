import type { Frame } from "@/lib/market";
import { amount, dollars } from "@/lib/money";
import { type Range, TIMED, type View } from "./view";

// The figures that somebody types into the filters, and what they are called.

type Kind = "time" | "money" | "share" | "count";
/** What a range is called beside its fields, what its figures are, and what it is called where nothing stands around it. */
export const TOLD: Record<Range, readonly [name: string, kind: Kind, whole?: string]> = {
  age: ["Age", "time"],
  cap: ["Market cap", "money"],
  liquidity: ["Liquidity", "money"],
  curve: ["Curve %", "share", "Curve"],
  holders: ["Holders", "count"],
  top: ["Top 10 %", "share", "Top 10 hold"],
  snipers: ["Snipers %", "share", "Snipers hold"],
  dev: ["Creator %", "share", "Creator holds"],
  change: ["Price %", "share", "Price"],
  volume: ["Volume", "money"],
  txs: ["Transactions", "count"],
  buys: ["Buys", "count"],
  sells: ["Sells", "count"],
  traders: ["Traders", "count"],
  coins: ["Coins made", "count", "Creator made"],
  bonds: ["Coins bonded", "count", "Creator bonded"],
};

const SIZES: Record<string, number> = { "": 1, "%": 1, k: 1e3, m: 1e6, b: 1e9 };
const TIMES: Record<string, number> = { "": 1, s: 1 / 60, m: 1, h: 60, d: 1440 };

/** `10k`, `$1.5M`, `250`, `5%`, and for ages `30s`, `5m`, `2h`, `1d`, or minutes without a letter. A comma is a point, unless three digits come
 *  after it. Only a price can fall. Null for anything else. */
export function toNumber(text: string, range: Range): number | null {
  const plain = text.trim().replace(/,(?=\d{3}(?!\d))/g, "").replace(",", ".");
  const [, minus, digits, unit = ""] = /^(-?)\s*\$?\s*(\d+(?:\.\d*)?|\.\d+)\s*([a-z%]?)[a-z]*$/i.exec(plain) ?? [];
  const by = (TOLD[range][1] === "time" ? TIMES : SIZES)[unit?.toLowerCase()];
  if (!digits || !by || (minus && range !== "change")) return null;
  return Number(digits) * by * (minus ? -1 : 1);
}

/** 2.50K is 2.5K and 2.00K is 2K. */
const brief = (text: string) => text.replace(/(\.\d*?)0+(?=\D|$)/, "$1").replace(/\.(?=\D|$)/, "");
/** In the largest unit that says it exactly. */
const lasts = (minutes: number) => {
  const [size, unit] = ([[1440, "d"], [60, "h"], [1, "m"]] as const).find(([size]) => minutes >= size && Number.isInteger(minutes / size)) ?? [1 / 60, "s"];
  return `${Math.round(minutes / size)}${unit}`;
};

/** As it stands in a field. */
export const toText = (n: number | null, range: Range): string => (n === null ? "" : TOLD[range][1] === "time" ? lasts(n) : TOLD[range][1] === "share" ? `${n}` : brief(amount(n)));
const shown = (n: number, range: Range) => (TOLD[range][1] === "money" ? brief(dollars(n)) : `${toText(n, range)}${TOLD[range][1] === "share" ? "%" : ""}`);

/** `Market cap $10K to $1M`, `Creator holds at most 5%`, `Volume 1h at least $5K`. */
export function inWords(range: Range, view: View): string {
  const [least, most] = view.bounds[range] ?? [null, null];
  const [name, , whole = name] = TOLD[range];
  const time: Frame | "" = TIMED.includes(range) ? view.frame : "";
  const span = least !== null && most !== null ? `${shown(least, range)} to ${shown(most, range)}` : least !== null ? `at least ${shown(least, range)}` : `at most ${shown(most ?? 0, range)}`;
  return [whole, time, span].filter(Boolean).join(" ");
}
