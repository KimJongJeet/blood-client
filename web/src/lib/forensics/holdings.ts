import type { Kind, Owner } from "../holders-read.ts";
import type { Holding, Place } from "./judge.ts";
import { MAYHEM_AGENT, MAYHEM_NAME, whoIs } from "./known.ts";

// Who of the owners of a coin is a person, and what the others are.

const PLACES: Record<Kind, Place["kind"] | null> = { wallet: null, vault: "program", pool: "pool", lock: "lock", burn: "burn" };
const NAMES: Record<Place["kind"], string> = { pool: "Pool", lock: "Locked", burn: "Burned", exchange: "Exchange", program: "Program" };

export function holdingOf({ address, coins, kind, name }: Pick<Owner, "address" | "coins" | "kind" | "name">): Holding {
  if (address === MAYHEM_AGENT) return { address, coins, place: { kind: "program", name: MAYHEM_NAME } };
  const known = whoIs(address);
  const what = known?.kind === "cex" ? "exchange" : PLACES[kind];
  return { address, coins, place: what && { kind: what, name: (what === "exchange" ? known?.label : name) || NAMES[what] } };
}
