import { KNOWN_FUNDERS, type KnownFunderInfo } from "../forensics-read.ts";

/** An address that everybody knows: an exchange, a bridge, a bot. It has paid thousands, so it links nobody. */
export const whoIs = (address: string): KnownFunderInfo | null => KNOWN_FUNDERS.get(address) ?? null;
