import "server-only";
import { bloodFullestAccounts, bloodGetAccountInfo, bloodGetMultipleAccounts, decodeMintSupplyBytes } from "./blood-chain";
import { newOnes } from "./forensics/report";
import { readPicture } from "./forensics/server";
import { isGone } from "./forensics/words";
import { type About, type Apart, found, type Head, type Held, type Kind, type Known, type Mark, MARKS, matched, NO_PAST, type Owner, type Page, type Part, readHeld, readLine, readMarks, readOldPages, readOldSteps, readTransfers, readWallets, type Row, sorted, spreadOf, type Step, type Tied, type View, WHALE } from "./holders-read";
import { whatIs } from "./holders-server";
import { lastGood } from "./last-good";
import { isAddress } from "./market-read";
import { readMarket, readMarketPage, readState, RESTART_SECONDS } from "./node";
import { bytesOf } from "./rpc";
import { isLockAccount } from "./safety-read";
import { parseJsonSafe } from "./wallet-hybrid";

// The page of a coin's holders. The state server has all of them with what they hold, the engine knows what they did with it, and
// both are asked for no more than what somebody looks at.

/** So many rows are on a page, so many of the largest are read at once and can be put in any order, and so many addresses fit
 *  into one question. */
const [ROWS, AMONG, ASKED] = [100, 1_000, 100];
/** How long an answer counts as new. */
const [HELD_SECONDS, DID_SECONDS, MARKS_SECONDS] = [5, 10, 20];

const inHundreds = <T>(all: readonly T[]) => Array.from({ length: Math.ceil(all.length / ASKED) }, (_, i) => all.slice(i * ASKED, (i + 1) * ASKED));
const askHeld = async (mint: string, which: string) => readHeld(parseJsonSafe(await readState(`/state/holders/${mint}?${which}`, HELD_SECONDS, 4_000)));

const KIND: Record<string, Kind> = { wallet: "wallet", pool: "pool", curve: "pool", lock: "lock" };

/** A state server without that page has the accounts all the same, the fullest ones first. Null if this is no coin. */
async function fromAccounts(mint: string): Promise<Held | null> {
  const { value } = await bloodGetAccountInfo(mint);
  const facts = value && decodeMintSupplyBytes(value.owner, bytesOf(value));
  if (!facts) return null;
  const { slot, accounts } = await bloodFullestAccounts(mint, value.owner, AMONG);
  const held = new Map<string, bigint>();
  for (const { owner, amount } of accounts) if (amount) held.set(owner, (held.get(owner) ?? 0n) + amount);
  const largest = [...held].sort(([, a], [, b]) => (a < b ? 1 : a > b ? -1 : 0));
  const { value: their, standings } = await bloodGetMultipleAccounts(largest.map(([owner]) => owner), "once");
  const coins = (amount: bigint | string) => Number(amount) / 10 ** facts.decimals;
  const owners = largest.map(([address, amount], i): Owner => {
    const [kind, name] = whatIs(address, their[i]?.owner);
    const lamports = their[i] === undefined || standings[i] === "once" ? null : (their[i]?.lamports ?? 0);
    return { address, coins: coins(amount), rank: null, lamports, program: their[i]?.owner ?? null, kind: name === "Burned" ? "burn" : KIND[kind], name: name ?? (kind === "curve" ? "pump.fun" : null) };
  });
  return { slot, exact: false, supply: coins(facts.amount), count: null, owners };
}

/** What the engine has known of some wallets stands while it starts again. */
const books = lastGood<Known | null>((known) => known !== null, RESTART_SECONDS * 1000);

function askKnown(mint: string, wallets: readonly string[], part: number): Promise<Known | null> {
  return books(`${mint} ${part}`, async () => {
    const text = await readMarket(`/market/wallets/${mint}/${wallets.join(",")}`, DID_SECONDS);
    if (text === undefined) throw new Error("The engine is away");
    return text === null ? null : readWallets(parseJsonSafe(text));
  }).catch(() => null);
}

/** What the engine knows of these wallets. An engine without that page tells it of a hundred of them on its older ones. */
async function knownOf(mint: string, wallets: readonly string[]): Promise<Known | null> {
  const all = (await Promise.all(inHundreds(wallets).map((some, i) => askKnown(mint, some, i)))).filter((known) => known !== null);
  if (!all.length) {
    const [holders, traders, forensics] = await Promise.all(["holders", "traders", "forensics"].map(async (what) => parseJsonSafe((await readMarketPage(`/market/${what}/${mint}`, DID_SECONDS)).text)));
    return readOldPages({ holders, traders, forensics });
  }
  const [first, ...rest] = all;
  return rest.reduce((sum, one) => ({ ...sum, did: new Map([...sum.did, ...one.did]), from: new Map([...sum.from, ...one.from]), early: new Set([...sum.early, ...one.early]) }), first);
}

