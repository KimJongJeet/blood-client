// What a transaction was for one address: what it did, with whom, and what it has more or less afterwards.

// --- PURE_TESTABLE_BEGIN ---
import { type ExplorerAddressData, type ExplorerBalanceDelta, type ExplorerTxDetailData, type ExplorerTxStatus, isTrader, programLabel } from "./explorer-read.ts";
import { coinName, purpose, receiver, told } from "./explorer-words.ts";
import { short } from "./format.ts";

export type Deed = "bought" | "sold" | "swapped" | "launched" | "got" | "sent" | "burned" | "voted" | "used";

export interface Move {
  sig: string;
  slot: number | null;
  /** In milliseconds. */
  at: number | null;
  status: ExplorerTxStatus;
  did: Deed;
  /** The coin that it was about. Null is SOL, or none at all. */
  mint: string | null;
  /** What it gave for that coin, if that was a coin as well. */
  given: string | null;
  /** Who got it, whom it came from, or the program that it used. */
  other: string | null;
  /** SOL that it has more or less afterwards. What the transaction itself cost is not in it. */
  sol: number;
  /** The coins that it has more or less afterwards, the one that it was about first. */
  coins: { mint: string; amount: number }[];
  /** What it did where nothing of that fits: "Opened a coin account". */
  note: string | null;
  /** What it paid for the transaction, in SOL. Null if somebody else did. */
  fee: number | null;
  /** The program that it was made for. */
  program: string | null;
  /** Who signed it, on the page of a coin, a pool or a program. A wallet's own page is about the wallet. */
  by: string | null;
}

/** A page of them, the newest first. `next` is where the page behind it begins. */
export interface Moves {
  moves: Move[];
  /** Whether those that failed are among them. Of a coin they are mostly the tries of bots, and nine out of ten. */
  failed: boolean;
  next: string | null;
  /** When our own blocks begin, if the list ends there. */
  since: number | null;
  /** What the coins and the wallets in it are called. */
  names: Record<string, string>;
}

const WSOL = "So11111111111111111111111111111111111111112";
const VOTE = "Vote111111111111111111111111111111111111111";
const DOLLARS = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
/** Less than this moves when an account is opened or closed. It is no price. */
const RENT = 0.01;
const DUST = 1e-9;

const round = (n: number) => Math.round(n * 1e9) / 1e9;
const by = (a: ExplorerBalanceDelta, b: ExplorerBalanceDelta) => Math.abs(b.delta) - Math.abs(a.delta);

/** The receipt that a pool gives for coins put into it is a coin of its own, and there is only one of it. */
const isReceipt = ({ before, after }: ExplorerBalanceDelta) => before + after === 1 && before * after === 0;

/** What `me` has more or less of each coin, wherever it keeps it. */
function coinsOf({ tokenChanges }: Pick<ExplorerTxDetailData, "tokenChanges">, me: string): Map<string, number> {
  const all = new Map<string, number>();
  const mine = tokenChanges.filter(({ owner, account }) => owner === me || account === me);
  const real = mine.filter((one) => !isReceipt(one));
  for (const { mint, delta } of real.length ? real : mine) if (mint) all.set(mint, round((all.get(mint) ?? 0) + delta));
  return all;
}

/** Whose coins of this kind changed the other way. */
function across({ tokenChanges }: Pick<ExplorerTxDetailData, "tokenChanges">, mint: string, me: string, up: boolean): string | null {
  const [most] = tokenChanges.filter((one) => one.mint === mint && one.owner !== me && one.account !== me && one.delta < 0 === up).sort(by);
  return most ? (most.owner ?? most.account) : null;
}

