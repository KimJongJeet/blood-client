import { type Move, moveOf, type Moves } from "@/lib/explorer-moves";
import { parseRpcTx, parseStateAddressTokens, parseSvmAddress, programLabel } from "@/lib/explorer-read";
import { KNOWN_FUNDERS } from "@/lib/forensics-read";
import { readMarket, readState } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse, rpc, rpcEach, shared } from "@/lib/rpc";
import { facts } from "@/lib/token-facts";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
const MOST_REQUESTS = 240;
/** So many transactions are on a page, and in so many of its coin accounts we look for what a wallet was sent. */
const [ROWS, ACCOUNTS] = [25, 200];
/** So many are looked through at once for those that did not fail, and so many times. */
const [DEEP, TIMES] = [1000, 5];
const WHOLE = { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" };

type Listed = { signature: string; slot: number; blockTime: number | null; err: unknown };

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** When our own blocks begin, in milliseconds. */
async function firstBlock(): Promise<number | null> {
  const seconds = await rpc<number>("getFirstAvailableBlock").then((slot) => rpc<number | null>("getBlockTime", slot)).catch(() => null);
  return seconds ? seconds * 1000 : null;
}

/** The next page of those that went through, and where the search for the page behind it goes on. */
async function passed(address: string, before: string | null): Promise<{ listed: Listed[]; next: string | null }> {
  const listed: Listed[] = [];
  let from = before;
  for (let i = 0; i < TIMES; i++) {
    const list = await rpc<Listed[]>("getSignaturesForAddress", address, { limit: DEEP, commitment: "confirmed", ...(from && { before: from }) });
    listed.push(...list.filter(({ err }) => !err));
    if (listed.length > ROWS) return { listed, next: listed[ROWS - 1].signature };
    if (list.length < DEEP) return { listed, next: null };
    from = list[DEEP - 1].signature;
  }
  return { listed, next: from };
}

/** The next page of everything, from more than one account if it is a wallet. */
async function everything(accounts: string[], before: string | null): Promise<{ listed: Listed[]; next: string | null } | null> {
  const lists = await rpcEach<Listed[]>("getSignaturesForAddress", accounts.map((one) => [one, { limit: ROWS + 1, commitment: "confirmed", ...(before && { before }) }]));
  if (!lists[0]) return null;
  const listed = [...new Map(lists.flatMap((list) => list ?? []).map((one) => [one.signature, one])).values()].sort((a, b) => b.slot - a.slot);
  return { listed, next: listed.length > ROWS ? listed[ROWS - 1].signature : null };
}

/** What an address did, 25 transactions at a time, the newest first, each told from its own side. All of it comes from our own RPC. */
export async function GET(request: Request, { params }: { params: Promise<{ address: string }> }) {
  if (isTooMuch(request, "explorer-moves", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);
  const { address } = await params;
  const asked = new URL(request.url).searchParams;
  const before = asked.get("before");
  if (!ADDRESS.test(address)) return refuse("Invalid Solana address.", 400);
  if (before && !SIGNATURE.test(before)) return refuse("Invalid transaction signature.", 400);

  try {
    const [svmText, tokensText] = await Promise.all([readMarket(`/market/explorer/address/${address}`, 5), readState(`/state/tokens/${address}?limit=1000`, 5)]);
    const kind = parseSvmAddress(address, parseJson(svmText))?.kind ?? "wallet";
    // Whoever sends coins to a wallet names the account that they go to, not the wallet.
    const accounts = kind === "wallet" ? (parseStateAddressTokens(parseJson(tokensText))?.tokens.slice(0, ACCOUNTS).map(({ pubkey }) => pubkey) ?? []) : [];
    const failed = kind === "wallet" || asked.get("failed") === "1";
    const page = await (failed ? everything([address, ...accounts], before) : passed(address, before));
    if (!page) return refuse("Its transactions cannot be read right now.", 502);
    const { listed, next } = page;
    const shown = listed.slice(0, ROWS);
    const [whole, since] = await Promise.all([rpcEach<unknown>("getTransaction", shown.map(({ signature }) => [signature, WHOLE])), next ? null : firstBlock()]);
    const moves = shown.map(({ signature, slot, blockTime }, i): Move => {
      const tx = parseRpcTx(signature, whole[i]);
      const at = blockTime ? blockTime * 1000 : null;
      if (!tx) return { sig: signature, slot, at, status: "unknown", did: "used", mint: null, given: null, other: null, sol: 0, coins: [], note: null, fee: null, program: null, by: null };
      const own = kind === "wallet" && (tx.signer === address || tx.solChanges.some(({ account }) => account === address) || tx.tokenChanges.some(({ owner, account }) => owner === address || account === address));
      return { ...(own || !tx.signer ? moveOf(tx, address) : moveOf(tx, tx.signer, address)), slot, at };
    });

    const coins = await facts([...new Set(moves.flatMap(({ mint, given, coins }) => [mint, given, ...coins.slice(0, 2).map((one) => one.mint)]).filter((mint) => mint !== null))]).catch(() => null);
    const names: Record<string, string> = Object.fromEntries([...(coins ?? [])].map(([mint, { symbol }]) => [mint, symbol]));
    for (const one of moves.flatMap(({ other, program, by }) => [other, program, by])) {
      const name = one && (KNOWN_FUNDERS.get(one)?.label ?? programLabel(one));
      if (name) names[one] = name;
    }
    const sure = moves.every(({ status }) => status !== "unknown");
    return shared({ moves, failed, next, since, names } satisfies Moves, before && sure ? 600 : 3);
  } catch {
    return refuse("Its transactions cannot be read right now.", 502);
  }
}
