// What somebody says to launch a coin, and whether it can be sent as it is. Nothing here needs a browser.

/** What pump.fun takes: bytes of UTF-8 for the two names, and bytes for the picture. */
export const MOST = { name: 32, symbol: 10, picture: 15 * 1024 * 1024 };
export const PICTURES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** The form while somebody fills it in. */
export type Draft = { picture: File | null; name: string; symbol: string; sol: string; description: string; website: string; x: string; telegram: string };
/** All of it checked and trimmed: whole links or nothing, and no first buy if `sol` is 0. */
export type LaunchForm = Omit<Draft, "picture" | "sol"> & { picture: File; sol: number };
export const EMPTY: Draft = { picture: null, name: "", symbol: "", sol: "", description: "", website: "", x: "", telegram: "" };

/** What is wrong, in a sentence, and which field it is about. */
export type Wrong = { why: string; at?: keyof Draft };

/** As much of a text as fits into so many bytes, and never half a character. */
export function fitting(text: string, most: number): string {
  const bytes = new TextEncoder();
  let left = most;
  let fits = "";
  for (const one of text) {
    left -= bytes.encode(one).length;
    if (left < 0) break;
    fits += one;
  }
  return fits;
}

/** A whole link, or null if this is none. */
export function linkOf(text: string): string | null {
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(text) ? text : `https://${text}`);
    return /^https?:$/.test(url.protocol) && /^[^.\s]+(\.[^.\s]+)+$/.test(url.hostname) && !url.username ? url.href : null;
  } catch {
    return null;
  }
}

/** The link to an account: from its name, with or without the @, or from a link to one of `hosts`. */
function account(text: string, hosts: string[], name: RegExp): string | null {
  const plain = text.replace(/^@/, "");
  if (name.test(plain)) return `https://${hosts[0]}/${plain}`;
  const link = linkOf(text);
  return link && hosts.includes(new URL(link).hostname.replace(/^www\./, "")) ? link : null;
}

export function pictureWrong({ type, size }: Pick<File, "type" | "size">): Wrong | null {
  if (!PICTURES.includes(type)) return { why: "That file is not a picture.", at: "picture" };
  return size > MOST.picture ? { why: "The picture is larger than 15 MB.", at: "picture" } : null;
}

/** The form as it can be sent, or the first thing that is wrong with it. */
export function check(draft: Draft): LaunchForm | Wrong {
  const { picture } = draft;
  const [name, symbol, description, website, x, telegram] = [draft.name, draft.symbol.replace(/^\s*\$/, ""), draft.description, draft.website, draft.x, draft.telegram].map((text) => text.trim());
  if (!picture) return { why: "Your coin needs a picture.", at: "picture" };
  if (!name) return { why: "Your coin needs a name.", at: "name" };
  if (!symbol) return { why: "Your coin needs a ticker.", at: "symbol" };
  const links = {
    website: website && linkOf(website),
    x: x && account(x, ["x.com", "twitter.com"], /^\w{1,15}$/),
    telegram: telegram && account(telegram, ["t.me", "telegram.me"], /^\w{4,32}$/),
  };
  if (links.website === null) return { why: "That website is not a link.", at: "website" };
  if (links.x === null) return { why: "That is not an account on X.", at: "x" };
  if (links.telegram === null) return { why: "That is not a name on Telegram.", at: "telegram" };
  return { picture, name: fitting(name, MOST.name), symbol: fitting(symbol, MOST.symbol), description, website: links.website, x: links.x, telegram: links.telegram, sol: Number(draft.sol) || 0 };
}

/** A curve sells this much of all its coins, and then the tank is full. */
const FOR_SALE = 0.7931;
/** How high the blood stands for a part of all coins. The fins hide the lowest of it, and a small first buy is to be seen too. */
export const fuelOf = (part: number): number => (part > 0 ? 0.32 + 0.68 * Math.sqrt(Math.min(part / FOR_SALE, 1)) : 0);
