import "server-only";
import { GET as candles } from "@/app/api/candles/[mint]/route";
import { GET as live } from "@/app/api/live/route";
import { GET as market } from "@/app/api/market/[...path]/route";

// Some of the doors of this site, for whoever stands behind them already: what each of them says to a visitor, without another trip.

export type Said = [status: number, text: string];

export const read = async (answer: Response): Promise<Said> => [answer.status, answer.status === 200 ? await answer.text() : "null"];

/** What one of them says to the visitor with these headers, at an address like "market/of/<mint>". */
export async function knock(path: string, headers: Headers): Promise<Said> {
  const url = new URL(`/api/${path}`, "http://inside");
  const [door, ...rest] = url.pathname.split("/").slice(2);
  const same = new Request(url, { headers });
  if (door === "live" && !rest.length) return read(await live());
  if (door === "market" && rest.length) return read(await market(same, { params: Promise.resolve({ path: rest.map(decodeURIComponent) }) }));
  if (door === "candles" && rest.length === 1) return read(await candles(same, { params: Promise.resolve({ mint: rest[0] }) }));
  return [400, "null"];
}
