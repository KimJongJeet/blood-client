import "server-only";
import type { Token } from "../token";
import { facts } from "../token-facts";

/** So many tokens are named in one question. */
const NAMED = 100;
/** The name of a token stays what it is. One that has only its address so far is asked for again. */
const learned = new Map<string, Token>();
const nameless = (mint: string) => learned.get(mint)?.symbol.includes("…") ?? true;

/** Every name that anybody has asked for. */
export const names: ReadonlyMap<string, Token> = learned;

/** The same, once these tokens are among them. Throws if somebody could not answer. */
export async function namesOf(mints: string[]): Promise<ReadonlyMap<string, Token>> {
  const open = mints.filter(nameless);
  for (let i = 0; i < open.length; i += NAMED) {
    for (const [mint, token] of await facts(open.slice(i, i + NAMED))) learned.set(mint, token);
  }
  return names;
}
