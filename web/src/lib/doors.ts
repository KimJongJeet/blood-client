import "server-only";

// Some of the doors of this site, for whoever stands behind them already: what each of them says to a visitor, without another trip. What is
// behind a door is loaded when somebody knocks, so that a page on a server that is just starting does not wait for all of them.

export type Said = [status: number, text: string];

export const read = async (answer: Response): Promise<Said> => [answer.status, answer.status === 200 ? await answer.text() : "null"];

/** What one of them says to the visitor with these headers, at an address like "market/of/<mint>". */
export async function knock(path: string, headers: Headers): Promise<Said> {
  const url = new URL(`/api/${path}`, "http://inside");
  const [door, ...rest] = url.pathname.split("/").slice(2);
  const same = new Request(url, { headers });
  const at = <P>(params: P) => ({ params: Promise.resolve(params) });
  if (door === "live" && !rest.length) return read(await (await import("@/app/api/live/route")).GET());
  if (door === "list" && !rest.length) return read(await (await import("@/app/api/list/route")).GET(same));
  if (door === "faces" && rest.length === 1) return read(await (await import("@/app/api/faces/[mints]/route")).GET(same, at({ mints: rest[0] })));
  if (door === "market" && rest.length) return read(await (await import("@/app/api/market/[...path]/route")).GET(same, at({ path: rest.map(decodeURIComponent) })));
  if (door === "candles" && rest.length === 1) return read(await (await import("@/app/api/candles/[mint]/route")).GET(same, at({ mint: rest[0] })));
  return [400, "null"];
}
