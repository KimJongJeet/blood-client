import { KNOWN_FUNDERS, type KnownFunderInfo } from "../forensics-read.ts";

/** pump.fun's own agent, which trades along in every coin that was made in Mayhem Mode. With such a coin it gets a billion of it, as many as
 *  the curve does. The address belongs to their program, so nobody has a key to it. */
export const [MAYHEM_AGENT, MAYHEM_NAME] = ["BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s", "Mayhem agent"];
const AGENT: KnownFunderInfo = { label: MAYHEM_NAME, kind: "bot" };

/** An address that everybody knows: an exchange, a bridge, a bot. It has paid thousands, so it links nobody. */
export const whoIs = (address: string): KnownFunderInfo | null => (address === MAYHEM_AGENT ? AGENT : (KNOWN_FUNDERS.get(address) ?? null));
