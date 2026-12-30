// Zero outside services policy: Blood Client serves all market, trade, holder, and pool data
// strictly from our own Blood node (`/api/market/*`, `/api/candles/*`, `/api/tokens/*`).
// This module never contacts any third-party aggregator or external API.

export type Answer = { coins: unknown[]; full: boolean };

/** Returns an empty answer without calling any outside service. */
export async function coins(_kind: "search" | "toptrending", _what: string): Promise<Answer> {
  return { coins: [], full: false };
}

/** Returns null without calling any outside service. */
export async function page(_path: string): Promise<unknown> {
  return null;
}