/** One transaction from the side of `me`. Another address on whose page it stands is `page`. */
export function moveOf(tx: ExplorerTxDetailData, me: string, page?: string): Move {
  const all = coinsOf(tx, me);
  const wrapped = all.get(WSOL) ?? 0;
  all.delete(WSOL);
  const paid = tx.signer === me ? (tx.fee ?? 0) / 1e9 : 0;
  // Who paid for it has less afterwards in any case. If nothing changed, its balances are not known.
  const native = tx.solChanges.find(({ account }) => account === me)?.delta;
  const sol = round((native === undefined ? 0 : native + paid) + wrapped);
  const coins = [...all].filter(([, amount]) => amount !== 0).map(([mint, amount]) => ({ mint, amount })).sort((a, b) => Number(b.mint === page) - Number(a.mint === page) || Number(DOLLARS.has(a.mint)) - Number(DOLLARS.has(b.mint)) || Math.abs(b.amount) - Math.abs(a.amount));
  const [up, down] = [coins.find(({ amount }) => amount > 0), coins.find(({ amount }) => amount < 0)];
  const used = purpose(tx);
  const traded = isTrader(tx.program);
  const move = (did: Deed, more: Partial<Move> = {}): Move => ({ sig: tx.sig, slot: tx.slot, at: tx.at, status: tx.status, did, mint: null, given: null, other: null, sol, coins, note: null, fee: tx.signer === me ? paid : null, program: tx.program, by: page ? tx.signer : null, ...more });
  const plain = tx.instructions.find(({ program }) => !["Compute Budget", "Memo v1", "Memo v2", "Lighthouse"].includes(programLabel(program) ?? ""));

  if (tx.program === VOTE && !sol && !coins.length) return move("voted");
  // One that failed has only cost something.
  if (tx.status === "failed") return move("used", { other: used ?? tx.program });
  const born = tx.tokenChanges.filter(({ mint }) => mint === tx.mint);
  if (tx.kind === "create" && tx.mint && tx.signer === me && born.every(({ before }) => before === 0) && born.some(({ after }) => after > 1)) return move("launched", { mint: tx.mint, coins: [...coins].sort((a, b) => Number(b.mint === tx.mint) - Number(a.mint === tx.mint)) });
  if (up && down) {
    if (DOLLARS.has(down.mint)) return move("bought", { mint: up.mint, given: down.mint });
    if (DOLLARS.has(up.mint)) return move("sold", { mint: down.mint, given: up.mint });
    return move("swapped", { mint: up.mint, given: down.mint });
  }
  if (up) {
    if (sol < (traded ? -DUST : -RENT)) return move("bought", { mint: up.mint });
    return move("got", { mint: up.mint, other: (traded ? tx.program : across(tx, up.mint, me, true)) ?? (tx.signer === me ? used : tx.signer) });
  }
  if (down) {
    if (sol > (traded ? DUST : RENT)) return move("sold", { mint: down.mint });
    // Coins put into a pool.
    if (traded) return move("used", { other: tx.program });
    const to = across(tx, down.mint, me, false);
    return to ? move("sent", { mint: down.mint, other: to }) : move("burned", { mint: down.mint });
  }
  // On the page of a coin the one who signed may have it bought for another wallet.
  if (page && tx.mint && tx.tokens && (tx.kind === "buy" || tx.kind === "sell")) {
    const bought = tx.kind === "buy";
    return move(bought ? "bought" : "sold", { mint: tx.mint, sol: (tx.sol ?? 0) * (bought ? -1 : 1), coins: [{ mint: tx.mint, amount: tx.tokens * (bought ? 1 : -1) }] });
  }
  if (sol > DUST && tx.signer !== me) return move("got", { other: tx.signer });
  if (used) return sol > DUST ? move("got", { other: used }) : move("used", { other: used });
  if (sol < -DUST && tx.instructions.some(({ program, type }) => programLabel(program) === "System Program" && type?.startsWith("transfer"))) return move("sent", { other: receiver({ ...tx, mint: null }) });
  return move("used", plain ? { note: told(plain, tx.kind) } : { other: tx.program });
}

const WORDS: Record<Deed, string> = { bought: "Bought", sold: "Sold", swapped: "Swapped", launched: "Launched", got: "Got", sent: "Sent", burned: "Burned", voted: "Voted", used: "Used" };

/** It in words: what it did, what with, and who else was in it. */
export function say(move: Pick<Move, "did" | "status" | "mint" | "given" | "other" | "note">, names: Record<string, string>): [did: string, what: string, rest: string] {
  const { did, mint, given, other, note } = move;
  const coin = (one: string | null) => (one && coinName({ mint: one, symbol: names[one] ?? null })) || "SOL";
  const who = other && (names[other] ?? short(other, 4));
  if (move.status === "failed") return ["Failed to use", who ?? "a program", ""];
  if (note) return [note, "", ""];
  if (did === "voted") return [WORDS.voted, "", ""];
  if (did === "used") return [WORDS.used, who ?? "a program", ""];
  if (did === "swapped") return [WORDS.swapped, coin(given), `for ${coin(mint)}`];
  const rest = did === "got" ? who && `from ${who}` : did === "sent" ? who && `to ${who}` : given && `${did === "sold" ? "for" : "with"} ${coin(given)}`;
  return [WORDS[did], coin(mint), rest || ""];
}

/** What our engine has seen of a wallet before our own blocks begin: its trades, and the SOL that it got and sent. */
export function movesBefore({ address, trades, fundingChain, fundedChildren }: Pick<ExplorerAddressData, "address" | "trades" | "fundingChain" | "fundedChildren">, since: number | null): Move[] {
  const none = { slot: null, status: "ok" as const, mint: null, given: null, other: null, coins: [], note: null, fee: null, program: null, by: null };
  const all: Move[] = [
    ...trades.map(({ sig, mint, at, buy, sol, tokens }): Move => ({ ...none, sig, at, did: buy ? "bought" : "sold", mint, sol: buy ? -sol : sol, coins: [{ mint, amount: buy ? tokens : -tokens }] })),
    ...[...fundingChain.slice(0, 1), ...fundedChildren].map(({ wallet, funder, sol, at, slot }): Move => (wallet === address ? { ...none, sig: "", slot, at, did: "got", other: funder, sol } : { ...none, sig: "", slot, at, did: "sent", other: wallet, sol: -sol })),
  ];
  return all.filter(({ at }) => at !== null && since !== null && at < since).sort((a, b) => b.at! - a.at!);
}
// --- PURE_TESTABLE_END ---
