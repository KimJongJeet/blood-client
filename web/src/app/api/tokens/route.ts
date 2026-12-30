import { KNOWN_TOKENS } from "@/lib/known-tokens";
import { isTooMuch } from "@/lib/pace";
import { refuse, shared } from "@/lib/rpc";
import type { Token } from "@/lib/token";
import { facts } from "@/lib/token-facts";

export const dynamic = "force-dynamic";

/** The tokens everybody finds in the window without searching. Every one of them has a pool against SOL that the card can use. */
export async function GET(request: Request) {
  if (isTooMuch(request, "tokens", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const now = await facts(KNOWN_TOKENS.map(({ mint }) => mint)).catch(() => new Map<string, Token>());
  return shared({ tokens: KNOWN_TOKENS.map((token) => now.get(token.mint) ?? token) }, 20);
}
