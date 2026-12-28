import { isTooMuch } from "@/lib/pace";
import { refuse, shared } from "@/lib/rpc";
import { facts } from "@/lib/token-facts";

/** The tokens everybody finds in the window without searching. Every one of them has a pool against SOL that the card can use. */
const COMMON = [
  "So11111111111111111111111111111111111111112", // SOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", // cbBTC
  "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", // JUP
  "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", // BONK
  "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", // WIF
  "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv", // PENGU
  "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", // TRUMP
  "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn", // PUMP
  "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", // FARTCOIN
];

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (isTooMuch(request, "tokens", 120)) return refuse("Too much at once. Wait a minute.", 429);
  try {
    return shared({ tokens: [...(await facts(COMMON)).values()] }, 20);
  } catch {
    return refuse("The tokens cannot be read right now.", 502);
  }
}
