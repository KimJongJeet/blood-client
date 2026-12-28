import "server-only";

// The site's own door to the chain. Browsers never see it, because its address holds a key.

const KEY = process.env.HELIUS_API_KEY;
const DOOR = process.env.RPC_URL ?? (KEY ? `https://mainnet.helius-rpc.com/?api-key=${KEY}` : null);

export class RpcError extends Error {
  readonly data: unknown;
  constructor(message: string, data?: unknown) {
    super(message);
    this.data = data;
  }
}

export async function rpc<T>(method: string, ...params: unknown[]): Promise<T> {
  if (!DOOR) throw new RpcError("There is no door to the chain.");
  const answer = await fetch(DOOR, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  });
  const { result, error } = (await answer.json()) as { result: T; error?: { message: string; data?: unknown } };
  if (error) throw new RpcError(error.message, error.data);
  return result;
}

/** An account as the chain gives it in base64. */
export interface Account {
  data: [bytes: string, encoding: string];
  owner: string;
}

export const bytesOf = (account: Account) => Buffer.from(account.data[0], "base64");

/** An answer for everybody: the CDN keeps it for `seconds`, and hands it out ten times as long while it asks again. */
export const shared = (body: unknown, seconds: number) =>
  Response.json(body, { headers: { "cache-control": `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${seconds * 10}` } });

export const fresh = (body: unknown) => Response.json(body, { headers: { "cache-control": "no-store" } });

export const refuse = (error: string, status: number) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

export const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