/** Who belongs together, whose wallet is new, and what each of them holds in percent, by the same picture as the map: so the numbers
 *  are the same all over the page. `watched`: the engine saw the launch, so none is missing. */
type Drawn = { tied: ReadonlyMap<string, Tied>; held: ReadonlyMap<string, number>; fresh: string[] | null; watched: boolean };
async function drawnOf(mint: string): Promise<Drawn | null> {
  const picture = await readPicture(mint).catch(() => null);
  if (!picture) return null;
  const tied = picture.groups.flatMap(({ id, name, colour, proven, wallets }) => wallets.map((wallet) => [wallet, { id, name, colour, kind: proven ? "bundle" : "linked" }] as [string, Tied]));
  const held = picture.bubbles.flatMap(({ address, held }) => (held && !isGone(held) ? [[address, held] as [string, number]] : []));
  return { tied: new Map(tied), held: new Map(held), fresh: newOnes(picture)?.wallets ?? null, watched: picture.watched };
}

const heldBy = (mint: string) => askHeld(mint, `limit=${AMONG}`).then((held) => held ?? fromAccounts(mint));
/** The bank's own locks are known to this site and to nobody else. */
const kindOf = (one: Owner): Kind => (one.kind === "vault" && isLockAccount(one.address, one.program) ? "lock" : one.kind);
const isHolder = (one: Owner) => ["wallet", "vault"].includes(kindOf(one));
const apartOf = (held: Held) =>
  held.owners.flatMap((one): Apart[] => {
    const kind = kindOf(one);
    return kind === "wallet" || kind === "vault" ? [] : [{ address: one.address, kind, name: one.name ?? (kind === "pool" ? "Pool" : kind === "lock" ? "Locked" : "Burned"), coins: one.coins }];
  });

const cut = (n: number | null) => (n === null ? null : Number(n.toPrecision(9)));
/** Nine digits are enough for everything here, and half as long to send. */
const short = (row: Row): Row => ({ ...row, coins: cut(row.coins)!, sol: cut(row.sol), did: row.did && { ...row.did, bought: cut(row.did.bought), sold: cut(row.did.sold), paid: cut(row.did.paid), got: cut(row.did.got), entry: cut(row.did.entry), realized: cut(row.did.realized), received: cut(row.did.received) } });

