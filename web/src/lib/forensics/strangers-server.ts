import "server-only";
import { bloodGetMultipleAccounts } from "../blood-chain";
import { isOnCurve } from "../on-curve";
import { parseSvmAddress } from "../explorer-read";
import { readMarket, readState } from "../node";
import { inTime } from "../patience";
import { parseJsonSafe } from "../wallet-hybrid";
import { readSlips } from "../wallet-read";
import type { Books } from "./books";
import { type Holding, MOST, partnersIn } from "./judge";
import { whoIs } from "./known";
import { ACCOUNTS, type Looked, SEVERAL, type Stranger, strangerBy } from "./strangers";

/** Of the largest holders, and of those with fewer partners, only the rich ones are looked up: so many lamports. */
const [LARGEST, RICH] = [20, 100e9];
/** So many accounts are read at once, and so many addresses looked up for one coin. */
const [READ, LOOKED_UP] = [100, 40];
/** What was found stands for hours, and whoever could not be looked up is tried again soon. Nobody waits longer than this for it. */
const [STANDS_MS, AGAIN_MS, PATIENCE_MS] = [6 * 3_600_000, 60_000, 2_500];
const KEPT = 20_000;

function keep<T>(all: Map<string, T>, key: string, value: T): T {
  if (all.size >= KEPT) all.delete(all.keys().next().value!);
  all.set(key, value);
  return value;
}

const programs = new Map<string, boolean>();
/** Nobody can have the key to an address that is not on the curve, so it belongs to a program. */
export const isProgram = (address: string): boolean => programs.get(address) ?? keep(programs, address, !isOnCurve(address));

async function ask(address: string): Promise<Looked | null> {
  const [page, coins] = await Promise.all([readMarket(`/market/explorer/address/${address}`, 5), readState(`/state/tokens/${address}?limit=${ACCOUNTS}`, 5)]);
  const [known, slips] = [parseSvmAddress(address, parseJsonSafe(page)), readSlips(parseJsonSafe(coins))];
  return known && slips && { paid: known.fundedChildren.length, trades: known.stats.buys + known.stats.sells, many: !slips.whole };
}

const looked = new Map<string, { until: number; answer: Promise<Looked | null> }>();
function lookUp(address: string): Promise<Looked | null> {
  const had = looked.get(address);
  if (had && had.until > Date.now()) return had.answer;
  const one = keep(looked, address, { until: Date.now() + STANDS_MS, answer: ask(address).catch(() => null) });
  one.answer.then((it) => {
    if (!it) one.until = Date.now() + AGAIN_MS;
  });
  return one.answer;
}

/** Everybody in the books of a coin, and among its largest holders, who is no person. */
export async function strangersIn(books: Books, holdings: readonly Holding[]): Promise<Map<string, Stranger>> {
  const found = new Map<string, Stranger>();
  const known = new Set(holdings.filter(({ place }) => place).map(({ address }) => address));
  const isPerson = (address: string) => !known.has(address) && !found.has(address) && !whoIs(address);
  const seats = holdings.filter(({ place }) => !place).slice(0, MOST).map(({ address }) => address);
  const named = [
    ...seats, ...partnersIn(books, isPerson).keys(), ...books.groups.flatMap(({ buys }) => buys.map(({ wallet }) => wallet)),
    ...books.funders.flatMap(({ wallet, funder }) => [wallet, funder]), ...books.collected.flatMap(({ to, from }) => [to, ...from.map(({ wallet }) => wallet)]),
  ];
  for (const address of named) if (isPerson(address) && isProgram(address)) found.set(address, "program");

  const partners = partnersIn(books, isPerson);
  const ties = (address: string) => partners.get(address) ?? 0;
  const suspects = [...new Set([...seats.filter(isPerson).slice(0, LARGEST), ...[...partners.keys()].sort((a, b) => ties(b) - ties(a))])].slice(0, READ);
  const purses = await bloodGetMultipleAccounts(suspects, "once").then(({ value }) => new Map(suspects.map((one, i) => [one, value[i]?.lamports ?? 0])), () => new Map<string, number>());
  const asked = suspects.filter((one) => one !== books.maker && (ties(one) >= SEVERAL || (purses.get(one) ?? 0) >= RICH)).sort((a, b) => ties(b) - ties(a)).slice(0, LOOKED_UP);
  const answers = await Promise.all(asked.map((one) => inTime(lookUp(one), PATIENCE_MS, null)));
  asked.forEach((one, i) => {
    const what = strangerBy(answers[i], purses.get(one) ?? 0, ties(one));
    if (what) found.set(one, what);
  });
  return found;
}
