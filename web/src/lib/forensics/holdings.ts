import { isAddress, list, number, record } from "../market-read.ts";
import type { Holding, Place } from "./judge.ts";
import { whoIs } from "./known.ts";

// The largest holders of a coin, out of the accounts themselves: every owner once, with all that he has.

const PLACES: Record<string, Place["kind"]> = { pool: "pool", curve: "pool", locked: "lock", lock: "lock", burned: "burn", program: "program" };
const NAMES: Record<Place["kind"], string> = { pool: "Pool", lock: "Locked", burn: "Burned", exchange: "Exchange", program: "Program" };

function placeOf(address: string, kind: unknown, name: unknown): Holding["place"] {
  const known = whoIs(address);
  if (known?.kind === "cex") return { kind: "exchange", name: known.label };
  const what = PLACES[String(kind)];
  return what ? { kind: what, name: typeof name === "string" && name ? name.slice(0, 24) : NAMES[what] } : null;
}

/** The page of the state server, where amounts are whole numbers in text. Null if this is none. */
export function readHoldings(answer: unknown): Holding[] | null {
  const page = record(answer);
  const decimals = number(page.decimals, 0, 30);
  if (decimals === null || !Array.isArray(page.holders)) return null;
  return page.holders.flatMap((raw): Holding[] => {
    const one = record(raw);
    const coins = Number(one.amount) / 10 ** decimals;
    return isAddress(one.owner) && coins > 0 ? [{ address: one.owner, coins, place: placeOf(one.owner, one.kind, one.name) }] : [];
  });
}

/** The page of a hundred holders that the site had before. */
export function readOldHoldings(answer: unknown): Holding[] | null {
  const page = record(answer);
  if (!Array.isArray(page.wallets)) return null;
  return page.wallets.flatMap((row): Holding[] => {
    const cells = list(row);
    const coins = number(cells[2], 0, 1e24) ?? 0;
    return isAddress(cells[0]) && coins > 0 ? [{ address: cells[0], coins, place: placeOf(cells[0], ["wallet", "curve", "pool", "lock"][Number(cells[1])], cells[11]) }] : [];
  });
}
