import "server-only";
import { plain } from "./format";
import { type Account, bytesOf, rpc } from "./rpc";
import { SOL_MINT, type Token } from "./token";

// Names, pictures and prices of tokens. Jupiter knows them for nearly every token; what it has not seen yet is read from
// the mint itself.

const SEARCH = "https://lite-api.jup.ag/tokens/v2/search?query=";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", TOKEN_2022];
/** A price is asked for again after this long. */
const FRESH_MS = 20_000;
const MOST = 5_000;

interface Listed {
  id: string;
  name: string;
  symbol: string;
  icon?: string | null;
  decimals: number;
  tokenProgram: string;
  usdPrice?: number | null;
}

/** `null` stands for an address that is no token. */
const known = new Map<string, { token: Token | null; at: number }>();

/** Only pictures that come over https from a named host: they are shown as they are. */
const picture = (url: unknown) => (typeof url === "string" && /^https:\/\/[^\s"'<>]+$/.test(url) && url.length < 600 ? url : null);

const text = (value: unknown, most: number) => (typeof value === "string" ? plain(value, most) : "");

export const fromJupiter = (one: Listed): Token => ({
  mint: one.id,
  symbol: text(one.symbol, 14) || "?",
  // Nobody calls it "Wrapped SOL" here: it is wrapped and unwrapped on the way.
  name: one.id === SOL_MINT ? "Solana" : text(one.name, 40) || "?",
  image: picture(one.icon),
  decimals: one.decimals,
  newer: one.tokenProgram === TOKEN_2022,
  price: typeof one.usdPrice === "number" && one.usdPrice > 0 ? one.usdPrice : null,
});

/** The name inside a Token-2022 mint: extension 19 behind the 166 bytes that every such mint starts with. */
function written(bytes: Buffer): { name: string; symbol: string } | null {
  for (let at = 166; at + 4 <= bytes.length; ) {
    const [kind, length] = [bytes.readUInt16LE(at), bytes.readUInt16LE(at + 2)];
    if (kind === 0) return null;
    if (kind === 19) {
      // The update authority and the mint come first, then strings with their length in front.
      let next = at + 4 + 64;
      const string = () => {
        const size = bytes.readUInt32LE(next);
        next += 4 + size;
        return bytes.toString("utf8", next - size, next);
      };
      return { name: text(string(), 40), symbol: text(string(), 14) };
    }
    at += 4 + length;
  }
  return null;
}

async function fromChain(mints: string[]): Promise<Token[]> {
  const { value } = await rpc<{ value: (Account | null)[] }>("getMultipleAccounts", mints, { encoding: "base64" });
  return value.flatMap((account, i) => {
    if (!account || !PROGRAMS.includes(account.owner)) return [];
    const bytes = bytesOf(account);
    // A mint is 82 bytes, or longer with the kind of account written behind the 165th.
    if (bytes.length !== 82 && !(bytes.length > 165 && bytes[165] === 1)) return [];
    const mint = mints[i];
    const named = bytes.length > 166 ? written(bytes) : null;
    const symbol = named?.symbol || `${mint.slice(0, 4)}…${mint.slice(-4)}`;
    return [{ mint, symbol, name: named?.name || symbol, image: null, decimals: bytes[44], newer: account.owner === TOKEN_2022, price: null }];
  });
}

/** What is known about each of these mints, at most a hundred. What is no mint is left out. */
export async function facts(mints: string[]): Promise<Map<string, Token>> {
  const now = Date.now();
  const old = mints.filter((mint) => now - (known.get(mint)?.at ?? 0) > FRESH_MS).slice(0, 100);
  if (old.length) {
    const learn = (token: Token) => known.set(token.mint, { token, at: now });
    try {
      const answer = await fetch(SEARCH + old.join(","), { cache: "no-store", signal: AbortSignal.timeout(4_000) });
      if (answer.ok) for (const one of (await answer.json()) as Listed[]) if (old.includes(one.id)) learn(fromJupiter(one));
    } catch {
      // The chain still knows the decimals, and what was known before stands.
    }
    const strangers = old.filter((mint) => !known.get(mint)?.token);
    if (strangers.length) for (const token of await fromChain(strangers)) learn(token);
    for (const mint of strangers) if (!known.get(mint)?.token) known.set(mint, { token: null, at: now });
    if (known.size > MOST) for (const mint of [...known.keys()].slice(0, known.size - MOST)) known.delete(mint);
  }
  return new Map(mints.flatMap((mint) => {
    const token = known.get(mint)?.token;
    return token ? [[mint, token] as const] : [];
  }));
}
