import { isTooMuch } from "@/lib/pace";
import { allPools } from "@/lib/pool-list";
import { ADDRESS, fresh, refuse, rpc } from "@/lib/rpc";
import { type Held, worthOf } from "@/lib/token";
import { facts } from "@/lib/token-facts";

const PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];

interface Parsed {
  account: { data: { parsed: { info: { mint: string; tokenAmount: { amount: string; decimals: number } } } } };
}

/** What a wallet holds: its SOL in lamports, and its tokens, the most valuable first. */
export async function GET(request: Request, { params }: RouteContext<"/api/wallet/[address]">) {
  if (isTooMuch(request, "wallet", 90)) return refuse("Too much at once. Wait a minute.", 429);
  const { address } = await params;
  if (!ADDRESS.test(address)) return refuse("This is no address.", 400);
  try {
    const [sol, ...accounts] = await Promise.all([
      rpc<{ value: number }>("getBalance", address, { commitment: "confirmed" }),
      ...PROGRAMS.map((programId) =>
        rpc<{ value: Parsed[] }>("getTokenAccountsByOwner", address, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }),
      ),
    ]);
    const amounts = new Map<string, bigint>();
    for (const { account } of accounts.flatMap(({ value }) => value)) {
      const { mint, tokenAmount } = account.data.parsed.info;
      // A single one without decimals is a picture, not money.
      if (tokenAmount.amount === "0" || (tokenAmount.decimals === 0 && tokenAmount.amount === "1")) continue;
      amounts.set(mint, (amounts.get(mint) ?? 0n) + BigInt(tokenAmount.amount));
    }
    const pools = await allPools().catch(() => []);
    const shares: Held[] = pools.flatMap((pool) => {
      const amount = amounts.get(pool.sharesMint);
      if (!amount) return [];
      amounts.delete(pool.sharesMint);
      const worth = worthOf(pool);
      return [{ mint: pool.sharesMint, symbol: `${pool.a.symbol} / ${pool.b.symbol}`, name: "Share of a pool", image: null, decimals: 9, newer: false, price: worth && worth / (Number(pool.shares) / 1e9), amount: amount.toString(), pool: pool.address }];
    });
    const known = await facts([...amounts.keys()].slice(0, 100));
    const tokens: Held[] = [...shares, ...[...known.values()].map((token) => ({ ...token, amount: amounts.get(token.mint)!.toString() }))];
    const value = ({ price, amount, decimals }: Held) => (price ?? 0) * (Number(amount) / 10 ** decimals);
    return fresh({ sol: String(sol.value), tokens: tokens.sort((x, y) => value(y) - value(x)) });
  } catch {
    return refuse("The wallet cannot be read right now.", 502);
  }
}