/** A page of the holders, in the order that somebody wants to see them. Null if nobody knows the coin, and it throws if nobody answers. */
export async function readPage(mint: string, { sort, up, only, find }: View, from: number): Promise<Page | null> {
  const [held, drawn, marks, past] = await Promise.all([
    heldBy(mint),
    drawnOf(mint),
    readMarket(`/market/marks/${mint}`, MARKS_SECONDS).then((text) => readMarks(parseJsonSafe(text))),
    readMarket(`/market/line/${mint}`, MARKS_SECONDS).then((text) => (text ? readLine(parseJsonSafe(text)) : NO_PAST)),
  ]);
  if (!held) return null;
  const { supply } = held;
  const apart = apartOf(held);
  const largest = held.owners.filter(isHolder);
  const moved = held.owners.filter((one) => one.rank !== null && !isHolder(one)).length;
  const firstKnown = await knownOf(mint, largest.slice(0, sort === "share" ? ROWS : AMONG).map(({ address }) => address));
  const [maker, sniper] = [firstKnown?.maker ?? null, marks.sniper ?? (firstKnown?.early.size ? [...firstKnown.early] : null)];
  const bundled = new Set([...(drawn?.tied ?? [])].flatMap(([wallet, { kind }]) => (kind === "bundle" ? [wallet] : [])));
  const carriers: Partial<Record<Mark, ReadonlySet<string>>> = {
    ...(maker ? { dev: new Set([maker]) } : {}),
    ...(sniper ? { sniper: new Set(sniper) } : {}),
    ...(drawn && (drawn.watched || bundled.size) ? { bundled } : {}),
    ...(drawn ? { linked: new Set(drawn.tied.keys()) } : {}),
    ...(drawn?.fresh ? { fresh: new Set(drawn.fresh) } : {}),
  };

  // Whoever stands out may hold too little to be among the largest.
  const seen = new Set(held.owners.map(({ address }) => address));
  const missing = [...new Set(Object.values(carriers).flatMap((some) => [...some]))].filter((address) => !seen.has(address) && (drawn?.held.has(address) || !drawn?.tied.has(address)));
  if (isAddress(find.trim()) && !seen.has(find.trim())) missing.push(find.trim());
  const others = (await Promise.all(inHundreds(missing).map((some) => askHeld(mint, `owners=${some.join(",")}`)))).flatMap((page) => page?.owners ?? []).filter(isHolder);
  for (const { address } of others) seen.add(address);
  // Those that are on the map and nowhere else have what they have there.
  for (const address of missing) {
    const share = seen.has(address) ? null : drawn?.held.get(address);
    if (share) others.push({ address, coins: (share / 100) * supply, rank: null, lamports: null, program: null, kind: "wallet", name: null });
  }

  const rowOf = (one: Owner, place: number | null): Row => ({
    address: one.address,
    place,
    kind: one.kind === "vault" ? "vault" : "wallet",
    name: one.name,
    coins: one.coins,
    sol: one.lamports === null || one.kind === "vault" ? null : one.lamports / 1e9,
    did: null,
    from: null,
    marks: MARKS.filter((mark) => (mark === "whale" ? one.kind === "wallet" && (one.coins / supply) * 100 >= WHALE : carriers[mark]?.has(one.address))),
    tied: drawn?.tied.get(one.address) ?? null,
  });
  const first = largest.map((one, i) => rowOf(one, i + 1));
  const everybody = [...first, ...others.map((one) => rowOf(one, one.rank && one.rank - moved)).sort((a, b) => b.coins - a.coins)];
  const withBooks = async (rows: Row[], known: Known | null = null) => {
    known ??= await knownOf(mint, rows.map(({ address }) => address));
    return rows.map((row): Row => {
      const did = known?.did.get(row.address);
      return { ...row, did: did ? matched(did, row.coins, supply) : null, from: known?.from.get(row.address) ?? null };
    });
  };

  const count = held.count === null ? null : held.count - moved;
  const part = (rows: Row[]): Part => ({ wallets: rows.length, share: (rows.reduce((sum, { coins }) => sum + coins, 0) / supply) * 100 });
  const markOf = (mark: Mark): Part => {
    const all = part(everybody.filter(({ marks }) => marks.includes(mark)));
    return mark === "bundled" || mark === "linked" || mark === "fresh" ? { ...all, share: [...(carriers[mark] ?? [])].reduce((sum, address) => sum + (drawn?.held.get(address) ?? 0), 0) } : all;
  };
  const head: Head = {
    slot: held.slot,
    exact: held.exact,
    supply,
    count,
    past,
    spread: spreadOf(first, apart, supply, count),
    apart: apart.slice(0, 20),
    marks: Object.fromEntries(MARKS.filter((mark) => mark === "whale" || carriers[mark]).map((mark) => [mark, markOf(mark)])),
    whole: firstKnown?.whole ?? false,
    since: firstKnown?.since ?? null,
    among: first.length,
  };

  const [chosen, plain] = [only ? everybody.filter(({ marks }) => marks.includes(only)) : find ? everybody : first, sort === "share" && !up && !only && !find];
  const rows = found(chosen, find);
  // All of them stand in this one order at the state server, so it goes on for as long as somebody scrolls.
  if (plain && from >= rows.length) {
    const more = from < (count ?? 0) ? await askHeld(mint, `from=${from + moved + 1}&limit=${ROWS}`) : null;
    const next = (more?.owners ?? []).filter(isHolder).map((one) => rowOf(one, (one.rank ?? 0) - moved));
    return { ...head, rows: (await withBooks(next)).map(short), total: count ?? rows.length, next: next.length && from + next.length < (count ?? 0) ? from + next.length : null };
  }
  const total = plain ? Math.max(count ?? 0, rows.length) : rows.length;
  const shown =
    sort === "share"
      ? await withBooks(sorted(rows, { sort, up }, null, supply).slice(from, from + ROWS), from === 0 && plain ? firstKnown : null)
      : sorted(await withBooks(rows, only || find ? null : firstKnown), { sort, up }, firstKnown?.price ?? null, supply).slice(from, from + ROWS);
  return { ...head, rows: shown.map(short), total, next: shown.length && from + shown.length < total ? from + shown.length : null };
}

/** What there is to say about one holder: how its first SOL came, and the coins that came or went without a trade. */
export async function readAbout(mint: string, wallet: string): Promise<About> {
  const page = parseJsonSafe(await readMarket(`/market/wallets/${mint}/${wallet}`, DID_SECONDS));
  const steps = readWallets(page)?.from ?? new Map<string, Step>();
  const [address, forensics] = page ? [null, null] : await Promise.all([readMarket(`/market/explorer/address/${wallet}`, 30), readMarket(`/market/forensics/${mint}`, 5)]);
  for (const step of readOldSteps(parseJsonSafe(address))) if (!steps.has(step.wallet)) steps.set(step.wallet, step);

  const way: Step[] = [];
  for (let at = steps.get(wallet); at && way.length < 3 && !way.some(({ wallet }) => wallet === at?.wallet); at = steps.get(at.by)) way.push(at);
  const passed = readTransfers(page ?? parseJsonSafe(forensics)).filter(({ from, to }) => from === wallet || to === wallet);
  return { way, passed: passed.sort((a, b) => b.coins - a.coins).slice(0, 12) };
}
